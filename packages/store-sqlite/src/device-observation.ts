import type { DatabaseSync } from "node:sqlite";
import { deviceWindowMs, type PhoneDeviceStatus } from "@codex-gateway/core";
import { freePlanSql, giftPlanPrefix, paidMembershipPlanIds, sharedPlanSql } from "./free-allowance.js";
import { runInTransaction } from "./sql.js";
import { tableExists } from "./sqlite-managed.js";

type Tier = PhoneDeviceStatus["tier"];
export const limits = {
  paid: { maxActive: 2, maxRolling: 3 },
  free: { maxActive: 1, maxRolling: 2 },
  internal: { maxActive: 3, maxRolling: 5 },
  unclassified: null
};

// Mirror activeForSubjectInTransaction without expiring, activating or auditing entitlements.
// A gift can coexist with a membership but does not itself define a device tier.
export function tierLookup(db: DatabaseSync, now: Date) {
  const at = now.toISOString();
  const query = db.prepare(`
    SELECT plan_id, team_seat_id, state, period_start, (${freePlanSql}) AS allowance,
           (${sharedPlanSql}) AS shares_free
    FROM entitlements WHERE subject_id=? AND (state='paused' OR
      (state IN ('active','scheduled') AND (period_end IS NULL OR period_end>?)))
    ORDER BY period_start, created_at
  `);
  return (subject: string) => deviceTier(query.all(subject, at), at);
}

function deviceTier(rows: Record<string, unknown>[], at: string): Tier {
  const current = rows.filter(r => r.state !== "scheduled");
  const active = current.filter(r => r.state === "active" && String(r.period_start) <= at);
  if (current.every(r => r.allowance)) {
    const next = rows.find(r => r.state === "scheduled" && String(r.period_start) <= at
      && (!current.length || r.shares_free));
    if (next) active.push(next);
  }
  const primary = active.findLast(r => !r.allowance);
  if (!primary) return active.some(r => !r.team_seat_id && !String(r.plan_id).startsWith(giftPlanPrefix))
    ? "free" : "unclassified";
  if (primary.team_seat_id !== null) return "unclassified";
  if (paidMembershipPlanIds.includes(String(primary.plan_id))) return "paid";
  if (["plan_internal_high_quota_v1", "plan_internal_high_quota_image_v1"].includes(String(primary.plan_id))) return "internal";
  return "unclassified";
}

type Counts = { active: number; recent: number; rolling: number };

export function observedUsage(db: DatabaseSync, subject: string, now: Date) {
  const tier = tierLookup(db, now)(subject);
  const counts = deviceCounts(db, now, subject).get(subject)!;
  return { tier, usage: { active: counts.active, rolling: counts.rolling, limits: limits[tier] } };
}

function deviceCounts(db: DatabaseSync, now: Date, subject?: string) {
  const t = now.getTime();
  return counts(db, `
    SELECT i.subject_id, g.id IS NOT NULL AS active, i.last_activity_at > ? AS recent
    FROM device_installations i LEFT JOIN device_grants g
      ON g.subject_id=i.subject_id AND g.device_id=i.device_id AND g.revoked_at IS NULL
      AND g.issued_at<=? AND g.expires_at>?
    WHERE i.last_activity_at<=? ${subject ? "AND i.subject_id=?" : ""}
  `, [t - deviceWindowMs, t, t, t, ...(subject ? [subject] : [])]);
}

function sessionEstimates(db: DatabaseSync, now: Date, subject?: string) {
  // Also usable with the deployed G1 schema, where all sessions are unbound.
  const excludeBound = tableExists(db, "device_grant_sessions")
    ? "AND NOT EXISTS (SELECT 1 FROM device_grant_sessions b WHERE b.session_id=s.id)" : "";
  return counts(db, `
    SELECT subject_id, MAX(state='active' AND revoked_at IS NULL AND absolute_expires_at>?) AS active,
           MAX(created_at>?) AS recent
    FROM phone_auth_sessions s WHERE created_at<=? ${subject ? "AND subject_id=?" : ""} ${excludeBound}
    GROUP BY subject_id, device_id
  `, [now.toISOString(), new Date(now.getTime() - deviceWindowMs).toISOString(), now.toISOString(), ...(subject ? [subject] : [])]);
}

function counts(db: DatabaseSync, sql: string, params: (string | number)[]) {
  const rows = db.prepare(`
    SELECT subject_id, SUM(active) AS active, SUM(recent) AS recent, SUM(active OR recent) AS rolling
    FROM (${sql}) GROUP BY subject_id
  `).all(...params);
  return new Map(rows.map(r => [String(r.subject_id), {
    active: Number(r.active), recent: Number(r.recent), rolling: Number(r.rolling)
  }]));
}

function distribution() {
  return { accounts: 0, missing: 0, active: {} as Record<number, number>, recent: {} as Record<number, number>,
    rolling: {} as Record<number, number>, overActive: 0, overRolling: 0, overEither: 0, unclassified: 0 };
}

function include(summary: ReturnType<typeof distribution>, value: Counts | undefined, tier: Tier) {
  if (!value) {
    summary.missing++;
    return null;
  }
  summary.accounts++;
  for (const axis of ["active", "recent", "rolling"] as const) {
    const buckets = summary[axis];
    buckets[value[axis]] = (buckets[value[axis]] ?? 0) + 1;
  }
  const policy = limits[tier];
  if (!policy) {
    summary.unclassified++;
    return { ...value, overActive: null, overRolling: null };
  }
  const overActive = value.active > policy.maxActive;
  const overRolling = value.rolling > policy.maxRolling;
  if (overActive) summary.overActive++;
  if (overRolling) summary.overRolling++;
  if (overActive || overRolling) summary.overEither++;
  return { ...value, overActive, overRolling };
}

export function deviceObservationReport(db: DatabaseSync, now = new Date(), subjectId?: string) {
  return runInTransaction(db, "BEGIN", () => {
    const estimates = sessionEstimates(db, now, subjectId);
    const grants = deviceCounts(db, now, subjectId);
    const lookup = tierLookup(db, now);
    const sessions = distribution();
    const registrations = distribution();
    const rows = db.prepare(`SELECT subject_id FROM phone_auth_identities
      ${subjectId ? "WHERE subject_id=?" : ""}`).all(...(subjectId ? [subjectId] : []));
    const summarize = (row: Record<string, unknown>) => {
      const subject = String(row.subject_id);
      const tier = lookup(subject);
      return { tier, limits: limits[tier], sessionEstimate: include(sessions, estimates.get(subject), tier),
        registration: include(registrations, grants.get(subject), tier) };
    };
    const account = subjectId && rows[0] ? summarize(rows[0]) : null;
    if (!subjectId) rows.forEach(summarize);
    return { asOf: now.toISOString(), windowDays: 30, phoneAccounts: rows.length,
      sessions, registrations, ...(subjectId ? { account } : {}) };
  });
}
