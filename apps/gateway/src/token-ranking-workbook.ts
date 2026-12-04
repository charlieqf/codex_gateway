import ExcelJS from "exceljs";
import type { RankingReport } from "./token-ranking-data.js";

export function rankingSheetName(r: RankingReport) {
  const label = (s: string) => s.slice(5).replace("-", "");
  return `Token排行_${label(r.period.from)}-${label(r.period.to)}`;
}

export function rankingTable(r: RankingReport) {
  const keys = ["tokens", "sessions", "calls"] as const;
  const ranks = keys.map((k) => {
    const values = r.rows
      .filter((a) => a.matched && a[k] > 0)
      .map((a) => a[k])
      .sort((a, b) => b - a);
    const positions = new Map<number, number>();
    values.forEach((value, i) => {
      if (!positions.has(value)) positions.set(value, i + 1);
    });
    return positions;
  });
  return r.rows.map((a) =>
    a.matched
      ? [
          ranks[0].get(a.tokens) ?? "—",
          a.name,
          a.tokens,
          a.sessions,
          ranks[1].get(a.sessions) ?? "—",
          a.calls,
          ranks[2].get(a.calls) ?? "—",
          a.department,
        ]
      : ["未匹配", a.name, null, null, null, null, null, a.department],
  );
}

export function rankingNotes(r: RankingReport) {
  const unmatched = r.rows.filter((a) => !a.matched).length;
  const fmt = (n: number) => n.toLocaleString("en-US");
  return {
    I2: "统计口径与核对",
    I3: "数据来源：R760 Gateway。按北京时间统计。",
    I5: "Token 用量包含实际计量及请求关联的估算量。",
    I6: "会话按用户和会话 ID 去重。模型调用次数包含失败请求。",
    I7: "同值并列，零值不排名。未匹配账号的用量留空。",
    I9: `名单 ${r.rows.length} 人，匹配 ${r.rows.length - unmatched} 人，期间活跃 ${r.active} 人。`,
    I10: `${fmt(r.missingSession)} 条请求缺少会话 ID，未计入会话数。`,
    I12: "用量与结算账本核对",
    I13: `计入 ${fmt(r.fallbackCount)} 条无关联结算的请求，共 ${fmt(r.fallbackTokens)} Token。`,
    I14: `${fmt(r.unmatchedCount)} 笔结算未匹配到本期请求，${fmt(r.unmatchedTokens)} Token 未计入榜单。`,
    I15: "已结算账本 Token 合计",
    J15: r.ledgerTokens,
    ...(r.outsideTokens
      ? { I16: `本期请求关联区间外结算 ${fmt(r.outsideTokens)} Token。` }
      : {}),
  };
}

export async function rankingWorkbook(reports: RankingReport[]) {
  const book = new ExcelJS.Workbook();
  for (const r of reports) {
    let name = rankingSheetName(r);
    if (book.getWorksheet(name)) name = `排行_${r.period.from}_${r.period.to}`;
    const s = book.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 6, showGridLines: false }],
    });
    [13, 18, 23, 14, 14, 19, 14, 22, 40, 23].forEach((width, i) => {
      s.getColumn(i + 1).width = width;
    });
    s.mergeCells("A2:H2");
    s.getCell("A2").value = "万怡内部同事 Token 使用排行榜";
    s.getCell("A2").font = {
      size: 18,
      bold: true,
      color: { argb: "FF23475F" },
    };
    s.getRow(2).height = 31;
    s.mergeCells("A3:H3");
    s.getCell("A3").value =
      `北京时间 ${r.period.from} 至 ${r.period.to}（含首尾两日）`;
    s.getRow(6).values = [
      "Token排名",
      "用户",
      "Token用量",
      "会话数",
      "会话排名",
      "模型调用次数",
      "调用排名",
      "部门",
    ];
    const fill = (color: string): ExcelJS.Fill => ({
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: color },
    });
    const header = s.getRow(6);
    header.eachCell((c) => {
      c.fill = fill("FF274C66");
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    });
    header.height = 24;
    rankingTable(r).forEach((values, i) => {
      const row = s.getRow(i + 7);
      row.values = values;
      row.height = 20;
      if (i % 2)
        for (let j = 1; j <= values.length; j++) row.getCell(j).fill = fill("FFF0F4F7");
    });
    const last = r.rows.length + 6;
    s.getCell(`B${last + 1}`).value = "合计";
    for (const [col, result] of [
      ["C", r.tokens],
      ["D", r.sessions],
      ["F", r.calls],
    ] as const) {
      s.getColumn(col).numFmt = "#,##0";
      s.getCell(col + (last + 1)).value = {
        formula: `SUM(${col}7:${col}${last})`,
        result,
      };
    }
    s.getRow(last + 1).font = { bold: true, color: { argb: "FF23475F" } };
    for (const [addr, value] of Object.entries(rankingNotes(r)))
      s.getCell(addr).value = value;
    s.getCell("I2").font = { bold: true, size: 13 };
    s.getCell("J15").numFmt = "#,##0";
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
