# 微信小店试用权益 · 后端调用说明

商家后台收到付款成功通知后，向 Gateway 登记一笔试用订单，并提示买家使用下单手机号登录 MedEvidence。用户在客户端完成短信验证后，身份后端通知 Gateway，匹配的订单随即激活。小店后台只需接入登记和查询两个接口。

## 服务地址与鉴权

生产地址为 `https://goldencode.instmarket.com.au:1443`。请求使用 HTTPS POST、UTF-8 JSON 和两个请求头。

```http
Authorization: Bearer <Billing Admin Key>
Content-Type: application/json
```

下例为 Bash。由服务端的凭证配置提供 `BILLING_ADMIN_KEY`。该 Key 具有 Billing Admin 管理权限，应保存在可信后台。示例中的订单号、手机号和额度均需替换为实际订单数据。

## 1. 付款后登记订单

同一接口支持两种试用套餐。每单必传 `order_id`、`phone`、`duration`，再从 `daily_tokens` 和 `total_tokens` 中选一个，不能同时传入。

**7 天总量套餐**从权益生效时刻起连续 7 天共用 3000 万 Token。每天可用量不单独限制，跨日、跨月不刷新。用完即止，到期剩余额度失效。

```bash
API='https://goldencode.instmarket.com.au:1443/gateway/admin/billing/v1/trial-orders'
curl -sS -i -X POST "$API" \
  -H "Authorization: Bearer $BILLING_ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"order_id":"wxshop-week-001","phone":"13800138000","duration":"1w","total_tokens":30000000}'
```

**每日额度套餐**沿用原请求体，每天北京时间 08:00 刷新，未用额度不结转。

```json
{"order_id":"wxshop-example-001","phone":"13800138000","duration":"1w","daily_tokens":100000}
```

| 字段 | 取值 |
| --- | --- |
| `order_id` | 小店渠道唯一订单号，1–128 个 ASCII 字符，仅允许字母、数字和 `._:-`。一次付款通知及其所有重试使用同一个订单号。 |
| `phone` | 买家将用于短信登录的中国大陆手机号，支持 11 位或带 `+86`。 |
| `duration` | `1w` 为 7 天，`1m` 和 `3m` 为 1 个或 3 个日历月。按北京时间保留生效时刻，遇短月取月末。 |
| `total_tokens` | 仅支持 `duration="1w"` 且数值为 `30000000`。 |
| `daily_tokens` | JSON 正整数，最大为 9007199254740991。支持上述三种时长。 |

首次登记返回 HTTP 200。登记和查单响应中，未选的额度字段为 `null`。以下为总量套餐的响应节选。

```json
{"order_id":"wxshop-week-001","phone_tail":"8000","status":"pending","daily_tokens":null,"total_tokens":30000000,"subject_id":null,"entitlement_id":null,"period_start":null,"period_end":null,"idempotent_replay":false}
```

查单中的 `total_tokens` 是购买总量。客户端可通过 `GET /gateway/credentials/current` 的 `token_usage.total.remaining` 查看本期剩余额度。账号已有的免费额度和额外 Token 余额独立计算，按免费额度、试用套餐、额外余额的顺序扣减。

收到 `pending` 后即可提示买家登录。登记时没有账号或 Key，试用期从激活开始。请求超时、断线或遇到临时 5xx 时，使用原单号、手机号、时长和额度重试。同单同参数重发会返回订单当前状态及 `idempotent_replay=true`；订单号本身就是幂等键。

## 2. 查单并确认发放

```bash
curl -sS -i -X POST "$API/query" \
  -H "Authorization: Bearer $BILLING_ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"order_id":"wxshop-week-001"}'
```

响应包含 `orders`、`summary` 和 `next_cursor`。未命中返回 HTTP 200、空数组和零计数。可组合使用 `order_id`、`phone`、`subject_id`、`status` 精确筛选。每页默认 50 条，`limit` 为 1–200，翻页时保持原筛选条件并传入上一页返回的整数 `cursor`（值取自 `next_cursor`），直到 `next_cursor=null`。

| 订单状态 | 处理方式 |
| --- | --- |
| `pending` | 等待短信登录后的身份通知。若买家已登录仍待激活，核对下单与认证手机号，并请身份后端确认关联通知是否成功。 |
| `applied` | 查 `subject_id`、`entitlement_id`、`period_start` 和 `period_end`。有效区间含起点、不含终点。同档复购从前一期到期时顺延，每期独立计额。提前用完不提前开启下一期。 |
| `conflict` | 已找到账号，但现有套餐、试用额度或凭证范围与本单不兼容。每日额度和总量套餐不能混排。原权益保留，交由运营按原订单核对。 |

订单时间使用带时区的 ISO 8601 字符串。首次开户时处理的订单为 `activation_context=signup`，已有账号关联为 `existing`。后续购买其他套餐仍使用原账号，小店订单保留历史发放记录。首次短信开户有匹配订单时只授予订单权益。已有账号再次购买后，身份后端应在短信验证成功时调用 `POST /gateway/admin/billing/v1/subjects/resolve`。

## 3. 常见错误

| HTTP | 含义与调用方动作 |
| --- | --- |
| 400 | 检查手机号、时长和额度。每单只传四个字段，两个额度字段必须且只能传一个。 |
| 401 / 403 | 检查 Bearer 凭证、到期时间及管理权限。 |
| 409 · `idempotency_conflict` | 同一订单号已登记不同参数。用原单号查单并核对付款记录，避免重复发放。 |
| 临时 5xx | 短暂退避后重试，保留原订单号。持续失败时提供订单号、调用时间和响应头 `x-request-id`。 |

## 4. 运营查看

打开[小店试用统计](https://goldencode.instmarket.com.au:1443/gateway/admin/billing/v1/trial-orders-ui)，使用 Billing Admin Key 登录。渠道总览显示去重下单手机号、订单状态数量及首次开户用户数。首次开户用户列表按账号去重，点击「查看订单」可追溯该账号已关联的订单；「全部订单」可查尚未开户的待激活订单。已发放数量包括后续到期或已升级的历史订单。

后端按用户查询可调用 `POST /gateway/admin/billing/v1/trial-orders/users/query`，使用相同鉴权及可选的 `phone`、`subject_id`、`cursor`、`limit`。响应的 `users` 包含 `subject_id`、账号当前状态 `subject_state`、`phone_tail`、`signup_at`、`linked_orders`、`applied_orders`。查询只统计首次开户时成功获得过小店试用的账号。订单查询的 `summary` 按全部匹配记录统计，不受翻页影响。
