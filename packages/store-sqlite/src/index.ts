import { DatabaseSync } from "node:sqlite";
export { SqliteDeviceAuthorizations, type DeviceBinding, type DeviceRegistration, type DeviceRegistrationResult } from "./device-authorization.js";
import { deviceCandidate, SqliteDeviceAccess } from "./device-access.js";
export { SqliteDeviceAccess, type DeviceAccess } from "./device-access.js";
export { deviceObservationReport } from "./device-observation.js";
export { SqliteModelCalls, modelCallMaxResponseBytes, type ModelCallResponse } from "./model-calls.js";
export { releaseExternalSubjectRegistration, type RegistrationReleaseInput } from "./registration-release.js";
import * as accessCredentials from "./access-credentials.js";
import * as adminAudit from "./admin-audit.js";
import * as billingAdminTokens from "./billing-admin-tokens.js";
import * as billingEvents from "./billing-events.js";
import * as trialOrders from "./billing-trial-orders.js";
import * as planReservations from "./billing-plan-reservations.js";
import { grantOfflineTrialByPhone } from "./billing-offline-trial.js";
import * as tokenCredits from "./token-credits.js";
import type { GrantTokenCreditsInput } from "@codex-gateway/core";
import * as billingSubjects from "./billing-subjects.js";
import * as billingIssuance from "./billing-issuance.js";
import * as externalIdentities from "./external-identities.js";
import * as issuanceTasks from "./issuance-tasks.js";
import * as entitlementsStore from "./entitlements.js";
import type { EntitlementStoreDependencies } from "./entitlements.js";
import { migrateGatewaySchema } from "./migrations.js";
import * as plansStore from "./plans.js";
import * as phoneAuthStore from "./phone-auth.js";
import * as requestEvents from "./request-events.js";
import * as identityAudit from "./identity-request-audit.js";
import type { IdentityRequestAuditStore, IdentityRequestEvent, IdentityRateLimitEvent } from "@codex-gateway/core";
import * as sessionsStore from "./sessions.js";
import {
  openConfiguredSqliteDatabase,
  tightenSqliteFilePermissions
} from "./sqlite-managed.js";
import * as subjectsStore from "./subjects.js";
import * as unifiedClientKeys from "./unified-client-keys.js";
import type { SqliteStoreLogger, SqliteStoreOptions, UpdateSubjectInput } from "./types.js";
import * as upstreamAccounts from "./upstream-accounts.js";
import {
  type AccessCredentialRecord,
  type ClaimExternalSubjectInput,
  type ExternalIdentityKey,
  type IssuanceTaskRecord,
  type ExternalSubjectRegistration,
  type ExternalSubjectResolution,
  type RecordExternalSubjectCreateFailureInput,
  type RecordExternalSubjectUpstreamInput,
  type ExternalSubjectCompensationInput,
  type ResolveExternalSubjectInput,
  type ResolveExternalSubjectOptions,
  type AdminAuditEventRecord,
  type ApplyBillingEntitlementEventInput,
  type ApplyBillingEntitlementEventResult,
  type BillingAdminTokenRecord,
  type BillingIssuanceInspection,
  type BillingSubjectDetails,
  type BillingEntitlementListResult,
  type BillingEventListResult,
  type BillingEventRecord,
  type BillingTrialOrder,
  type PlanReservationInput,
  type TrialOrderQuery,
  type BillingUsageReportInput,
  type BillingUsageReportResult,
  type CreatePlanInput,
  type CreateBillingSubjectInput,
  type CreateBillingSubjectResult,
  type CreateGatewaySessionInput,
  type DisableBillingSubjectInput,
  type DisableBillingSubjectResult,
  type Entitlement,
  type EntitlementAccessDecision,
  type GatewaySession,
  type GatewayStore,
  type GrantEntitlementInput,
  type ListAccessCredentialsInput,
  type ListAdminAuditEventsInput,
  type ListBillingAdminTokensInput,
  type ListBillingEntitlementsInput,
  type ListBillingEventsInput,
  type ListEntitlementsInput,
  type ListPlansInput,
  type ListRequestEventsInput,
  type ListSubjectsInput,
  type Plan,
  type PhoneAuthAuditInput,
  type PhoneAuthIdentity,
  type PhoneAuthIdentityState,
  type PhoneAuthSession,
  type PreparePhoneAuthIdentityInput,
  type CreatePhoneAuthSessionInput,
  type RotatePhoneAuthRefreshTokenInput,
  type RotatePhoneAuthRefreshTokenResult,
  type PruneRequestEventsInput,
  type PruneRequestEventsResult,
  type RenewEntitlementInput,
  type RequestEventRecord,
  type RequestUsageReportInput,
  type RequestUsageReportRow,
  type RotateBillingSubjectInput,
  type RotateBillingSubjectResult,
  type Subject,
  type SubjectState,
  type UnifiedClientKeyRecord,
  type UpstreamAccount,
  type ListUnifiedClientKeysInput,
  type UpdateAccessCredentialInput,
  type UpdateEntitlementStateInput
} from "@codex-gateway/core";

export type { SqliteStoreLogger, SqliteStoreOptions, UpdateSubjectInput } from "./types.js";

export class SqliteGatewayStore implements GatewayStore, IdentityRequestAuditStore {
  readonly kind = "sqlite";
  readonly deviceAccess: SqliteDeviceAccess;
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly logger?: SqliteStoreLogger;

  constructor(options: SqliteStoreOptions) {
    this.path = options.path;
    this.logger = options.logger;
    this.db = openConfiguredSqliteDatabase(options.path);
    migrateGatewaySchema(this.db, this.logger);
    this.deviceAccess = new SqliteDeviceAccess(this.db);
    tightenSqliteFilePermissions(this.path);
  }

  get database(): DatabaseSync {
    return this.db;
  }

  recordIdentityRequestEvent(event: IdentityRequestEvent): void {
    identityAudit.recordRequest(this.db, event);
  }

  recordIdentityRateLimit(event: IdentityRateLimitEvent): void {
    identityAudit.recordRateLimit(this.db, event);
  }

  pruneIdentityRequestAudit(now: Date, batchSize?: number) {
    return identityAudit.prune(this.db, now, batchSize);
  }

  upsertSubject(subject: Subject): void {
    subjectsStore.upsert(this.db, subject);
  }

  upsertUpstreamAccount(upstreamAccount: UpstreamAccount): void {
    upstreamAccounts.upsert(this.db, upstreamAccount);
  }

  getUpstreamAccount(id: string): UpstreamAccount | null {
    return upstreamAccounts.get(this.db, id);
  }

  updateUpstreamAccountRuntimeState(
    id: string,
    input: {
      state: UpstreamAccount["state"];
      lastUsedAt: Date | null;
      cooldownUntil: Date | null;
    }
  ): UpstreamAccount | null {
    return upstreamAccounts.updateRuntimeState(this.db, id, input);
  }

  getSubject(id: string): Subject | null {
    return subjectsStore.get(this.db, id);
  }

  listSubjects(input: ListSubjectsInput = {}): Subject[] {
    return subjectsStore.list(this.db, input);
  }

  updateSubject(id: string, input: UpdateSubjectInput): Subject | null {
    return subjectsStore.update(this.db, id, input);
  }

  setSubjectState(id: string, state: SubjectState): Subject | null {
    return subjectsStore.setState(this.db, id, state);
  }

  insertAccessCredential(record: AccessCredentialRecord): AccessCredentialRecord {
    return accessCredentials.insert(this.db, record);
  }

  getAccessCredentialByPrefix(prefix: string): AccessCredentialRecord | null {
    return accessCredentials.getByPrefix(this.db, prefix);
  }

  listAccessCredentials(input: ListAccessCredentialsInput = {}): AccessCredentialRecord[] {
    return accessCredentials.list(this.db, input);
  }

  updateAccessCredentialByPrefix(
    prefix: string,
    input: UpdateAccessCredentialInput
  ): AccessCredentialRecord | null {
    return accessCredentials.updateByPrefix(this.db, prefix, input);
  }

  revokeAccessCredentialByPrefix(
    prefix: string,
    now: Date = new Date()
  ): AccessCredentialRecord | null {
    return accessCredentials.revokeByPrefix(this.db, prefix, now);
  }

  setAccessCredentialExpiresAtByPrefix(
    prefix: string,
    expiresAt: Date
  ): AccessCredentialRecord | null {
    return accessCredentials.setExpiresAtByPrefix(this.db, prefix, expiresAt);
  }

  insertUnifiedClientKey(record: UnifiedClientKeyRecord): UnifiedClientKeyRecord {
    return unifiedClientKeys.insert(this.db, record);
  }

  getUnifiedClientKeyByPrefix(prefix: string): UnifiedClientKeyRecord | null {
    return unifiedClientKeys.getByPrefix(this.db, prefix);
  }

  listUnifiedClientKeys(input: ListUnifiedClientKeysInput = {}): UnifiedClientKeyRecord[] {
    return unifiedClientKeys.list(this.db, input);
  }

  revokeUnifiedClientKeyByPrefix(
    prefix: string,
    now: Date = new Date()
  ): UnifiedClientKeyRecord | null {
    return unifiedClientKeys.revokeByPrefix(this.db, prefix, now);
  }

  preparePhoneAuthIdentity(input: PreparePhoneAuthIdentityInput): PhoneAuthIdentity {
    return phoneAuthStore.prepareIdentity(this.db, input);
  }

  setPhoneAuthIdentityState(
    phoneHash: string,
    state: PhoneAuthIdentityState,
    audit: PhoneAuthAuditInput
  ): PhoneAuthIdentity | null {
    return phoneAuthStore.setIdentityState(this.db, phoneHash, state, audit);
  }

  getPhoneAuthIdentityByPhoneHash(phoneHash: string): PhoneAuthIdentity | null {
    return phoneAuthStore.getIdentityByPhoneHash(this.db, phoneHash);
  }

  getPhoneAuthIdentityBySubjectId(subjectId: string): PhoneAuthIdentity | null {
    return phoneAuthStore.getIdentityBySubjectId(this.db, subjectId);
  }

  getPhoneAuthUnifiedKey(unifiedKeyId: string): UnifiedClientKeyRecord | null {
    return phoneAuthStore.getUnifiedKey(this.db, unifiedKeyId);
  }

  createPhoneAuthSession(input: CreatePhoneAuthSessionInput) {
    return phoneAuthStore.createSession(this.db, input);
  }

  getDeviceCandidate(subjectId: string, now: Date) {
    return deviceCandidate(this.db, subjectId, now);
  }

  issuePhoneDeviceResolver(sessionId: string, keyId: string, now: Date) {
    return this.deviceAccess.resolver(sessionId, keyId, now);
  }

  getPhoneDeviceStatus(sessionId: string, now: Date) {
    return phoneAuthStore.getDeviceStatus(this.db, sessionId, now);
  }

  logoutPhoneDevice(sessionId: string, proofBinding: string, requestId: string, clock: () => Date): boolean {
    return phoneAuthStore.logoutDevice(this.db, sessionId, proofBinding, requestId, clock);
  }

  getPhoneAuthSession(id: string): PhoneAuthSession | null {
    return phoneAuthStore.getSession(this.db, id);
  }

  rotatePhoneAuthRefreshToken(
    input: RotatePhoneAuthRefreshTokenInput
  ): RotatePhoneAuthRefreshTokenResult {
    return phoneAuthStore.rotateRefreshToken(this.db, input);
  }

  revokePhoneAuthSession(
    id: string,
    audit: PhoneAuthAuditInput
  ): PhoneAuthSession | null {
    return phoneAuthStore.revokeSession(this.db, id, audit);
  }

  insertBillingAdminToken(record: BillingAdminTokenRecord): BillingAdminTokenRecord {
    return billingAdminTokens.insert(this.db, record);
  }

  getBillingAdminTokenByPrefix(prefix: string): BillingAdminTokenRecord | null {
    return billingAdminTokens.getByPrefix(this.db, prefix);
  }

  listBillingAdminTokens(
    input: ListBillingAdminTokensInput = {}
  ): BillingAdminTokenRecord[] {
    return billingAdminTokens.list(this.db, input);
  }

  revokeBillingAdminTokenByPrefix(
    prefix: string,
    now: Date = new Date()
  ): BillingAdminTokenRecord | null {
    return billingAdminTokens.revokeByPrefix(this.db, prefix, now);
  }

  updateBillingAdminTokenLastUsedAt(
    prefix: string,
    now: Date = new Date()
  ): void {
    billingAdminTokens.updateLastUsedAt(this.db, prefix, now);
  }

  createPlan(input: CreatePlanInput): Plan {
    return plansStore.create(this.db, input);
  }

  listPlans(input: ListPlansInput = {}): Plan[] {
    return plansStore.list(this.db, input);
  }

  getPlan(id: string): Plan | null {
    return plansStore.get(this.db, id);
  }

  deprecatePlan(id: string): Plan | null {
    return plansStore.deprecate(this.db, id);
  }

  grantEntitlement(input: GrantEntitlementInput): Entitlement {
    return entitlementsStore.grant(this.db, input, this.entitlementDependencies());
  }

  renewEntitlement(input: RenewEntitlementInput): Entitlement {
    return entitlementsStore.renew(this.db, input, this.entitlementDependencies());
  }

  getEntitlement(id: string): Entitlement | null {
    return entitlementsStore.get(this.db, id);
  }

  listEntitlements(input: ListEntitlementsInput = {}): Entitlement[] {
    return entitlementsStore.list(this.db, input);
  }

  countScheduledPaidPeriods(subjectId: string, now: Date): number {
    return entitlementsStore.countScheduledPaidPeriods(this.db, subjectId, now);
  }

  pauseEntitlement(input: UpdateEntitlementStateInput): Entitlement {
    return entitlementsStore.pause(this.db, input);
  }

  resumeEntitlement(input: UpdateEntitlementStateInput): Entitlement {
    return entitlementsStore.resume(this.db, input);
  }

  cancelEntitlement(input: UpdateEntitlementStateInput): Entitlement {
    return entitlementsStore.cancel(this.db, input);
  }

  entitlementAccessForSubject(
    subjectId: string,
    now: Date = new Date()
  ): EntitlementAccessDecision {
    return entitlementsStore.accessForSubject(
      this.db,
      subjectId,
      now,
      this.entitlementDependencies()
    );
  }

  subjectHasEntitlementHistory(subjectId: string): boolean {
    return entitlementsStore.hasHistory(this.db, subjectId);
  }

  insertAdminAuditEvent(record: AdminAuditEventRecord): AdminAuditEventRecord {
    return adminAudit.insert(this.db, record);
  }

  listAdminAuditEvents(input: ListAdminAuditEventsInput = {}): AdminAuditEventRecord[] {
    return adminAudit.list(this.db, input);
  }

  grantOfflineTrialByPhone(phone: string, phoneHash: string, now: Date) {
    return grantOfflineTrialByPhone(this.db, phone, phoneHash, now);
  }
  reservePlan(input: PlanReservationInput, now: Date) {
    return planReservations.register(this.db, input, now);
  }
  getPlanReservation(id: string) {
    return planReservations.get(this.db, id);
  }
  registerBillingTrialOrder(order: BillingTrialOrder, phoneHash: string, phoneTail: string, now: Date) {
    return trialOrders.register(this.db, order, phoneHash, phoneTail, now);
  }

  queryBillingTrialOrders(query: TrialOrderQuery) {
    return trialOrders.query(this.db, query);
  }

  queryBillingTrialSignupUsers(query: TrialOrderQuery) {
    return trialOrders.signupUsers(this.db, query);
  }

  applyBillingEntitlementEvent(
    input: ApplyBillingEntitlementEventInput
  ): ApplyBillingEntitlementEventResult {
    return billingEvents.apply(this.db, input);
  }

  grantTokenCredits(input: GrantTokenCreditsInput) {
    return tokenCredits.grant(this.db, input);
  }

  getTokenCreditWallet(subjectId: string, now?: Date) {
    return tokenCredits.getWallet(this.db, subjectId, now);
  }

  getTokenCreditEvent(idempotencyKey: string) {
    return tokenCredits.getEvent(this.db, idempotencyKey);
  }

  listTokenCreditEvents(input: { subjectId: string; limit?: number; cursor?: string }) {
    return tokenCredits.listEvents(this.db, input);
  }

  recordBillingProvisioningAttempt(identity: {provider: string; externalUserId: string}, now?: Date): void {
    externalIdentities.recordProvisioningAttempt(this.db, identity, now);
  }

  hasBillingProvisioningAttempt(identity: {provider: string; externalUserId: string}): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM billing_provisioning_attempts WHERE provider = ? AND external_user_id = ?").get(identity.provider, identity.externalUserId));
  }

  replayBillingSubjectCreate(
    idempotencyKey: string,
    payloadHash: string
  ): CreateBillingSubjectResult | null {
    return billingSubjects.replayCreate(this.db, idempotencyKey, payloadHash);
  }

  createBillingSubject(input: CreateBillingSubjectInput): CreateBillingSubjectResult {
    return billingSubjects.create(this.db, input);
  }

  inspectBillingIssuance(input: BillingIssuanceInspection) {
    return billingIssuance.inspect(this.db, input);
  }

  replayBillingSubjectRotate(
    idempotencyKey: string,
    payloadHash: string
  ): RotateBillingSubjectResult | null {
    return billingSubjects.replayRotate(this.db, idempotencyKey, payloadHash);
  }

  rotateBillingSubject(input: RotateBillingSubjectInput): RotateBillingSubjectResult {
    return billingSubjects.rotate(this.db, input);
  }

  replayBillingSubjectDisable(
    idempotencyKey: string,
    payloadHash: string
  ): DisableBillingSubjectResult | null {
    return billingSubjects.replayDisable(this.db, idempotencyKey, payloadHash);
  }

  disableBillingSubject(input: DisableBillingSubjectInput): DisableBillingSubjectResult {
    return billingSubjects.disable(this.db, input);
  }

  confirmBillingSubjectUpstreamDisabled(subjectId: string, upstreamUserId: string, now?: Date): void {
    billingSubjects.confirmUpstreamDisabled(this.db, subjectId, upstreamUserId, now);
  }

  getBillingSubject(subjectId: string): BillingSubjectDetails | null {
    return billingSubjects.getDetails(this.db, subjectId);
  }

  getSubjectByExternalIdentity(identity: ExternalIdentityKey): Subject | null {
    return subjectsStore.getByExternal(this.db, identity.provider, identity.externalUserId);
  }

  getExternalSubjectRegistrationState(identity: ExternalIdentityKey): "ready" | "creating" | "linked" | null {
    return externalIdentities.registration(this.db, identity.provider, identity.externalUserId)?.state ?? null;
  }

  getExternalSubjectRegistration(identity: ExternalIdentityKey): ExternalSubjectRegistration | null {
    return externalIdentities.publicRegistration(this.db, identity.provider, identity.externalUserId);
  }

  insertIssuanceTask(record: IssuanceTaskRecord): void { issuanceTasks.insert(this.db, record); }
  getIssuanceTask(id: string): IssuanceTaskRecord | null { return issuanceTasks.get(this.db, id); }
  listIssuanceTasks(actorId: string | null, limit: number): IssuanceTaskRecord[] { return issuanceTasks.list(this.db, actorId, limit); }
  claimIssuanceTask(id: string, token: string, now: Date, expiresAt: Date, expectedState: string): boolean { return issuanceTasks.claim(this.db, id, token, now, expiresAt, expectedState); }
  saveIssuanceTask(record: IssuanceTaskRecord, token: string, now: Date): void { issuanceTasks.save(this.db, record, token, now); }
  releaseIssuanceTask(id: string, token: string): void { issuanceTasks.release(this.db, id, token); }

  resolveExternalSubject(input: ResolveExternalSubjectInput, options?: ResolveExternalSubjectOptions): ExternalSubjectResolution {
    return externalIdentities.resolve(this.db, input, options);
  }

  claimExternalSubjectCreate(input: ClaimExternalSubjectInput): string {
    return externalIdentities.claimCreate(this.db, input);
  }

  recordExternalSubjectUpstream(input: RecordExternalSubjectUpstreamInput): void {
    externalIdentities.recordUpstream(this.db, input);
  }

  recordExternalSubjectCreateFailure(input: RecordExternalSubjectCreateFailureInput): void {
    externalIdentities.recordCreateFailure(this.db, input);
  }

  beginExternalSubjectCompensation(input: ExternalSubjectCompensationInput): void {
    externalIdentities.beginCompensation(this.db, input);
  }

  completeExternalSubjectCompensation(input: ExternalSubjectCompensationInput): void {
    externalIdentities.completeCompensation(this.db, input);
  }

  getBillingSubjectByExternal(
    provider: string,
    externalUserId: string
  ): BillingSubjectDetails | null {
    return billingSubjects.getDetailsByExternal(this.db, provider, externalUserId);
  }

  getBillingSubjectActiveUnifiedKey(subjectId: string): UnifiedClientKeyRecord | null {
    return billingSubjects.getActiveUnifiedKey(this.db, subjectId);
  }

  getBillingEventByIdempotencyKey(idempotencyKey: string): BillingEventRecord | null {
    return billingEvents.getByIdempotencyKey(this.db, idempotencyKey);
  }

  listBillingEvents(input: ListBillingEventsInput = {}): BillingEventListResult {
    return billingEvents.list(this.db, input);
  }

  listBillingEntitlements(input: ListBillingEntitlementsInput): BillingEntitlementListResult {
    return billingEvents.listEntitlements(this.db, input);
  }

  reportBillingUsage(input: BillingUsageReportInput): BillingUsageReportResult {
    return billingEvents.reportUsage(this.db, input);
  }

  create(input: CreateGatewaySessionInput): GatewaySession {
    return sessionsStore.create(this.db, input);
  }

  list(subjectId: string): GatewaySession[] {
    return sessionsStore.list(this.db, subjectId);
  }

  get(id: string): GatewaySession | null {
    return sessionsStore.get(this.db, id);
  }

  setProviderSessionRef(id: string, providerSessionRef: string): GatewaySession | null {
    return sessionsStore.setProviderSessionRef(this.db, id, providerSessionRef);
  }

  insertRequestEvent(record: RequestEventRecord): RequestEventRecord {
    return requestEvents.insert(this.db, record);
  }

  listRequestEvents(input: ListRequestEventsInput = {}): RequestEventRecord[] {
    return requestEvents.list(this.db, input);
  }

  reportRequestUsage(input: RequestUsageReportInput): RequestUsageReportRow[] {
    return requestEvents.reportUsage(this.db, input);
  }

  pruneRequestEvents(input: PruneRequestEventsInput): PruneRequestEventsResult {
    return requestEvents.prune(this.db, input);
  }

  private entitlementDependencies(): EntitlementStoreDependencies {
    return {
      getPlan: (id) => this.getPlan(id),
      listAccessCredentials: (input) => this.listAccessCredentials(input)
    };
  }

  close(): void {
    this.db.close();
  }

}

export function createSqliteStore(options: SqliteStoreOptions): SqliteGatewayStore {
  return new SqliteGatewayStore(options);
}

export {
  createSqliteTokenBudgetLimiter,
  SqliteTokenBudgetLimiter,
  type SqliteTokenBudgetLimiterOptions,
  type TokenReservationListInput,
  type TokenReservationListRow
} from "./token-budget.js";

export { createSqliteClientEventsStore, SqliteClientEventsStore } from "./client-events-store.js";
export {
  createResearchSqliteStore,
  ResearchSqliteStore,
  type ResearchAdmissionLimits,
  type ResearchSqliteStoreOptions
} from "./research-store.js";
export {
  buildQuotaDashboardData,
  renderQuotaDashboardHtml,
  renderQuotaDashboardPage,
  writeQuotaDashboard,
  type DashboardData,
  type PrimaryRateLimit,
  type QuotaDashboardPageOptions,
  type QuotaDashboardResult,
  type UsageSummary
} from "./quota-dashboard.js";

export {
  buildRealtimeTokenUsageData,
  renderRealtimeTokenUsagePage,
  type RealtimeTokenUsageData,
  type RealtimeTokenUsageOptions,
  type RealtimeTokenUsagePageOptions,
  type RealtimeTokenUsageRequest,
  type RealtimeTokenUsageSeriesPoint
} from "./realtime-token-usage.js";
