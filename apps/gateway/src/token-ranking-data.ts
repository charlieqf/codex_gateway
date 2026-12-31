import { DatabaseSync } from "node:sqlite";

export interface Period {
  from: string;
  to: string;
}
interface Member {
  name: string;
  phone: string;
  department: string | null;
}
interface Usage {
  subject_id: string;
  calls: number;
  sessions: number;
  tokens: number;
  missing_session: number;
  unresolved: number;
  fallback_tokens: number;
  fallback_count: number;
  linked_in: number;
  linked_count: number;
  linked_out: number;
}
const day = 86400000;
const beijingOffset = 8 * 3600000;

export function periodsForExport(input: unknown, now = Date.now()): Period[] {
  if (!Array.isArray(input) || !input.length || input.length > 2)
    throw Error("请选择一个或两个统计区间。");
  const today = new Date(now + beijingOffset).toISOString().slice(0, 10);
  const valid = (s: unknown): s is string =>
    typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().startsWith(s);
  const periods = input.map((p) => {
    if (!p || !valid(p.from) || !valid(p.to) || p.to < p.from || p.to >= today)
      throw Error("请输入有效的起止日期，结束日最晚为北京时间昨天。");
    return { from: p.from as string, to: p.to as string };
  });
  if (
    periods.length === 2 &&
    periods[0].from === periods[1].from &&
    periods[0].to === periods[1].to
  )
    throw Error("两个统计区间相同，请保留一个。");
  return periods;
}

export function readRoster(text: string): Member[] {
  const [header, ...lines] = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (!header || header.split("\t").slice(0, 2).join("\t") !== "姓名\t手机号")
    throw Error("名单缺少姓名或手机号表头。");
  const departmentColumn = header.split("\t").indexOf("部门");
  const seen = new Set<string>();
  const roster: Member[] = [];
  for (const [i, line] of lines.entries()) {
    const fields = line.split("\t").map((v) => v.trim());
    const [name, raw] = fields;
    if (!raw) continue;
    const phone = raw.replace(/^\+?86(?=1\d{10}$)/, "");
    if (!name || !/^1\d{10}$/.test(phone) || seen.has(phone))
      throw Error(`名单第 ${i + 2} 行的姓名或手机号无效或重复。`);
    seen.add(phone);
    roster.push({ name, phone, department: fields[departmentColumn] || null });
  }
  if (!roster.length) throw Error("名单中没有手机号。");
  return roster;
}

export function resolveRoster(db: DatabaseSync, roster: Member[]) {
  const lookup = db.prepare(`
    SELECT id FROM subjects WHERE replace(replace(phone_number,' ',''),'+','') IN (?,?)
    UNION SELECT subject_id FROM external_subject_registrations
      WHERE state='linked' AND replace(replace(phone_number,' ',''),'+','') IN (?,?)
    UNION SELECT id FROM subjects WHERE external_user_id = ?
  `);
  const used = new Set<string>();
  const members = roster.map(({ name, phone, department }) => {
    const hits = lookup.all(
      phone,
      "86" + phone,
      phone,
      "86" + phone,
      "phone_" + phone,
    );
    const id = hits.length === 1 ? String(hits[0].id) : null;
    if (hits.length > 1 || (id && used.has(id)))
      throw Error("名单中存在重复或有歧义的账号，请核对手机号。");
    if (id) used.add(id);
    return { name, id, department, phone };
  });
  return { members, used };
}

export function collectRankings(
  dbPath: string,
  roster: Member[],
  periods: Period[],
) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const { members, used } = resolveRoster(db, roster);
    const ids = JSON.stringify([...used]);
    const first = db
      .prepare("SELECT MIN(started_at) AS t FROM request_events")
      .get()?.t;
    const query = db.prepare(`
      WITH calls AS (
        SELECT r.subject_id,r.client_session_id,r.reservation_id,r.total_tokens,r.estimated_tokens,
               t.id,t.created_at,t.finalized_at,t.final_usage_source,t.final_total_tokens,t.subject_id AS owner
        FROM request_events r
        LEFT JOIN token_reservations t ON t.id=COALESCE(r.reservation_id,
          (SELECT f.id FROM token_reservations f WHERE f.request_id=r.request_id))
        WHERE r.subject_id IN (SELECT value FROM json_each($ids))
          AND r.started_at >= $start AND r.started_at < $end AND r.public_model_id IS NOT NULL
      )
      SELECT subject_id,COUNT(*) AS calls,COUNT(DISTINCT NULLIF(client_session_id,'')) AS sessions,
        SUM(CASE WHEN finalized_at IS NOT NULL THEN final_total_tokens ELSE COALESCE(total_tokens,estimated_tokens,0) END) AS tokens,
        SUM(CASE WHEN NULLIF(client_session_id,'') IS NULL THEN 1 ELSE 0 END) AS missing_session,
        SUM(CASE WHEN (id IS NOT NULL OR reservation_id IS NOT NULL) AND
          (finalized_at IS NULL OR owner != subject_id OR COALESCE(final_usage_source,'') NOT IN ('provider','soft_write','estimate','reserve')) THEN 1 ELSE 0 END) AS unresolved,
        SUM(CASE WHEN id IS NULL THEN COALESCE(total_tokens,estimated_tokens,0) ELSE 0 END) AS fallback_tokens,
        SUM(CASE WHEN id IS NULL AND COALESCE(total_tokens,estimated_tokens,0)>0 THEN 1 ELSE 0 END) AS fallback_count,
        SUM(CASE WHEN created_at >= $start AND created_at < $end THEN final_total_tokens ELSE 0 END) AS linked_in,
        SUM(CASE WHEN created_at >= $start AND created_at < $end THEN 1 ELSE 0 END) AS linked_count,
        SUM(CASE WHEN created_at < $start OR created_at >= $end THEN final_total_tokens ELSE 0 END) AS linked_out
      FROM calls GROUP BY subject_id
    `);
    const ledger =
      db.prepare(`SELECT COUNT(*) AS n,COALESCE(SUM(final_total_tokens),0) AS tokens FROM token_reservations
      WHERE subject_id IN (SELECT value FROM json_each($ids)) AND created_at >= $start AND created_at < $end AND finalized_at IS NOT NULL`);
    return periods.map((period) => {
      const $start = new Date(
        Date.parse(period.from) - beijingOffset,
      ).toISOString();
      const $end = new Date(
        Date.parse(period.to) + day - beijingOffset,
      ).toISOString();
      if (!first || String(first).slice(0, 10) > $start.slice(0, 10))
        throw Error("所选日期早于可用请求记录。");
      const params = { $start, $end, $ids: ids };
      const records = query.all(params) as unknown as Usage[];
      const byId = new Map(records.map((r) => [r.subject_id, r]));
      const sum = (k: Exclude<keyof Usage, "subject_id">) =>
        records.reduce((n, r) => n + r[k], 0);
      if (sum("unresolved"))
        throw Error("区间内有尚未结算或无法核对的请求，请稍后重试或核查账本。");
      const settled = ledger.get(params)!;
      const unmatchedCount = Number(settled.n) - sum("linked_count");
      const unmatchedTokens = Number(settled.tokens) - sum("linked_in");
      if (
        unmatchedCount < 0 ||
        unmatchedTokens < 0 ||
        sum("tokens") !==
          Number(settled.tokens) -
            unmatchedTokens +
            sum("linked_out") +
            sum("fallback_tokens")
      )
        throw Error("请求用量与结算账本核对失败。");
      const rows = members
        .map(({ name, id, department }) => {
          const record = id ? byId.get(id) : undefined;
          return {
            name,
            department,
            matched: id !== null,
            tokens: record?.tokens ?? 0,
            sessions: record?.sessions ?? 0,
            calls: record?.calls ?? 0,
          };
        })
        .sort(
          (a, b) =>
            Number(b.matched) - Number(a.matched) || b.tokens - a.tokens,
        );
      return {
        period,
        rows,
        active: rows.filter((r) => r.calls).length,
        tokens: sum("tokens"),
        sessions: sum("sessions"),
        calls: sum("calls"),
        missingSession: sum("missing_session"),
        ledgerTokens: Number(settled.tokens),
        unmatchedCount,
        unmatchedTokens,
        fallbackCount: sum("fallback_count"),
        fallbackTokens: sum("fallback_tokens"),
        outsideTokens: sum("linked_out"),
      };
    });
  } finally {
    db.close();
  }
}
export type RankingReport = ReturnType<typeof collectRankings>[number];
