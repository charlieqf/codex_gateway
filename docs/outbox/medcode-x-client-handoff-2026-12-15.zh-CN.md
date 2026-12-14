# MedCode X 桌面端接入说明

2026 年 12 月 15 日北京时间 04:09，Gateway 已向全部 433 名有效桌面及兼容用户开放 `medcode-x`。新用户通过手机号登录或 Billing 开通时也会获得权限。服务专用密钥沿用各自的模型名单。[公网验收记录](../archive/operations/medcode-x-release-2026-12-15.json)

## 请求契约

菜单显示 **MedCode X**，使用 `medcode` provider 和模型 ID `medcode-x`。文本、图片和工具调用只走腾讯 TokenHub。[腾讯模型列表](https://cloud.tencent.com/document/product/1823/130051)在上线时将 `deepseek/deepseek-flash` 标为原厂直供的 DeepSeek V4.1 Flash 1214。这个别名可能随原厂升级，带日期的调用名在腾讯返回 HTTP 400。

使用现有桌面凭据并发送实际版本号 `X-MedEvidence-Client-Version`。通过 `GET /v1/models` 读取预算。文本和图片的上下文均为 1,024,000，输出最多 384,000 tokens，输入和输出共享上下文。三档为 `low`、`high`、`max`，省略时使用 `high`。兼容旧值 `none` → `low`、`medium` → `high`。不要发送 `xhigh` 或 `minimal`。

`POST /v1/chat/completions` 支持以下请求。图片使用 `image_url`。

```json
{"model":"medcode-x","reasoning_effort":"low","messages":[{"role":"user","content":"请只回答 OK"}],"stream":true}
```

`POST /v1/responses` 使用 `reasoning.effort`。图片使用 `input_image`。

```json
{"model":"medcode-x","reasoning":{"effort":"max"},"input":"请只回答 OK","stream":true}
```

## 桌面端接入与验收

在桌面端源码 `70fe14bb9d` 中，固定名单会过滤新 ID。仅刷新该版本的模型列表无法显示 MedCode X。

1. 在 `packages/schema/src/gateway-models.ts` 的 `publicModelIDs` 和 `cloudVision` 注册新 ID。让 `cloudEffort` 和 `packages/app/src/context/model-variant.ts` 保留三档选择，特别检查切换会话后 `max` 是否保持。
2. 在 `packages/desktop/resources/opencode-config/brand.medevidence.jsonc` 注册模型、工具、图片和推理档位。在 `packages/app/src/context/global-sync/utils.ts` 加入显示名。核对 provider 读取的动态预算，避免 `packages/core/src/session/context-budget.ts` 将图片上下文截到 200,000。
3. 在 `packages/app/src/utils/medcode-models.ts` 处理旧版 `opencode.medcode.models.v5` 缓存，升级后重新读取凭据授权和模型列表。用已登录老用户与新账号分别验证菜单、流式文本、截图读数和工具结果续轮。
4. 若列表已有 `medcode-x` 但菜单缺失，检查名单过滤和本地缓存。若请求失败，请回传客户端版本、时间与时区、接口、档位、HTTP 状态和 `x-request-id`，无需提供密钥或对话原文。
