# 按手机号预留套餐

适用于尚未登录的直播间和内部用户。通过 R760 Billing Admin 登记，不提前创建账户、发放 Key 或启动计时。微信小店订单仍使用 [trial-orders](../outbox/medevidence-shop-trial-api.zh-CN.md)，预留不计入小店订单。

使用现有 Billing Admin 鉴权向 `POST /gateway/admin/billing/v1/plan-reservations` 提交 JSON。每笔预留使用稳定且不含手机号的 `reservation_id`（1–128 个 ASCII 字母、数字或 `._:-`）。

```json
{"reservation_id":"live-example-001","phone":"13800138000","plan_id":"plan_offline_1_live_week_30m_v1","duration":"1w"}
```

| 套餐 | 时长 |
| --- | --- |
| `plan_offline_1_live_week_30m_v1` | `1w`，连续 168 小时共 3000 万 Token |
| `plan_offline_2_live_month_200m_v1` | `1m` |
| `plan_internal_high_quota_image_v1`、`plan_internal_high_quota_v1` | `1w`、`1m`、`3m`、`6m` |

月按北京时间日历月顺延，遇短月取月末。额度和功能采用激活时的指定套餐快照。查询使用 `GET /gateway/admin/billing/v1/plan-reservations/{reservation_id}`。

- `pending` 表示待激活。手机号支持 11 位或带 +86。预留表只保存手机号查找摘要和尾号。同号只允许一笔待激活预留。原编号和相同参数重试会返回同一记录，改参数重试返回 409。
- `applied` 表示短信验证后身份后端完成带手机号的开户或已有账号关联，已发放一次。仅返回 `create_ready`、临时登录、刷新会话均不触发发放。核对 `subject_id`、`entitlement_id`、`period_start`、`period_end`。首次开户成功发放预留时不叠加默认注册 Free。开户事务回滚时预留仍待激活。
- `conflict` 表示套餐已停用、凭据无法覆盖全期或有不兼容权益。已有权益保持不变，同次短信验证的小店购买优先处理。核对账号及套餐后按实际情况处理，不要换编号重试。
