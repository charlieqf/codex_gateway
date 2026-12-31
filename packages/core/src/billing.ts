import { createHash } from "node:crypto";
import type { TokenCreditStore } from "./token-credits.js";
import type {
  Entitlement,
  PeriodKind,
  Plan
} from "./plan-entitlement.js";
import type {
  AccessCredentialRecord,
  RateLimitPolicy,
  Scope,
  Subject,
  UnifiedClientKeyRecord,
  UpstreamV2BindingRecord
} from "./types.js";
import type { PublicModelAliasGroup } from "./public-model-usage.js";
import type { PreparePhoneAuthIdentityInput } from "./phone-auth.js";

export const billingEventTypes = [
  "purchase",
  "renew",
  "pause",
  "resume",
  "cancel",
  "notice"
] as const;

export type BillingEventType = (typeof billingEventTypes)[number];
export type BillingApplyMode = "apply" | "log_only";
export type BillingEventStatus = "applied" | "failed" | "ignored";
export const billingTrialProvider = "shop_trial";
export const offlineTrialPlanId = "plan_offline_0_trial_daily_15m_v1";
export const offlineTrialDailyTokens = 15_000_000;
export type OfflineTrialResult =
  | { status: "new_account"; end: Date }
  | { status: "activated" | "already_active"; end: Date; subjectId: string };
export type TrialDuration = "1w" | "1m" | "3m";
export type BillingTrialOrder = {
  orderId: string;
  payloadHash: string;
} & (
  | { duration: TrialDuration; dailyTokens: number; totalTokens: null }
  | { duration: "1w"; dailyTokens: null; totalTokens: 30_000_000 }
);

export type TrialOrderStatus = "pending" | "applied" | "conflict";
export type ReservationDuration = TrialDuration | "6m";
export interface PlanReservationInput {
  reservationId: string;
  phoneHash: string;
  phoneTail: string;
  planId: string;
  duration: ReservationDuration;
}
export interface PlanReservationRecord {
  reservation_id: string;
  phone_tail: string;
  plan_id: string;
  duration: ReservationDuration;
  status: TrialOrderStatus;
  registered_at: string;
  processed_at: string | null;
  subject_id: string | null;
  entitlement_id: string | null;
  period_start: string | null;
  period_end: string | null;
}
export interface TrialOrderRecord {
  order_id: string;
  phone_tail: string | null;
  duration: TrialDuration | null;
  daily_tokens: number | null;
  total_tokens: number | null;
  status: TrialOrderStatus;
  subject_id: string | null;
  entitlement_id: string | null;
  activation_context: "signup" | "existing" | null;
  registered_at: string | null;
  processed_at: string | null;
  period_start: string | null;
  period_end: string | null;
}
export interface TrialOrderQuery {
  phoneHash?: string;
  orderId?: string;
  subjectId?: string;
  status?: TrialOrderStatus;
  cursor?: number;
  limit: number;
}
export interface TrialOrderList {
  orders: TrialOrderRecord[];
  next_cursor: number | null;
  summary: {orders: number; phones: number; pending: number; applied: number; conflict: number; signup_users: number};
}
export interface TrialSignupUserPage {
  users: {subject_id: string; subject_state: Subject["state"]; phone_tail: string | null; signup_at: string; linked_orders: number; applied_orders: number}[];
  next_cursor: number | null;
}
export type BillingUsageGroupBy = "day" | "month" | "none" | "model";
export type BillingSubjectLifecycleEventType =
  | "create_subject"
  | "rotate_key"
  | "disable_subject";

export interface BillingEventRecord {
  id: string;
  idempotencyKey: string;
  payloadHash: string;
  provider: string;
  externalOrderId: string;
  externalEventId: string | null;
  eventType: BillingEventType;
  applyMode: BillingApplyMode;
  subjectId: string;
  planId: string | null;
  entitlementId: string | null;
  status: BillingEventStatus;
  amountMinor: number | null;
  currency: string | null;
  periodKind: PeriodKind | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  appliedAt: Date | null;
  errorMessage: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export interface ApplyBillingEntitlementEventInput {
  /** Internal worker fence, rechecked under the store write lock. Never deserialized from HTTP. */
  assertOwnership?: () => void;
  idempotencyKey: string;
  eventType: BillingEventType;
  applyMode: BillingApplyMode;
  provider: string;
  externalOrderId: string;
  externalEventId?: string | null;
  subjectId: string;
  planId?: string | null;
  periodKind?: PeriodKind | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  replaceCurrent?: boolean;
  replaceScheduled?: boolean;
  replacePaused?: boolean;
  entitlementId?: string | null;
  reason?: string | null;
  amountMinor?: number | null;
  currency?: string | null;
  metadata?: Record<string, unknown> | null;
  payloadHash: string;
  now?: Date;
}

export interface ApplyBillingEntitlementEventResult {
  applied: boolean;
  idempotentReplay: boolean;
  billingEvent: BillingEventRecord;
  subjectId: string;
  plan: Plan | null;
  entitlement: Entitlement | null;
  cancelledEntitlementIds: string[];
}

export interface ListBillingEventsInput {
  subjectId?: string;
  provider?: string;
  externalOrderId?: string;
  limit?: number;
  cursor?: string;
}

export interface BillingEventListResult {
  events: BillingEventRecord[];
  nextCursor: string | null;
}

export interface ListBillingEntitlementsInput {
  subjectId: string;
  limit?: number;
  cursor?: string;
  now?: Date;
}

export interface BillingEntitlementListResult {
  subjectId: string;
  current: Entitlement | null;
  freeAllowance?: Entitlement | null;
  history: Entitlement[];
  nextCursor: string | null;
}

export interface BillingUsageReportInput {
  subjectId: string;
  from: Date;
  to: Date;
  groupBy: BillingUsageGroupBy;
  publicModelId?: string;
  publicModelAliases?: PublicModelAliasGroup[];
  limit?: number;
  cursor?: string;
}

export interface BillingUsageReportRow {
  periodStart: Date | null;
  publicModelId?: string | null;
  requestCount: number;
  successCount: number;
  errorCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedTokens: number;
}

export interface BillingUsageReportResult {
  subjectId: string;
  from: Date;
  to: Date;
  groupBy: BillingUsageGroupBy;
  rows: BillingUsageReportRow[];
  nextCursor: string | null;
}

export interface BillingSubjectCredential {
  id: string;
  keyPrefix: string;
  issuedAt: Date;
  expiresAt: Date | null;
  state: "active" | "revoked" | "expired";
}

export interface BillingSubjectDetails {
  subject: Subject;
  scopeAllowlist: Scope[];
  credentials: BillingSubjectCredential[];
  upstreamV2Binding: UpstreamV2BindingRecord | null;
}

export interface CreateBillingSubjectInput {
  assertOwnership?: () => void;
  idempotencyKey: string;
  payloadHash: string;
  subjectId: string;
  provider: string;
  externalUserId: string;
  displayName?: string | null;
  scopeAllowlist: Scope[];
  metadata?: Record<string, unknown> | null;
  gatewayCredential: AccessCredentialRecord;
  unifiedClientKey: UnifiedClientKeyRecord;
  upstreamV2Binding: UpstreamV2BindingRecord;
  /** Server-built enrollment for a newly resolved phone; committed atomically with the Subject. */
  phoneSignup?: PreparePhoneAuthIdentityInput;
  /** Defaults to true for public phone signup; internal paid/trial issuance can suppress the Free grant. */
  phoneSignupGrantDefaultEntitlement?: boolean;
  /** The configured identity backend verified this phone before signup. */
  smsVerifiedSignup?: boolean;
  now?: Date;
}

export interface CreateBillingSubjectResult extends BillingSubjectDetails {
  created: boolean;
  idempotentReplay: boolean;
  gatewayCredential: AccessCredentialRecord;
  unifiedClientKey: UnifiedClientKeyRecord;
}

export interface RotateBillingSubjectInput {
  idempotencyKey: string;
  payloadHash: string;
  subjectId: string;
  reason?: string | null;
  revokePrevious: boolean;
  gracePeriodSeconds: number;
  gatewayCredential: AccessCredentialRecord;
  unifiedClientKey: UnifiedClientKeyRecord;
  now?: Date;
}

export interface RotateBillingSubjectResult extends BillingSubjectDetails {
  rotated: boolean;
  idempotentReplay: boolean;
  gatewayCredential: AccessCredentialRecord;
  unifiedClientKey: UnifiedClientKeyRecord;
  revokedCredentialIds: string[];
  revokedUnifiedKeyIds: string[];
}

export interface DisableBillingSubjectInput {
  assertOwnership?: () => void;
  idempotencyKey: string;
  payloadHash: string;
  subjectId: string;
  reason?: string | null;
  /** False during compensation until remote disable has been confirmed. */
  upstreamDisableConfirmed?: boolean;
  now?: Date;
}

export interface DisableBillingSubjectResult extends BillingSubjectDetails {
  disabled: boolean;
  idempotentReplay: boolean;
  revokedCredentialIds: string[];
  revokedUnifiedKeyIds: string[];
  cancelledEntitlementIds: string[];
}

export interface BillingAdminStore extends TokenCreditStore {
  grantOfflineTrialByPhone(phone: string, phoneHash: string, now: Date): OfflineTrialResult;
  reservePlan(input: PlanReservationInput, now: Date): PlanReservationRecord & {idempotent_replay: boolean};
  getPlanReservation(id: string): PlanReservationRecord | null;
  registerBillingTrialOrder(order: BillingTrialOrder, phoneHash: string, phoneTail: string, now: Date): TrialOrderRecord & {idempotent_replay: boolean};
  queryBillingTrialOrders(query: TrialOrderQuery): TrialOrderList;
  queryBillingTrialSignupUsers(query: TrialOrderQuery): TrialSignupUserPage;
  /** Internal issuance fence; normalize only contact labels, never expiry/rate or login state. */
  inspectBillingIssuance(input: BillingIssuanceInspection): { upstreamUserId: string; upstreamKeyId: string };
  recordBillingProvisioningAttempt(identity: {provider: string; externalUserId: string}, now?: Date): void;
  hasBillingProvisioningAttempt(identity: {provider: string; externalUserId: string}): boolean;
  replayBillingSubjectCreate(
    idempotencyKey: string,
    payloadHash: string
  ): CreateBillingSubjectResult | null;
  createBillingSubject(input: CreateBillingSubjectInput): CreateBillingSubjectResult;
  replayBillingSubjectRotate(
    idempotencyKey: string,
    payloadHash: string
  ): RotateBillingSubjectResult | null;
  rotateBillingSubject(input: RotateBillingSubjectInput): RotateBillingSubjectResult;
  replayBillingSubjectDisable(
    idempotencyKey: string,
    payloadHash: string
  ): DisableBillingSubjectResult | null;
  disableBillingSubject(input: DisableBillingSubjectInput): DisableBillingSubjectResult;
  confirmBillingSubjectUpstreamDisabled(subjectId: string, upstreamUserId: string, now?: Date): void;
  getBillingSubject(subjectId: string): BillingSubjectDetails | null;
  getBillingSubjectByExternal(
    provider: string,
    externalUserId: string
  ): BillingSubjectDetails | null;
  getBillingSubjectActiveUnifiedKey(subjectId: string): UnifiedClientKeyRecord | null;
  applyBillingEntitlementEvent(
    input: ApplyBillingEntitlementEventInput
  ): ApplyBillingEntitlementEventResult;
  getBillingEventByIdempotencyKey(idempotencyKey: string): BillingEventRecord | null;
  listBillingEvents(input?: ListBillingEventsInput): BillingEventListResult;
  listBillingEntitlements(input: ListBillingEntitlementsInput): BillingEntitlementListResult;
  reportBillingUsage(input: BillingUsageReportInput): BillingUsageReportResult;
}

export interface BillingIssuanceInspection {
  taskId: string;
  subjectId: string;
  provider: string;
  externalUserId: string;
  phone: string;
  phoneHash: string;
  name: string;
  scope: string;
  allowedPublicModels: string[];
  keyExpiresAt: Date;
  rate: RateLimitPolicy;
  planId: string;
  entitlementEnd: Date;
  periodStart: Date;
  credentialLabel: string;
  disabled?: boolean;
  normalize?: boolean;
  requireEntitlement?: boolean;
  assertOwnership: () => void;
  now: Date;
}

export function isBillingEventType(value: unknown): value is BillingEventType {
  return typeof value === "string" && (billingEventTypes as readonly string[]).includes(value);
}

export function validateBillingIdempotencyKey(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(value);
}

export function billingPayloadHash(payload: unknown): string {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(payload))
    .digest("base64url")}`;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const field = input[key];
      if (field !== undefined) {
        output[key] = canonicalize(field);
      }
    }
    return output;
  }
  return value;
}
