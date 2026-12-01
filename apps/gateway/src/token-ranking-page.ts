export const rankingPage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Token 排行导出 · 万怡</title><style>
*{box-sizing:border-box}body{margin:0;background:#f5f7f8;color:#203742;font:16px/1.55 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:800px;margin:36px auto;padding:0 20px}nav a{color:#345b75}h1{font-size:32px;margin:20px 0 2px}p{margin:0 0 20px;color:#53636d}
form{background:white;border:1px solid #d4dfe5;border-radius:12px;padding:24px}label{display:block;font-weight:600}input{font:inherit;padding:9px;border:1px solid #a9bac4;border-radius:5px;color:inherit}
input[type=password]{width:100%;margin:5px 0 20px}fieldset{margin:0 0 16px;padding:12px 16px 16px;border:1px solid #d4dfe5;border-radius:6px}legend{font-weight:650}legend input{margin-right:7px}
.dates{display:flex;gap:16px;flex-wrap:wrap}.dates label{flex:1;font-size:14px}.dates input{display:block;width:100%;margin-top:3px}
button{font:inherit;font-weight:650;border:0;border-radius:6px;background:#234e66;color:white;padding:10px 24px;cursor:pointer}button:disabled{opacity:.55}
output{display:block;margin-top:10px}small{color:#53636d}
</style></head><body><main><nav><a href="/gateway/admin/billing/v1/usage-ui">返回用量管理</a></nav>
<h1>Token 排行导出</h1><p>按万怡内部名单统计。每个勾选的日期区间生成一张 Excel 工作表，起止日均按北京时间计入。</p>
<form id="report"><label for="token">用量只读凭据或 Billing Admin Token</label><input id="token" type="password" autocomplete="off" required>
<fieldset><legend><label><input type="checkbox" id="useMonth" checked>区间一 · 默认上月</label></legend><div class="dates"><label>开始日期<input id="mFrom" type="date" required></label><label>结束日期<input id="mTo" type="date" required></label></div></fieldset>
<fieldset><legend><label><input type="checkbox" id="useWeek" checked>区间二 · 默认上周</label></legend><div class="dates"><label>开始日期<input id="wFrom" type="date" required></label><label>结束日期<input id="wTo" type="date" required></label></div></fieldset>
<button type="submit">下载 Excel 排行榜</button><output role="status" aria-live="polite"></output></form></main>
<script>
const el=id=>document.getElementById(id), day=86400000, today=new Date(Date.now()+8*3600000);
const midnight=Date.UTC(today.getUTCFullYear(),today.getUTCMonth(),today.getUTCDate());
const month=Date.UTC(today.getUTCFullYear(),today.getUTCMonth(),1);
const monday=midnight-((today.getUTCDay()+6)%7)*day;
const iso=n=>new Date(n).toISOString().slice(0,10);
el('mFrom').value=iso(Date.UTC(today.getUTCFullYear(),today.getUTCMonth()-1,1));el('mTo').value=iso(month-day);
el('wFrom').value=iso(monday-7*day);el('wTo').value=iso(monday-day);
const groups=[['useMonth','mFrom','mTo'],['useWeek','wFrom','wTo']];
for(const [check,a,b] of groups){el(a).max=el(b).max=iso(midnight-day);el(check).onchange=()=>{el(a).disabled=el(b).disabled=!el(check).checked;};}
el('token').value=sessionStorage.getItem('gatewayRankingToken')||sessionStorage.getItem('gatewayBillingAdminToken')||'';
el('token').oninput=()=>sessionStorage.setItem('gatewayRankingToken',el('token').value.trim());
el('report').onsubmit=async event=>{
 event.preventDefault();const button=event.target.querySelector('button'),status=event.target.querySelector('output');
 const periods=groups.filter(([check])=>el(check).checked).map(([,a,b])=>({from:el(a).value,to:el(b).value}));
 if(!periods.length){status.textContent='请至少选择一个区间。';return}
 button.disabled=true;status.textContent='正在核对用量并生成工作簿…';
 try{const response=await fetch('/gateway/admin/billing/v1/token-ranking.xlsx',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+el('token').value.trim()},body:JSON.stringify({periods})});
 if(!response.ok){if(response.status===401||response.status===403)throw Error('管理凭据无效或已过期，请重新输入。');const e=await response.json().catch(()=>({}));throw Error(e.error?.message||'导出失败（HTTP '+response.status+'）。');}
 const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download='万怡Token排行_'+periods.map(p=>p.from+'至'+p.to).join('_')+'.xlsx';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);status.textContent='已生成 '+periods.length+' 张排行表，下载已开始。';
 }catch(e){status.textContent=e.message||'导出失败，请重试。';}finally{button.disabled=false;}
};
</script></body></html>`;
