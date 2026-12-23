import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { runInTransaction } from "./sql.js";
import { reverseProvisionalSettlement, type SettlementAllocation } from "./token-settlements.js";
import { activeFreeAllowance, isFreeAllowance, isRetailPaidPlan, paidMembershipPlanIds, trialPlanId } from "./free-allowance.js";
import { get as getEntitlement } from "./entitlement-queries.js";
import { findWallet as findCreditWallet, settleChargeInTransaction } from "./token-credits.js";
import {
  GatewayError,
  validateTokenPolicy,
  type AcquireInput,
  type AcquireSuccess,
  type CleanupResult,
  type FinalizeInput,
  type FinalizeResult,
  type Entitlement,
  type GetUsageInput,
  type LimitDetails,
  type LimitKind,
  type LimitRejection,
  type ProviderKind,
  type ResetUsageInput,
  type ResetUsageResult,
  type Scope,
  type SoftWriteBeginInput,
  type SoftWriteFinalizeInput,
  type TokenBudgetLimiter,
  type TokenChargeDecision,
  type TokenLimitPolicy,
  type TokenWindowKind,
  type TokenUsage,
  type TokenUsageSnapshot
} from "@codex-gateway/core";

export interface SqliteTokenBudgetLimiterOptions {
  db: DatabaseSync;
  logger?: {
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
}

export interface TokenReservationListInput {
  subjectId?: string;
  includeFinalized?: boolean;
  limit?: number;
}

export interface TokenReservationListRow {
  id: string;
  requestId: string;
  kind: "reservation" | "soft_write";
  credentialId: string;
  subjectId: string;
  entitlementId: string | null;
  scope: Scope;
  upstreamAccountId: string | null;
  provider: ProviderKind | null;
  createdAt: Date;
  expiresAt: Date | null;
  finalizedAt: Date | null;
  reservedTokens: number;
  estimatedPromptTokens: number;
  estimatedTotalTokens: number;
  finalPromptTokens: number;
  finalCompletionTokens: number;
  finalTotalTokens: number;
  freeEntitlementId: string | null;
  freeReservedTokens: number;
  finalFreeTokens: number | null;
  finalPaidTokens: number | null;
  creditReservedTokens: number;
  finalCreditTokens: number | null;
  finalCachedPromptTokens: number;
  finalEstimatedTokens: number;
  finalReasoningTokens: number;
  finalUsageSource: FinalizeResult["finalUsageSource"] | null;
  chargePolicySnapshot: TokenLimitPolicy["missingUsageCharge"];
  publicModelId: string | null;
  upstreamRuntime: string | null;
  upstreamModel: string | null;
  reasoningEffort: string | null;
  overRequestLimit: boolean;
}

const calendarMonthPlans = [...paidMembershipPlanIds,
  "plan_offline_3_standard_monthly_500m_v1", "plan_offline_4_standard_yearly_800m_v1"];
const weekCardPlan = "plan_offline_1_live_week_30m_v1";

interface WindowBoundaries {
  minute: Date;
  day: Date;
  month: Date;
  monthEnd: Date | null;
}

interface EntitlementPeriodWindow {
  start: Date;
  end: Date;
}

interface ReservationRow {
  id: string;
  request_id: string;
  kind: "reservation" | "soft_write";
  credential_id: string;
  subject_id: string;
  entitlement_id: string | null;
  free_entitlement_id: string | null;
  free_reserved_tokens: number;
  free_policy_snapshot_json: string | null;
  free_month_window_start: string | null;
  final_free_tokens: number | null;
  final_paid_tokens: number | null;
  credit_enabled: number;
  credit_reserved_tokens: number;
  final_credit_tokens: number | null;
  policy_json: string | null;
  scope: Scope;
  upstream_account_id: string | null;
  provider: ProviderKind | null;
  created_at: string;
  expires_at: string | null;
  finalized_at: string | null;
  estimated_prompt_tokens: number;
  estimated_total_tokens: number;
  reserved_tokens: number;
  final_prompt_tokens: number;
  final_completion_tokens: number;
  final_total_tokens: number;
  final_cached_prompt_tokens: number;
  final_estimated_tokens: number;
  final_reasoning_tokens: number | null;
  final_usage_source: FinalizeResult["finalUsageSource"] | null;
  charge_policy_snapshot: TokenLimitPolicy["missingUsageCharge"];
  public_model_id: string | null;
  upstream_runtime: string | null;
  upstream_model: string | null;
  reasoning_effort: string | null;
  minute_window_start: string;
  day_window_start: string;
  month_window_start: string;
  max_prompt_tokens_per_request: number | null;
  max_total_tokens_per_request: number | null;
  over_request_limit: number;
}

export class SqliteTokenBudgetLimiter implements TokenBudgetLimiter {
  private readonly db: DatabaseSync;
  private readonly logger?: SqliteTokenBudgetLimiterOptions["logger"];
  private readonly liveReservations = new Map<string, number>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastRenewedAt = -Infinity;

  constructor(options: SqliteTokenBudgetLimiterOptions) {
    this.db = options.db;
    this.logger = options.logger;
  }

  holdReservation(reservationId: string): () => void {
    this.liveReservations.set(reservationId, (this.liveReservations.get(reservationId) ?? 0) + 1);
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        try { this.renewLiveReservations(new Date()); }
        catch (error) { this.logger?.warn({ error: String(error) }, "Token reservation heartbeat failed."); }
      }, 60_000);
      this.heartbeat.unref();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.liveReservations.get(reservationId) ?? 1) - 1;
      if (remaining > 0) this.liveReservations.set(reservationId, remaining);
      else this.liveReservations.delete(reservationId);
      if (!this.liveReservations.size && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    };
  }

  private renewLiveReservations(now: Date): void {
    if (!this.liveReservations.size) return;
    if (now.getTime() >= this.lastRenewedAt && now.getTime() - this.lastRenewedAt < 60_000) return;
    const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
    runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const update = this.db.prepare(`UPDATE token_reservations SET expires_at = ?
        WHERE id = ? AND finalized_at IS NULL AND (expires_at IS NULL OR expires_at < ?)`);
      for (const id of this.liveReservations.keys()) update.run(expiresAt, id, expiresAt);
    });
    this.lastRenewedAt = now.getTime();
  }

  async acquire(input: AcquireInput): Promise<AcquireSuccess | LimitRejection> {
    this.renewLiveReservations(input.now ?? new Date());
    const policy = validateTokenPolicy(input.policy);
    const now = input.now ?? new Date();
    const windows = this.paidWindowBoundaries(input, now);
    const entitlementId = input.entitlementId ?? null;
    const estimatedPromptTokens = nonNegativeInteger(input.estimatedPromptTokens);
    const estimatedTotalTokens = estimatedPromptTokens + policy.reserveTokensPerRequest;
    const reservedTokens = Math.max(estimatedTotalTokens, policy.reserveTokensPerRequest);

    if (
      policy.maxPromptTokensPerRequest !== null &&
      estimatedPromptTokens > policy.maxPromptTokensPerRequest
    ) {
      return tokenRejection(
        "token_request_prompt",
        `Prompt token limit exceeded: this request needs ${estimatedPromptTokens} tokens; the maximum is ${policy.maxPromptTokensPerRequest}.`,
        undefined,
        {
          scope: "request",
          window: "request",
          limit: policy.maxPromptTokensPerRequest,
          used: 0,
          requested: estimatedPromptTokens
        }
      );
    }
    if (
      policy.maxTotalTokensPerRequest !== null &&
      reservedTokens > policy.maxTotalTokensPerRequest
    ) {
      return tokenRejection(
        "token_request_total",
        `Total token limit exceeded: this request needs ${reservedTokens} tokens; the maximum is ${policy.maxTotalTokensPerRequest}.`,
        undefined,
        {
          scope: "request",
          window: "request",
          limit: policy.maxTotalTokensPerRequest,
          used: 0,
          requested: reservedTokens
        }
      );
    }

    const reservationId = `tr_${randomUUID().replaceAll("-", "")}`;
    const expiresAt = new Date(now.getTime() + 5 * 60_000);
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const existing = this.reservationByRequestId(input.requestId);
      if (existing && existing.kind === "reservation") {
        return { ok: true, reservationId: existing.id };
      }

      const { trial, free, primaryIsOnceFree, credits } = this.budgetSources(input, now);
      const freeWindows = windowBoundaries(now);
      const freeTotalLimit = free?.policySnapshot.tokensTotal ?? null;
      const freeRemaining = free
        ? (freeTotalLimit !== null
            ? this.windowRemaining(input.subjectId, free.id, "period", free.periodStart, freeTotalLimit, now)
            : this.remainingPeriodicTokens(input.subjectId, free.id, free.policySnapshot,
                freeWindows.day, freeWindows.month, now))
        : 0;
      const freeReserved = free ? Math.min(reservedTokens, freeRemaining) : 0;
      let creditReserved = 0;
      if (credits) {
        const paidCapacity = primaryIsOnceFree ? 0 : this.remainingPeriodicTokens(input.subjectId, entitlementId,
          policy, windows.day, windows.month, now, trial?.remaining);
        creditReserved = Math.max(0, reservedTokens - freeReserved - paidCapacity);
      }
      const paidReserved = primaryIsOnceFree ? 0 : reservedTokens - freeReserved - creditReserved;

      const minuteRejected = this.windowRejection({
        subjectId: input.subjectId,
        entitlementId,
        kind: "minute",
        windowStart: windows.minute,
        windowEnd: windowEnd("minute", windows.minute),
        limit: policy.tokensPerMinute,
        reservedTokens,
        now
      });
      if (minuteRejected) {
        return minuteRejected;
      }

      // Free-only access has no paid capacity: admission must fit the lifetime
      // allowance plus any independent credits. Neither balance resets daily.
      if (primaryIsOnceFree && freeTotalLimit !== null && freeRemaining + (credits?.availableTokens ?? 0) < reservedTokens) {
        return tokenRejection("token_total",
          credits ? "Free token allowance and additional Token credits are insufficient for this request." :
            "Free token allowance exhausted: purchase a monthly or yearly plan to continue.",
          undefined, {
            scope: "entitlement",
            window: "request",
            limit: freeTotalLimit,
            used: freeTotalLimit - freeRemaining,
            requested: reservedTokens
          }, "free_quota_exhausted");
      }

      if (credits && creditReserved > credits.availableTokens) {
        return tokenRejection("token_total", "Plan quota and additional Token credits are insufficient for this request.",
          undefined, { scope: "subject", window: "request", limit: credits.grantedTokens,
            used: credits.chargedTokens + credits.reservedTokens, requested: creditReserved }, "token_credit_exhausted");
      }

      if (trial && paidReserved > trial.remaining) {
        return tokenRejection("token_total", "Insufficient tokens remaining in the shop trial.", undefined, {
          scope: "entitlement", window: "period", limit: trial.limit,
          used: trial.used + trial.reserved, requested: paidReserved
        });
      }

      const dayRejected = (free || credits) && paidReserved === 0 ? null : this.windowRejection({
        subjectId: input.subjectId,
        entitlementId,
        kind: "day",
        windowStart: windows.day,
        windowEnd: windowEnd("day", windows.day),
        limit: policy.tokensPerDay,
        reservedTokens: paidReserved,
        now
      });
      if (dayRejected) {
        return dayRejected;
      }

      const monthRejected = (free || credits) && paidReserved === 0 ? null : this.windowRejection({
        subjectId: input.subjectId,
        entitlementId,
        kind: "month",
        windowStart: windows.month,
        windowEnd: windows.monthEnd ?? windowEnd("month", windows.month),
        limit: policy.tokensPerMonth,
        reservedTokens: paidReserved,
        now
      });
      if (monthRejected) {
        if (free && freeTotalLimit === null &&
          free.policySnapshot.tokensPerDay !== null && free.policySnapshot.tokensPerDay > 0 &&
          free.policySnapshot.tokensPerMonth === null) {
          return tokenRejection(monthRejected.limitKind, monthRejected.error.message,
            Math.min(monthRejected.error.retryAfterSeconds ?? Infinity,
              Math.max(1, Math.ceil((windowEnd("day", windows.day).getTime() - now.getTime()) / 1000))),
            monthRejected.details);
        }
        return monthRejected;
      }

      this.insertReservation({
        id: reservationId,
        requestId: input.requestId,
        kind: "reservation",
        credentialId: input.credentialId,
        subjectId: input.subjectId,
        entitlementId,
        scope: input.scope,
        upstreamAccountId: input.upstreamAccountId,
        provider: input.provider,
        publicModelId: input.publicModelId ?? null,
        upstreamRuntime: input.upstreamRuntime ?? null,
        upstreamModel: input.upstreamModel ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        now,
        expiresAt,
        estimatedPromptTokens,
        estimatedTotalTokens,
        reservedTokens,
        chargePolicySnapshot: policy.missingUsageCharge,
        maxPromptTokensPerRequest: policy.maxPromptTokensPerRequest,
        maxTotalTokensPerRequest: policy.maxTotalTokensPerRequest,
        policy,
        windows
      });

      if (free) {
        const freePeriodStart = freeTotalLimit !== null ? free.periodStart : freeWindows.month;
        this.db.prepare(`UPDATE token_reservations SET free_entitlement_id = ?, free_reserved_tokens = ?,
          free_policy_snapshot_json = ?, free_month_window_start = ? WHERE id = ?`)
          .run(free.id, freeReserved, JSON.stringify(free.policySnapshot), freePeriodStart.toISOString(), reservationId);
      }
      if (credits) this.db.prepare("UPDATE token_reservations SET credit_enabled = 1, credit_reserved_tokens = ? WHERE id = ?")
        .run(creditReserved, reservationId);
      input.admitModel?.();
      return { ok: true, reservationId };
    });
  }

  async beginSoftWrite(input: SoftWriteBeginInput): Promise<{ reservationId: string }> {
    const now = input.now ?? new Date();
    const windows = this.paidWindowBoundaries(input, now);
    const entitlementId = input.entitlementId ?? null;
    const reservationId = `tr_${randomUUID().replaceAll("-", "")}`;
    const finalReservationId = runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const existing = this.reservationByRequestId(input.requestId);
      if (existing && existing.kind === "soft_write") {
        return existing.id;
      }
      this.insertReservation({
        id: reservationId,
        requestId: input.requestId,
        kind: "soft_write",
        credentialId: input.credentialId,
        subjectId: input.subjectId,
        entitlementId,
        scope: input.scope,
        upstreamAccountId: input.upstreamAccountId,
        provider: input.provider,
        publicModelId: input.publicModelId ?? null,
        upstreamRuntime: input.upstreamRuntime ?? null,
        upstreamModel: input.upstreamModel ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        now,
        expiresAt: null,
        estimatedPromptTokens: 0,
        estimatedTotalTokens: 0,
        reservedTokens: 0,
        chargePolicySnapshot: "none",
        maxPromptTokensPerRequest: null,
        maxTotalTokensPerRequest: null,
        policy: null,
        windows
      });
      input.admitModel?.();
      return reservationId;
    });
    return { reservationId: finalReservationId };
  }

  async finalize(input: FinalizeInput): Promise<FinalizeResult> {
    return this.finalizeReservation(input.reservationId, input.usage, input.now ?? new Date(), false, input.charge);
  }

  async finalizeSoftWrite(input: SoftWriteFinalizeInput): Promise<FinalizeResult> {
    return this.finalizeReservation(input.reservationId, input.usage, input.now ?? new Date(), false, input.charge);
  }

  async cleanupExpired(now: Date = new Date()): Promise<CleanupResult> {
    this.renewLiveReservations(now);
    const nowIso = now.toISOString();
    const staleSoftWriteBefore = new Date(now.getTime() - 60 * 60_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id FROM (
         SELECT id, expires_at FROM token_reservations
         WHERE finalized_at IS NULL
           AND (
             (expires_at IS NOT NULL AND expires_at <= ?)
             OR (kind = 'soft_write' AND expires_at IS NULL AND created_at <= ?)
           )
         UNION
         SELECT r.id, r.expires_at FROM token_charge_decisions c
         JOIN token_reservations r ON r.id = c.reservation_id WHERE c.state = 'pending'
         )
         ORDER BY expires_at ASC
         LIMIT 50`
      )
      .all(nowIso, staleSoftWriteBefore) as Array<{ id: string }>;

    for (const row of rows) {
      this.finalizeReservation(row.id, undefined, now, true);
    }

    if (rows.length > 0) {
      this.insertAuditBestEffort("token-reservation-expired", {
        count: rows.length,
        sample_ids: rows.slice(0, 10).map((row) => row.id)
      });
    }

    return {
      count: rows.length,
      sampleIds: rows.slice(0, 10).map((row) => row.id)
    };
  }

  async getCurrentUsage(input: GetUsageInput): Promise<TokenUsageSnapshot> {
    const now = input.now ?? new Date();
    this.renewLiveReservations(now);
    if (input.scope === undefined || this.db.isTransaction) return this.readCurrentUsage(input, now);
    // Keep the wallet, settled usage and live reservations on one SQLite snapshot.
    return runInTransaction(this.db, "BEGIN", () => this.readCurrentUsage(input, now));
  }

  private readCurrentUsage(input: GetUsageInput, now: Date): TokenUsageSnapshot {
    const policy = validateTokenPolicy(input.policy);
    const windows = this.paidWindowBoundaries(input, now);
    const { trial, free, primaryIsOnceFree, credits } = this.budgetSources(input, now);
    const freeWindows = windowBoundaries(now);

    const usage: TokenUsageSnapshot = {
      ...(credits ? { tokenCredits: credits } : {}),
      ...(trial ? { total: trial } : {}),
      source: input.entitlementId ? "entitlement" : "subject",
      minute: this.readUsageWindow(
        input.subjectId,
        input.entitlementId ?? null,
        "minute",
        windows.minute,
        windowEnd("minute", windows.minute),
        policy.tokensPerMinute,
        now
      ),
      day: this.readUsageWindow(
        input.subjectId,
        input.entitlementId ?? null,
        "day",
        windows.day,
        windowEnd("day", windows.day),
        policy.tokensPerDay,
        now
      ),
      ...(free ? { freeAllowance: {
        entitlementId: free.id,
        planId: free.planId,
        day: this.readUsageWindow(input.subjectId, free.id, "day", freeWindows.day,
          windowEnd("day", freeWindows.day), free.policySnapshot.tokensPerDay, now),
        month: this.readUsageWindow(input.subjectId, free.id, "month", freeWindows.month,
          windowEnd("month", freeWindows.month), free.policySnapshot.tokensPerMonth, now),
        ...(free.policySnapshot.tokensTotal !== null ? { total: this.readUsageWindow(
          input.subjectId, free.id, "period", free.periodStart, new Date(8640000000000000),
          free.policySnapshot.tokensTotal, now) } : {})
      } } : {}),
      month: this.readUsageWindow(
        input.subjectId,
        input.entitlementId ?? null,
        "month",
        windows.month,
        windows.monthEnd ?? windowEnd("month", windows.month),
        policy.tokensPerMonth,
        now
      )
    };
    if (input.scope !== undefined) {
      const allowance = usage.freeAllowance;
      const freeRemaining = allowance
        ? allowance.total?.remaining ?? periodicCapacity(allowance.day.remaining, allowance.month.remaining)
        : 0;
      const paidRemaining = primaryIsOnceFree ? 0 : periodicCapacity(usage.day.remaining, usage.month.remaining, trial?.remaining);
      const available = freeRemaining + paidRemaining + (credits?.availableTokens ?? 0);
      usage.availableTokens = available === Infinity ? null : available;
    }
    return usage;
  }

  async resetUsage(input: ResetUsageInput): Promise<ResetUsageResult> {
    validateTokenPolicy(input.policy);
    const now = input.now ?? new Date();
    const windows = this.paidWindowBoundaries(input, now);
    const kinds = normalizeTokenWindowKinds(input.windows);
    const before = await this.getCurrentUsage({ ...input, now });
    const expiredReservations = runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      if (this.db.prepare("SELECT 1 FROM token_reservations WHERE subject_id = ? AND credit_enabled = 1 AND finalized_at IS NULL LIMIT 1")
        .get(input.subjectId)) {
        throw new GatewayError({ code: "quota_reset_conflict", httpStatus: 409,
          message: "Token credit requests are unsettled; retry quota reset after settlement." });
      }
      let expired = 0;
      for (const kind of kinds) {
        const windowStart = tokenWindowStart(kind, windows);
        for (const id of this.windowIds(input.subjectId, input.entitlementId ?? null, kind, windowStart)) {
          // A shared request cannot be finalized by resetting just one of its
          // ledgers. Reject atomically and let its actual usage settle first.
          if (id) {
            const pending = this.db.prepare(`SELECT 1 FROM token_reservations
              WHERE subject_id = ? AND free_entitlement_id IS NOT NULL AND finalized_at IS NULL
                AND ((entitlement_id = ? AND ${kind}_window_start = ?)
                  OR (free_entitlement_id = ? AND ${kind === "month" ? "free_month_window_start" : `${kind}_window_start`} = ?))
              LIMIT 1`).get(input.subjectId, id, windowStart.toISOString(),
                id, windowStart.toISOString());
            if (pending) {
              throw new GatewayError({ code: "quota_reset_conflict", httpStatus: 409,
                message: "免费与付费额度有关联请求尚未结算，请等待请求结束后重试额度重置。" });
            }
          }
          this.deleteUsageWindow(input.subjectId, id, kind, windowStart);
          expired += this.finalizeActiveReservationsForReset(
            input.subjectId,
            id,
            kind,
            windowStart,
            now
          );
        }
      }
      return expired;
    });
    const after = await this.getCurrentUsage({ ...input, now });

    return {
      windows: kinds,
      before,
      after,
      expiredReservations
    };
  }

  listReservations(input: TokenReservationListInput = {}): TokenReservationListRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (input.subjectId) {
      clauses.push("subject_id = ?");
      params.push(input.subjectId);
    }
    if (!input.includeFinalized) {
      clauses.push("finalized_at IS NULL");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT ${reservationColumns()}
         FROM token_reservations
         ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as unknown as ReservationRow[];

    return rows.map((row) => ({
      id: row.id,
      requestId: row.request_id,
      kind: row.kind,
      credentialId: row.credential_id,
      subjectId: row.subject_id,
      entitlementId: row.entitlement_id,
      scope: row.scope,
      upstreamAccountId: row.upstream_account_id,
      provider: row.provider,
      createdAt: new Date(row.created_at),
      expiresAt: row.expires_at ? new Date(row.expires_at) : null,
      finalizedAt: row.finalized_at ? new Date(row.finalized_at) : null,
      reservedTokens: row.reserved_tokens,
      estimatedPromptTokens: row.estimated_prompt_tokens,
      estimatedTotalTokens: row.estimated_total_tokens,
      finalPromptTokens: row.final_prompt_tokens,
      finalCompletionTokens: row.final_completion_tokens,
      finalTotalTokens: row.final_total_tokens,
      freeEntitlementId: row.free_entitlement_id,
      freeReservedTokens: row.free_reserved_tokens,
      finalFreeTokens: row.final_free_tokens,
      finalPaidTokens: row.final_paid_tokens,
      creditReservedTokens: row.credit_reserved_tokens,
      finalCreditTokens: row.final_credit_tokens,
      finalCachedPromptTokens: row.final_cached_prompt_tokens,
      finalEstimatedTokens: row.final_estimated_tokens,
      finalReasoningTokens: row.final_reasoning_tokens ?? 0,
      finalUsageSource: row.final_usage_source,
      chargePolicySnapshot: row.charge_policy_snapshot,
      publicModelId: row.public_model_id,
      upstreamRuntime: row.upstream_runtime,
      upstreamModel: row.upstream_model,
      reasoningEffort: row.reasoning_effort,
      overRequestLimit: row.over_request_limit === 1
    }));
  }

  private finalizeReservation(
    reservationId: string,
    usage: TokenUsage | undefined,
    now: Date,
    provisional = false,
    charge?: TokenChargeDecision
  ): FinalizeResult {
    // Commit terminal billing intent before ledger work. If the ledger fails or
    // the process exits, cleanup can recover this decision without request RAM.
    if (charge) this.saveChargeDecision(reservationId, usage, charge, now);
    const result = runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const row = this.reservationById(reservationId);
      if (!row) {
        throw new Error(`Token reservation not found: ${reservationId}`);
      }
      const decision = this.db.prepare(`SELECT observed_usage_json, charged_usage_json
        FROM token_charge_decisions WHERE reservation_id = ? AND state = 'pending'`).get(row.id) as
        { observed_usage_json: string; charged_usage_json: string } | undefined;
      const correcting = Boolean(row.finalized_at && (usage || decision) && reverseProvisionalSettlement(this.db, row.id, now));
      if (row.finalized_at && !correcting) {
        if (decision) this.db.prepare("UPDATE token_charge_decisions SET state = 'invalidated' WHERE reservation_id = ?").run(row.id);
        return finalizedRowResult(row);
      }
      if (correcting) this.db.prepare("UPDATE token_reservations SET finalized_at = NULL WHERE id = ?").run(row.id);
      const allocations: SettlementAllocation[] = [];
      const addUsage = (subjectId: string, entitlementId: string | null,
        kind: "minute" | "day" | "month" | "period", start: string, amount: FinalUsage, at: Date) => {
        this.addUsageToWindow(subjectId, entitlementId, kind, start, amount, at);
        allocations.push({ table: entitlementId ? "entitlement_token_windows" : "token_windows",
          owner: entitlementId ?? subjectId, kind, start, ...amount });
      };

      const final: FinalUsage = decision ? JSON.parse(decision.observed_usage_json) : finalUsageForRow(row, usage);
      // Retain provider evidence and technical rate usage even when an attempt
      // is waived. A successful fallback without usage keeps this reservation's
      // original missing-usage policy; the failed attempt's usage is not its bill.
      const charged: FinalUsage = decision ? JSON.parse(decision.charged_usage_json) : final;
      const overRequestLimit =
        (row.max_prompt_tokens_per_request !== null &&
          final.promptTokens > row.max_prompt_tokens_per_request) ||
        (row.max_total_tokens_per_request !== null &&
          final.totalTokens > row.max_total_tokens_per_request);

      this.db
        .prepare(
          `UPDATE token_reservations
           SET finalized_at = ?,
               final_prompt_tokens = ?,
               final_completion_tokens = ?,
               final_total_tokens = ?,
               final_cached_prompt_tokens = ?,
               final_estimated_tokens = ?,
               final_reasoning_tokens = ?,
               final_usage_source = ?,
               over_request_limit = ?
           WHERE id = ?
             AND finalized_at IS NULL`
        )
        .run(
          now.toISOString(),
          final.promptTokens,
          final.completionTokens,
          final.totalTokens,
          final.cachedPromptTokens,
          final.estimatedTokens,
          final.reasoningTokens,
          final.source,
          overRequestLimit ? 1 : 0,
          row.id
        );

      addUsage(
        row.subject_id,
        row.entitlement_id,
        "minute",
        row.minute_window_start,
        final,
        now
      );
      // The request ledger and technical minute rate retain the complete usage.
      // Only cumulative period/day/month balances are split. Finalized rows no longer
      // reserve capacity, so the free calculation protects all OTHER requests.
      let freeTokens = 0;
      let paidUsage = charged;
      if (row.free_entitlement_id && row.free_policy_snapshot_json && row.free_month_window_start) {
        const freePolicy = validateTokenPolicy(JSON.parse(row.free_policy_snapshot_json));
        if (freePolicy.tokensTotal !== null) {
          // One-off allowance: a single lifetime window, never reset. When the
          // request's own entitlement is the allowance, the complete-usage
          // minute ledger above already covers it; only add the period window.
          freeTokens = Math.min(charged.totalTokens, this.windowRemaining(row.subject_id,
            row.free_entitlement_id, "period", new Date(row.free_month_window_start), freePolicy.tokensTotal, now));
          const freeUsage = portionOfUsage(charged, freeTokens);
          paidUsage = subtractUsage(charged, freeUsage);
          if (row.entitlement_id !== row.free_entitlement_id) {
            addUsage(row.subject_id, row.free_entitlement_id, "minute", row.minute_window_start, freeUsage, now);
          }
          addUsage(row.subject_id, row.free_entitlement_id, "period",
            row.free_month_window_start, freeUsage, now);
        } else {
          freeTokens = Math.min(charged.totalTokens, this.remainingPeriodicTokens(row.subject_id,
            row.free_entitlement_id, freePolicy, row.day_window_start, row.free_month_window_start, now));
          const freeUsage = portionOfUsage(charged, freeTokens);
          paidUsage = subtractUsage(charged, freeUsage);
          for (const [kind, start] of [
            ["minute", row.minute_window_start], ["day", row.day_window_start], ["month", row.free_month_window_start]
          ] as const) {
            addUsage(row.subject_id, row.free_entitlement_id, kind, start, freeUsage, now);
          }
        }
      }
      const primary = row.entitlement_id ? getEntitlement(this.db, row.entitlement_id) : null;
      const creditPolicy = row.credit_enabled && row.policy_json ? validateTokenPolicy(JSON.parse(row.policy_json)) : null;
      const trial = this.trialTotal(primary, now, creditPolicy?.tokensTotal);
      let creditTokens = 0;
      if (creditPolicy) {
        const ownLifetimeFree = row.entitlement_id === row.free_entitlement_id && row.free_policy_snapshot_json &&
          validateTokenPolicy(JSON.parse(row.free_policy_snapshot_json)).tokensTotal !== null;
        const capacity = ownLifetimeFree ? 0 : this.remainingPeriodicTokens(row.subject_id, row.entitlement_id,
          creditPolicy, row.day_window_start, row.month_window_start, now, trial?.remaining);
        creditTokens = Math.max(0, paidUsage.totalTokens - capacity);
        paidUsage = subtractUsage(paidUsage, portionOfUsage(paidUsage, creditTokens));
        // Provider usage can exceed its estimate. Record that debt rather than
        // silently waiving tokens; future admission uses max(0, balance-reserved).
        settleChargeInTransaction(this.db, {
          reservationId: row.id, requestId: row.request_id, subjectId: row.subject_id,
          tokens: creditTokens, phase: correcting ? "correction" : "initial", now
        });
      } else if (trial) {
        const remaining = Math.max(0, trial.limit - trial.used);
        if (paidUsage.totalTokens > remaining) paidUsage = portionOfUsage(paidUsage, remaining);
      } else if (primary?.planId === trialPlanId && primary.policySnapshot.tokensPerDay !== null) {
        // The provider can return more tokens than were reserved. Keep the full observed
        // usage above, but allocate at most the purchased allowance to this trial day.
        const used = this.windowUsed(row.subject_id, primary.id, "day", row.day_window_start);
        const remaining = Math.max(0, primary.policySnapshot.tokensPerDay - used);
        if (paidUsage.totalTokens > remaining) paidUsage = portionOfUsage(paidUsage, remaining);
      }
      if (trial) addUsage(row.subject_id, row.entitlement_id, "period", trial.windowStart, paidUsage, now);
      this.db.prepare("UPDATE token_reservations SET final_free_tokens = ?, final_paid_tokens = ?, final_credit_tokens = ? WHERE id = ?")
        .run(primary && isFreeAllowance(primary) ? charged.totalTokens - creditTokens : freeTokens,
          primary && isRetailPaidPlan(primary.planId) ? paidUsage.totalTokens : 0, creditTokens, row.id);
      addUsage(
        row.subject_id,
        row.entitlement_id,
        "day",
        row.day_window_start,
        paidUsage,
        now
      );
      addUsage(
        row.subject_id,
        row.entitlement_id,
        "month",
        row.month_window_start,
        paidUsage,
        now
      );

      if (provisional && !decision) this.db.prepare(`INSERT INTO token_settlements
        (reservation_id, state, original_json, allocations_json, updated_at) VALUES (?, 'provisional', ?, ?, ?)`)
        .run(row.id, JSON.stringify({ usage: final, finalized_at: now.toISOString() }), JSON.stringify(allocations), now.toISOString());
      if (correcting) this.db.prepare(`UPDATE token_settlements SET state = 'corrected', corrected_json = ?, updated_at = ?
        WHERE reservation_id = ?`).run(JSON.stringify({ usage: final, allocations, finalized_at: now.toISOString() }), now.toISOString(), row.id);
      if (decision) this.db.prepare("UPDATE token_charge_decisions SET state = 'applied' WHERE reservation_id = ?").run(row.id);

      return {
        reservationId: row.id,
        kind: row.kind,
        finalTotalTokens: final.totalTokens,
        finalUsageSource: final.source,
        overRequestLimit
      };
    });

    if (result.overRequestLimit) {
      this.insertAuditBestEffort("token-overrun", {
        reservation_id: result.reservationId,
        final_total_tokens: result.finalTotalTokens
      });
    }

    return result;
  }

  private saveChargeDecision(reservationId: string, usage: TokenUsage | undefined, charge: TokenChargeDecision, now: Date): void {
    runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const row = this.reservationById(reservationId);
      if (!row) throw new Error(`Token reservation not found: ${reservationId}`);
      // Resets and final settlements win over late callbacks. Provisional
      // estimates alone can be corrected, using their recorded allocations.
      if (row.finalized_at && !this.db.prepare(`SELECT 1 FROM token_settlements
        WHERE reservation_id = ? AND state = 'provisional'`).get(row.id)) return;
      this.db.prepare(`INSERT INTO token_charge_decisions
        (reservation_id, reason, state, decision_json, observed_usage_json, charged_usage_json, created_at)
        VALUES (?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT(reservation_id) DO NOTHING`)
        .run(row.id, charge.reason, JSON.stringify(charge), JSON.stringify(finalUsageForRow(row, usage)),
          JSON.stringify(finalUsageForRow(row, charge.usage ?? undefined)), now.toISOString());
    });
  }

  private insertReservation(input: {
    id: string;
    requestId: string;
    kind: "reservation" | "soft_write";
    credentialId: string;
    subjectId: string;
    entitlementId: string | null;
    scope: Scope;
    upstreamAccountId: string | null;
    provider: ProviderKind | null;
    publicModelId: string | null;
    upstreamRuntime: string | null;
    upstreamModel: string | null;
    reasoningEffort: string | null;
    now: Date;
    expiresAt: Date | null;
    estimatedPromptTokens: number;
    estimatedTotalTokens: number;
    reservedTokens: number;
    chargePolicySnapshot: TokenLimitPolicy["missingUsageCharge"];
    maxPromptTokensPerRequest: number | null;
    maxTotalTokensPerRequest: number | null;
    policy: TokenLimitPolicy | null;
    windows: WindowBoundaries;
  }): void {
    this.db
      .prepare(
        `INSERT INTO token_reservations (
          id, request_id, kind, credential_id, subject_id, entitlement_id, scope, upstream_account_id, provider,
          public_model_id, upstream_runtime, upstream_model, reasoning_effort,
          created_at, expires_at, estimated_prompt_tokens, estimated_total_tokens,
          reserved_tokens, charge_policy_snapshot, max_prompt_tokens_per_request,
          max_total_tokens_per_request, minute_window_start, day_window_start, month_window_start,
          policy_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.requestId,
        input.kind,
        input.credentialId,
        input.subjectId,
        input.entitlementId,
        input.scope,
        input.upstreamAccountId,
        input.provider,
        input.publicModelId,
        input.upstreamRuntime,
        input.upstreamModel,
        input.reasoningEffort,
        input.now.toISOString(),
        input.expiresAt?.toISOString() ?? null,
        input.estimatedPromptTokens,
        input.estimatedTotalTokens,
        input.reservedTokens,
        input.chargePolicySnapshot,
        input.maxPromptTokensPerRequest,
        input.maxTotalTokensPerRequest,
        input.windows.minute.toISOString(),
        input.windows.day.toISOString(),
        input.windows.month.toISOString(),
        input.policy ? JSON.stringify(input.policy) : null
      );
  }

  private reservationById(id: string): ReservationRow | null {
    const row = this.db
      .prepare(
        `SELECT ${reservationColumns()}
         FROM token_reservations
         WHERE id = ?`
      )
      .get(id) as ReservationRow | undefined;
    return row ?? null;
  }

  private reservationByRequestId(requestId: string): ReservationRow | null {
    const row = this.db
      .prepare(
        `SELECT ${reservationColumns()}
         FROM token_reservations
         WHERE request_id = ?`
      )
      .get(requestId) as ReservationRow | undefined;
    return row ?? null;
  }

  private budgetSources(input: GetUsageInput, now: Date) {
    const primary = input.entitlementId ? getEntitlement(this.db, input.entitlementId) : null;
    const free = this.freeAllowanceFor(input, primary, now);
    // A one-off Free grant used directly has no separate paid capacity.
    const primaryIsOnceFree = free !== null && free.id === input.entitlementId && free.policySnapshot.tokensTotal !== null;
    const trial = this.trialTotal(primary, now, input.policy.tokensTotal);
    const credits = findCreditWallet(this.db, input.subjectId, now);
    return { trial, free, primaryIsOnceFree, credits };
  }

  private trialTotal(primary: Entitlement | null, now: Date, effectiveLimit?: number | null) {
    if (primary?.planId !== trialPlanId || primary.policySnapshot.tokensTotal === null) return null;
    const limit = Math.min(primary.policySnapshot.tokensTotal, effectiveLimit ?? Infinity);
    const used = this.windowUsed(primary.subjectId, primary.id, "period", primary.periodStart);
    // Each renewal has its own entitlement. Count its paid share across all days and months.
    const { reserved } = this.db.prepare(`SELECT coalesce(sum(reserved_tokens - free_reserved_tokens - credit_reserved_tokens), 0) AS reserved
      FROM token_reservations WHERE entitlement_id = ? AND kind = 'reservation'
        AND finalized_at IS NULL AND expires_at > ?`).get(primary.id, now.toISOString()) as { reserved: number };
    return { limit, used, reserved, remaining: Math.max(0, limit - used - reserved),
      windowStart: primary.periodStart.toISOString(), windowEnd: primary.periodEnd!.toISOString() };
  }

  private freeAllowanceFor(input: { subjectId: string; scope?: Scope }, primary: Entitlement | null, now: Date): Entitlement | null {
    if (!primary || primary.subjectId !== input.subjectId) return null;
    // A paid request borrows from the base Free allowance; a Free-only request
    // against a one-off allowance spends that lifetime window itself.
    if (primary.policySnapshot.tokensTotal !== null && isFreeAllowance(primary) && primary.state === "active") {
      return primary;
    }
    if (!isRetailPaidPlan(primary.planId)) return null;
    const free = activeFreeAllowance(this.db, input.subjectId, now);
    return free && (!input.scope || free.scopeAllowlist.includes(input.scope)) ? free : null;
  }

  // Subscription dates govern access. Standard memberships reset at UTC month
  // boundaries, while a seven-day card has a single balance across month-end.
  private paidWindowBoundaries(input: {
    subjectId: string;
    entitlementId?: string | null;
    entitlementPeriodStart?: Date | null;
    entitlementPeriodEnd?: Date | null;
  }, now: Date): WindowBoundaries {
    const period = entitlementPeriodWindow(input);
    if (!period) {
      return windowBoundaries(now);
    }
    const entitlement = input.entitlementId ? getEntitlement(this.db, input.entitlementId) : null;
    if (entitlement?.subjectId === input.subjectId && entitlement.planId !== weekCardPlan &&
        (entitlement.periodKind !== "monthly" || calendarMonthPlans.includes(entitlement.planId))) {
      return windowBoundaries(now);
    }
    return windowBoundaries(now, period);
  }

  private remainingPeriodicTokens(subjectId: string, entitlementId: string | null, policy: TokenLimitPolicy,
    day: Date | string, month: Date | string, now: Date, totalRemaining = Infinity): number {
    const remaining = (kind: "day" | "month", start: Date | string, limit: number | null) =>
      limit === null ? null : limit - this.windowUsed(subjectId, entitlementId, kind, start) -
        this.activeReserved(subjectId, entitlementId, kind, start, now);
    return periodicCapacity(remaining("day", day, policy.tokensPerDay),
      remaining("month", month, policy.tokensPerMonth), totalRemaining);
  }

  /** Remaining capacity of a non-rolling window, e.g. a one-off Free allowance. */
  private windowRemaining(subjectId: string, entitlementId: string,
    kind: "period", windowStart: Date, limit: number, now: Date): number {
    return Math.max(0, limit -
      this.windowUsed(subjectId, entitlementId, kind, windowStart) -
      this.activeReserved(subjectId, entitlementId, kind, windowStart, now, "free"));
  }

  private windowRejection(input: {
    subjectId: string;
    entitlementId: string | null;
    kind: "minute" | "day" | "month" | "period";
    windowStart: Date;
    windowEnd: Date;
    limit: number | null;
    reservedTokens: number;
    now: Date;
  }): LimitRejection | null {
    if (input.limit === null) {
      return null;
    }
    const used = this.windowUsed(
      input.subjectId,
      input.entitlementId,
      input.kind,
      input.windowStart
    );
    const reserved = this.activeReserved(
      input.subjectId,
      input.entitlementId,
      input.kind,
      input.windowStart,
      input.now
    );
    if (used + reserved + input.reservedTokens <= input.limit) {
      return null;
    }
    const limitKind = `token_${input.kind}` as LimitKind;
    return tokenRejection(
      limitKind,
      `Token ${input.kind} quota exceeded: ${used + reserved} tokens used or reserved, ${input.reservedTokens} requested, maximum ${input.limit}.`,
      Math.max(1, Math.ceil((input.windowEnd.getTime() - input.now.getTime()) / 1000)),
      {
        scope: input.entitlementId ? "entitlement" : "subject",
        window: input.kind,
        limit: input.limit,
        used: used + reserved,
        requested: input.reservedTokens
      }
    );
  }

  private readUsageWindow(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: Date,
    windowEnd: Date,
    limit: number | null,
    now: Date
  ) {
    const used = this.windowUsed(subjectId, entitlementId, kind, windowStart);
    const reserved = this.activeReserved(subjectId, entitlementId, kind, windowStart, now, kind === "period" ? "free" : "primary");
    return {
      limit,
      used,
      reserved,
      remaining: limit === null ? null : Math.max(0, limit - used - reserved),
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString()
    };
  }

  // Renewals have distinct ledgers. Read and reset the same month's ledgers
  // together without moving usage or outstanding reservations between grants.
  private windowIds(subjectId: string, id: string | null, kind: TokenWindowKind | "period", start: Date | string) {
    if (!id || kind !== "month") return [id];
    const siblings = this.db.prepare(`SELECT e.id FROM entitlements current
      JOIN entitlements e ON e.subject_id = current.subject_id AND e.plan_id = current.plan_id
      WHERE current.id = ? AND current.subject_id = ? AND e.id <> current.id
        AND current.plan_id IN (${calendarMonthPlans.map(() => "?").join(",")})
        AND e.period_start < ? AND (e.period_end IS NULL OR e.period_end > ?)`)
      .all(id, subjectId, ...calendarMonthPlans, windowEnd("month", new Date(start)).toISOString(), iso(start));
    return [id, ...siblings.map(row => String(row.id))];
  }

  private windowUsed(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: Date | string
  ): number {
    return this.windowIds(subjectId, entitlementId, kind, windowStart).reduce<number>((sum, id) =>
      sum + this.ledgerUsed(subjectId, id, kind, windowStart), 0);
  }

  private ledgerUsed(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: Date | string
  ): number {
    const row = entitlementId
      ? (this.db
          .prepare(
            `SELECT COALESCE(total_tokens, 0) AS used
             FROM entitlement_token_windows
             WHERE entitlement_id = ?
               AND window_kind = ?
               AND window_start = ?`
          )
          .get(entitlementId, kind, iso(windowStart)) as { used: number } | undefined)
      : (this.db
          .prepare(
            `SELECT COALESCE(total_tokens, 0) AS used
             FROM token_windows
             WHERE subject_id = ?
               AND window_kind = ?
               AND window_start = ?`
          )
          .get(subjectId, kind, iso(windowStart)) as { used: number } | undefined);
    return row?.used ?? 0;
  }

  private activeReserved(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: Date | string,
    now: Date,
    ledger: "primary" | "free" = "primary"
  ): number {
    return this.windowIds(subjectId, entitlementId, kind, windowStart).reduce<number>((sum, id) =>
      sum + this.ledgerReserved(subjectId, id, kind, windowStart, now, ledger), 0);
  }

  private ledgerReserved(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: Date | string,
    now: Date,
    ledger: "primary" | "free"
  ): number {
    // The lifetime Free window shares the reservation's free_month_window_start
    // column, which stores the allowance window start for both semantics.
    const column = kind === "period" ? "free_month_window_start" : `${kind}_window_start`;
    // The free ledger always counts free_reserved_tokens; the primary ledger
    // for a shared request counts only its paid share.
    const share = kind === "minute" ? "reserved_tokens" : ledger === "free" ? "free_reserved_tokens" :
      "reserved_tokens - free_reserved_tokens - credit_reserved_tokens";
    const row = entitlementId
      ? (this.db
          .prepare(
            `SELECT COALESCE(SUM(CASE WHEN entitlement_id = ?
               THEN ${share}
               ELSE free_reserved_tokens END), 0) AS reserved
             FROM token_reservations
             WHERE ((entitlement_id = ? AND ${column} = ?)
               OR (free_entitlement_id = ? AND ${kind === "month" || kind === "period" ? "free_month_window_start" : column} = ?))
               AND kind = 'reservation'
               AND finalized_at IS NULL
               AND expires_at IS NOT NULL
               AND expires_at > ?`
          )
          .get(entitlementId, entitlementId, iso(windowStart), entitlementId, iso(windowStart), now.toISOString()) as
          | { reserved: number }
          | undefined)
      : (this.db
          .prepare(
            `SELECT COALESCE(SUM(${share}), 0) AS reserved
             FROM token_reservations
             WHERE subject_id = ?
               AND entitlement_id IS NULL
               AND kind = 'reservation'
               AND finalized_at IS NULL
               AND expires_at IS NOT NULL
               AND expires_at > ?
               AND ${column} = ?`
          )
          .get(subjectId, now.toISOString(), iso(windowStart)) as
          | { reserved: number }
          | undefined);
    return row?.reserved ?? 0;
  }

  private addUsageToWindow(
    subjectId: string,
    entitlementId: string | null,
    kind: "minute" | "day" | "month" | "period",
    windowStart: string,
    usage: FinalUsage,
    now: Date
  ): void {
    if (entitlementId) {
      this.db
        .prepare(
          `INSERT INTO entitlement_token_windows (
            entitlement_id, window_kind, window_start, prompt_tokens, completion_tokens,
            total_tokens, cached_prompt_tokens, estimated_tokens, requests, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          ON CONFLICT(entitlement_id, window_kind, window_start) DO UPDATE SET
            prompt_tokens = prompt_tokens + excluded.prompt_tokens,
            completion_tokens = completion_tokens + excluded.completion_tokens,
            total_tokens = total_tokens + excluded.total_tokens,
            cached_prompt_tokens = cached_prompt_tokens + excluded.cached_prompt_tokens,
            estimated_tokens = estimated_tokens + excluded.estimated_tokens,
            requests = requests + 1,
            updated_at = excluded.updated_at`
        )
        .run(
          entitlementId,
          kind,
          windowStart,
          usage.promptTokens,
          usage.completionTokens,
          usage.totalTokens,
          usage.cachedPromptTokens,
          usage.estimatedTokens,
          now.toISOString()
        );
      return;
    }

    this.db
      .prepare(
        `INSERT INTO token_windows (
          subject_id, window_kind, window_start, prompt_tokens, completion_tokens,
          total_tokens, cached_prompt_tokens, estimated_tokens, requests, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(subject_id, window_kind, window_start) DO UPDATE SET
          prompt_tokens = prompt_tokens + excluded.prompt_tokens,
          completion_tokens = completion_tokens + excluded.completion_tokens,
          total_tokens = total_tokens + excluded.total_tokens,
          cached_prompt_tokens = cached_prompt_tokens + excluded.cached_prompt_tokens,
          estimated_tokens = estimated_tokens + excluded.estimated_tokens,
          requests = requests + 1,
          updated_at = excluded.updated_at`
      )
      .run(
        subjectId,
        kind,
        windowStart,
        usage.promptTokens,
        usage.completionTokens,
        usage.totalTokens,
        usage.cachedPromptTokens,
        usage.estimatedTokens,
        now.toISOString()
      );
  }

  private deleteUsageWindow(
    subjectId: string,
    entitlementId: string | null,
    kind: TokenWindowKind,
    windowStart: Date
  ): void {
    if (entitlementId) {
      this.db
        .prepare(
          `DELETE FROM entitlement_token_windows
           WHERE entitlement_id = ?
             AND window_kind = ?
             AND window_start = ?`
        )
        .run(entitlementId, kind, windowStart.toISOString());
      return;
    }

    this.db
      .prepare(
        `DELETE FROM token_windows
         WHERE subject_id = ?
           AND window_kind = ?
           AND window_start = ?`
      )
      .run(subjectId, kind, windowStart.toISOString());
  }

  private finalizeActiveReservationsForReset(
    subjectId: string,
    entitlementId: string | null,
    kind: TokenWindowKind,
    windowStart: Date,
    now: Date
  ): number {
    const column = `${kind}_window_start`;
    const result = entitlementId
      ? this.db
          .prepare(
            `UPDATE token_reservations
             SET expires_at = ?,
                 finalized_at = ?,
                 final_prompt_tokens = 0,
                 final_completion_tokens = 0,
                 final_total_tokens = 0,
                 final_cached_prompt_tokens = 0,
                 final_estimated_tokens = 0,
                 final_reasoning_tokens = 0,
                 final_usage_source = 'none',
                 over_request_limit = 0
             WHERE entitlement_id = ? AND ${column} = ?
               AND kind = 'reservation'
               AND finalized_at IS NULL
               AND expires_at IS NOT NULL
               AND (expires_at > ? OR EXISTS (SELECT 1 FROM token_charge_decisions c
                 WHERE c.reservation_id = token_reservations.id AND c.state = 'pending'))`
          )
          .run(
            now.toISOString(),
            now.toISOString(),
            entitlementId,
            windowStart.toISOString(),
            now.toISOString()
          )
      : this.db
          .prepare(
            `UPDATE token_reservations
             SET expires_at = ?,
                 finalized_at = ?,
                 final_prompt_tokens = 0,
                 final_completion_tokens = 0,
                 final_total_tokens = 0,
                 final_cached_prompt_tokens = 0,
                 final_estimated_tokens = 0,
                 final_reasoning_tokens = 0,
                 final_usage_source = 'none',
                 over_request_limit = 0
             WHERE subject_id = ?
               AND entitlement_id IS NULL
               AND kind = 'reservation'
               AND finalized_at IS NULL
               AND expires_at IS NOT NULL
               AND (expires_at > ? OR EXISTS (SELECT 1 FROM token_charge_decisions c
                 WHERE c.reservation_id = token_reservations.id AND c.state = 'pending'))
               AND ${column} = ?`
          )
          .run(
            now.toISOString(),
            now.toISOString(),
            subjectId,
            now.toISOString(),
            windowStart.toISOString()
          );
    return Number(result.changes ?? 0);
  }

  private insertAuditBestEffort(
    action: "token-overrun" | "token-reservation-expired",
    params: Record<string, unknown>
  ): void {
    try {
      this.db
        .prepare(
          `INSERT INTO admin_audit_events (
            id, action, target_user_id, target_credential_id, target_credential_prefix,
            status, params_json, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, 'ok', ?, NULL, ?)`
        )
        .run(
          `audit_${randomUUID()}`,
          action,
          null,
          null,
          null,
          JSON.stringify(params),
          new Date().toISOString()
        );
    } catch (err) {
      this.logger?.warn(
        {
          action,
          error: err instanceof Error ? err.message : String(err)
        },
        "Token budget audit insert failed after token accounting commit."
      );
    }
  }
}

export function createSqliteTokenBudgetLimiter(
  options: SqliteTokenBudgetLimiterOptions
): SqliteTokenBudgetLimiter {
  return new SqliteTokenBudgetLimiter(options);
}

interface FinalUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  estimatedTokens: number;
  reasoningTokens: number;
  source: FinalizeResult["finalUsageSource"];
}

function portionOfUsage(usage: FinalUsage, tokens: number): FinalUsage {
  const ratio = usage.totalTokens > 0 ? tokens / usage.totalTokens : 0;
  const promptTokens = Math.min(tokens, Math.floor(usage.promptTokens * ratio));
  const completionTokens = Math.min(usage.completionTokens, tokens - promptTokens);
  return {
    promptTokens, completionTokens, totalTokens: tokens,
    cachedPromptTokens: Math.min(promptTokens, Math.floor(usage.cachedPromptTokens * ratio)),
    estimatedTokens: Math.floor(usage.estimatedTokens * ratio),
    reasoningTokens: Math.min(completionTokens, Math.floor(usage.reasoningTokens * ratio)),
    source: usage.source
  };
}

function subtractUsage(whole: FinalUsage, part: FinalUsage): FinalUsage {
  return {
    promptTokens: whole.promptTokens - part.promptTokens,
    completionTokens: whole.completionTokens - part.completionTokens,
    totalTokens: whole.totalTokens - part.totalTokens,
    cachedPromptTokens: whole.cachedPromptTokens - part.cachedPromptTokens,
    estimatedTokens: whole.estimatedTokens - part.estimatedTokens,
    reasoningTokens: whole.reasoningTokens - part.reasoningTokens,
    source: whole.source
  };
}

function finalUsageForRow(row: ReservationRow, usage: TokenUsage | undefined): FinalUsage {
  if (usage) {
    return {
      promptTokens: nonNegativeInteger(usage.promptTokens),
      completionTokens: nonNegativeInteger(usage.completionTokens),
      totalTokens: nonNegativeInteger(usage.totalTokens),
      cachedPromptTokens: nonNegativeInteger(usage.cachedPromptTokens ?? 0),
      estimatedTokens: 0,
      reasoningTokens: nonNegativeInteger(usage.reasoningTokens ?? 0),
      source: row.kind === "soft_write" ? "soft_write" : "provider"
    };
  }

  if (row.kind === "soft_write" || row.charge_policy_snapshot === "none") {
    return {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: 0,
      estimatedTokens: 0,
      reasoningTokens: 0,
      source: "none"
    };
  }

  if (row.charge_policy_snapshot === "estimate") {
    return {
      promptTokens: row.estimated_prompt_tokens,
      completionTokens: 0,
      totalTokens: row.estimated_total_tokens,
      cachedPromptTokens: 0,
      estimatedTokens: row.estimated_total_tokens,
      reasoningTokens: 0,
      source: "estimate"
    };
  }

  return {
    promptTokens: 0,
    completionTokens: Math.max(0, row.reserved_tokens - row.estimated_prompt_tokens),
    totalTokens: row.reserved_tokens,
    cachedPromptTokens: 0,
    estimatedTokens: row.estimated_total_tokens,
    reasoningTokens: 0,
    source: "reserve"
  };
}

function finalizedRowResult(row: ReservationRow): FinalizeResult {
  return {
    reservationId: row.id,
    kind: row.kind,
    finalTotalTokens: row.final_total_tokens,
    finalUsageSource: row.final_usage_source ?? "none",
    overRequestLimit: row.over_request_limit === 1
  };
}

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function tokenRejection(
  limitKind: LimitKind,
  message: string,
  retryAfterSeconds?: number,
  details?: LimitDetails,
  errorCode: "rate_limited" | "free_quota_exhausted" | "token_credit_exhausted" = "rate_limited"
): LimitRejection {
  return {
    ok: false,
    limitKind,
    details,
    error: new GatewayError({
      code: errorCode,
      message,
      httpStatus: 429,
      retryAfterSeconds
    })
  };
}

function reservationColumns(): string {
  return [
    "id",
    "request_id",
    "kind",
    "credential_id",
    "subject_id",
    "entitlement_id",
    "free_entitlement_id",
    "free_reserved_tokens",
    "free_policy_snapshot_json",
    "free_month_window_start",
    "final_free_tokens",
    "final_paid_tokens",
    "credit_enabled",
    "credit_reserved_tokens",
    "final_credit_tokens",
    "policy_json",
    "scope",
    "upstream_account_id",
    "provider",
    "created_at",
    "expires_at",
    "finalized_at",
    "estimated_prompt_tokens",
    "estimated_total_tokens",
    "reserved_tokens",
    "final_prompt_tokens",
    "final_completion_tokens",
    "final_total_tokens",
    "final_cached_prompt_tokens",
    "final_estimated_tokens",
    "final_reasoning_tokens",
    "final_usage_source",
    "charge_policy_snapshot",
    "public_model_id",
    "upstream_runtime",
    "upstream_model",
    "reasoning_effort",
    "minute_window_start",
    "day_window_start",
    "month_window_start",
    "max_prompt_tokens_per_request",
    "max_total_tokens_per_request",
    "over_request_limit"
  ].join(", ");
}

function periodicCapacity(day: number | null, month: number | null, total = Infinity): number {
  return Math.max(0, Math.min(day ?? Infinity, month ?? Infinity, total));
}

function entitlementPeriodWindow(input: {
  entitlementId?: string | null;
  entitlementPeriodStart?: Date | null;
  entitlementPeriodEnd?: Date | null;
}): EntitlementPeriodWindow | null {
  if (!input.entitlementId || !input.entitlementPeriodStart || !input.entitlementPeriodEnd) {
    return null;
  }
  // Fail fast on corrupted entitlement periods instead of silently resetting quota windows.
  if (input.entitlementPeriodEnd.getTime() <= input.entitlementPeriodStart.getTime()) {
    throw new Error("entitlementPeriodEnd must be after entitlementPeriodStart.");
  }
  return {
    start: input.entitlementPeriodStart,
    end: input.entitlementPeriodEnd
  };
}

function windowBoundaries(
  date: Date,
  entitlementPeriod: EntitlementPeriodWindow | null = null
): WindowBoundaries {
  return {
    minute: new Date(
      Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        date.getUTCHours(),
        date.getUTCMinutes()
      )
    ),
    day: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())),
    month: entitlementPeriod?.start ?? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)),
    monthEnd: entitlementPeriod?.end ?? null
  };
}

function windowEnd(kind: "minute" | "day" | "month" | "period", start: Date): Date {
  if (kind === "minute") {
    return new Date(start.getTime() + 60_000);
  }
  if (kind === "day") {
    return new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1)
    );
  }
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
}

function normalizeTokenWindowKinds(windows: TokenWindowKind[]): TokenWindowKind[] {
  return Array.from(new Set(windows));
}

function tokenWindowStart(kind: TokenWindowKind, windows: WindowBoundaries): Date {
  if (kind === "minute") {
    return windows.minute;
  }
  if (kind === "day") {
    return windows.day;
  }
  return windows.month;
}

function iso(value: Date | string): string {
  return typeof value === "string" ? value : value.toISOString();
}
