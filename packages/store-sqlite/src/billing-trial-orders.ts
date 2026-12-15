import type { DatabaseSync } from "node:sqlite";
import { GatewayError, type BillingTrialOrder, type TrialOrderList, type TrialOrderQuery, type TrialOrderRecord, type TrialSignupUserPage } from "@codex-gateway/core";
import { runInTransaction } from "./sql.js";

const selectOrders = `SELECT o.rowid AS seq, o.order_id, o.phone_tail, o.duration, o.daily_tokens, o.total_tokens, o.status,
  o.subject_id, o.activation_context, o.registered_at, o.processed_at, e.entitlement_id, e.period_start, e.period_end
  FROM billing_trial_orders o LEFT JOIN billing_events e
  ON e.idempotency_key='shop_trial:order:' || o.order_id AND e.status='applied'`;
type Row = TrialOrderRecord & {seq: number};

export function register(db: DatabaseSync, order: BillingTrialOrder, phoneHash: string, phoneTail: string, now: Date) {
  return runInTransaction(db, "BEGIN IMMEDIATE", () => {
    const inserted = db.prepare(`INSERT INTO billing_trial_orders(order_id, payload_hash, phone_hash, phone_tail, duration, daily_tokens, total_tokens, registered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id) DO NOTHING`)
      .run(order.orderId, order.payloadHash, phoneHash, phoneTail, order.duration, order.dailyTokens, order.totalTokens, now.toISOString());
    if (!inserted.changes) {
      const prior = db.prepare("SELECT payload_hash, phone_hash FROM billing_trial_orders WHERE order_id=?").get(order.orderId)!;
      if (prior.payload_hash !== order.payloadHash) {
        throw new GatewayError({code: "idempotency_conflict", httpStatus: 409, message: "Trial order parameters differ from the original request."});
      }
      if (prior.phone_hash === null) {
        // v48 kept only a fingerprint. A matching replay supplies the original recipient and terms.
        db.prepare(`UPDATE billing_trial_orders SET phone_hash=?, phone_tail=?, duration=?, daily_tokens=?,
          registered_at=coalesce(registered_at, ?) WHERE order_id=?`).run(phoneHash, phoneTail, order.duration,
          order.dailyTokens, now.toISOString(), order.orderId);
      }
    }
    const {seq, ...record} = db.prepare(`${selectOrders} WHERE o.order_id=?`).get(order.orderId) as unknown as Row;
    return {...record, idempotent_replay: !inserted.changes};
  });
}

export function query(db: DatabaseSync, input: TrialOrderQuery): TrialOrderList {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  for (const [column, value] of [["phone_hash", input.phoneHash], ["order_id", input.orderId],
    ["subject_id", input.subjectId], ["status", input.status]] as const) {
    if (value !== undefined) { clauses.push(`o.${column}=?`); args.push(value); }
  }
  const where = () => clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  return runInTransaction(db, "BEGIN", () => {
    const summary = db.prepare(`SELECT count(*) AS orders, count(DISTINCT phone_hash) AS phones,
      count(*) FILTER (WHERE status='pending') AS pending, count(*) FILTER (WHERE status='applied') AS applied,
      count(*) FILTER (WHERE status='conflict') AS conflict,
      count(DISTINCT subject_id) FILTER (WHERE activation_context='signup' AND status='applied') AS signup_users
      FROM billing_trial_orders o${where()}`).get(...args) as TrialOrderList["summary"];
    if (input.cursor !== undefined) { clauses.push("o.rowid < ?"); args.push(input.cursor); }
    const rows = db.prepare(`${selectOrders}${where()} ORDER BY o.rowid DESC LIMIT ?`)
      .all(...args, input.limit + 1) as unknown as Row[];
    const page = rows.slice(0, input.limit);
    return {orders: page.map(({seq, ...record}) => record),
      next_cursor: rows.length > input.limit ? page[page.length - 1]!.seq : null, summary};
  });
}

export function signupUsers(db: DatabaseSync, input: TrialOrderQuery): TrialSignupUserPage {
  const filters = ["status='applied'", "activation_context='signup'"];
  const args: Array<string | number> = [];
  if (input.phoneHash) { filters.push("phone_hash=?"); args.push(input.phoneHash); }
  if (input.subjectId) { filters.push("subject_id=?"); args.push(input.subjectId); }
  const cursor = input.cursor === undefined ? "" : "WHERE seq < ?";
  if (input.cursor !== undefined) args.push(input.cursor);
  const rows = db.prepare(`WITH first_grants AS (
    SELECT min(rowid) AS seq FROM billing_trial_orders WHERE ${filters.join(" AND ")} GROUP BY subject_id
  ), page AS (SELECT seq FROM first_grants ${cursor} ORDER BY seq DESC LIMIT ?)
  SELECT page.seq, g.subject_id, s.state AS subject_state, g.phone_tail, g.processed_at AS signup_at,
    count(*) AS linked_orders, count(*) FILTER (WHERE o.status='applied') AS applied_orders
  FROM page JOIN billing_trial_orders g ON g.rowid=page.seq
  JOIN subjects s ON s.id=g.subject_id
  JOIN billing_trial_orders o ON o.subject_id=g.subject_id
  GROUP BY page.seq ORDER BY page.seq DESC`).all(...args, input.limit + 1) as unknown as
    Array<TrialSignupUserPage["users"][number] & {seq: number}>;
  const page = rows.slice(0, input.limit);
  return {users: page.map(({seq, ...user}) => user), next_cursor: rows.length > input.limit ? page[page.length - 1]!.seq : null};
}
