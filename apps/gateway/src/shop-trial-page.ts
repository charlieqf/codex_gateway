export const shopTrialPage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>小店试用统计 · MedEvidence</title><style>
:root{color-scheme:light;--ink:#17362f;--muted:#526b62;--edge:#d2ded8;--teal:#126954}*{box-sizing:border-box}
body{margin:0;background:#f4f7f4;color:var(--ink);font:15px/1.55 Inter,"Microsoft YaHei",system-ui,sans-serif}
main{max-width:1260px;padding:0 32px 64px;margin:auto}nav,header,.bar,.tabs,.pager,form{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
nav{padding:21px 0;border-bottom:1px solid var(--edge);font-weight:650}nav a{margin-left:auto}a,.link{color:var(--teal)}
header{justify-content:space-between;margin:29px 0 17px}h1{font-size:clamp(26px,4vw,38px);letter-spacing:-.04em;margin:0}
h2{font-size:19px;margin:0}p{margin:7px 0;color:var(--muted)}button,input,select{font:inherit}button,input,select{border:1px solid #aebfb7;border-radius:6px;padding:7px 11px;background:white;color:var(--ink)}
button{cursor:pointer;font-weight:600}button.primary{background:var(--teal);color:white;border-color:var(--teal)}button:disabled{cursor:default;opacity:.5}
.panel{background:white;border:1px solid var(--edge);border-radius:12px;padding:20px}label span{display:block;font-size:13px;color:var(--muted);margin-bottom:4px}form{align-items:flex-end}
#login input{width:min(390px,75vw)}.metrics{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin:12px 0 24px}.metric{padding:14px 18px;border-radius:10px;border:1px solid var(--edge);background:white;color:var(--muted);font-size:14px}
.metric:first-child{background:#e1f1e9;border-color:#a7cdb9}.metric strong{display:block;color:var(--ink);font-size:30px;font-variant-numeric:tabular-nums}
.tabs{border-bottom:1px solid var(--edge);gap:20px}.tabs button{background:none;border:0;border-bottom:3px solid transparent;border-radius:0;padding:4px 0 10px;color:var(--muted)}
.tabs button[aria-pressed=true]{border-color:var(--teal);color:var(--ink)}#filters{padding:13px 0 17px}
.tablewrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:11px 10px;text-align:left;border-bottom:1px solid #e4ebe7;white-space:nowrap}th{background:#f1f5f2;font-weight:600}td:first-child{font-family:ui-monospace,monospace}
.pager{justify-content:flex-end;margin-top:14px}.link{padding:2px;border:none;background:none;text-decoration:underline}#notice{min-height:1.5em;color:var(--muted)}#notice.error{color:#943a23}#empty{padding:24px;text-align:center}
[hidden]{display:none!important}@media(max-width:850px){.metrics{grid-template-columns:repeat(3,1fr)}main{padding:0 16px 32px}}@media(max-width:520px){.metrics{grid-template-columns:repeat(2,1fr);gap:7px}.panel{padding:13px}#filters input{max-width:90vw}}
</style></head><body><main><nav><span>MedEvidence · 运营管理</span><a href="/gateway/admin/billing/v1/usage-ui">用量管理</a></nav>
<header><h1>小店试用统计</h1><div class="bar" id="actions" hidden><button id="refresh">刷新数据</button><button id="logout">退出</button></div></header>
<form id="login" class="panel"><label><span>Billing Admin Key</span><input id="token" type="password" required autocomplete="off" spellcheck="false"></label><button class="primary">查看统计</button></form>
<div id="notice" role="status" aria-live="polite"></div>
<section id="dashboard" hidden><h2>渠道总览</h2><div class="metrics" id="metrics"></div>
<section class="panel"><div class="tabs" aria-label="查看范围"><button id="users" aria-pressed="true">首次开户用户</button><button id="orders" aria-pressed="false">全部订单</button></div>
<p id="hint"></p><form id="filters"><label><span>查询字段</span><select id="field"><option value="phone">手机号</option><option value="subject_id">账号 ID</option><option value="order_id" hidden>订单号</option></select></label>
<label><span>精确匹配</span><input id="term" autocomplete="off"></label><label id="statusField" hidden><span>发放状态</span><select id="status"><option value="">所有状态</option><option value="pending">待激活</option><option value="applied">已发放</option><option value="conflict">冲突</option></select></label>
<button class="primary">查询</button><button id="clear" type="button">清除筛选</button></form>
<div class="tablewrap"><table><thead><tr id="columns"></tr></thead><tbody id="rows"></tbody></table></div><p id="empty" hidden></p>
<div class="pager"><span id="page"></span><button id="prev">上一页</button><button id="next">下一页</button></div></section></section></main>
<script>
const byId = (id) => document.getElementById(id), keyName = "gatewayBillingAdminToken";
const userCols = ["账号 ID", "账号状态", "手机尾号", "首次开户（北京时间）", "已关联订单", "已发放订单", "订单明细"];
const orderCols = ["订单号", "手机尾号", "状态", "领取方式", "时长", "Token 额度", "账号 ID", "登记时间", "权益开始", "权益到期"];
const metricLabels = [["signup_users", "首次开户用户"], ["phones", "下单手机号"], ["orders", "订单总数"], ["applied", "已发放订单"], ["pending", "待激活订单"], ["conflict", "冲突订单"]];
const statuses = { pending: "待激活", applied: "已发放", conflict: "冲突" }, contexts = { signup: "首次开户", existing: "已有账号" }, durations = { "1w": "一周", "1m": "一个月", "3m": "三个月" };
const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const date = (value) => value ? fmt.format(new Date(value)) : "—", tail = (value) => value ? "•••• " + value : "—";
let key = "", view = "users", filters = {}, history = [null], next = null, requestVersion = 0;
function node(tag, value) {
  const e = document.createElement(tag);
  if (value !== void 0) e.textContent = value;
  return e;
}
function notice(msg, error = false) {
  byId("notice").textContent = msg;
  byId("notice").classList.toggle("error", error);
}
function clearSession() {
  requestVersion++;
  key = "";
  sessionStorage.removeItem(keyName);
  byId("token").value = "";
  byId("dashboard").hidden = true;
  byId("actions").hidden = true;
  byId("login").hidden = false;
  byId("metrics").replaceChildren();
  byId("rows").replaceChildren();
  setView("users");
  notice("");
}
function setView(v) {
  view = v;
  filters = {};
  history = [null];
  next = null;
  byId("filters").reset();
  const users = v === "users";
  byId("users").setAttribute("aria-pressed", String(users));
  byId("orders").setAttribute("aria-pressed", String(!users));
  byId("statusField").hidden = users;
  byId("field").querySelector("[value=order_id]").hidden = users;
  byId("hint").textContent = users ? "每个账号计一次。点击订单可查看该账号关联的小店记录。" : "包含待激活、新用户和已有用户订单。已发放记录保留至权益到期或升级之后。时间均为北京时间。";
  byId("columns").replaceChildren(...(users ? userCols : orderCols).map((v2) => node("th", v2)));
}
async function query(path, body) {
  const r = await fetch("/gateway/admin/billing/v1/trial-orders/" + path, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify(body) });
  if (!r.ok) {
    const err = new Error({ 400: "查询条件无效，请核对手机号或订单号。", 401: "Key 无效或已过期。", 403: "此 Key 没有查看权限。" }[r.status] || "查询失败，HTTP " + r.status);
    err.status = r.status;
    throw err;
  }
  return r.json();
}
function drawRows(records) {
  const users = view === "users";
  byId("rows").replaceChildren();
  byId("empty").hidden = records.length > 0;
  byId("empty").textContent = users ? "没有匹配的首次开户用户。" : "没有匹配的订单。";
  for (const r of records) {
    const quota = r.total_tokens ? "共 " + r.total_tokens.toLocaleString("zh-CN") :
      r.daily_tokens ? "每日 " + r.daily_tokens.toLocaleString("zh-CN") : "—";
    const tr = node("tr"), cells = users ? [r.subject_id, { active: "正常", disabled: "已停用", archived: "已归档" }[r.subject_state], tail(r.phone_tail), date(r.signup_at), r.linked_orders, r.applied_orders] : [r.order_id, tail(r.phone_tail), statuses[r.status], contexts[r.activation_context] || "—", durations[r.duration] || "—", quota, r.subject_id, date(r.registered_at), date(r.period_start), date(r.period_end)];
    for (const value of cells) tr.append(node("td", value ?? "—"));
    if (users) {
      const b = node("button", "查看订单");
      b.className = "link";
      b.onclick = () => {
        setView("orders");
        byId("field").value = "subject_id";
        byId("term").value = r.subject_id;
        filters = { subject_id: r.subject_id };
        load();
      };
      const td = node("td");
      td.append(b);
      tr.append(td);
    }
    byId("rows").append(tr);
  }
}
async function load() {
  const request = ++requestVersion;
  byId("rows").replaceChildren();
  byId("empty").hidden = true;
  next = null;
  byId("prev").disabled = true;
  byId("next").disabled = true;
  byId("page").textContent = "";
  notice("正在查询…");
  try {
    const body = { ...filters, limit: 30 };
    if (history.at(-1)) body.cursor = history.at(-1);
    const [total, data] = await Promise.all([query("query", { limit: 1 }), query(view === "users" ? "users/query" : "query", body)]);
    if (request !== requestVersion) return;
    sessionStorage.setItem(keyName, key);
    byId("token").value = "";
    byId("login").hidden = true;
    byId("dashboard").hidden = false;
    byId("actions").hidden = false;
    byId("metrics").replaceChildren(...metricLabels.map(([k, label]) => {
      const card = node("div", label);
      card.className = "metric";
      card.append(node("strong", total.summary[k].toLocaleString("zh-CN")));
      return card;
    }));
    drawRows(view === "users" ? data.users : data.orders);
    next = data.next_cursor;
    byId("page").textContent = "第 " + history.length + " 页";
    byId("prev").disabled = history.length === 1;
    byId("next").disabled = next === null;
    notice("");
  } catch (error) {
    if (request !== requestVersion) return;
    if (error.status === 401 || error.status === 403) clearSession();
    else byId("prev").disabled = history.length === 1;
    notice(error.message || "连接失败，请重试。", true);
  }
}
byId("login").onsubmit = (e) => {
  e.preventDefault();
  key = byId("token").value.trim();
  if (key) load();
};
byId("logout").onclick = clearSession;
byId("refresh").onclick = () => {
  history = [null];
  load();
};
for (const v of ["users", "orders"]) byId(v).onclick = () => {
  setView(v);
  load();
};
byId("filters").onsubmit = (e) => {
  e.preventDefault();
  filters = {};
  const term = byId("term").value.trim();
  if (term) filters[byId("field").value] = term;
  if (view === "orders" && byId("status").value) filters.status = byId("status").value;
  history = [null];
  load();
};
byId("clear").onclick = () => {
  setView(view);
  load();
};
byId("prev").onclick = () => {
  if (history.length > 1) {
    history.pop();
    load();
  }
};
byId("next").onclick = () => {
  if (next !== null) {
    history.push(next);
    load();
  }
};
setView("users");
key = sessionStorage.getItem(keyName) || "";
if (key) load();
</script></body></html>`;
