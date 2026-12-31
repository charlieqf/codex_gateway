import { DatabaseSync } from "node:sqlite";
import { readRoster, resolveRoster } from "./token-ranking-data.js";

const day = 86_400_000;
const offset = 8 * 3_600_000;
export const beijingDate = (ms: number) => new Date(ms + offset).toISOString().slice(0, 10);
const validDay = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;

export function dashboardQuery(input: unknown, now: Date) {
  if (!input || typeof input !== "object") throw Error("请选择统计日期。");
  const { from, to, subject, session = "", page = 0 } = input as Record<string, unknown>;
  if (!validDay(from) || !validDay(to) || from > to || to > beijingDate(+now) ||
      Date.parse(to) - Date.parse(from) >= 90 * day)
    throw Error("请选择不晚于今天、最多 90 天的日期范围。");
  if (subject !== undefined && (typeof subject !== "string" || !subject || subject.length > 256) ||
      typeof session !== "string" || session.length > 256 ||
      typeof page !== "number" || !Number.isInteger(page) || page < 0 || page > 1_000_000)
    throw Error("请求明细筛选条件无效。");
  return {
    from, to, subject, session, page, now: now.toISOString(),
    start: new Date(Date.parse(from) - offset).toISOString(),
    end: new Date(Date.parse(to) - offset + day).toISOString()
  };
}
export type DashboardQuery = ReturnType<typeof dashboardQuery>;

// Attribute the whole settled request once, even when it spent multiple balances.
// A pending reservation must not temporarily appear as an estimated charge.
const calls = `
  SELECT r.subject_id, r.started_at, r.request_id, r.status, r.public_model_id,
    COALESCE(NULLIF(r.client_session_id,''),r.session_id) AS session_id, r.client_message_id,
    CASE WHEN t.finalized_at IS NOT NULL THEN t.final_total_tokens
         WHEN t.id IS NOT NULL OR r.reservation_id IS NOT NULL THEN NULL
         ELSE COALESCE(r.total_tokens, r.prompt_tokens + COALESCE(r.completion_tokens,0),
                       r.completion_tokens, r.estimated_tokens, 0) END AS tokens,
    CASE WHEN t.id IS NOT NULL THEN t.final_usage_source IN ('estimate','reserve')
         ELSE r.total_tokens IS NULL AND r.prompt_tokens IS NULL AND r.completion_tokens IS NULL
              AND r.estimated_tokens > 0 END AS estimated
  FROM request_events r LEFT JOIN token_reservations t ON t.subject_id=r.subject_id
    AND t.id=COALESCE(r.reservation_id,(SELECT f.id FROM token_reservations f WHERE f.request_id=r.request_id))
  WHERE r.started_at >= $start AND r.started_at < $end AND r.public_model_id IS NOT NULL
    AND r.subject_id IS NOT NULL`;

interface Daily {
  subject_id: string;
  date: string;
  tokens: number;
  estimated: number;
  calls: number;
  successes: number;
  pending: number;
}

interface Account {
  id: string;
  externalId: string | null;
  name: string | null;
  displayName: string | null;
  phone: string | null;
  lastActive: string | null;
  allowance: number | null;
  used: number | null;
  member: number | null;
  firstPaid: string | null;
  missingPayment: number;
}

function overview(db: DatabaseSync, roster: string, q: DashboardQuery) {
  const { members } = resolveRoster(db, readRoster(roster));
  const internal = new Map(members.map(member => [member.id, member]));
  const days = db.prepare(`
    WITH calls AS (${calls})
    SELECT subject_id, date(started_at,'+8 hours') AS date, COALESCE(SUM(tokens),0) AS tokens,
           SUM(CASE WHEN estimated THEN tokens ELSE 0 END) AS estimated,
           COUNT(*) AS calls, SUM(status='ok') AS successes, SUM(tokens IS NULL) AS pending
    FROM calls GROUP BY subject_id, date ORDER BY date`)
    .all({ $start: q.start, $end: q.end }) as unknown as Daily[];
  const byUser = new Map<string, Daily[]>();
  for (const row of days) {
    const list = byUser.get(row.subject_id) ?? [];
    list.push(row);
    byUser.set(row.subject_id, list);
  }

  // Billing can link its own user ID to an existing phone or manually issued account.
  // Use the indexed last successful request independently of the chart range.
  // Payment dates must come from the billing side, never the grant timestamp.
  const accounts = db.prepare(`
    WITH signup AS (
      SELECT subject_id, MIN(period_start) AS signedUp FROM entitlements
      WHERE plan_id='plan_free_once_1m_v1' GROUP BY subject_id
    ), purchases AS (
      SELECT b.subject_id, b.entitlement_id, b.event_type,
             strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(b.metadata_json,'$.paid_at')) AS paidAt
      FROM billing_events b WHERE b.status='applied' AND b.apply_mode='apply'
        AND b.provider='medevidence_billing' AND b.event_type IN ('purchase','renew')
        AND b.plan_id IN ('plan_paid_monthly_v1','plan_paid_yearly_v1')
        AND (b.amount_minor IS NULL OR b.amount_minor>0)
        AND COALESCE(json_extract(b.metadata_json,'$.fully_refunded'),0)=0
    ), payments AS (
      SELECT p.subject_id,
        MAX(CASE WHEN m.state='active' AND m.period_start<=$now AND (m.period_end IS NULL OR m.period_end>$now)
                 THEN 1 ELSE 0 END) AS member,
        MIN(CASE WHEN p.event_type='purchase' AND p.paidAt>=s.signedUp THEN p.paidAt END) AS firstPaid,
        MAX(p.event_type='purchase' AND p.paidAt IS NULL) AS missingPayment
      FROM purchases p LEFT JOIN signup s ON s.subject_id=p.subject_id
        LEFT JOIN entitlements m ON m.id=p.entitlement_id AND m.subject_id=p.subject_id
      GROUP BY p.subject_id
    )
    SELECT u.id, NULLIF(trim(u.name),'') AS name, NULLIF(trim(u.display_name),'') AS displayName,
      COALESCE(NULLIF(trim(u.phone_number),''), NULLIF(trim(l.phone_number),'')) AS phone,
      COALESCE(l.external_user_id, CASE WHEN u.external_provider='medevidence_billing'
                      THEN u.external_user_id END) AS externalId,
      (SELECT started_at FROM request_events r WHERE r.subject_id=u.id AND r.status='ok'
        AND r.public_model_id IS NOT NULL ORDER BY r.started_at DESC LIMIT 1) AS lastActive,
      json_extract(e.policy_snapshot_json,'$.tokensTotal') AS allowance,
      CASE WHEN e.id IS NOT NULL THEN COALESCE(w.total_tokens,0) END AS used,
      p.member, p.firstPaid, p.missingPayment
    FROM subjects u
    LEFT JOIN external_subject_registrations l ON l.subject_id=u.id
      AND l.provider='medevidence_billing' AND l.state='linked'
    LEFT JOIN entitlements e ON e.id=(
      SELECT id FROM entitlements WHERE subject_id=u.id AND plan_id='plan_free_once_1m_v1'
        AND state='active' AND period_start<=$now AND period_end IS NULL ORDER BY created_at DESC LIMIT 1)
    LEFT JOIN entitlement_token_windows w ON w.entitlement_id=e.id AND w.window_kind='period'
      AND w.window_start=e.period_start
    LEFT JOIN payments p ON p.subject_id=u.id
    WHERE u.state='active' OR u.id IN (SELECT value FROM json_each($ids))
      OR (p.firstPaid >= $start AND p.firstPaid < $end)`)
    .all({ $now: q.now, $ids: JSON.stringify([...byUser.keys()]), $start: q.start, $end: q.end }) as unknown as Account[];

  const users = accounts.map(a => {
    const daily = byUser.get(a.id) ?? [];
    const member = internal.get(a.id);
    const sum = (field: "tokens" | "estimated" | "calls" | "successes" | "pending") =>
      daily.reduce((total, d) => total + d[field], 0);
    const firstPaid = a.missingPayment ? null : a.firstPaid;
    return {
      id: a.id, userId: a.externalId && !/^(?:phone_)?(?:\+?86)?1\d{10}$/.test(a.externalId)
        ? a.externalId : a.id, lastActive: a.lastActive,
      name: a.name ?? member?.name ?? null, displayName: a.displayName,
      phone: (a.phone ?? member?.phone)?.replace(/[\s-]/g, "").replace(/^\+?86(?=1\d{10}$)/, "") || null,
      kind: member ? "internal" : a.member ? "paid" : "free",
      allowance: a.allowance, used: a.used,
      ratio: a.allowance && a.used !== null ? a.used / a.allowance : null,
      remaining: a.allowance && a.used !== null ? Math.max(0, a.allowance - a.used) : null,
      firstPaid, pendingPayment: Boolean(a.missingPayment), hasPurchased: a.member !== null,
      converted: Boolean(firstPaid && firstPaid >= q.start && firstPaid < q.end),
      tokens: sum("tokens"), estimated: sum("estimated"), calls: sum("calls"),
      successes: sum("successes"), pending: sum("pending"),
      daily: daily.map(({date, tokens, successes, calls}) => ({date, tokens, successes, calls}))
    };
  }).sort((a,b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  return { from: q.from, to: q.to, at: q.now, users };
}

function requests(db: DatabaseSync, q: DashboardQuery) {
  const size = 30;
  const rows = db.prepare(`
    ${calls} AND r.subject_id=$subject ${q.session ? "AND COALESCE(NULLIF(r.client_session_id,''),r.session_id)=$session" : ""}
    ORDER BY r.started_at DESC, r.request_id DESC LIMIT ${size + 1} OFFSET $skip`)
    .all({ $start: q.start, $end: q.end, $subject: q.subject!, $skip: q.page * size,
      ...(q.session ? { $session: q.session } : {}) });
  return { rows: rows.slice(0, size), more: rows.length > size };
}

export function readDashboard(path: string, roster: string, query: DashboardQuery) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return query.subject ? requests(db, query) : overview(db, roster, query);
  } finally {
    db.close();
  }
}
