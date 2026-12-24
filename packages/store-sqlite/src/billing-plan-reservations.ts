import type { DatabaseSync } from "node:sqlite";
import { GatewayError, type PlanReservationInput, type PlanReservationRecord } from "@codex-gateway/core";
import * as credentials from "./access-credentials.js";
import { activatePendingTrials } from "./billing-events.js";
import { insertTransitionAudit } from "./entitlement-audit.js";
import { currentExists, scheduledExists } from "./entitlement-queries.js";
import { cardPeriodEnd } from "./entitlement-rules.js";
import { activeForSubjectInTransaction } from "./entitlement-transitions.js";
import { grantInTransaction } from "./entitlements.js";
import { sharesFreeAllowance, weekCardPlan } from "./free-allowance.js";
import * as plans from "./plans.js";
import { runInTransaction } from "./sql.js";

export function get(db: DatabaseSync, id: string): PlanReservationRecord | null {
  const row = db.prepare(`SELECT r.reservation_id, r.phone_tail, r.plan_id, r.duration, r.status,
    r.registered_at, r.processed_at, r.subject_id, r.entitlement_id, e.period_start, e.period_end
    FROM billing_plan_reservations r LEFT JOIN entitlements e ON e.id=r.entitlement_id
    WHERE r.reservation_id=?`).get(id);
  return row as unknown as PlanReservationRecord | undefined ?? null;
}

export function register(db: DatabaseSync, input: PlanReservationInput, now: Date) {
  return runInTransaction(db, "BEGIN IMMEDIATE", () => {
    const {reservationId, phoneHash, phoneTail, planId, duration} = input;
    const prior = db.prepare("SELECT phone_hash, plan_id, duration FROM billing_plan_reservations WHERE reservation_id=?").get(reservationId);
    if (prior) {
      if (prior.phone_hash !== phoneHash || prior.plan_id !== planId || prior.duration !== duration) {
        throw new GatewayError({code: "idempotency_conflict", httpStatus: 409, message: "Reservation parameters differ."});
      }
      return {...get(db, reservationId)!, idempotent_replay: true};
    }
    const supported = (planId === weekCardPlan && duration === "1w") ||
      (planId === "plan_offline_2_live_month_200m_v1" && duration === "1m") ||
      planId === "plan_internal_high_quota_image_v1" || planId === "plan_internal_high_quota_v1";
    if (!supported) throw new GatewayError({code: "invalid_request", httpStatus: 400, message: "Unsupported plan and duration."});
    const plan = plans.get(db, planId);
    if (!plan) throw new GatewayError({code: "plan_not_found", httpStatus: 404, message: "Plan not found."});
    if (plan.state !== "active" || !plan.scopeAllowlist.includes("code") || !plan.featurePolicy.capabilities.includes("chat")) {
      throw new GatewayError({code: "invalid_request", httpStatus: 400, message: "An active Desktop plan is required."});
    }
    if (db.prepare("SELECT 1 FROM billing_plan_reservations WHERE phone_hash=? AND status='pending'").get(phoneHash)) {
      throw new GatewayError({code: "idempotency_conflict", httpStatus: 409, message: "Phone already has a pending plan."});
    }
    db.prepare(`INSERT INTO billing_plan_reservations(reservation_id,phone_hash,phone_tail,plan_id,duration,registered_at)
      VALUES (?,?,?,?,?,?)`).run(reservationId, phoneHash, phoneTail, planId, duration, now.toISOString());
    return {...get(db, reservationId)!, idempotent_replay: false};
  });
}

/** Called only inside verified signup/link transactions. Shop purchases take precedence. */
export function activatePendingPhoneGrants(db: DatabaseSync, phoneHash: string, subjectId: string,
  context: "signup" | "existing", now: Date): number {
  const trials = activatePendingTrials(db, phoneHash, subjectId, context, now);
  const row = db.prepare(`SELECT reservation_id, plan_id, duration FROM billing_plan_reservations
    WHERE phone_hash=? AND status='pending'`).get(phoneHash) as Pick<PlanReservationRecord,"reservation_id"|"plan_id"|"duration"> | undefined;
  if (!row) return trials;
  activeForSubjectInTransaction(db, subjectId, now);
  const plan = plans.get(db, row.plan_id);
  const end = cardPeriodEnd(now, row.duration);
  const active = credentials.list(db, {subjectId, includeRevoked: false}).filter(c => c.expiresAt > now);
  const covered = db.prepare(`SELECT 1 FROM unified_client_keys k JOIN access_credentials c ON c.id=k.codex_credential_id
    WHERE k.subject_id=? AND c.subject_id=k.subject_id AND k.is_current=1 AND k.revoked_at IS NULL
    AND c.revoked_at IS NULL AND k.expires_at>=? AND c.expires_at>=?`).get(subjectId, end.toISOString(), end.toISOString());
  let granted = null;
  if (covered && plan?.state === "active" && !currentExists(db, subjectId, sharesFreeAllowance(plan.id)) &&
      !scheduledExists(db, subjectId) && active.every(c => plan.scopeAllowlist.includes(c.scope))) {
    granted = grantInTransaction(db, {
      subjectId, planId: plan.id, periodKind: "one_off", periodStart: now, periodEnd: end
    }, {getPlan: () => plan, listAccessCredentials: () => active}, now);
    insertTransitionAudit(db, "entitlement-grant", granted, now, {reservation_id: row.reservation_id, context});
  }
  db.prepare(`UPDATE billing_plan_reservations SET status=?, subject_id=?, entitlement_id=?, processed_at=?
    WHERE reservation_id=?`).run(granted ? "applied" : "conflict", subjectId, granted?.id ?? null, now.toISOString(), row.reservation_id);
  return trials + (granted ? 1 : 0);
}
