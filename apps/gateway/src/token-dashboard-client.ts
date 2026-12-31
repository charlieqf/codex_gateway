export const dashboardScript = String.raw`
const $ = id => document.getElementById(id);
const num = n => n == null ? '—' : n.toLocaleString('en-US');
const names = {free:'免费', paid:'付费', internal:'内部'};
const userName = u => u.name || (u.displayName ? u.displayName+'（显示名）' : '未登记姓名');
const day = 86400000;
const dateStr = ms => new Date(ms).toISOString().slice(0,10);
const localTime = iso => iso ? new Date(Date.parse(iso)+8*3600000).toISOString().slice(0,16).replace('T',' ') : '—';
const pageSize = 15;
let token = '', report, visible, daily, pageIndex = 0, selected, requestPage = 0, session = '';
let range = 7, thresholds = [20,50,80,95], requestController;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const sum = (list, key) => list.reduce((v, u) => v + u[key], 0);
const bandOf = u => u.ratio == null ? -1 : thresholds.filter(t => u.ratio >= t/100).length;
const bandName = i => i < 0 ? '无注册免费额度' : i===0 ? '低于 '+thresholds[0]+'%' :
  i===thresholds.length ? '≥ '+thresholds[i-1]+'%' : thresholds[i-1]+'% 至 <'+thresholds[i]+'%';
function fillBands() {
  $('band').replaceChildren(new Option('全部消耗分档',''));
  for(let i=0;i<=thresholds.length;i++) $('band').add(new Option(bandName(i),String(i)));
  $('band').add(new Option(bandName(-1),'-1'));
}
function trend(users) {
  const start = Date.parse(report.from);
  const days = Array.from({length:1+(Date.parse(report.to)-start)/day}, (_, i) =>
    ({date:dateStr(start+i*day),tokens:0,active:0,successes:0,calls:0,paid:0}));
  for(const u of users) {
    for(const d of u.daily) {
      const item = days[(Date.parse(d.date)-start)/day];
      item.tokens += d.tokens;
      item.active += Number(d.successes>0);
      item.successes += d.successes;
      item.calls += d.calls;
    }
    if(u.converted) days[(Date.parse(localTime(u.firstPaid).slice(0,10))-start)/day].paid++;
  }
  return days;
}
function plot(id, points) {
  const box = $(id), w=box.clientWidth, h=box.clientHeight;
  if(!w) return;
  const left=52, right=w-22, top=14, bottom=h-28, n=points.length;
  const max = Math.max(4,...points.map(p=>p.tokens));
  const order = Math.pow(10,Math.floor(Math.log10(max/4)));
  const step = Math.ceil(max/4/order)*order;
  const x = i => n===1 ? (left+right)/2 : left+i*(right-left)/(n-1);
  const y = v => bottom-(bottom-top)*v/(step*4);
  const compact = v => v>=1e8 ? +(v/1e8).toFixed(2)+'亿' : v>=1e4 ? +(v/1e4).toFixed(2)+'万' : num(v);
  const path = points.map((p,i)=>x(i)+','+y(p.tokens)).join(' ');
  let svg='<svg role="img" aria-label="每日 Token 消耗折线图" viewBox="0 0 '+w+' '+h+'"><defs><linearGradient id="g'+id+'" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#079d8b" stop-opacity=".18"/><stop offset="1" stop-color="#079d8b" stop-opacity=".015"/></linearGradient></defs>';
  for(let i=0;i<=4;i++) {
    const v=i*step, cy=y(v);
    svg+='<line x1="'+left+'" x2="'+right+'" y1="'+cy+'" y2="'+cy+'" stroke="#dfe7eb" stroke-dasharray="4 4"/><text text-anchor="end" x="'+(left-9)+'" y="'+(cy+4)+'">'+compact(v)+'</text>';
  }
  svg+='<polygon points="'+x(0)+','+bottom+' '+path+' '+x(n-1)+','+bottom+'" fill="url(#g'+id+')"/><polyline points="'+path+'" fill="none" stroke="#00897b" stroke-width="2.5" stroke-linejoin="round"/>';
  const labels = Math.min(n,Math.max(2,Math.floor((right-left)/64)+1));
  for(let k=0;k<labels;k++){
    const i=Math.round(k*(n-1)/Math.max(1,labels-1));
    svg+='<text text-anchor="middle" x="'+x(i)+'" y="'+(h-5)+'">'+points[i].date.slice(5).replace('-','/')+'</text>';
  }
  points.forEach((p,i)=>{
    if(n<=14) svg+='<circle cx="'+x(i)+'" cy="'+y(p.tokens)+'" r="3.5" stroke="#00897b" stroke-width="2" fill="white"/>';
  });
  box.innerHTML=svg+'<circle r="5" stroke="#fff" stroke-width="2" fill="#00897b" visibility="hidden"/></svg>';
  const mark = box.querySelector('circle:last-child'), tip = el('div',null,'tip');
  tip.hidden=true;box.append(tip);
  box.onpointermove = box.onpointerdown = e => {
    const i=Math.max(0,Math.min(n-1, Math.round((e.clientX-box.getBoundingClientRect().left-left)*(n-1)/(right-left))));
    mark.setAttribute('cx',x(i));mark.setAttribute('cy',y(points[i].tokens));mark.setAttribute('visibility','visible');
    tip.textContent=points[i].date.slice(5).replace('-','/')+'  ·  '+num(points[i].tokens)+' Token';
    tip.hidden=false;
    tip.style.left=Math.min(Math.max(0,x(i)-tip.offsetWidth/2),w-tip.offsetWidth)+'px';
    tip.style.top=(y(points[i].tokens)>52 ? y(points[i].tokens)-48 : y(points[i].tokens)+12)+'px';
  };
  box.onpointerleave=()=>{tip.hidden=true;mark.setAttribute('visibility','hidden')};
}
function filter() {
  const kind=$('kind').value, band=$('band').value, term=$('search').value.normalize('NFKC').trim().toLowerCase();
  const phone=term.replace(/[\s()-]/g,'').replace(/^\+?86(?=1\d{10}$)/,'');
  const recent=Date.parse(report.at)-7*day;
  const matches=report.users.filter(u=>
    (!band || bandOf(u)===Number(band)) &&
    (!term || [u.name,u.displayName,u.userId,u.id].some(v=>v?.normalize('NFKC').toLowerCase().includes(term)) ||
        (phone && u.phone?.includes(phone))) &&
    (!$('candidate').checked || (u.kind==='free' && !u.hasPurchased &&
      u.ratio>=.8 && u.lastActive && Date.parse(u.lastActive)>=recent)));
  visible=matches.filter(u=>kind==='all' || (kind==='external' ? u.kind!=='internal' : u.kind===kind));
  const hiddenCount=matches.length-visible.length;
  $('showInternal').hidden=!(term && kind==='external' && hiddenCount);
  $('showInternal').textContent='有 '+hiddenCount+' 位内部用户匹配，查看全部匹配用户 →';
  daily=trend(visible);
  const pending=sum(visible,'pending'), missing=sum(visible,'pendingPayment'), paid=sum(visible,'converted');
  $('total').textContent=num(sum(visible,'tokens'));
  $('estimated').textContent='其中估算 '+num(sum(visible,'estimated'))+(pending?' · 待结算 '+num(pending)+' 次':'');
  $('active').textContent=num(visible.filter(u=>u.successes>0).length);
  $('success').textContent='成功调用 '+num(sum(visible,'successes'))+' 次';
  $('paid').textContent=!paid && missing ? '待同步' : num(paid);
  $('payment').textContent=missing ? '支付时间待同步 '+num(missing)+' 人' : '本期首次购买会员';
  $('count').textContent=num(visible.length);
  $('scope').textContent=$('kind').selectedOptions[0].text+' · Token';
  $('export').disabled=!visible.length;
  plot('chart',daily);
  paginate(0);
}
function paginate(index) {
  const pages=Math.max(1,Math.ceil(visible.length/pageSize));
  pageIndex=Math.max(0,Math.min(index,pages-1));
  const start=pageIndex*pageSize;
  $('prev').disabled=!pageIndex;
  $('next').disabled=pageIndex===pages-1;
  $('page').textContent=(pageIndex+1)+' / '+pages;
  $('pager').textContent='共 '+num(visible.length)+' 位用户';
  const tbody=$('users');
  tbody.replaceChildren();
  if(!visible.length) {
    const cell=tbody.insertRow().insertCell();
    cell.colSpan=10;cell.className='empty';cell.textContent='没有符合条件的用户，请调整筛选条件';
  }
  for(const u of visible.slice(start,start+pageSize)) {
    const row=tbody.insertRow();
    const user=el('button',userName(u),'user');
    user.title=u.userId+' · 查看明细';
    const uid=el('small',u.userId,'accountId');uid.title=u.userId;
    row.insertCell().append(user,uid);
    const mobile=row.insertCell();mobile.className='phone';mobile.textContent=u.phone || '—';
    row.onclick=e=>{if(e.target!==mobile && window.getSelection().isCollapsed)openUser(u)};
    row.insertCell().append(el('span',names[u.kind],'tag '+u.kind));
    const amount=row.insertCell();amount.className='num';amount.append(el('strong',num(u.tokens)));
    const avg=row.insertCell();avg.className='num';avg.textContent=num(Math.round(u.tokens/daily.length));
    const quota=row.insertCell();
    if(u.ratio==null) quota.textContent='—';
    else {
      const wrap=el('div',null,'row'),bar=el('div',null,'meter'),fill=el('span',null,u.ratio>=.8?'high':'');
      fill.style.width=Math.min(100,u.ratio*100)+'%';
      bar.append(fill);wrap.append(bar,el('span',+(u.ratio*100).toFixed(1)+'%'));
      quota.append(wrap,el('small',num(u.used)+' / '+num(u.allowance)));
    }
    const left=row.insertCell();left.className='num';left.textContent=num(u.remaining);
    row.insertCell().textContent=localTime(u.lastActive);
    row.insertCell().textContent=u.pendingPayment?'待同步':localTime(u.firstPaid);
    row.insertCell().append(el('span','›','sub'));
  }
}
async function query(data, signal) {
  const response=await fetch('/gateway/admin/billing/v1/token-dashboard/query',{
    method:'POST',cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify(data),signal
  });
  if(response.status===401 || response.status===403) throw Error('凭据无效或无看板访问权限，请使用 Billing 管理凭据。');
  if(!response.ok) {
    const result=await response.json();
    throw Error(result.error?.message || '加载失败，请稍后再试。');
  }
  return response.json();
}
async function load(from,to,preset) {
  const feedback=report ? $('error') : $('loginError');
  feedback.textContent='';
  $('enter').disabled=true;$('enter').textContent='正在查询…';
  $('heading').querySelectorAll('button').forEach(b=>b.disabled=true);
  $('report').inert=true;
  if(report) $('stamp').textContent='正在查询…';
  try {
    const result=await query({from,to});
    report=result;range=preset;
    $('login').hidden=true;$('secret').value='';$('logout').hidden=false;
    $('heading').hidden=false;$('report').hidden=false;
    $('ranges').querySelectorAll('button').forEach(b=>b.classList.toggle('active',Number(b.dataset.range)===range));
    filter();
  } catch(error) {
    feedback.textContent=error.message;
    if(!report) token='';
  } finally {
    $('report').inert=false;
    $('enter').disabled=false;$('enter').textContent='进入看板';
    $('heading').querySelectorAll('button').forEach(b=>b.disabled=false);
    $('export').disabled=!visible?.length;
    if(report) $('stamp').textContent=report.from+' 至 '+report.to+'  ·  北京时间  ·  '+localTime(report.at).slice(11)+' 更新';
  }
}
function presetRange(n) {return load(dateStr(Date.parse(today)-(n-1)*day),today,n)}
function openUser(u) {
  selected=u;
  $('detailTitle').textContent=userName(u)+'  ·  '+(u.phone || '未登记手机号');
  $('identity').textContent=[u.userId,u.id!==u.userId && u.id,names[u.kind]+'用户',report.from+' 至 '+report.to].filter(Boolean).join('  ·  ');
  $('detailStats').replaceChildren();
  for(const [title,value] of [['Token 消耗',u.tokens],['其中估算',u.estimated],['模型请求',u.calls],['成功调用',u.successes],['待结算',u.pending]]) {
    const block=el('div');block.append(el('small',title),el('b',num(value)));$('detailStats').append(block);
  }
  $('session').value=session='';$('detail').showModal();$('detail').scrollTop=0;
  plot('detailChart', trend([u]));loadRequests(0);
}
async function loadRequests(index) {
  requestController?.abort();
  const {signal}=requestController=new AbortController();
  $('older').disabled=$('newer').disabled=true;
  $('requestRows').replaceChildren();$('requestPage').textContent='正在查询…';
  try{
    const {rows,more}=await query({from:report.from,to:report.to,subject:selected.id,page:index,session},signal);
    if(signal.aborted) return;
    requestPage=index;
    $('older').disabled=!index;$('newer').disabled=!more;
    $('requestPage').textContent=rows.length ? '第 '+(index+1)+' 页' : '未找到请求';
    for(const r of rows) {
      const row=$('requestRows').insertRow(), cell=row.insertCell();
      const id=el('small',r.request_id,'mono');id.title=r.request_id;
      cell.append(localTime(r.started_at),id);
      row.insertCell().textContent=r.public_model_id;
      const count=row.insertCell();count.className='num';count.textContent=r.tokens==null?'待结算':num(r.tokens);
      if(r.estimated) count.append(el('small','估算'));
      row.insertCell().append(el('span',r.status==='ok'?'成功':'失败',r.status==='ok'?'':'negative'));
      const conv=row.insertCell();
      if(r.session_id){
        const btn=el('button',r.session_id,'plain mono');
        btn.title='查看该会话 · '+r.session_id;
        btn.onclick=()=>{$('session').value=session=r.session_id;loadRequests(0)};
        conv.append(btn);
      } else conv.textContent='—';
      const msg=el('small',r.client_message_id || '—','mono');msg.title=msg.textContent;conv.append(msg);
    }
  }catch(error){if(!signal.aborted) $('requestPage').textContent=error.message}
}
$('login').onsubmit=e=>{e.preventDefault();token=$('secret').value.trim();presetRange(7)};
$('logout').onclick=()=>{token='';sessionStorage.removeItem('gatewayBillingAdminToken');location.reload()};
$('ranges').onclick=e=>{
  if(!e.target.dataset.range)return;
  const n=Number(e.target.dataset.range);
  if(n) presetRange(n);
  else {$('from').value=report.from;$('to').value=report.to;$('dates').showModal()}
};
$('refresh').onclick=()=>load(report.from,report.to,range);
$('pick').onsubmit=e=>{e.preventDefault();$('dates').close();load($('from').value,$('to').value,0)};
$('configure').onclick=()=>{$('limits').value=thresholds.join(', ');$('bandError').textContent='';$('bands').showModal()};
$('changeBands').onsubmit=e=>{
  e.preventDefault();
  const values=$('limits').value.split(/[,，]/).map(Number);
  if(values.some((v,i)=>!Number.isInteger(v)||v<=0||v>100||i>0&&v<=values[i-1])){
    $('bandError').textContent='请输入从小到大排列的 1 至 100 的整数。';return;
  }
  thresholds=values;fillBands();$('bands').close();filter();
};
for(const b of document.querySelectorAll('[data-close]')) b.onclick=()=>b.closest('dialog').close();
for(const id of ['search','kind','band','candidate']) $(id).oninput=filter;
$('showInternal').onclick=()=>{$('kind').value='all';filter()};
$('prev').onclick=()=>paginate(pageIndex-1);$('next').onclick=()=>paginate(pageIndex+1);
$('older').onclick=()=>loadRequests(requestPage-1);$('newer').onclick=()=>loadRequests(requestPage+1);
$('detail').onclose=()=>requestController?.abort();
$('requestFilter').onsubmit=e=>{e.preventDefault();session=$('session').value.trim();loadRequests(0)};
$('resetSession').onclick=()=>{$('session').value=session='';loadRequests(0)};
$('export').onclick=async()=>{
  const button=$('export'), label=button.querySelector('span');
  button.disabled=true;label.textContent='导出中…';$('error').textContent='';
  try {await exportDashboard(report,visible,daily)}
  catch(error){$('error').textContent='导出失败，请重试。'+error.message}
  finally{button.disabled=!visible.length;label.textContent='导出 Excel'}
};
window.addEventListener('resize',()=>{
  if(report) plot('chart',daily);
  if($('detail').open)plot('detailChart',trend([selected]));
});
fillBands();
token=sessionStorage.getItem('gatewayBillingAdminToken') || '';
if(token) presetRange(7);
`;
