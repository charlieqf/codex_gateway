import { dashboardScript } from "./token-dashboard-client.js";
import { dashboardExport } from "./token-dashboard-excel.js";

export function tokenDashboardPage(today: string) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Token 消耗看板 · MedEvidence</title>
<style>
:root{color-scheme:light;--ink:#17283e;--sub:#627289;--line:#e1e7ee;--accent:#007c70;--soft:#e7f6f2}
*{box-sizing:border-box} [hidden]{display:none!important}
body{margin:0;background:#f5f7fa;color:var(--ink);font:14px/1.55 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;font-variant-numeric:tabular-nums}
button,input,select{font:inherit;color:inherit;border:1px solid #d7dfe8;border-radius:8px;background:#fff;padding:0 12px;height:37px;min-width:0}
button,select,a{cursor:pointer}button,.row,nav,.brand,.tools,.pages,.legend{display:flex;align-items:center;gap:9px}
button{justify-content:center;white-space:nowrap;font-weight:500}button:hover:not(:disabled),select:hover{background:#f3f7fa;border-color:#a5b8c6}
button:disabled{opacity:.45;cursor:default}button.active,.tag.free{background:var(--soft);color:#006c60}
a{color:var(--sub);text-decoration:none}a:hover,.link:hover{color:var(--accent)}
:focus-visible{outline:3px solid #55b7ae;outline-offset:2px}svg{display:block}.icon{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.primary{background:var(--accent);border-color:var(--accent);color:white;font-weight:600;padding:0 16px}
.primary:hover:not(:disabled){background:#00695f;border-color:#00695f}
.plain,.plain:hover:not(:disabled){background:transparent;border:0;color:var(--sub);height:auto;padding:4px}.plain:hover:not(:disabled){color:var(--accent)}
.square{width:37px;padding:0}.sub,small,time{color:var(--sub);font-size:12px}
header{background:white;border-bottom:1px solid var(--line)}
nav,main{width:min(1264px,94%);margin:auto}nav{height:64px;justify-content:space-between}
.brand{font-size:19px;letter-spacing:-.55px;font-weight:700;gap:10px}.brand svg{color:#fff;background:var(--accent);border-radius:9px;width:32px;height:32px;padding:5px}
.brand span{font-size:14px;font-weight:500;letter-spacing:0;color:var(--sub);border-left:1px solid var(--line);padding-left:16px;margin-left:6px}
nav .row{gap:20px}h1,h2,p,h3{margin:0}h1{font-size:26px;letter-spacing:-.5px;line-height:1.35}h2{font-size:17px}h3{font-size:15px}
main{padding:28px 0 48px}.spread,.pages{justify-content:space-between}.tools,.wrap{flex-wrap:wrap}.tools{gap:10px}
#stamp{margin-top:5px;display:block}.seg{border:1px solid #d7dfe8;border-radius:9px;overflow:hidden;display:flex;background:white}
.seg button{height:35px;border:0;border-radius:0;padding:0 15px}.seg button+button{border-left:1px solid var(--line)}
.panel,dialog{background:#fff;border:1px solid var(--line);border-radius:14px;box-shadow:0 2px 4px #16294003}
.panel{margin-top:18px;overflow:hidden}#login{width:min(396px,100%);margin:12vh auto;padding:32px}
#login h1{font-size:23px;margin-bottom:6px}#login label{display:block;margin:24px 0 7px;font-weight:600}
#login input,#login button{width:100%;height:42px}#login button{margin-top:18px}
.error{font-size:13px;color:#ad3425;background:#fff1ee;border-radius:7px;padding:9px 12px;margin-top:12px}.error:empty{display:none}
.metrics{display:grid;grid-template-columns:1.13fr 1fr 1fr;padding:23px 0;border-bottom:1px solid var(--line)}
.metric{padding:0 28px}.metric+.metric{border-left:1px solid var(--line)}
.metric .row{color:#475970;font-weight:500}.metric .icon{color:var(--accent);width:18px;height:18px}.metric:nth-child(2) .icon{color:#406bc1}.metric:nth-child(3) .icon{color:#805aba}
.metric b{display:block;font-size:clamp(24px,2.3vw,34px);font-weight:650;line-height:1.35;letter-spacing:-.6px;margin:5px 0 2px}
.trend{padding:18px 26px 14px}.legend{color:var(--sub);font-size:12px;gap:6px}.dot{width:8px;height:8px;background:#079485;border-radius:50%}
.plot{position:relative;height:188px;margin-top:10px}.plot svg{width:100%;height:100%;overflow:visible}.plot text{fill:#6a798f;font:12px "Segoe UI","Microsoft YaHei",sans-serif}
.tip{position:absolute;pointer-events:none;padding:8px 12px;background:#162d42;color:white;white-space:nowrap;border-radius:8px;box-shadow:0 4px 14px #20314721;font-size:13px}
.tablebar{padding:18px 22px;flex-wrap:wrap;gap:12px}.count{color:#54677d;background:#f0f3f7;border-radius:7px;padding:1px 9px;font-weight:600;font-size:13px}
.search{position:relative}.search svg{position:absolute;left:10px;top:10px;color:var(--sub)}.search input{padding-left:33px;width:249px}
#showInternal{color:var(--accent);font-size:13px;margin:-8px 18px 10px}
.accountId{display:block;max-width:156px;overflow:hidden;text-overflow:ellipsis}.phone{letter-spacing:.2px;cursor:text}
.check{display:flex;align-items:center;gap:6px;cursor:pointer}.check input{height:16px;width:16px;margin:0;accent-color:var(--accent)}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap;text-align:left;font-size:13px}
th{background:#f6f8fa;font-size:12px;font-weight:550;color:#57677d}th,td{padding:13px 14px;border-bottom:1px solid #e8ecf1}
th:first-child,td:first-child{padding-left:22px}th:last-child,td:last-child{padding-right:22px}
.num{text-align:right}.user{background:transparent;border:0;color:#16665e;display:block;overflow:hidden;text-overflow:ellipsis;max-width:205px;font-weight:600;padding:0;height:auto;min-height:24px}
.user:hover:not(:disabled){background:transparent;text-decoration:underline}#users tr:has(.user){cursor:pointer}#users tr:has(.user):hover{background:#f5fbfa}
.tag{border-radius:5px;font-size:12px;padding:3px 8px;display:inline-block;color:#535d72;background:#eef1f6}
.tag.paid{background:#edf2ff;color:#335aad}.tag.internal{background:#f3effb;color:#7454aa}
.meter{height:5px;background:#e9eef3;overflow:hidden;border-radius:4px;width:64px}.meter span{display:block;height:100%;background:#10a090;border-radius:4px}.meter .high{background:#df913d}
.empty{text-align:center!important;padding:42px;color:var(--sub)}.pages{padding:14px 22px}.pages button{height:31px;font-size:13px}
.note{margin-top:14px;line-height:1.8}dialog{padding:24px;color:var(--ink);max-width:min(94vw,460px);width:100%;box-shadow:0 10px 60px #182d4630}
dialog::backdrop{background:#142d4655}dialog label{display:block;margin:16px 0 4px}dialog input{width:100%}dialog .primary{margin-top:18px}
#detail{position:fixed;inset:0 0 0 auto;height:100dvh;max-height:none;margin:0;max-width:min(860px,100vw);border-radius:16px 0 0 16px;border:0;overflow:auto;overscroll-behavior:contain}
body:has(dialog[open]){overflow:hidden}#detail h2,#identity{overflow-wrap:anywhere;min-width:0}#detail .plot{height:156px}
#detail .scroll{margin:10px -16px 0}#detail .pages{padding:14px 0}
#requestFilter input{width:200px;margin:0}.mono{font-family:Consolas,monospace;font-size:12px;max-width:228px;overflow:hidden;text-overflow:ellipsis;display:block}
#requestRows td{vertical-align:top;padding:12px 10px}#requestRows .plain{max-width:205px;overflow:hidden;display:block;text-overflow:ellipsis;color:var(--accent);font-size:12px;padding:0}
#requestRows small{display:block}.negative{color:#b64b31}.detailStats{margin:18px 0;display:flex;gap:20px;flex-wrap:wrap}.detailStats b{display:block;font-size:18px}
@media(max-width:850px){.metric{padding:0 15px}.trend{padding:15px}main>.spread{align-items:flex-start;gap:15px;flex-direction:column}.tablebar{padding:14px}.tools{gap:8px}.metric b{font-size:23px}}
@media(max-width:620px){nav{height:54px}.brand{font-size:17px}.brand span,nav a span{display:none}nav .row{gap:10px}
main{padding-top:18px}h1{font-size:23px}.panel{margin-top:14px}.metrics{grid-template-columns:1fr 1fr;padding:15px 0;gap:12px 0}
.metric:first-child{grid-column:1/-1;padding-bottom:12px;border-bottom:1px solid var(--line)}.metric:first-child b{font-size:30px}
.metric:nth-child(2){border:0}.metric .row{font-size:13px}.metric small{font-size:11px}
.seg button{padding:0 10px}.primary{padding:0 11px}.tools,.pages{font-size:13px}.tools .search,.search input{width:100%}.tools select{max-width:43%;padding:0 6px}
.plot{height:162px}.pages{padding:12px 10px;flex-wrap:wrap}.pages .row{gap:5px}#detail{border-radius:0;padding:16px}#detail .scroll{margin:10px -9px}
#requestFilter input{width:166px}th:first-child,td:first-child{padding-left:13px}.user{max-width:132px}#login{padding:23px}}
</style></head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" style="position:absolute" aria-hidden="true">
<symbol id="pulse" viewBox="0 0 24 24"><path d="M1 12h5l3-8 5 16 3-8h6"/></symbol>
<symbol id="down" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></symbol>
<symbol id="refreshIcon" viewBox="0 0 24 24"><path d="M21 4v6h-6M3 20v-6h6M4 9a8.5 8.5 0 0 1 16-1l1 2M3 14l1 2a8.5 8.5 0 0 0 16-1"/></symbol>
<symbol id="people" viewBox="0 0 24 24"><circle cx="9" cy="8" r="4"/><path d="M2 21v-2a6 5 0 0 1 6-5h2a6 5 0 0 1 6 5v2M16 4a4 4 0 0 1 0 8m2 3a5 5 0 0 1 4 5"/></symbol>
<symbol id="coin" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m9 8 3 4 3-4m-6 4h6m-6 3h6m-3-3v5"/></symbol>
<symbol id="find" viewBox="0 0 24 24"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></symbol>
<symbol id="settings" viewBox="0 0 24 24"><path d="M3 7h3m4 0h11M3 17h11m4 0h3"/><circle cx="8" cy="7" r="2.5"/><circle cx="16" cy="17" r="2.5"/></symbol>
</svg>
<header><nav><div class="brand"><svg class="icon"><use href="#pulse"/></svg>MedEvidence<span>运营管理</span></div>
<div class="row"><a href="/gateway/admin/billing/v1/usage-ui">用量管理 ↗</a><button id="logout" class="plain" hidden>退出</button></div></nav></header>
<main>
<form id="login" class="panel"><h1>Token 消耗看板</h1><p class="sub">使用 Billing 管理凭据查看用量和导出报表</p>
<label for="secret">管理凭据</label><input id="secret" type="password" autocomplete="off" required placeholder="粘贴 Billing Admin Token">
<button id="enter" class="primary">进入看板</button><p class="error" role="alert" id="loginError"></p></form>
<div class="row spread" id="heading" hidden>
<div><h1>Token 消耗看板</h1><time id="stamp"></time></div>
<div class="tools"><div class="seg" id="ranges"><button data-range="7" class="active">近 7 日</button><button data-range="30">近 30 日</button><button data-range="0">自定义</button></div>
<button class="square" id="refresh" title="刷新数据" aria-label="刷新数据"><svg class="icon"><use href="#refreshIcon"/></svg></button>
<button id="export" class="primary"><svg class="icon"><use href="#down"/></svg><span>导出 Excel</span></button></div></div>
<p id="error" class="error" role="alert"></p>
<div id="report" hidden>
<section class="panel">
<div class="metrics">
<div class="metric"><div class="row"><svg class="icon"><use href="#pulse"/></svg>Token 总消耗</div><b id="total">—</b><small id="estimated"></small></div>
<div class="metric"><div class="row"><svg class="icon"><use href="#people"/></svg>活跃用户</div><b id="active">—</b><small id="success"></small></div>
<div class="metric"><div class="row"><svg class="icon"><use href="#coin"/></svg>首次付费用户</div><b id="paid">—</b><small id="payment"></small></div>
</div>
<div class="trend"><div class="row spread"><h2>每日消耗趋势</h2><div class="legend"><i class="dot"></i><span id="scope"></span></div></div>
<div class="plot" id="chart"></div></div></section>
<section class="panel">
<div class="row spread tablebar"><div class="row"><h2>用户明细</h2><span id="count" class="count"></span></div>
<div class="tools">
<label class="search"><svg class="icon"><use href="#find"/></svg><input id="search" type="search" autocomplete="off" aria-label="搜索姓名、手机号或用户 ID" placeholder="搜索姓名、手机号或用户 ID"></label>
<select id="kind" aria-label="用户类型"><option value="external">非内部用户</option><option value="all">全部用户</option><option value="free">免费用户</option><option value="paid">付费用户</option><option value="internal">内部用户</option></select>
<select id="band" aria-label="免费消耗分档"></select>
<button class="square" id="configure" aria-label="设置分档" title="设置免费额度分档"><svg class="icon"><use href="#settings"/></svg></button>
<label class="check" title="近 7 日有成功调用，未首购且免费额度消耗达到 80% 的非内部用户"><input id="candidate" type="checkbox">推套餐候选</label>
</div></div>
<button id="showInternal" class="plain" hidden></button>
<div class="scroll"><table><thead><tr><th>姓名 / 用户 ID</th><th>手机号</th><th>类型</th><th class="num">Token 消耗</th><th class="num">日均消耗</th><th>免费额度已用</th><th class="num">免费剩余</th><th>最近活跃</th><th>首次付费</th><th></th></tr></thead><tbody id="users"></tbody></table></div>
<div class="pages"><small id="pager"></small><div class="row"><button id="prev">上一页</button><span id="page"></span><button id="next">下一页</button></div></div>
</section>
<p class="sub note">筛选对全页和导出同时生效。总消耗包含所有额度来源，免费额度按当前累计扣减计算。最近活跃取最后一次成功调用模型的时间。<br>首次付费以支付回传为准，待同步的记录不计入首购人数。</p>
</div></main>
<dialog id="dates"><form id="pick"><div class="row spread"><h2>自定义日期</h2><button type="button" class="plain" data-close>关闭</button></div>
<label for="from">开始日期</label><input type="date" id="from" max="${today}" required><label for="to">结束日期</label><input type="date" id="to" max="${today}" required>
<button class="primary">查看用量</button></form></dialog>
<dialog id="bands"><form id="changeBands"><div class="row spread"><h2>免费额度消耗分档</h2><button type="button" class="plain" data-close>关闭</button></div>
<label for="limits">百分比从小到大排列，用逗号分隔</label><input id="limits" required maxlength="28"><p id="bandError" class="error"></p><button class="primary">应用分档</button></form></dialog>
<dialog id="detail"><div class="row spread"><h2 id="detailTitle"></h2><button class="plain" data-close>关闭 ×</button></div><small id="identity"></small>
<div class="detailStats" id="detailStats"></div><h3>每日消耗趋势</h3><div class="plot" id="detailChart"></div>
<div class="row spread wrap"><h3>模型请求</h3><form class="row" id="requestFilter"><input id="session" aria-label="会话 ID" placeholder="按完整会话 ID 查找"><button>查询</button><button id="resetSession" type="button" class="plain">全部</button></form></div>
<div class="scroll"><table><thead><tr><th>北京时间 / 请求 ID</th><th>模型</th><th class="num">Token</th><th>结果</th><th>会话 / 消息 ID</th></tr></thead><tbody id="requestRows"></tbody></table></div>
<div class="pages"><span class="sub" id="requestPage"></span><div class="row"><button id="older">上一页</button><button id="newer">下一页</button></div></div></dialog>
<script>"use strict";
const today = "${today}";
${dashboardExport}
${dashboardScript}
</script></body></html>`;
}
