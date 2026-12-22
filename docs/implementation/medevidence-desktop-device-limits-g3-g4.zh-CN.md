# MedEvidence 桌面设备限制 G3、G4 联调合同

2026-12-22 仅 [Gateway 完成生产部署](../archive/operations/desktop-g3-g4-2026-12-22.md)。MedEvidence v2 和 Desktop 已推送代码，本次未发布。三端本地联调使用模拟短信签发方，生产试点尚未启用。计数规则及本机退出边界沿用[原方案](./medevidence-desktop-device-limits-gateway-plan-2026-12-15.zh-CN.md)。

## 生效条件

- `GATEWAY_DEVICE_PILOT_SUBJECTS` 是以逗号分隔的 Gateway 主体 ID，默认空。首批只接受有有效月付或年付个人权益、可识别的桌面密钥和有效 v2 绑定的账号。独立服务凭据维持原策略。G2 观察名单不会自动转为正式名单。
- 名单内账号首次登记要通过短信验签和 v2 绑定检查。Gateway 在同一 SQLite 写事务中重核当前绑定，记录切换时间及原限流键，撤销旧会话、Refresh 和观察授权，重新开始正式计数并签发本机授权。失败时不提交切换。v2 已完成检查的主体会保留在线校验标记，Gateway 未切换前仍接受其合法旧凭据。
- 付费账号同时 2 个安装，滚动 30 天最多 3 个。已切换账号转免费后为 1/2，转内部高额度为 3/5。明确豁免时仍记录活动。续费、套餐变化、密钥轮换和移出名单均保留历史。超过同时上限会暂停新调用，仍可在原机退出。超过累计上限时按原方案保留已有授权。
- 付费桌面账号共用 Gateway 原请求限流器的 4 路并发。A 占 3 路、B 占 1 路时，从任一端再发都返回 HTTP 429，结束一路立即释放。分钟、日和 Token 窗口沿用原策略。独立的 MedEvidence 问答、Research 队列和生图沿用各自的容量控制。跨设备共享依赖同一 Gateway 限流实例。
- 安装 ID 和随机安装密钥证明本机持有材料，无法鉴别完整复制的客户端身份或物理硬件。

## 短信服务对接

Desktop 在 `POST /evidence_api/v1/auth/login_sms` 原请求上附加 `device_challenge`，包含安装 ID `device_id`、新 UUID `operation_id` 和 `proof_binding`。安装密钥为 32 随机字节的小写十六进制文本，`proof_binding` 为该 64 字符文本 UTF-8 编码的 SHA-256 小写十六进制摘要。短信服务只接收摘要。

短信服务仅在本次验证码验证成功后，使用实际核验的 11 位手机号和服务器 Unix 秒数签发 `data.device_proof`。签名输入为以下 JavaScript 表达式生成的 UTF-8 字节，时间戳为十进制字符串，数组无额外空白。私钥只保留在短信服务。

```js
const stamp = String(Math.floor(Date.now() / 1000))
const statement = JSON.stringify(["medevidence-device-v1", mobile, device_id, operation_id, proof_binding, stamp])
const signature = sign(null, Buffer.from(statement, "utf8"), ed25519PrivateKey)
const device_proof = stamp + "." + signature.toString("base64url")
```

Desktop 把证明放入 v1 `login/start` 的 `device_observation.proof`，原始安装密钥仅传给 Gateway。Gateway 接受签发后 300 秒内的证明，允许签发时钟最多快 30 秒。新登记的证明缺失或无效返回 403 `device_verification_required`。切换提交前旧客户端可继续登录，提交后缺少设备协议返回 426。成功后清除本地暂存证明。丢响应重试或恢复只凭同一操作和安装材料取回仍有效的授权，不续期、不重复计数。名额满返回 409 `device_active_limit` 或 `device_rolling_limit`，重试时若证明已过期，须重新短信核验。

## 三端配置与首次切换

1. Gateway 先使用包含 [迁移 56](../../packages/store-sqlite/src/migrations.ts) 的版本，保留空试点名单。配置 `GATEWAY_DEVICE_INTERNAL_TOKEN`。沿用 `GATEWAY_UPSTREAM_V2_BASE_URL` 和 `GATEWAY_UPSTREAM_V2_TOKEN` 访问 v2 的 `POST /internal/users/{v2_user_id}/device-check`。
2. MedEvidence v2 升级所有仍可接受旧密钥的入口。现有 `MEDEVIDENCE_INTERNAL_API_TOKEN` 验证 Gateway 的请求。反向调用使用 `MEDEVIDENCE_DEVICE_GATEWAY_URL` 和与 Gateway 端匹配的 `MEDEVIDENCE_DEVICE_INTERNAL_TOKEN`。检查原用户、外部主体、密钥 ID 及前缀后，v2 持久设置 `api_principals.gateway_device_check`。若有多个入口，确认都读取同一标记，并逐一验证旧密钥会被拒绝。
3. 短信服务支持上述协议后，配置 Gateway 的 `GATEWAY_DEVICE_SMS_PUBLIC_KEY`（Ed25519 公钥 PEM）和 `GATEWAY_DEVICE_GRANT_TTL_SECONDS`（显式正整数，无默认值）。设备授权期限独立于滚动 30 天。使用 `MEDEVIDENCE_DEVICE_PILOT=1` 的 Desktop，核对最低兼容版本和升级链接。联调通过后才填入选定主体，逐台从原机短信登录。
4. 停止新增切换时清空试点名单。保留验签、期限、双向服务配置、两边持久记录及兼容版本，避免恢复旧密钥。

## 两条模型链路的验收

[Gateway](../../apps/gateway/src/services/device-access.ts) 的 bootstrap 只发解析凭据 `cgd_r_`，resolve 返回用途隔离的 `cgd_g_` 和 `cgd_m_`。上层密钥轮换后重新 bootstrap。已撤销或过期的授权不能恢复。旧桌面共享凭据在切换后失效，独立服务不受影响。

v2 向 `POST /gateway/internal/devices/validate` 和 `/admit` 发送服务 Bearer。请求体传设备 `token`，或由 v2 认证旧密钥后解析出的 `principal_id`。新任务受理另传稳定 `call_id`，同一授权去重。校验、缓存命中、结果轮询和回执重放不记活动。新任务在提交前同步复核，拒绝或超时则回滚任务。无法核验时受控请求返回 503。

[本地回归](../../apps/gateway/src/phone-auth-routes.test.ts)覆盖短信绑定、v2 不可用、并发、换密钥、降级和本机退出。跨端验收时用 A、B 登录，确认 C 被拒，B 本机退出后 C 重试成功，验证 B 的两个缓存凭据均失效且 A 仍可用。再释放一个同时名额，确认第 4 个不同安装仍受滚动限制。回传版本、时间及时区、脱敏主体和设备代号、操作和请求 ID、状态码及前后用量即可。不要回传手机号、验证码、签名或密钥。
