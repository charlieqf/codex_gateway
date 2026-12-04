# 万怡内部 Token 排行导出

从 Billing 用量管理或发放用户 Key 页面进入「万怡 Token 排行导出」，填入用量只读凭据或已有的 Billing Admin Token。页面默认选中上个自然月和上个完整周一至周日。可修改日期或取消其中一个区间。下载的 Excel 每个区间一张表，不含手机号。

用量只读凭据仅允许导出万怡名单内的用量。管理员使用现有 admin CLI 的 `billing-token issue --ranking-only --label <标签> --kind live --expires-days 30` 签发，使用 `billing-token revoke <公开前缀>` 撤销。完整凭据只在签发时返回一次。

页面路径为 `/gateway/admin/billing/v1/token-ranking-ui`。脚本可用同一凭据调用 `POST /gateway/admin/billing/v1/token-ranking.xlsx`，请求使用 `Authorization: Bearer <凭据>` 和 `Content-Type: application/json`。成功响应为 XLSX 二进制。

```json
{"periods":[{"from":"2026-11-01","to":"2026-11-30"},{"from":"2026-11-23","to":"2026-11-29"}]}
```

两个日期均按北京时间计入，结束日最晚为昨天。排名按请求开始时间归属区间。每个模型请求计一次调用，含失败请求。会话按用户及非空会话 ID 去重。Token 优先取关联结算记录，否则取请求记录的实际值或估算值。报告列明与该期间结算账本之间的差额。相同数值并列，零值不排名。手机号未匹配到账号的成员保留在表尾，用量留空。

万怡内部名单以 `万怡内部高额度账号开通.xlsx` 的第一张工作表为准。更新人员或部门时，先同步首张表，再按「姓名」「手机号」「部门」三列导出 UTF-8 制表符文件。工作簿保留缺少手机号的成员，排行名单只收录有手机号的成员，同一手机号只应出现一次。

服务端从 Gateway 数据库所在目录的 `wanyi-roster.tsv` 读取这份名单。以运行用户可读的私有文件原子替换后，下次导出即生效。可用 `GATEWAY_TOKEN_RANKING_ROSTER` 指定其他路径。每张工作表的 H 列显示名单中的部门，未匹配到账号的成员也会显示部门。旧名单缺少部门列或成员部门为空时，对应单元格留空。人员名单和历史工作簿不纳入 Git 版本控制。
