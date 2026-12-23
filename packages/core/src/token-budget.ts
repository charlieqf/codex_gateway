import type { GatewayError } from "./errors.js";
import type { ProviderKind, RateLimitPolicy, Scope, TokenUsage } from "./types.js";

export const minimumTokensPerMinute = 600_000;

export interface ModelUsageAttribution {
  publicModelId?: string | null;
  upstreamRuntime?: string | null;
  upstreamModel?: string | null;
  reasoningEffort?: string | null;
}

export interface TokenLimitPolicy {
  tokensPerMinute: number | null;
  tokensPerDay: number | null;
  tokensPerMonth: number | null;
  /** One-off allowance for the whole entitlement period; never resets. */
  tokensTotal: number | null;
  maxPromptTokensPerRequest: number | null;
  maxTotalTokensPerRequest: number | null;
  reserveTokensPerRequest: number;
  missingUsageCharge: "none" | "estimate" | "reserve";
}

export type LimitKind =
  | "request_minute"
  | "request_day"
  | "concurrency"
  | "token_minute"
  | "token_day"
  | "token_month"
  | "token_total"
  | "token_request_prompt"
  | "token_request_total"
  | "research_control_read_minute"
  | "research_control_mutation_minute"
  | "research_active_brief"
  | "research_needs_input"
  | "research_daily_runs"
  | "research_unique_doctors_30d"
  | "research_global_queue";

export interface AcquireInput {
  admitModel?: () => void;
  requestId: string;
  credentialId: string;
  subjectId: string;
  entitlementId?: string | null;
  entitlementPeriodStart?: Date | null;
  entitlementPeriodEnd?: Date | null;
  scope: Scope;
  upstreamAccountId: string | null;
  provider: ProviderKind | null;
  publicModelId?: string | null;
  upstreamRuntime?: string | null;
  upstreamModel?: string | null;
  reasoningEffort?: string | null;
  policy: TokenLimitPolicy;
  estimatedPromptTokens: number;
  estimatedTotalTokens?: number | null;
  now?: Date;
}

export interface AcquireSuccess {
  ok: true;
  reservationId: string;
}

export interface LimitRejection {
  ok: false;
  error: GatewayError;
  limitKind: LimitKind;
  details?: LimitDetails;
}

export type LimitScope = "credential" | "subject" | "entitlement" | "request";

export type RateLimitOrigin = "gateway" | "upstream" | "unknown";

export type LimitWindow =
  | "minute"
  | "day"
  | "month"
  | "period"
  | "rolling_30_days"
  | "concurrency"
  | "request";

export interface LimitDetails {
  scope: LimitScope;
  window: LimitWindow;
  limit: number;
  used: number;
  requested?: number;
}

/** Server-owned decision; never populated from client request fields. */
export interface TokenChargeDecision {
  reason: "empty_response";
  exemptAttempts: number[];
  /** User-billable usage, distinct from provider usage. Null keeps missing-usage policy. */
  usage: TokenUsage | null;
}

export interface FinalizeInput {
  reservationId: string;
  requestId?: string;
  usage?: TokenUsage;
  charge?: TokenChargeDecision;
  now?: Date;
}

export interface SoftWriteBeginInput {
  admitModel?: () => void;
  requestId: string;
  credentialId: string;
  subjectId: string;
  entitlementId?: string | null;
  entitlementPeriodStart?: Date | null;
  entitlementPeriodEnd?: Date | null;
  scope: Scope;
  upstreamAccountId: string | null;
  provider: ProviderKind | null;
  publicModelId?: string | null;
  upstreamRuntime?: string | null;
  upstreamModel?: string | null;
  reasoningEffort?: string | null;
  now?: Date;
}

export interface SoftWriteFinalizeInput {
  reservationId: string;
  requestId?: string;
  usage?: TokenUsage;
  charge?: TokenChargeDecision;
  now?: Date;
}

export interface FinalizeResult {
  reservationId: string;
  kind: "reservation" | "soft_write";
  finalTotalTokens: number;
  finalUsageSource: "provider" | "estimate" | "reserve" | "none" | "soft_write";
  overRequestLimit: boolean;
}

export interface CleanupResult {
  count: number;
  sampleIds: string[];
}

export interface GetUsageInput {
  subjectId: string;
  /** Supply the admitted credential scope to include its spendable balance. */
  scope?: Scope;
  entitlementId?: string | null;
  entitlementPeriodStart?: Date | null;
  entitlementPeriodEnd?: Date | null;
  policy: TokenLimitPolicy;
  now?: Date;
}

export type TokenWindowKind = "minute" | "day" | "month";

export interface ResetUsageInput extends GetUsageInput {
  windows: TokenWindowKind[];
}

export interface ResetUsageResult {
  windows: TokenWindowKind[];
  before: TokenUsageSnapshot;
  after: TokenUsageSnapshot;
  expiredReservations: number;
}

export interface TokenUsageSnapshot {
  source: "entitlement" | "subject";
  /** Cumulative capacity after reservations. Null means unlimited, absent means unknown. */
  availableTokens?: number | null;
  /** An eligible time-limited plan is charged before the lifetime allowance. */
  planFirst?: boolean;
  minute: WindowSnapshot;
  day: WindowSnapshot;
  month: WindowSnapshot;
  /** Cumulative quota of the current paid entitlement. */
  total?: WindowSnapshot;
  tokenCredits?: import("./token-credits.js").TokenCreditWallet;
  /** Day/month above are paid usage when this independent base allowance exists. */
  freeAllowance?: {
    entitlementId: string;
    planId: string;
    day: WindowSnapshot;
    month: WindowSnapshot;
    /** One-off lifetime window; present only for tokensTotal allowances. */
    total?: WindowSnapshot;
  };
}

export interface WindowSnapshot {
  limit: number | null;
  used: number;
  reserved: number;
  remaining: number | null;
  windowStart: string;
  windowEnd: string;
}

export interface TokenBudgetLimiter {
  /** Hold a live execution's reservation until finalization; release is idempotent. */
  holdReservation?(reservationId: string): () => void;
  acquire(input: AcquireInput): Promise<AcquireSuccess | LimitRejection>;
  finalize(input: FinalizeInput): Promise<FinalizeResult>;
  beginSoftWrite(input: SoftWriteBeginInput): Promise<{ reservationId: string }>;
  finalizeSoftWrite(input: SoftWriteFinalizeInput): Promise<FinalizeResult>;
  cleanupExpired(now?: Date): Promise<CleanupResult>;
  getCurrentUsage(input: GetUsageInput): Promise<TokenUsageSnapshot>;
  resetUsage(input: ResetUsageInput): Promise<ResetUsageResult>;
}

export function validateTokenPolicy(policy: TokenLimitPolicy): TokenLimitPolicy {
  const missingUsageCharge = policy.missingUsageCharge;
  if (
    missingUsageCharge !== "none" &&
    missingUsageCharge !== "estimate" &&
    missingUsageCharge !== "reserve"
  ) {
    throw new Error("token.missingUsageCharge must be none, estimate, or reserve.");
  }

  const tokensPerMinute = nullableNonNegativeInteger(
    policy.tokensPerMinute,
    "tokensPerMinute"
  );

  return {
    tokensPerMinute:
      tokensPerMinute === null ? null : Math.max(tokensPerMinute, minimumTokensPerMinute),
    tokensPerDay: nullableNonNegativeInteger(policy.tokensPerDay, "tokensPerDay"),
    tokensPerMonth: nullableNonNegativeInteger(policy.tokensPerMonth, "tokensPerMonth"),
    // Older stored policies predate the one-off allowance field; absent means unlimited.
    tokensTotal: nullableNonNegativeInteger(policy.tokensTotal ?? null, "tokensTotal"),
    maxPromptTokensPerRequest: nullableNonNegativeInteger(
      policy.maxPromptTokensPerRequest,
      "maxPromptTokensPerRequest"
    ),
    maxTotalTokensPerRequest: nullableNonNegativeInteger(
      policy.maxTotalTokensPerRequest,
      "maxTotalTokensPerRequest"
    ),
    reserveTokensPerRequest: nonNegativeInteger(policy.reserveTokensPerRequest),
    missingUsageCharge
  };
}

export function normalizeRateLimitPolicy(policy: RateLimitPolicy): RateLimitPolicy {
  if (!policy.token) {
    return policy;
  }
  return {
    ...policy,
    token: validateTokenPolicy(policy.token)
  };
}

function nullableNonNegativeInteger(value: number | null, field: string): number | null {
  if (value === null) {
    return null;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`token.${field} must be a non-negative integer or null.`);
  }
  return value;
}

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}
