import type { DatabaseSync } from "node:sqlite";
import {
  GatewayError, mergeEntitlementTokenPolicy, offlineTrialDailyTokens, offlineTrialPlanId,
  type OfflineTrialResult, type TokenLimitPolicy
} from "@codex-gateway/core";
import * as credentials from "./access-credentials.js";
import { insertTransitionAudit } from "./entitlement-audit.js";
import { cardPeriodEnd } from "./entitlement-rules.js";
import { activeForSubjectInTransaction } from "./entitlement-transitions.js";
import { grantInTransaction } from "./entitlements.js";
import { currentExists, scheduledExists } from "./entitlement-queries.js";
import { getIdentityByPhoneHash } from "./phone-auth.js";
import * as plans from "./plans.js";
import { runInTransaction } from "./sql.js";
import * as keys from "./unified-client-keys.js";

function trialQuota(policy: TokenLimitPolicy) {
  return policy.tokensPerDay === offlineTrialDailyTokens && policy.tokensPerMonth === null && policy.tokensTotal === null;
}

// Existing accounts keep their phone login, keys and free allowance. New accounts
// must go through durable issuance, which rechecks phone ownership before creating.
export function grantOfflineTrialByPhone(
  db: DatabaseSync, phone: string, phoneHash: string, now: Date
): OfflineTrialResult {
  return runInTransaction(db, "BEGIN IMMEDIATE", () => {
    const plan = plans.get(db, offlineTrialPlanId);
    if (plan?.state !== "active" || !plan.scopeAllowlist.includes("code") ||
        !plan.featurePolicy.capabilities.includes("chat") || !trialQuota(plan.policy)) {
      throw new GatewayError({code: "plan_not_found", httpStatus: 409, message: "Trial 0 is not available with the expected quota."});
    }
    const end = cardPeriodEnd(now, "1m");
    if (db.prepare("SELECT 1 FROM billing_plan_reservations WHERE phone_hash=? AND status='pending'").get(phoneHash) ||
        db.prepare("SELECT 1 FROM billing_trial_orders WHERE phone_hash=? AND status='pending'").get(phoneHash)) {
      throw new GatewayError({code: "entitlement_already_active", httpStatus: 409, message: "A phone grant is already pending."});
    }
    const owners = db.prepare("SELECT id,state FROM subjects WHERE phone_number IN (?,?)").all(phone, phone.slice(3));
    const login = getIdentityByPhoneHash(db, phoneHash);
    if (!owners.length && !login) return {status: "new_account", end};
    if (owners.length !== 1 || login?.state !== "active" ||
        owners[0]!.id !== login.subjectId || owners[0]!.state !== "active") {
      throw new GatewayError({code: "identity_conflict", httpStatus: 409, message: "An unambiguous active phone login is required."});
    }
    const {subjectId} = login;
    const active = activeForSubjectInTransaction(db, subjectId, now);
    const existing = active?.planId === plan.id ? active : null;
    if (!existing?.periodEnd && (currentExists(db, subjectId, true) || scheduledExists(db, subjectId))) {
      throw new GatewayError({code: "entitlement_already_active", httpStatus: 409, message: "Another plan is already present."});
    }
    const key = keys.list(db, {subjectId}).find(k => k.id === login.unifiedKeyId && k.isCurrent);
    const taskId = key?.metadata?.issuance_task_id;
    if (typeof taskId === "string" &&
        db.prepare("SELECT state FROM real_user_issuance_tasks WHERE id=?").get(taskId)?.state !== "succeeded") {
      throw new GatewayError({code: "issue_already_running", httpStatus: 409, message: "Original issuance has not completed."});
    }
    const live = credentials.list(db, {subjectId, includeRevoked: false}).filter(c => c.expiresAt > now);
    const backing = live.find(c => c.id === key?.codexCredentialId);
    const requiredEnd = existing?.periodEnd ?? end;
    if (!key?.tokenCiphertext || key.revokedAt || key.expiresAt < requiredEnd || key.credentialClass !== "desktop" ||
        !backing || backing.prefix !== key.codexCredentialPrefix || backing.credentialClass !== "desktop" ||
        backing.scope !== "code" || backing.expiresAt < requiredEnd || live.some(c => !plan.scopeAllowlist.includes(c.scope)) ||
        !trialQuota(mergeEntitlementTokenPolicy(existing?.policySnapshot ?? plan.policy, backing.rate.token))) {
      throw new GatewayError({code: "account_migration_required", httpStatus: 409, message: "Desktop credential cannot cover the trial."});
    }
    if (existing?.periodEnd) return {status: "already_active", end: existing.periodEnd, subjectId};
    const grant = grantInTransaction(db, {subjectId, planId: plan.id, periodKind: "one_off", periodStart: now, periodEnd: end},
      {getPlan: () => plan, listAccessCredentials: () => live}, now);
    insertTransitionAudit(db, "entitlement-grant", grant, now);
    return {status: "activated", end, subjectId};
  });
}
