# MedCode Gateway 消费者技术说明

版本日期：2026-12-15。

本文是客户端接入的当前最小合同。历史 MedCode/Azure 试用细节保留在
Git 历史和设计文档中，不再作为接入依据。

## 接入信息

```text
origin: https://goldencode.instmarket.com.au:1443
baseURL: https://goldencode.instmarket.com.au:1443/v1
```

除公开健康检查外，请求使用：

```http
Authorization: Bearer <API_KEY>
```

模型列表以 `GET /v1/models` 为准。桌面端保留实际版本头，读取模型列表和 `GET /gateway/credentials/current` 时均发送 `X-MedCode-Model-Ids: medcode`。未带新命名请求头的旧桌面端继续接收兼容 ID。详见[模型 ID 对照及升级步骤](./outbox/medcode-ids-client-handoff-2026-12-15.zh-CN.md)。

| model | 用途 | context/output |
| --- | --- | --- |
| `medcode` | MedCode，GLM-5.3 云端池 | 以 `/v1/models` 返回值为准 |
| `medcode-d` | DeepSeek 云端池，腾讯／天宽文本路由均为 `deepseek-v4.1-flash-1017` | 文本总上下文 1,024,000 / 最多生成 128,000 tokens；含图片请求仍按视觉路由限制 |
| `medcode-flash` | 腾讯与天宽按会话分流，支持文本、图片和原生工具调用，默认推理强度 `low` | 文本和图片均为 200,000 上下文 / 最多 128,000 输出 tokens |
| `medcode-m` | MedCode M，腾讯 MiniMax M4 | 以 `/v1/models` 返回值为准 |
| `medcode-x` | [MedCode X](./outbox/medcode-x-client-handoff-2026-12-15.zh-CN.md)，仅腾讯 DeepSeek Flash，支持文本、图片、工具及 `low`、`high`（默认）、`max` | 文本和图片共享 1,024,000 上下文，最多输出 384,000 tokens |
| `medcode-local` | R760 Qwen3.8-27B-FP8 | 32,768 / 最多 8,192 tokens |

公共图片模型名是 `medcode-image-default`，通过
`POST /gateway/images/generations` 调用。

### DeepSeek 长文档能力

直接使用现有 `medcode-d`；文本总上下文升级为 1,024,000 token，最大生成仍为 128,000 token。
腾讯和天宽均固定 `deepseek-v4.1-flash-1017`，保留会话优先的 HRW 分配、故障恢复及工具交付策略。
Chat Completions、Responses、流式响应及原生工具调用统一使用 `medcode-d`。
已有视觉路由保持原样，含图片请求的总上下文仍为 200,000 token，最大生成为 128,000 token。
尚未被业务接入的 `goldencode-d-long` 已撤销；模型目录、标准签发及现有凭据不再包含该 ID。
合计上下文不是纯正文容量：系统提示、历史、工具定义和输出（包括推理）都需要预算。
预留 128,000 token 输出时，输入理论预算为 896,000 token；调用方应再留出估算余量。
生成上限通过 `max_tokens` / `max_output_tokens` 指定，超过 128,000 时 Gateway 拒绝请求。
Gateway 不会自动裁剪云端文本输入或保证满窗口仍有完整输出额度；上游超限会返回错误。
达到生成长度限制也不能当作完整提取成功，调用方必须检查终态。

标准 Desktop 凭据可访问上述六个模型，无需更换密钥。
已持有 `medcode-d` 权限的客户端应刷新 `/v1/models`，核对动态上下文预算及压缩阈值是否生效。
移除旧 long 权限不会给其他受限凭据增加权限；套餐、余额和限流策略保持原样。
模型容量还受账号额度约束；调用前读取 `/gateway/credentials/current` 的 `credential.token`，
其中 `maxPromptTokensPerRequest`、`maxTotalTokensPerRequest` 和 `tokensPerMinute` 可能低于模型上限。
长窗口只扩大原文容量；字段的页码、行号、原文引用和预览跳转仍需文档解析与证据定位流程提供。

## Desktop 额度展示与扣费顺序

`GET /gateway/credentials/current` 的 `token_usage` 新增可选布尔字段 `plan_first`。
当有效付费套餐与当前凭据可用的永久赠额并存时，返回 `plan_first: true`。
建议提示“优先使用有效期内的套餐额度，用完后依次使用永久赠额和追加余额”。
套餐到期后刷新接口，按当前有效权益展示。购买、续费和兑换请求无需改动。

为兼容已发布客户端，`accounting_mode` 沿用 `free_then_paid_v1` 和
`free_then_plan_then_credits_v1`。新客户端优先读取 `plan_first`，字段缺失时沿用原逻辑，
兼容旧网关和历史每日免费权益。旧版客户端的扣费提示可能仍显示旧顺序。

| 展示项 | token_usage 字段 |
| --- | --- |
| 当前累计可用量 | `available_tokens`，已扣除在途预留。null 表示不限，缺失表示无法确认 |
| 当期套餐 | 取 `total.remaining`、`day.remaining`、`month.remaining` 中最小的非空值，不能相加 |
| 注册或一次性赠额 | `free_allowance.total.remaining` |
| 充值或兑换余额 | `token_credits.available_tokens` |

微信小店周卡看 `total`，线下直播周卡看覆盖整期的 `month`。窗口起止以服务端为准。
分钟和单次限制仍独立生效。单次请求可跨账本，结算后刷新余额，不要在客户端重复扣减。
例如周卡剩 20 万、永久赠额剩 5 万，实际计费 23 万时扣套餐 20 万、赠额 3 万，追加余额不变。

## 在线分析技能权限

AIPAL、PanEcho 分别通过 `GET /gateway/aipal/v1/capabilities`、
`GET /gateway/panecho/v1/capabilities` 返回可选 `entitled` 字段，`available` 保持原义。
客户端仅在 `entitled === false` 时显示“未开通”；已开通但 `available === false` 表示服务暂不可用，
字段缺失或请求失败不能判定账号未开通。该权限与任务提交的账号准入一致，不等同于付费套餐。
其他分析服务逐项确认；离线报告技能不受此限制。
完整状态表及准入规则见 [AIPAL / PanEcho 客户端契约](./operations/clinical-models-v1.md#账号权限与服务可用性)。

## OpenAI 兼容接口

- `GET /v1/models`
- `GET /v1/models/{id}`
- `POST /v1/chat/completions`
- `POST /v1/responses`

Chat Completions 支持非流式/流式文本、`system`/`developer`/`user`/
`assistant`/`tool` 历史，以及客户端声明的 function tools。工具在客户端执行；
下一轮按 OpenAI 约定回传 assistant `tool_calls` 和 `role=tool` 结果。

```ts
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.GOLDENCODE_API_KEY,
  baseURL: "https://goldencode.instmarket.com.au:1443/v1"
});

const response = await client.chat.completions.create({
  model: "medcode",
  messages: [{ role: "user", content: "Reply with: ok" }]
});
```

多轮兼容调用由客户端携带所需历史。服务端原生 session API 仍提供
`POST /sessions`、`GET /sessions` 和
`POST /sessions/{id}/messages`，仅在确实需要服务端 session 时使用。

## Local 上下文恢复合同

`medcode-local` 在生成前精确计算 prompt 与请求输出空间。超过
32,768 token 时返回 HTTP 413：

```json
{
  "error": {
    "code": "context_compaction_required"
  }
}
```

客户端应：

1. 非阻塞提示正在整理上下文；
2. 保留当前任务、关键进度和待办，压缩历史；
3. 重建并重新计算请求；
4. 最多自动重试一次；
5. 仍无法留出最低输出空间时，提示新建会话、缩短任务或切换模型。

不要在 413 后无界重试。

## Credential 与版本

保存 key 前调用：

```http
GET /gateway/credentials/current
```

会员有生效中的付费周期时，`entitlement.period_start` 和 `period_end` 展示本期起止时间。
`entitlement.scheduled_paid_period_count` 是该账号状态为 `scheduled` 且开始时间晚于查询时刻的月付、年付会员周期总数，
每期计 1。客户端在数量大于 0 时显示「剩余 N 个未开始周期」，为 0 或旧版 Gateway 省略字段时隐藏。

详见 [客户端 API Key 填写与校验](./client-api-key-validation-guide.md)。
Desktop 请求应按当前客户端合同发送 app version、session/message id 等
诊断 header；服务端可能用 HTTP 426 要求升级。

## Desktop 消息上传

Desktop 可向 `POST /gateway/client-events/messages` 上传必要的用户消息和
诊断关联字段。上传与查询的隐私边界见
[Desktop 用户消息查询](./operations/client-message-query-support.zh-CN.md)。
Gateway 消息记录不包含完整 assistant 输出，也不能证明本地 PPTX/HTML 等产物
存在或有效。

## 错误和重试

| HTTP | 含义 | 动作 |
| --- | --- | --- |
| 400 | 请求/工具 schema 无效 | 修正请求，不重试相同内容 |
| 401 | credential 无效 | 重新校验 key |
| 404 | model/resource 不存在 | 刷新 `/v1/models` 或检查资源归属 |
| 413 | Local context 超限 | 按上文压缩并最多重试一次 |
| 426 | Desktop 版本过低 | 升级客户端 |
| 429 | 速率/容量限制 | 遵守 `Retry-After` 后有限重试 |
| 5xx | Gateway/provider 暂不可用 | 保留 request ID，指数退避 |

始终记录响应 `X-Request-Id`，但不得记录 Authorization header、完整 key、
provider body、私有源码、PHI 或不必要的本地文件内容。

## 接入验收

至少验证：

1. credential 校验和 `/v1/models`；
2. `medcode` 非流式与流式文本；
3. function call、客户端工具执行和 follow-up；
4. request ID 与错误展示；
5. Local 413 压缩/单次重试（如果启用 Local）；
6. key、用户、Plan 和速率限制错误；
7. 客户端日志和反馈材料无敏感信息。

当前生产状态与专项 runbook 以
[System Status](./operations/system-status.md) 和
[Runbook Index](./operations/runbook-index.md) 为准。
