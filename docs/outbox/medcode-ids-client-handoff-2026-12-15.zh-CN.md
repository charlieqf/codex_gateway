# MedCode 模型 ID 迁移说明

北京时间 2026 年 12 月 15 日 04:50，生产 Gateway 已完成命名统一。请客户端团队将以下新 ID 作为模型注册、选择、保存和发起请求的统一值。现有域名、`medcode` provider、登录凭据、推理档位、上下文预算和工具协议保持不变。

| 旧 ID | 当前 ID | 显示名称 |
| --- | --- | --- |
| `goldencode` | `medcode` | MedCode |
| `goldencode-d` | `medcode-d` | MedCode D |
| `goldencode-flash` | `medcode-flash` | MedCode Flash |
| `goldencode-local` | `medcode-local` | MedCode Local |
| `medcode-m` | `medcode-m` | MedCode M |
| `medcode-x` | `medcode-x` | MedCode X |

## 新版客户端需要做的改动

1. 保留 `X-MedEvidence-Client-Version` 并传入实际客户端版本。在 `GET /v1/models` 和 `GET /gateway/credentials/current` 两处都添加 `X-MedCode-Model-Ids: medcode`。两个请求使用一致的请求头，以免目录与权限名单不匹配。旧桌面端携带版本头且未声明新命名时，仍会收到旧 ID。普通 API 调用方不带桌面版本头时默认收到新 ID。
2. 模型目录读取 `id`、`display_name`、`context_window` 和 `max_output_tokens`。实际授权读取 `credential.allowed_public_models`，缺省表示没有模型名单限制。切换版本后刷新两处数据，不要沿用旧缓存中的封闭名单。
3. 移除将 `medcode` 反向转为 `goldencode` 的逻辑。读取历史会话、默认模型、收藏和推理档位时，按上表将旧 ID 转为新 ID 并去重。只映射这四个旧值，不改写域名、上游模型名或历史消息正文。发送请求时使用新 ID，旧 ID 仍可直接调用。
4. 请重点核对 `packages/schema/src/gateway-models.ts`、`packages/app/src/utils/medcode-validate.ts`、`packages/app/src/utils/medcode-models.ts`、`packages/opencode/src/medcode/models.ts`、品牌配置与模型菜单。同步检查图片、上下文预算、工具和字幕清理中的模型判断。

## 联调验收

Gateway 已使用模拟旧版和新版请求头完成公网验证。四个旧 ID 和六个当前 ID 共 10 次调用均返回 HTTP 200，按当前 ID 计量。已核对 433 名有效桌面及兼容用户均有六个模型的权限。[公网验收记录](../archive/operations/medcode-ids-release-2026-12-15.json)

请分别用已登录升级用户和新登录用户确认菜单仅有六项、无重复，旧会话能继续对话，切换模型后档位正确。核验云端流式响应、图片理解、工具续轮及本地 Chat Completions。联调异常请回传时间与时区、客户端版本、接口、模型 ID、新命名请求头是否发送、HTTP 状态和 `x-request-id`，无需提供密钥或对话内容。

过渡期保留旧 ID，暂不设失效日期。待客户端和其他调用方完成升级，并确认不再依赖旧 ID 后再协调下线。Gateway 已合并新旧 ID 的用量统计，仅凭汇总报表无法判断是否仍有旧 ID 请求。
