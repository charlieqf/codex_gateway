// Build from the displayed snapshot so new requests cannot shift totals during export.
export const dashboardExport = String.raw`
async function exportDashboard(snapshot, users, dates) {
  const rows=users.map(u=>[
    u.name,u.phone,u.userId,names[u.kind],u.tokens,Math.round(u.tokens/dates.length),u.estimated,
    u.successes,u.calls,u.allowance,u.used,u.remaining,u.ratio,bandName(bandOf(u)),
    excelTime(u.lastActive),u.pendingPayment?'待同步':u.firstPaid?'是':'否',
    u.pendingPayment?'待同步':excelTime(u.firstPaid),u.id,u.pending,u.displayName
  ]);
  const selections=[$('kind').selectedOptions[0].text,$('band').selectedOptions[0].text,
    $('candidate').checked?'推套餐候选':'', $('search').value.trim()].filter(Boolean).join(' · ');
  function excelTime(iso) {return iso ? new Date(Date.parse(iso)+8*3600000) : null}
  if(!window.ExcelJS) {
    await new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='/gateway/admin/billing/v1/token-dashboard/exceljs.min.js';
      script.onload=resolve;
      script.onerror=()=>reject(Error('无法加载 Excel 导出组件。'));
      document.head.append(script);
    });
  }
  const book=new ExcelJS.Workbook();
  book.creator='MedEvidence';
  function sheet(name,headers,widths,freeze) {
    const sh=book.addWorksheet(name,{views:[{state:'frozen',xSplit:freeze,ySplit:4,showGridLines:false}]});
    widths.forEach((width,i)=>sh.getColumn(i+1).width=width);
    for(const [i,text] of [
      [1,'MedEvidence    /    Token 消耗看板    ·    '+name],
      [2,snapshot.from+' 至 '+snapshot.to+'    |    北京时间    |    '+selections],
      [3,'生成快照 '+localTime(snapshot.at)+'    ·    '+num(users.length)+' 位用户    ·    总消耗 '+num(sum(users,'tokens'))+' Token']
    ]) {
      sh.mergeCells(i,1,i,Math.min(7,widths.length));
      const cell=sh.getCell(i,1);
      cell.value=text;cell.font={name:'Microsoft YaHei',size:i===1?15:10,bold:i===1,color:{argb:i===1?'FFFFFFFF':'FF384C62'}};
      cell.fill=fill(i===1?'FF11374A':'FFF1F6F8');cell.alignment={vertical:'middle',indent:1};
      sh.getRow(i).height=i===1?35:23;
    }
    const head=sh.getRow(4);head.values=headers;head.height=26;
    head.eachCell(c=>{
      c.font={name:'Microsoft YaHei',bold:true,size:10,color:{argb:'FFFFFFFF'}};
      c.fill=fill('FF087C71');c.alignment={vertical:'middle',horizontal:'center'};
    });
    return sh;
  }
  function fill(argb){return {type:'pattern',pattern:'solid',fgColor:{argb}}}
  function add(sh,data) {
    const row=sh.addRow(data);row.height=22;
    row.eachCell({includeEmpty:true},(cell,i)=>{
      cell.font={name:'Microsoft YaHei',size:10,color:{argb:'FF1B3248'}};
      if(row.number%2===0)cell.fill=fill('FFF1F7F8');
      cell.alignment={vertical:'middle',indent:1,horizontal:typeof data[i-1]==='number'?'right':'left'};
      if(typeof data[i-1]==='number')cell.numFmt='#,##0';
      if(data[i-1] instanceof Date)cell.numFmt='yyyy-mm-dd hh:mm';
    });
    return row;
  }
  function finish(sh,cols) {
    const last=sh.rowCount;
    sh.autoFilter={from:{row:4,column:1},to:{row:last,column:sh.columnCount}};
    const total=sh.getRow(last+1);total.height=24;total.getCell(1).value='合计';
    for(const [col,value] of cols){
      const cell=total.getCell(col);
      cell.value={formula:'SUBTOTAL(109,'+col+'5:'+col+last+')',result:value};cell.numFmt='#,##0';
    }
    for(let i=1;i<=sh.columnCount;i++) {
      const cell=total.getCell(i);
      cell.font={name:'Microsoft YaHei',size:10,bold:true,color:{argb:'FF145449'}};
      cell.fill=fill('FFDCF2ED');cell.alignment={vertical:'middle',horizontal:i===1?'left':'right',indent:1};
    }
  }
  const list=sheet('用户明细',['姓名','手机号','用户 ID','用户类型','Token 消耗','日均消耗','其中估算','成功调用','模型请求','免费总额','免费已用','免费剩余','消耗比例','免费消耗分档','最近活跃','是否转化','首次付费时间','Gateway 用户 ID','待结算请求','显示名'],
    [20,21,37,14,20,17,16,14,14,17,17,17,14,22,24,15,24,46,16,26],2);
  for(const data of rows) {
    const row=add(list,data);
    row.getCell(2).numFmt='@';
    row.getCell(13).numFmt='0.0%';
  }
  finish(list,[['E',sum(users,'tokens')],['G',sum(users,'estimated')],['H',sum(users,'successes')],['I',sum(users,'calls')],['S',sum(users,'pending')]]);
  const trendSheet=sheet('每日趋势',['日期','Token 消耗','活跃用户','成功调用','模型请求','首次付费用户'],[19,23,18,18,18,21],1);
  for(const d of dates) {
    const row=add(trendSheet,[new Date(d.date+'T00:00:00Z'),d.tokens,d.active,d.successes,d.calls,
      !d.paid && users.some(u=>u.pendingPayment)?'待同步':d.paid]);
    row.getCell(1).numFmt='yyyy-mm-dd';
  }
  finish(trendSheet,[['B',sum(dates,'tokens')],['D',sum(dates,'successes')],['E',sum(dates,'calls')]]);
  const bytes=await book.xlsx.writeBuffer();
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  link.download='MedEvidence_Token_'+snapshot.from+'_'+snapshot.to+'.xlsx';
  document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
`;
