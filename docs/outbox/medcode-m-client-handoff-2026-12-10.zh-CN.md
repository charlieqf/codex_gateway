# MedEvidence 客户端接入 MedCode M

北京时间 12 月 10 日 19:20，MedCode M 已在生产 Gateway 上线。公网验收已覆盖模型发现、文本、图片、工具调用和推理档位。上线时核对的 423 个有效桌面及兼容凭据均可访问。[生产验收记录](../archive/operations/medcode-m-release-2026-12-10.json)

模型菜单显示 **MedCode M**，使用现有 `medcode` provider，请求模型 ID 为 `medcode-m`。Gateway 将文本、图片和工具请求发往腾讯 TokenHub 的 `minimax-m4`。桌面端刷新 `GET /v1/models` 后，按当前凭据返回的 ID 展示模型，并读取 `context_window`（1,000,000）和 `max_output_tokens`（262,144）。输入和输出共享上下文预算。

## 推理档位

| 客户端选择 | 发给 Gateway 的值 |
| --- | --- |
| 默认 | 省略推理参数，Gateway 使用 `max` |
| 低、中、高、超高、最高 | 依次为 `low`、`medium`、`high`、`xhigh`、`max` |

文本和图片使用同一组档位。五个值原样传递，`none` 和 `minimal` 会收到 HTTP 400，错误码为 `unsupported_reasoning_effort`。请在客户端按模型保存选择，特别保留 `medium` 和 `xhigh`。[MiniMax 推理档位](https://platform.minimax.io/docs/guides/text-generation) · [腾讯 TokenHub 模型说明](https://cloud.tencent.com/document/product/1823/132246)

## 请求示例

模型发现和推理请求沿用桌面 Bearer 凭据，并在 `X-MedEvidence-Client-Version` 中传入实际客户端版本。已用 `2.0.0-beta.197` 验证。桌面凭据漏传版本会收到 HTTP 426 和 `client_upgrade_required`。`POST /v1/chat/completions` 的图片输入使用 `image_url`。

```json
{"model":"medcode-m","reasoning_effort":"medium","messages":[{"role":"user","content":"请只回答 OK"}],"stream":true}
```

`POST /v1/responses` 的推理参数放在 `reasoning.effort`，图片使用 `input_image`。沿用现有客户端回传完整对话历史的方式。

```json
{"model":"medcode-m","reasoning":{"effort":"xhigh"},"input":"请只回答 OK","store":false,"stream":true}
```

例如，使用 Responses 发送一张截图时，将下例的 `<PNG_BASE64>` 替换为实际截图的 Base64 内容。

```json
{
  "model": "medcode-m",
  "reasoning": {"effort": "medium"},
  "input": [{"type": "message", "role": "user", "content": [
    {"type": "input_text", "text": "请读出截图中的四位数字。"},
    {"type": "input_image", "image_url": "data:image/png;base64,<PNG_BASE64>"}
  ]}],
  "stream": true
}
```

## 客户端改动和验收

1. 在 `packages/schema/src/gateway-models.ts` 注册 `medcode-m`，让 `cloudVision` 识别该 ID，并为 `cloudEffort` 配置五档和默认值。
2. 在 `packages/desktop/resources/opencode-config/opencode.jsonc` 添加显示名、五个 variants、文本与图片输入、文本输出及工具调用。在 `packages/app/src/context/global-sync/utils.ts` 的 MedEvidence 名称映射中加入 `medcode-m` → `MedCode M`。使用 `GET /v1/models` 返回的预算。
3. 在 `packages/app/src/context/model-variant.ts` 更新模型菜单的档位过滤。核对 `packages/opencode/src/session/llm/request.ts` 发送的实际参数。切换模型、恢复会话后，已选的 `medium` 或 `xhigh` 应保持原值。
4. 用升级前已登录的账号和新注册账号分别验收。旧版可能已把原四模型权限存入 `opencode.medcode.models.v4`，升级时请按当前凭据重新获取模型清单，确认已有用户可以直接看到 MedCode M。选择模型后检查五档和默认值，再验证截图问答、流式回复和工具结果续轮。联调失败时请回传接口、档位、HTTP 状态和 `x-request-id`。
