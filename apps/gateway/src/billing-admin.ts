import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Worker } from "node:worker_threads";
import { createReadStream } from "node:fs";
import { createRequire } from "node:module";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  desktopPublicModelIds,
  mergeEntitlementTokenPolicy,
  normalizeMainlandChinaPhone,
  offlineTrialDailyTokens,
  offlineTrialPlanId,
  billingPayloadHash,
  type BillingTrialOrder,
  type TrialOrderQuery,
  encryptSecret,
  decryptSecret,
  verifyUnifiedClientKeyToken,
  type IssuanceTaskStore,
  type IdentityAuditOperation,
  extractBillingAdminTokenPrefix,
  extractRankingReaderTokenPrefix,
  GatewayError,
  issueAccessCredential,
  issueUnifiedClientKey,
  storedAllowedPublicModelsAreCorrupt,
  isBillingEventType,
  publicFeaturePolicy,
  publicTokenUsage,
  validateBillingIdempotencyKey,
  type ApplyBillingEntitlementEventInput,
  type ApplyBillingEntitlementEventResult,
  type AccessCredentialRecord,
  type AccessCredentialStore,
  type AdminAuditStore,
  type BillingAdminStore,
  type BillingIssuanceInspection,
  type BillingAdminTokenStore,
  type BillingApplyMode,
  type BillingEventRecord,
  type BillingSubjectDetails,
  type CreateBillingSubjectResult,
  type DisableBillingSubjectResult,
  type RotateBillingSubjectResult,
  type BillingUsageGroupBy,
  type BillingUsageReportResult,
  type Entitlement,
  type ExternalIdentityStore,
  type ResolveExternalSubjectOptions,
  type PeriodKind,
  type Plan,
  type PlanEntitlementStore,
  type PublicModelAliasGroup,
  type RateLimitPolicy,
  type Scope,
  type TokenBudgetLimiter,
  type TokenLimitPolicy,
  type TokenWindowKind,
  verifyBillingAdminToken
} from "@codex-gateway/core";
import type {
  RequestRateLimiter,
  RateLimitResetResult,
  RateLimitResetWindow
} from "./services/rate-limiter.js";
import type { UpstreamV2Client } from "./upstream-v2-client.js";
import {
  phoneAuthMedevidenceOrigin,
  type PhoneAuthService
} from "./services/phone-auth-service.js";
import { desktopVersionHeader } from "./desktop-version-gate.js";
import {
  defaultExternalUserId,
  credentialLabel,
  IssueValidationError,
  issuancePeriodStart,
  defaultRealUserIssueRate,
  defaultRealUserPlanId,
  defaultRealUserProvider,
  defaultRealUserValidityDays,
  minimumRealUserRequestsPerMinute,
  minRealUserValidityDays,
  publicRealUserIssueJob,
  RealUserIssueJobStore,
  runRealUserIssueJob,
  retryRealUserIssueCompensation,
  type CreatedSubject,
  type CurrentCredential,
  type RealUserIssueInput,
  type RealUserIssueJob,
  type RealUserIssueRunnerDeps,
  type ResolvedUnifiedKey
} from "./real-user-issue.js";
import { renderRealUserIssuePage } from "./real-user-issue-page.js";
import { captureIdentityInput, markIdentityFacts } from "./http/identity-request-audit.js";
import { markGatewayError } from "./http/observation.js";
import { registerBillingTokenCreditRoutes } from "./billing-token-credits.js";
import { periodsForExport } from "./token-ranking-data.js";
import { rankingPage } from "./token-ranking-page.js";
import { dashboardQuery, beijingDate } from "./token-dashboard-data.js";
import { tokenDashboardPage } from "./token-dashboard-page.js";
import { shopTrialPage } from "./shop-trial-page.js";

export const billingAdminTokenEnvName = "GATEWAY_BILLING_ADMIN_TOKEN";
export const billingAdminNextTokenEnvName = "GATEWAY_BILLING_ADMIN_TOKEN_NEXT";

export interface BillingAdminAccess {
  token: string;
  nextToken: string | null;
}

export type BillingAdminTokenMode = "env" | "db" | "hybrid";

export interface BillingAdminRouteOptions {
  access: BillingAdminAccess | null;
  tokenMode?: BillingAdminTokenMode;
  tokenStore?: BillingAdminTokenStore;
  billingStore?: BillingAdminStore;
  planEntitlementStore?: PlanEntitlementStore;
  credentialStore?: AccessCredentialStore;
  adminAuditStore?: AdminAuditStore;
  credentialRateLimiter?: RequestRateLimiter;
  desktopRateKey?: (subject: string) => string | undefined;
  tokenBudgetLimiter?: TokenBudgetLimiter;
  rateLimiter?: RequestRateLimiter;
  ratePolicy?: RateLimitPolicy;
  upstreamV2Client?: UpstreamV2Client | null;
  apiKeyEncryptionSecret?: string | null;
  /** Writes real-name/phone contact metadata onto the gateway subject row. */
  subjectMetadataStore?: BillingSubjectMetadataStore;
  /** Public origin used to validate an issued key end to end, e.g. https://host:1443. */
  publicBaseUrl?: string | null;
  /** Version used by the Gateway's own Desktop-contract validation requests. */
  desktopClientVersion?: string | null;
  realUserIssueJobStore?: RealUserIssueJobStore;
  publicModels?: BillingPublicModel[];
  phoneAuthService?: PhoneAuthService | null;
  externalIdentityStore?: ExternalIdentityStore;
  externalIdentityProvider?: string | null;
  unifiedKeyRecoverySecret?: string | null;
  now?: () => Date;
}

export interface BillingSubjectMetadataStore {
  updateSubject(
    id: string,
    input: { label?: string; name?: string | null; phoneNumber?: string | null }
  ): unknown;
}

export interface BillingPublicModel extends PublicModelAliasGroup {
  displayName: string;
}

interface BillingEventQuery {
  subject_id?: string;
  provider?: string;
  external_order_id?: string;
  limit?: string;
  cursor?: string;
}

interface BillingUsageQuery {
  subject_id?: string;
  from?: string;
  to?: string;
  group_by?: string;
  public_model_id?: string;
  limit?: string;
  cursor?: string;
}

interface BillingEntitlementQuery {
  limit?: string;
  cursor?: string;
}

interface BillingSubjectQuery {
  provider?: string;
  external_user_id?: string;
}

export function resolveBillingAdminAccess(input: {
  token?: string;
  nextToken?: string;
}): BillingAdminAccess | null {
  const token = input.token?.trim();
  const nextToken = input.nextToken?.trim();
  if (!token) {
    return null;
  }
  if (token.length < 24) {
    throw new Error(`${billingAdminTokenEnvName} must be at least 24 characters.`);
  }
  if (nextToken && nextToken.length < 24) {
    throw new Error(`${billingAdminNextTokenEnvName} must be at least 24 characters.`);
  }
  return {
    token,
    nextToken: nextToken || null
  };
}

export function resolveBillingAdminTokenMode(value?: string): BillingAdminTokenMode {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return "hybrid";
  }
  if (normalized === "env" || normalized === "db" || normalized === "hybrid") {
    return normalized;
  }
  throw new Error("GATEWAY_BILLING_ADMIN_TOKEN_MODE must be env, db, or hybrid.");
}

export function registerBillingAdminRoutes(
  app: FastifyInstance,
  options: BillingAdminRouteOptions
): void {
  registerBillingTokenCreditRoutes(app, { store: options.billingStore, now: () => billingNow(options),
    preflight: (request, reply) => billingRoutePreflight(request, reply, options),
    sendError: (request, reply, error) => sendBillingError(request, reply, toBillingGatewayError(error)),
    securityHeaders: billingSecurityHeaders });
  app.post("/gateway/admin/billing/v1/plan-reservations", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    try {
      const body = request.body;
      if (!hasExactObjectKeys(body, ["reservation_id", "phone", "plan_id", "duration"])) {
        throw invalidRequest("Expected reservation_id, phone, plan_id and duration.");
      }
      const {reservation_id: reservationId, plan_id: planId, duration} = body;
      const phone = typeof body.phone === "string" && normalizeMainlandChinaPhone(body.phone);
      if (!phone || typeof reservationId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(reservationId) ||
          typeof planId !== "string" || (duration !== "1w" && duration !== "1m" && duration !== "3m" && duration !== "6m")) {
        throw invalidRequest("Invalid plan reservation.");
      }
      if (!options.billingStore || !options.phoneAuthService) throw serviceUnavailable("Phone signup is not configured.");
      const receipt = options.billingStore.reservePlan({reservationId, planId, duration,
        phoneHash: options.phoneAuthService.phoneHash(phone), phoneTail: phone.slice(-4)}, billingNow(options));
      return billingSecurityHeaders(reply).send(receipt);
    } catch (error) {
      return sendBillingError(request, reply, toBillingGatewayError(error));
    }
  });
  app.get<{Params: {id: string}}>("/gateway/admin/billing/v1/plan-reservations/:id", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    if (!options.billingStore) return sendBillingError(request, reply, serviceUnavailable("Billing store is not configured."));
    const record = options.billingStore.getPlanReservation(request.params.id);
    if (!record) return sendBillingError(request, reply, new GatewayError({
      code: "entitlement_not_found", httpStatus: 404, message: "Plan reservation not found."
    }));
    return billingSecurityHeaders(reply).send(record);
  });
  app.post("/gateway/admin/billing/v1/trial-orders", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    try {
      const receipt = registerTrialOrder(options, request.body);
      return billingSecurityHeaders(reply).send(receipt);
    } catch (error) {
      return sendBillingError(request, reply, toBillingGatewayError(error));
    }
  });
  app.get("/gateway/admin/billing/v1/trial-orders-ui", billingRouteOptions(), async (request, reply) => {
    if (!isBillingAdminAuthConfigured(options) || !options.billingStore) {
      return sendBillingError(request, reply, serviceUnavailable("Billing store is not configured."));
    }
    return billingPageSecurityHeaders(reply).type("text/html; charset=utf-8").send(shopTrialPage);
  });
  app.post("/gateway/admin/billing/v1/trial-orders/users/query", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    try {
      if (!options.billingStore) throw serviceUnavailable("Billing store is not configured.");
      const filters = trialOrderQuery(options, request.body);
      if (filters.status || filters.orderId) throw invalidRequest("User lookup supports phone and subject_id filters.");
      return billingSecurityHeaders(reply).send(options.billingStore.queryBillingTrialSignupUsers(filters));
    } catch (error) {
      return sendBillingError(request, reply, toBillingGatewayError(error));
    }
  });
  app.post("/gateway/admin/billing/v1/trial-orders/query", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    try {
      if (!options.billingStore) throw serviceUnavailable("Billing store is not configured.");
      return billingSecurityHeaders(reply).send(options.billingStore.queryBillingTrialOrders(trialOrderQuery(options, request.body)));
    } catch (error) {
      return sendBillingError(request, reply, toBillingGatewayError(error));
    }
  });
  app.post<{ Body: unknown }>(
    "/gateway/admin/billing/v1/phone-auth-identities",
    billingRouteOptions("phone_identity_prepare"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.phoneAuthService) {
        return sendBillingError(
          request,
          reply,
          serviceUnavailable("Phone auth service is not configured.")
        );
      }
      const parsed = parsePreparePhoneAuthIdentity(request.body);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }
      try {
        const identity = options.phoneAuthService.prepareIdentity({
          ...parsed,
          requestId: request.id
        });
        markIdentityFacts(request, { subjectId: identity.subjectId, stage: "response" });
        return billingSecurityHeaders(reply).send({
          prepared: true,
          subject_id: identity.subjectId,
          state: identity.state
        });
      } catch (error) {
        return sendBillingError(request, reply, toBillingGatewayError(error));
      }
    }
  );

  app.patch<{ Params: { subjectId: string }; Body: unknown }>(
    "/gateway/admin/billing/v1/phone-auth-identities/:subjectId",
    billingRouteOptions("phone_identity_state"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.phoneAuthService) {
        return sendBillingError(
          request,
          reply,
          serviceUnavailable("Phone auth service is not configured.")
        );
      }
      const state = parsePhoneAuthIdentityState(request.body);
      if (state instanceof GatewayError) {
        return sendBillingError(request, reply, state);
      }
      try {
        const identity = options.phoneAuthService.setIdentityState(
          request.params.subjectId,
          state,
          request.id
        );
        if (!identity) {
          return sendBillingError(request, reply, subjectNotFound());
        }
        markIdentityFacts(request, { subjectId: identity.subjectId, stage: "response" });
        return billingSecurityHeaders(reply).send({
          subject_id: identity.subjectId,
          state: identity.state
        });
      } catch (error) {
        return sendBillingError(request, reply, toBillingGatewayError(error));
      }
    }
  );

  app.post<{ Body: unknown }>(
    "/gateway/admin/billing/v1/subjects/resolve",
    billingRouteOptions("subject_resolve"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) return authError;
      if (!options.externalIdentityStore || !options.externalIdentityProvider) {
        return sendBillingError(request, reply, serviceUnavailable("External identity linking is not configured."));
      }
      const body = objectBody(request.body);
      if (body instanceof GatewayError) return sendBillingError(request, reply, body);
      if (!hasExactObjectKeys(body, ["provider", "external_user_id", "phone"]) ||
        body.provider !== options.externalIdentityProvider || typeof body.external_user_id !== "string" ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(body.external_user_id) || typeof body.phone !== "string") {
        return sendBillingError(request, reply, invalidRequest("Configured provider, external_user_id and verified phone are required."));
      }
      try {
        markIdentityFacts(request, { stage: "identity_resolution" });
        const result = options.externalIdentityStore.resolveExternalSubject({
          provider: options.externalIdentityProvider, externalUserId: body.external_user_id,
          phone: body.phone, requestId: request.id, now: billingNow(options)
        }, linkedPhoneOptions(options, request.id, body.phone));
        markIdentityFacts(request, { subjectId: result.subject?.id, resolvedPhone: result.subject?.phoneNumber });
        return billingSecurityHeaders(reply).send({
          status: result.status,
          subject: result.subject ? { id: result.subject.id, state: result.subject.state } : null,
          request_id: request.id
        });
      } catch (error) {
        return sendBillingError(request, reply, toBillingGatewayError(error));
      }
    }
  );

  app.post<{ Body: unknown }>(
    "/gateway/admin/billing/v1/subjects",
    billingRouteOptions("subject_create"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing subject store is not configured."));
      }

      const parsed = parseCreateSubjectRequest(request);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }

      try {
        const replay = options.billingStore.replayBillingSubjectCreate(
          parsed.idempotencyKey,
          parsed.payloadHash
        );
        if (replay) {
          markIdentityFacts(request, { subjectId: replay.subject.id, resolvedPhone: replay.subject.phoneNumber, stage: "response" });
          return billingSecurityHeaders(reply).send(publicCreateSubjectResult(replay, null));
        }
        if (parsed.phone) {
          if (parsed.provider !== options.externalIdentityProvider) {
            return sendBillingError(request, reply, invalidRequest("Phone signup requires the configured identity provider."));
          }
          if (!options.externalIdentityStore || !options.unifiedKeyRecoverySecret || options.phoneAuthService?.mode !== "transition") {
            return sendBillingError(request, reply, serviceUnavailable("Phone signup is not configured."));
          }
          if (parsed.scopeAllowlist.length !== 1 || parsed.scopeAllowlist[0] !== "code") {
            return sendBillingError(request, reply, invalidRequest("Phone signup requires scope_allowlist [code]."));
          }
          // A single create request can coordinate its phone internally. Keep
          // existing-subject 409/query recovery and all legacy response fields.
          markIdentityFacts(request, { stage: "identity_resolution" });
          const resolution = options.externalIdentityStore.resolveExternalSubject({
            provider: parsed.provider, externalUserId: parsed.externalUserId,
            phone: parsed.phone, requestId: request.id, now: billingNow(options)
          }, linkedPhoneOptions(options, request.id, parsed.phone));
          markIdentityFacts(request, { subjectId: resolution.subject?.id, resolvedPhone: resolution.subject?.phoneNumber });
        }
        const existing = options.billingStore.getBillingSubjectByExternal(parsed.provider, parsed.externalUserId);
        if (existing) {
          markIdentityFacts(request, { subjectId: existing.subject.id, resolvedPhone: existing.subject.phoneNumber,
            reasonCode: "existing_subject", stage: "identity_resolution" });
          return sendBillingError(
            request,
            reply,
            new GatewayError({
              code: "subject_already_exists",
              message: "Subject already exists for provider and external_user_id.",
              httpStatus: 409
            })
          );
        }
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }

      try {
        markIdentityFacts(request, { stage: "provisioning" });
        const provisioned = await provisionBillingSubject(options, parsed);
        markIdentityFacts(request, { subjectId: provisioned.result.subject.id, resolvedPhone: provisioned.result.subject.phoneNumber });
        return billingSecurityHeaders(reply).send(
          publicCreateSubjectResult(provisioned.result, provisioned.token)
        );
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get<{ Querystring: BillingSubjectQuery }>(
    "/gateway/admin/billing/v1/subjects",
    billingRouteOptions("subject_lookup"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing subject store is not configured."));
      }
      const provider = optionalString(request.query.provider);
      const externalUserId = optionalString(request.query.external_user_id);
      if (!provider || !externalUserId) {
        return sendBillingError(request, reply, invalidRequest("provider and external_user_id are required."));
      }
      const subject = options.billingStore.getBillingSubjectByExternal(provider, externalUserId);
      if (!subject) {
        return sendBillingError(request, reply, subjectNotFound());
      }
      markIdentityFacts(request, { subjectId: subject.subject.id, resolvedPhone: subject.subject.phoneNumber, stage: "response" });
      return billingSecurityHeaders(reply).send(publicSubjectDetails(subject));
    }
  );

  app.get<{ Params: { subjectId: string } }>(
    "/gateway/admin/billing/v1/subjects/:subjectId",
    billingRouteOptions("subject_get"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing subject store is not configured."));
      }
      const subject = options.billingStore.getBillingSubject(request.params.subjectId);
      if (!subject) {
        return sendBillingError(request, reply, subjectNotFound());
      }
      markIdentityFacts(request, { subjectId: subject.subject.id, resolvedPhone: subject.subject.phoneNumber, stage: "response" });
      return billingSecurityHeaders(reply).send(publicSubjectDetails(subject));
    }
  );

  app.post<{ Params: { subjectId: string }; Body: unknown }>(
    "/gateway/admin/billing/v1/subjects/:subjectId/keys",
    billingRouteOptions("subject_rotate"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing subject store is not configured."));
      }
      if (!options.apiKeyEncryptionSecret) {
        return sendBillingError(
          request,
          reply,
          serviceUnavailable("Gateway API key encryption secret is not configured.")
        );
      }

      const parsed = parseRotateSubjectRequest(request);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }

      try {
        const replay = options.billingStore.replayBillingSubjectRotate(
          parsed.idempotencyKey,
          parsed.payloadHash
        );
        if (replay) {
          markIdentityFacts(request, { subjectId: replay.subject.id, resolvedPhone: replay.subject.phoneNumber, stage: "response" });
          return billingSecurityHeaders(reply).send(publicRotateSubjectResult(replay, null));
        }

        const subject = options.billingStore.getBillingSubject(parsed.subjectId);
        if (!subject || subject.subject.state !== "active") {
          return sendBillingError(request, reply, subjectNotFound());
        }
        markIdentityFacts(request, { subjectId: subject.subject.id, resolvedPhone: subject.subject.phoneNumber, stage: "credential_recovery" });
        const activeUnifiedKey = options.billingStore.getBillingSubjectActiveUnifiedKey(parsed.subjectId);
        if (!activeUnifiedKey) {
          return sendBillingError(
            request,
            reply,
            new GatewayError({
              code: "credential_not_found",
              message: "Active opaque key does not exist for subject.",
              httpStatus: 404
            })
          );
        }
        const activeGatewayCredential =
          options.credentialStore?.getAccessCredentialByPrefix(
            activeUnifiedKey.codexCredentialPrefix
          );
        if ((activeUnifiedKey.isCurrent || activeUnifiedKey.tokenCiphertext ||
          subject.subject.externalProvider === options.externalIdentityProvider) && !options.unifiedKeyRecoverySecret) {
          return sendBillingError(request, reply, serviceUnavailable("Unified key recovery is required before rotation."));
        }
        if (!activeGatewayCredential) {
          return sendBillingError(
            request,
            reply,
            serviceUnavailable(
              "Prior Gateway credential authorization cannot be loaded; rotation was not performed."
            )
          );
        }
        if (
          storedAllowedPublicModelsAreCorrupt(
            activeGatewayCredential.allowedPublicModels
          )
        ) {
          return sendBillingError(
            request,
            reply,
            serviceUnavailable(
              "Prior Gateway credential authorization is invalid; repair its public-model allowlist before rotation."
            )
          );
        }

        const now = billingNow(options);
        const expiresAt = addDays(now, 365);
        const gatewayCredential = issueAccessCredential({
          subjectId: parsed.subjectId,
          label: `Billing ${subject.subject.externalProvider ?? "subject"} rotated`,
          scope: subject.scopeAllowlist[0] ?? "code",
          expiresAt,
          credentialClass:
            activeGatewayCredential.credentialClass ?? "unknown",
          now,
          rotatesId: activeUnifiedKey.codexCredentialId
        });
        const gatewayRecord = {
          ...gatewayCredential.record,
          ...(activeGatewayCredential.credentialClass === "desktop" && options.desktopRateKey?.(parsed.subjectId)
            ? { rate: activeGatewayCredential.rate } : {}),
          // Rotation preserves the already-stored authorization snapshot. It
          // must not depend on the current process registry, which may no
          // longer advertise a previously authorized model.
          allowedPublicModels:
            activeGatewayCredential.allowedPublicModels === null
              ? null
              : [...activeGatewayCredential.allowedPublicModels],
          tokenCiphertext: encryptSecret(gatewayCredential.token, options.apiKeyEncryptionSecret)
        };
        const unified = issueUnifiedClientKey({
          subjectId: parsed.subjectId,
          label: `Billing ${subject.subject.externalProvider ?? "subject"} rotated`,
          expiresAt,
          codexCredentialId: gatewayRecord.id,
          codexCredentialPrefix: gatewayRecord.prefix,
          codexKeyCiphertext: encryptSecret(gatewayCredential.token, options.apiKeyEncryptionSecret),
          medevidenceKeyCiphertext: activeUnifiedKey.medevidenceKeyCiphertext,
          medevidenceKeyPrefix: activeUnifiedKey.medevidenceKeyPrefix,
          metadata: activeUnifiedKey.metadata,
          credentialClass: activeUnifiedKey.credentialClass ?? "unknown",
          isCurrent: Boolean(options.unifiedKeyRecoverySecret),
          now
        });

        if (options.unifiedKeyRecoverySecret) {
          unified.record.tokenCiphertext = encryptSecret(unified.token, options.unifiedKeyRecoverySecret);
        }

        const result = options.billingStore.rotateBillingSubject({
          idempotencyKey: parsed.idempotencyKey,
          payloadHash: parsed.payloadHash,
          subjectId: parsed.subjectId,
          reason: parsed.reason,
          revokePrevious: parsed.revokePrevious,
          gracePeriodSeconds: parsed.gracePeriodSeconds,
          gatewayCredential: gatewayRecord,
          unifiedClientKey: unified.record,
          now
        });
        return billingSecurityHeaders(reply).send(publicRotateSubjectResult(result, result.idempotentReplay ? null : unified.token));
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.post<{ Params: { subjectId: string }; Body: unknown }>(
    "/gateway/admin/billing/v1/subjects/:subjectId/disable",
    billingRouteOptions("subject_disable"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing subject store is not configured."));
      }

      const parsed = parseDisableSubjectRequest(request);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }

      try {
        const replay = options.billingStore.replayBillingSubjectDisable(
          parsed.idempotencyKey,
          parsed.payloadHash
        );
        if (replay && replay.upstreamV2Binding?.state !== "pending") {
          markIdentityFacts(request, { subjectId: replay.subject.id, resolvedPhone: replay.subject.phoneNumber, stage: "response" });
          return billingSecurityHeaders(reply).send(publicDisableSubjectResult(replay));
        }

        const subject = options.billingStore.getBillingSubject(parsed.subjectId);
        if (!subject) {
          return sendBillingError(request, reply, subjectNotFound());
        }
        markIdentityFacts(request, { subjectId: subject.subject.id, resolvedPhone: subject.subject.phoneNumber });
        if (subject.upstreamV2Binding?.v2UserId && !options.upstreamV2Client) {
          return sendBillingError(request, reply, serviceUnavailable("MedEvidence v2 provisioning is not configured."));
        }
        if (subject.upstreamV2Binding?.v2UserId && options.upstreamV2Client) {
          const confirmed = await options.upstreamV2Client.disableUser({
            externalUserId: parsed.subjectId,
            userId: subject.upstreamV2Binding.v2UserId,
            reason: parsed.reason,
            idempotencyKey: `medevidence:${parsed.subjectId}:disable_user`
          });
          if (!confirmed.disabled || confirmed.user.id !== subject.upstreamV2Binding.v2UserId ||
              (confirmed.user.state && confirmed.user.state !== "disabled")) {
            throw serviceUnavailable("Upstream disable was not confirmed for the original user.");
          }
        }

        const result = options.billingStore.disableBillingSubject({
          idempotencyKey: parsed.idempotencyKey,
          payloadHash: parsed.payloadHash,
          subjectId: parsed.subjectId,
          reason: parsed.reason
        });
        if (result.upstreamV2Binding?.state === "pending") {
          options.billingStore.confirmBillingSubjectUpstreamDisabled(parsed.subjectId, result.upstreamV2Binding.v2UserId, billingNow(options));
          result.upstreamV2Binding = options.billingStore.getBillingSubject(parsed.subjectId)!.upstreamV2Binding;
        }
        return billingSecurityHeaders(reply).send(publicDisableSubjectResult(result));
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get(
    "/gateway/admin/billing/v1/plans",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.planEntitlementStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing plan store is not configured."));
      }

      return billingSecurityHeaders(reply).send({
        plans: options.planEntitlementStore.listPlans({ state: "active" }).map(publicPlan)
      });
    }
  );

  app.post<{ Body: unknown }>(
    "/gateway/admin/billing/v1/entitlement-events",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing event store is not configured."));
      }

      const parsed = parseBillingEntitlementEventRequest(request);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }

      try {
        return billingSecurityHeaders(reply).send(
          publicApplyResult(options.billingStore.applyBillingEntitlementEvent({...parsed, now: billingNow(options)}))
        );
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get<{ Querystring: BillingEventQuery }>(
    "/gateway/admin/billing/v1/entitlement-events",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing event store is not configured."));
      }

      try {
        const result = options.billingStore.listBillingEvents({
          subjectId: optionalString(request.query.subject_id) ?? undefined,
          provider: optionalString(request.query.provider) ?? undefined,
          externalOrderId: optionalString(request.query.external_order_id) ?? undefined,
          limit: parseLimit(request.query.limit, 50),
          cursor: optionalString(request.query.cursor) ?? undefined
        });
        return billingSecurityHeaders(reply).send({
          billing_events: result.events.map((event) => publicBillingEvent(event)),
          next_cursor: result.nextCursor
        });
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get<{ Params: { idempotencyKey: string } }>(
    "/gateway/admin/billing/v1/entitlement-events/:idempotencyKey",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing event store is not configured."));
      }

      const key = decodeURIComponent(request.params.idempotencyKey);
      const event = options.billingStore.getBillingEventByIdempotencyKey(key);
      if (!event) {
        return sendBillingError(
          request,
          reply,
          new GatewayError({
            code: "entitlement_not_found",
            message: "Billing entitlement event was not found.",
            httpStatus: 404
          })
        );
      }
      return billingSecurityHeaders(reply).send({ billing_event: publicBillingEvent(event) });
    }
  );

  app.get<{ Params: { subjectId: string }; Querystring: BillingEntitlementQuery }>(
    "/gateway/admin/billing/v1/users/:subjectId/entitlements",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing event store is not configured."));
      }

      try {
        const result = options.billingStore.listBillingEntitlements({
          subjectId: request.params.subjectId,
          now: options.now?.(),
          limit: parseLimit(request.query.limit, 50),
          cursor: optionalString(request.query.cursor) ?? undefined
        });
        return billingSecurityHeaders(reply).send({
          subject_id: result.subjectId,
          current: result.current ? publicEntitlement(result.current) : null,
          ...(result.freeAllowance ? { free_allowance: publicEntitlement(result.freeAllowance) } : {}),
          history: result.history.map(publicEntitlement),
          next_cursor: result.nextCursor
        });
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.post<{ Params: { subjectId: string }; Body: unknown }>(
    "/gateway/admin/billing/v1/users/:subjectId/quota-reset",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }

      const parsed = parseBillingQuotaResetRequest(request);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }
      if (!options.credentialStore) {
        return sendBillingError(request, reply, serviceUnavailable("Credential store is not configured."));
      }

      const now = billingNow(options);
      const credentials = resolveQuotaResetCredentials(
        options.credentialStore,
        parsed.subjectId,
        parsed.credentialPrefix,
        now
      );
      if (credentials instanceof GatewayError) {
        recordBillingQuotaResetAudit(options, parsed, "error", credentials.message);
        return sendBillingError(request, reply, credentials);
      }

      try {
        const tokenReset = await resetTokenQuota(options, credentials[0], parsed.tokenWindows, now);
        const requestReset = resetRequestQuota(options, credentials, parsed.requestWindows);
        recordBillingQuotaResetAudit(options, parsed, "ok", null, {
          credential_prefixes: credentials.map((credential) => credential.prefix),
          request_windows: parsed.requestWindows,
          token_windows: parsed.tokenWindows,
          reason: parsed.reason
        });
        return billingSecurityHeaders(reply).send({
          subject_id: parsed.subjectId,
          credential_prefixes: credentials.map((credential) => credential.prefix),
          request_reset: requestReset,
          token_reset: tokenReset
        });
      } catch (err) {
        const message = sanitizeBillingAdminLogMessage(errorMessage(err));
        if (!(err instanceof GatewayError && err.httpStatus < 500)) {
          request.log.error({ error: message }, "Billing quota reset failed.");
        }
        recordBillingQuotaResetAudit(options, parsed, "error", message);
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get<{ Querystring: BillingUsageQuery }>(
    "/gateway/admin/billing/v1/usage",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      if (!options.billingStore) {
        return sendBillingError(request, reply, serviceUnavailable("Billing event store is not configured."));
      }

      const parsed = parseUsageQuery(request.query);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }
      try {
        const publicModels = billingPublicModels(options.publicModels);
        return billingSecurityHeaders(reply).send(
          publicUsageResult(
            options.billingStore.reportBillingUsage({
              ...parsed,
              publicModelAliases: publicModels
            }),
            publicModels
          )
        );
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  const dashboard = "/gateway/admin/billing/v1/token-dashboard";
  app.get(dashboard + "-ui", billingRouteOptions(), async (request, reply) => {
    if (!isBillingAdminAuthConfigured(options) || !options.billingStore) {
      return sendBillingError(request, reply, serviceUnavailable("Billing store is not configured."));
    }
    return billingPageSecurityHeaders(reply, true).type("text/html; charset=utf-8")
      .send(tokenDashboardPage(beijingDate(+billingNow(options))));
  });
  app.get(dashboard + "/exceljs.min.js", billingRouteOptions(), async (_request, reply) => {
    const path = createRequire(import.meta.url).resolve("exceljs/dist/exceljs.min.js");
    return billingSecurityHeaders(reply).type("application/javascript").send(createReadStream(path));
  });
  app.post(dashboard + "/query", billingRouteOptions(), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    if (!options.billingStore) return sendBillingError(request, reply, serviceUnavailable("Billing store is not configured."));
    let query;
    try {
      query = dashboardQuery(request.body, billingNow(options));
    } catch (error) {
      return sendBillingError(request, reply, invalidRequest(errorMessage(error)));
    }
    try {
      const report = await new Promise((resolve, reject) => {
        const worker = new Worker(new URL("../dist/token-dashboard-worker.js", import.meta.url), { workerData: query });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(Error("No dashboard result")));
      });
      return billingSecurityHeaders(reply).send(report);
    } catch (error) {
      request.log.error({ err: error }, "Token dashboard query failed");
      return sendBillingError(request, reply, serviceUnavailable("查询失败，请检查用量数据库和万怡内部名单。"));
    }
  });
  app.get(
    "/gateway/admin/billing/v1/token-ranking-ui", billingRouteOptions(), async (request, reply) => {
      if (!isBillingAdminAuthConfigured(options)) {
        return sendBillingError(request, reply, serviceUnavailable("Billing admin API is not configured."));
      }
      return billingPageSecurityHeaders(reply).type("text/html; charset=utf-8").send(rankingPage);
    }
  );
  app.post<{ Body: { periods?: unknown } }>(
    "/gateway/admin/billing/v1/token-ranking.xlsx", billingRouteOptions(), async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options, "wanyi-token-ranking");
      if (authError) return authError;
      let periods;
      try {
        periods = periodsForExport(request.body?.periods, billingNow(options).getTime());
      } catch (error) {
        return sendBillingError(request, reply, invalidRequest(errorMessage(error)));
      }
      try {
        const worker = new Worker(new URL("../dist/token-ranking-worker.js", import.meta.url), { workerData: periods });
        const result = await new Promise<{ bytes?: Uint8Array; error?: string }>((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
          worker.once("exit", () => reject(new Error("Ranking worker exited before replying")));
        });
        if (!result.bytes) return sendBillingError(request, reply, serviceUnavailable(result.error ?? "排行榜生成失败。"));
        return billingSecurityHeaders(reply)
          .header("content-disposition", `attachment; filename="token-ranking-${periods.map(p => p.from + "_" + p.to).join("-")}.xlsx"`)
          .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
          .send(Buffer.from(result.bytes));
      } catch {
        return sendBillingError(request, reply, serviceUnavailable("排行榜生成失败，请检查服务端运行状态。"));
      }
    }
  );
  app.get(
    "/gateway/admin/billing/v1/usage-ui",
    billingRouteOptions(),
    async (request, reply) => {
      if (!isBillingAdminAuthConfigured(options) || !options.billingStore) {
        return sendBillingError(
          request,
          reply,
          serviceUnavailable("Billing usage UI is not configured.")
        );
      }
      return billingPageSecurityHeaders(reply)
        .type("text/html; charset=utf-8")
        .send(renderBillingUsagePage({ publicModels: billingPublicModels(options.publicModels) }));
    }
  );

  app.get<{ Params: { provider: string; externalUserId: string } }>(
    "/gateway/admin/billing/v1/subject-registrations/:provider/:externalUserId", billingRouteOptions("registration_get"), async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) return authError;
      const record = options.externalIdentityStore?.getExternalSubjectRegistration(request.params);
      if (!record) return sendBillingError(request, reply, subjectNotFound());
      markIdentityFacts(request, { subjectId: record.subjectId, resolvedPhone: record.phone, stage: "response" });
      return billingSecurityHeaders(reply).send({
        provider: record.provider, external_user_id: record.externalUserId, phone_tail: record.phone.slice(-4),
        state: record.state, subject_id: record.subjectId, idempotency_key: record.idempotencyKey,
        upstream_user_id: record.upstreamUserId, upstream_key_id: record.upstreamKeyId,
        last_error_code: record.lastErrorCode, last_error_at: record.lastErrorAt?.toISOString() ?? null,
        compensation_state: record.compensationState, released_at: record.releasedAt?.toISOString() ?? null,
        recovery_action: record.releasedAt ? null : record.state !== "creating" ? null : record.compensationState !== "none" ? "retry-disable"
          : record.upstreamUserId ? "review_then_retry_original_request_or_disable_orphan" : "manual_review_or_retry_original_request"
      });
    });

  app.post<{ Params: { provider: string; externalUserId: string }; Body: unknown }>(
    "/gateway/admin/billing/v1/subject-registrations/:provider/:externalUserId/retry-disable", billingRouteOptions("registration_retry_disable"), async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) return authError;
      const store = options.externalIdentityStore;
      if (!store || !options.upstreamV2Client) return sendBillingError(request, reply, serviceUnavailable("Identity reconciliation is not configured."));
      const body = objectBody(request.body);
      if (body instanceof GatewayError) return sendBillingError(request, reply, body);
      const record = store.getExternalSubjectRegistration(request.params);
      if (record) markIdentityFacts(request, { subjectId: record.subjectId, resolvedPhone: record.phone });
      if (!record?.idempotencyKey || !record.payloadHash || !record.upstreamUserId || !record.upstreamKeyId) {
        return sendBillingError(request, reply, invalidRequest("Recorded upstream identifiers are required; historical records need manual reconciliation."));
      }
      if (body.idempotency_key !== record.idempotencyKey || body.upstream_user_id !== record.upstreamUserId || body.upstream_key_id !== record.upstreamKeyId) {
        return sendBillingError(request, reply, invalidRequest("Confirm the exact original event and upstream user/key IDs from the registration."));
      }
      const input = { ...request.params, idempotencyKey: record.idempotencyKey, payloadHash: record.payloadHash,
        upstreamUserId: record.upstreamUserId, upstreamKeyId: record.upstreamKeyId, now: billingNow(options),
        actorId: billingActorTokenPrefix(request)!, requestId: request.id };
      let fenced = false;
      try {
        store.beginExternalSubjectCompensation(input);
        fenced = true;
        if (record.compensationState !== "disabled") {
          const subjectId = deterministicBillingSubjectId(record.provider, record.externalUserId);
          const response = await options.upstreamV2Client.disableUser({ externalUserId: subjectId,
            userId: record.upstreamUserId, reason: "orphan_provisioning_reconciliation",
            idempotencyKey: `medevidence:${subjectId}:disable_user`, signal: AbortSignal.timeout(60_000) });
          if (!response.disabled || response.user.id !== record.upstreamUserId || (response.user.state && response.user.state !== "disabled")) throw serviceUnavailable("Original upstream user disable was not confirmed.");
          store.completeExternalSubjectCompensation({ ...input, now: billingNow(options) });
        }
        return billingSecurityHeaders(reply).send({ disabled: true, phone_reservation_retained: true });
      } catch (error) {
        if (fenced) {
          request.log.error({event: "orphan_compensation_pending", provider: record.provider,
            external_user_id: record.externalUserId, upstream_user_id: record.upstreamUserId, recovery_action: "retry-disable"},
          "Orphan upstream disable is unconfirmed; reconciliation is required.");
          store.recordExternalSubjectCreateFailure({ ...input, errorCode: "orphan_disable_unconfirmed", now: billingNow(options) });
        }
        return sendBillingError(request, reply, toBillingGatewayError(error));
      }
    });

  const realUserIssueJobs =
    options.realUserIssueJobStore ?? new RealUserIssueJobStore({
      now: () => billingNow(options),
      ...(issuancePersistence(options) && options.apiKeyEncryptionSecret ? {
        persistence: issuancePersistence(options)!, encryptionSecret: options.apiKeyEncryptionSecret
      } : {})
    });

  function launchIssuance(jobId: string, publicBaseUrl: string, action: "resume" | "retry-disable"): void {
    const job = realUserIssueJobs.get(jobId)!;
    const deps = buildRealUserIssueDeps(options, publicBaseUrl, () => realUserIssueJobs.assertOwner(jobId), job);
    const run = action === "resume"
      ? runRealUserIssueJob(realUserIssueJobs, jobId, deps, job.input!, true)
      : retryRealUserIssueCompensation(realUserIssueJobs, jobId, deps, true);
    void run.then(() => {
      const finished = realUserIssueJobs.get(jobId)!;
      if (finished.state === "compensation_failed") {
        app.log.error({event: "issuance_compensation_pending", job_id: jobId, subject_id: finished.subjectId,
          error_code: finished.compensationError?.code, recovery_action: "retry-disable"},
        "Upstream disable is unconfirmed; local access is blocked, but upstream credentials may still be valid.");
      }
      recordRealUserIssueAudit(options, {
        subjectId: finished.subjectId, externalUserId: job.externalUserId, jobId,
        actorTokenPrefix: job.actorTokenPrefix, planId: job.input!.planId,
        status: finished.state === "succeeded" ? "ok" : "error",
        errorMessage: finished.compensationError?.message ?? finished.error?.message ?? null, phase: "finished"
      });
    }).catch(() => {
      // Lease loss or persistence failure: do not guess a new state or expose keys.
      app.log.error({ job_id: jobId }, "Issuance worker stopped; inspect durable task before recovery.");
    });
  }

  function startIssuance(request: FastifyRequest, parsed: RealUserIssueInput, publicBaseUrl: string) {
    const actorTokenPrefix = billingActorTokenPrefix(request);
    const job = realUserIssueJobs.create({
      externalUserId: parsed.externalUserId, displayName: parsed.name, phone: parsed.phone,
      actorTokenPrefix, issuanceInput: parsed
    });
    realUserIssueJobs.acquire(job.id);
    recordRealUserIssueAudit(options, {
      subjectId: null, externalUserId: parsed.externalUserId, jobId: job.id, actorTokenPrefix,
      planId: parsed.planId, status: "ok", errorMessage: null, phase: "started"
    });
    launchIssuance(job.id, publicBaseUrl, "resume");
    markIdentityFacts(request, { jobId: job.id, stage: "response" });
    return job;
  }

  const trialUrl = "/gateway/admin/billing/v1/trial-0";
  app.post(trialUrl, billingRouteOptions("issuance_create"), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    const body = request.body;
    if ((!hasExactObjectKeys(body, ["phone"]) && !hasExactObjectKeys(body, ["phone", "name"])) ||
        typeof body.phone !== "string") {
      return sendBillingError(request, reply, invalidRequest("Expected phone and an optional name."));
    }
    const phone = normalizeMainlandChinaPhone(body.phone);
    if (!phone) return sendBillingError(request, reply, invalidRequest("Invalid phone number."));
    const name = body.name === undefined ? "用户" + phone.slice(-4) : requiredString(body.name, "name");
    if (name instanceof GatewayError) return sendBillingError(request, reply, name);
    if (!options.billingStore || options.phoneAuthService?.mode !== "transition") {
      return sendBillingError(request, reply, serviceUnavailable("Phone signup is not configured."));
    }
    try {
      const now = billingNow(options);
      const result = options.billingStore.grantOfflineTrialByPhone(phone, options.phoneAuthService.phoneHash(phone), now);
      const phone_tail = phone.slice(-4);
      if (result.status !== "new_account") {
        markIdentityFacts(request, {subjectId: result.subjectId, stage: "response"});
        return billingSecurityHeaders(reply).send({status: result.status, phone_tail, plan_id: offlineTrialPlanId,
          daily_tokens: offlineTrialDailyTokens, period_end: result.end.toISOString()});
      }
      const ready = realUserIssueReadiness(options);
      if (ready instanceof GatewayError) throw ready;
      if (!realUserIssueJobs.durable) throw serviceUnavailable("Durable issuance storage is required.");
      const job = startIssuance(request, {
        name, phone, externalUserId: defaultExternalUserId(phone), provider: defaultRealUserProvider,
        planId: offlineTrialPlanId, scope: "code", rate: defaultRealUserIssueRate, periodStart: now.toISOString(),
        entitlementEnd: result.end, keyExpiresAt: result.end, requireImageCapability: false
      }, ready.publicBaseUrl);
      return billingSecurityHeaders(reply).code(202).send({status: "processing", phone_tail, job_id: job.id});
    } catch (err) {
      return sendBillingError(request, reply, toBillingGatewayError(err));
    }
  });

  // The normal issuance status response may include a full key. Promotion needs only a receipt.
  app.get<{ Params: { jobId: string } }>(trialUrl + "/:jobId", billingRouteOptions("issuance_get"), async (request, reply) => {
    const authError = billingRoutePreflight(request, reply, options);
    if (authError) return authError;
    const job = realUserIssueJobs.get(request.params.jobId);
    if (!job || job.input?.planId !== offlineTrialPlanId || !job.input.periodStart || job.actorTokenPrefix !== billingActorTokenPrefix(request)) {
      return sendBillingError(request, reply, new GatewayError({code: "issue_job_not_found", httpStatus: 404, message: "Trial job not found."}));
    }
    markIdentityFacts(request, {jobId: job.id, subjectId: job.subjectId, stage: "response"});
    const receipt = {phone_tail: job.phoneTail, job_id: job.id};
    if (job.state === "succeeded" && job.result) {
      return billingSecurityHeaders(reply).send({...receipt, status: "activated", plan_id: job.result.planId,
        daily_tokens: offlineTrialDailyTokens, period_end: job.result.entitlementEnd.toISOString()});
    }
    const processing = ["queued", "running", "compensating"].includes(job.state);
    return billingSecurityHeaders(reply).send({...receipt, status: processing ? "processing" : job.state});
  });

  app.post<{ Body: unknown }>(
    "/gateway/admin/billing/v1/real-user-issue",
    billingRouteOptions("issuance_create"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      const ready = realUserIssueReadiness(options);
      if (ready instanceof GatewayError) {
        return sendBillingError(request, reply, ready);
      }
      if (!realUserIssueJobs.durable) return sendBillingError(request, reply, serviceUnavailable("Durable issuance storage is required."));

      const parsed = parseRealUserIssueRequest(request, options);
      if (parsed instanceof GatewayError) {
        return sendBillingError(request, reply, parsed);
      }

      try {
        const job = startIssuance(request, parsed, ready.publicBaseUrl);
        return billingSecurityHeaders(reply).code(202).send(publicRealUserIssueJob(job, { includeKey: false }));
      } catch (err) {
        return sendBillingError(request, reply, toBillingGatewayError(err));
      }
    }
  );

  app.get<{ Params: { jobId: string } }>(
    "/gateway/admin/billing/v1/real-user-issue/:jobId",
    billingRouteOptions("issuance_get"),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      const job = realUserIssueJobs.get(request.params.jobId);
      if (!job) {
        return sendBillingError(
          request,
          reply,
          new GatewayError({
            code: "issue_job_not_found",
            message: "Issuance job does not exist or has expired.",
            httpStatus: 404
          })
        );
      }
      // The full key is only ever handed back to the token that started the job.
      markIdentityFacts(request, { jobId: job.id, subjectId: job.subjectId, stage: "response" });
      const includeKey = job.actorTokenPrefix === billingActorTokenPrefix(request);
      return billingSecurityHeaders(reply).send(publicRealUserIssueJob(job, { includeKey }));
    }
  );

  for (const action of ["resume", "retry-disable"] as const) {
    app.post<{ Params: { jobId: string }; Body: { acknowledge_review?: boolean } | undefined }>(`/gateway/admin/billing/v1/real-user-issue/:jobId/${action}`,
      billingRouteOptions(action === "resume" ? "issuance_resume" : "issuance_retry_disable"), async (request, reply) => {
        const authError = billingRoutePreflight(request, reply, options);
        if (authError) return authError;
        const ready = realUserIssueReadiness(options);
        if (ready instanceof GatewayError) return sendBillingError(request, reply, ready);
        const job = realUserIssueJobs.get(request.params.jobId);
        if (!job || job.actorTokenPrefix !== billingActorTokenPrefix(request)) {
          return sendBillingError(request, reply, new GatewayError({ code: "issue_job_not_found", message: "Issuance task not found for this operator.", httpStatus: 404 }));
        }
        if (!realUserIssueJobs.durable || !job.input) return sendBillingError(request, reply, serviceUnavailable("This task has no recoverable original input."));
        markIdentityFacts(request, { jobId: job.id, subjectId: job.subjectId });
        try {
          realUserIssueJobs.acquire(job.id, action, request.body?.acknowledge_review === true);
          recordRealUserIssueAudit(options, {
            subjectId: job.subjectId, externalUserId: job.externalUserId, jobId: job.id,
            actorTokenPrefix: job.actorTokenPrefix, planId: job.input.planId,
            status: "ok", errorMessage: null, phase: job.requiresReview ? `reviewed_${action}` : action === "resume" ? "resumed" : "retry_disable"
          });
          launchIssuance(job.id, ready.publicBaseUrl, action);
          return billingSecurityHeaders(reply).code(202).send(publicRealUserIssueJob(realUserIssueJobs.get(job.id)!, { includeKey: false }));
        } catch (error) {
          return sendBillingError(request, reply, toBillingGatewayError(error));
        }
      });
  }

  app.get(
    "/gateway/admin/billing/v1/real-user-issues",
    billingRouteOptions(),
    async (request, reply) => {
      const authError = billingRoutePreflight(request, reply, options);
      if (authError) {
        return authError;
      }
      const jobs = realUserIssueJobs.list(billingActorTokenPrefix(request));
      return billingSecurityHeaders(reply).send({
        jobs: jobs.map((job) => publicRealUserIssueJob(job, { includeKey: false }))
      });
    }
  );

  app.get(
    "/gateway/admin/billing/v1/real-user-issue-ui",
    billingRouteOptions(),
    async (request, reply) => {
      if (!isBillingAdminAuthConfigured(options)) {
        return sendBillingError(
          request,
          reply,
          serviceUnavailable("Real user issuance UI is not configured.")
        );
      }
      return billingPageSecurityHeaders(reply)
        .type("text/html; charset=utf-8")
        .send(
          renderRealUserIssuePage({
            defaultPlanId: defaultRealUserPlanId,
            defaultValidityDays: defaultRealUserValidityDays,
            minValidityDays: minRealUserValidityDays,
            defaultRate: {
              requestsPerMinute: defaultRealUserIssueRate.requestsPerMinute,
              requestsPerDay: defaultRealUserIssueRate.requestsPerDay ?? null,
              concurrentRequests: defaultRealUserIssueRate.concurrentRequests ?? null
            },
            pollIntervalMs: 1500
          })
        );
    }
  );
}

function billingRouteOptions(identityAuditOperation?: IdentityAuditOperation) {
  return {
    config: {
      identityAuditOperation,
      public: true,
      skipRateLimit: true,
      skipObservation: true
    }
  };
}

function billingRoutePreflight(
  request: FastifyRequest,
  reply: FastifyReply,
  options: BillingAdminRouteOptions,
  purpose: "admin" | "wanyi-token-ranking" = "admin"
): FastifyReply | null {
  if (!isBillingAdminAuthConfigured(options)) {
    return sendBillingError(request, reply, serviceUnavailable("Billing admin API is not configured."));
  }
  let authError: GatewayError | null;
  try {
    authError = authenticateBillingAdminRequest(request, options, purpose);
  } catch (err) {
    request.log.error(
      {
        error: sanitizeBillingAdminLogMessage(errorMessage(err))
      },
      "Billing admin token authentication store failed."
    );
    return sendBillingError(request, reply, serviceUnavailable("Billing admin token store failed."));
  }
  if (authError) {
    return sendBillingError(request, reply, authError);
  }
  captureIdentityInput(request);
  if (options.rateLimiter && options.ratePolicy) {
    const permit = options.rateLimiter.acquire({
      scope: "credential",
      key: "billing-admin",
      policy: options.ratePolicy
    });
    if (!("release" in permit)) {
      reply.header("retry-after", String(permit.error.retryAfterSeconds ?? 1));
      return sendBillingError(request, reply, permit.error);
    }
    request.gatewayRateLimitRelease = () => {
      permit.release();
      request.gatewayRateLimitRelease = undefined;
    };
  }
  return null;
}

function authenticateBillingAdminRequest(
  request: FastifyRequest,
  options: BillingAdminRouteOptions,
  purpose: "admin" | "wanyi-token-ranking"
): GatewayError | null {
  const authorization = request.headers.authorization;
  if (!authorization) {
    return new GatewayError({
      code: "missing_credential",
      message: "Billing admin token is required.",
      httpStatus: 401
    });
  }
  const [scheme, token] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return new GatewayError({
      code: "invalid_credential",
      message: "Invalid billing admin token.",
      httpStatus: 401
    });
  }
  const tokenMode = options.tokenMode ?? "hybrid";
  if (tokenMode !== "env" && options.tokenStore) {
    const readerPrefix = extractRankingReaderTokenPrefix(token);
    const prefix = readerPrefix ?? extractBillingAdminTokenPrefix(token);
    if (prefix) {
      const record = options.tokenStore.getBillingAdminTokenByPrefix(prefix);
      if (!record) {
        return invalidBillingAdminToken();
      }
      const now = billingNow(options);
      const verificationError = verifyBillingAdminToken(token, record, now);
      if (verificationError) {
        return verificationError;
      }
      if (readerPrefix && purpose !== "wanyi-token-ranking") {
        return new GatewayError({
          code: "capability_not_allowed",
          message: "This credential can only read the Wanyi token ranking.",
          httpStatus: 403
        });
      }
      if (!record.lastUsedAt || now.getTime() - record.lastUsedAt.getTime() >= 60_000) {
        try {
          options.tokenStore.updateBillingAdminTokenLastUsedAt(prefix, now);
        } catch (err) {
          request.log.warn(
            {
              token_prefix: prefix,
              error: sanitizeBillingAdminLogMessage(errorMessage(err))
            },
            "Billing admin token last_used_at update failed."
          );
        }
      }
      return null;
    }
  }

  if (tokenMode !== "db" && options.access && billingAdminEnvTokenMatches(token, options.access)) {
    return null;
  }

  return invalidBillingAdminToken();
}

function isBillingAdminAuthConfigured(options: BillingAdminRouteOptions): boolean {
  const tokenMode = options.tokenMode ?? "hybrid";
  if (tokenMode === "env") {
    return Boolean(options.access);
  }
  if (tokenMode === "db") {
    return Boolean(options.tokenStore);
  }
  return Boolean(options.access || options.tokenStore);
}

function billingAdminEnvTokenMatches(token: string, access: BillingAdminAccess): boolean {
  return safeEqual(token, access.token) || Boolean(access.nextToken && safeEqual(token, access.nextToken));
}

function invalidBillingAdminToken(): GatewayError {
  return new GatewayError({
    code: "invalid_credential",
    message: "Invalid billing admin token.",
    httpStatus: 401
  });
}

export function sanitizeBillingAdminLogMessage(message: string): string {
  return message
    .replace(/bat_(?:test|live)_[A-Za-z0-9._-]+/g, "bat_<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer <redacted>");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseBillingEntitlementEventRequest(
  request: FastifyRequest
): ApplyBillingEntitlementEventInput | GatewayError {
  const idempotencyKey = headerString(request.headers["idempotency-key"]);
  if (!idempotencyKey || !validateBillingIdempotencyKey(idempotencyKey)) {
    return new GatewayError({
      code: "invalid_request",
      message: "Idempotency-Key is required and must match [A-Za-z0-9._:-]{1,200}.",
      httpStatus: 400
    });
  }

  const body = objectBody(request.body);
  if (body instanceof GatewayError) {
    return body;
  }
  const eventType = body.event_type;
  if (!isBillingEventType(eventType)) {
    return new GatewayError({
      code: "invalid_event_type",
      message: "event_type is not supported.",
      httpStatus: 400
    });
  }
  const applyMode = (body.apply_mode ?? "apply") as BillingApplyMode;
  if (applyMode !== "apply" && applyMode !== "log_only") {
    return invalidRequest("apply_mode must be apply or log_only.");
  }
  const provider = requiredString(body.provider, "provider");
  const externalOrderId = requiredString(body.external_order_id, "external_order_id");
  const subjectId = requiredString(body.subject_id, "subject_id");
  if (provider instanceof GatewayError) {
    return provider;
  }
  if (externalOrderId instanceof GatewayError) {
    return externalOrderId;
  }
  if (subjectId instanceof GatewayError) {
    return subjectId;
  }

  const periodKind = optionalPeriodKind(body.period_kind);
  if (periodKind instanceof GatewayError) {
    return periodKind;
  }
  const periodStart = optionalOffsetDate(body.period_start, "period_start");
  if (periodStart instanceof GatewayError) {
    return periodStart;
  }
  const periodEnd = optionalOffsetDate(body.period_end, "period_end");
  if (periodEnd instanceof GatewayError) {
    return periodEnd;
  }
  const amountMinor = optionalInteger(body.amount_minor, "amount_minor");
  if (amountMinor instanceof GatewayError) {
    return amountMinor;
  }
  const metadata = optionalMetadata(body.metadata);
  if (metadata instanceof GatewayError) {
    return metadata;
  }

  return {
    idempotencyKey,
    eventType,
    applyMode,
    provider,
    externalOrderId,
    externalEventId: optionalString(body.external_event_id),
    subjectId,
    planId: optionalString(body.plan_id),
    periodKind,
    periodStart,
    periodEnd,
    replaceCurrent: body.replace_current === true,
    replaceScheduled: body.replace_scheduled === true,
    replacePaused: body.replace_paused === true,
    entitlementId: optionalString(body.entitlement_id),
    reason: optionalString(body.reason),
    amountMinor,
    currency: optionalCurrency(body.currency),
    metadata,
    payloadHash: billingPayloadHash(body)
  };
}

function parsePreparePhoneAuthIdentity(body: unknown):
  | { phone: string; subjectId: string; unifiedKey: string }
  | GatewayError {
  if (!hasExactObjectKeys(body, ["phone", "subject_id", "unified_key"])) {
    return invalidRequest(
      "Body must contain exactly phone, subject_id and unified_key."
    );
  }
  if (
    typeof body.phone !== "string" ||
    !/^1[3-9][0-9]{9}$/u.test(body.phone) ||
    typeof body.subject_id !== "string" ||
    body.subject_id.length === 0 ||
    body.subject_id.length > 200 ||
    typeof body.unified_key !== "string" ||
    !/^cgu_live_[A-Za-z0-9]{64}$/u.test(body.unified_key)
  ) {
    return invalidRequest("Phone auth identity fields are invalid.");
  }
  return {
    phone: body.phone,
    subjectId: body.subject_id,
    unifiedKey: body.unified_key
  };
}

function parsePhoneAuthIdentityState(
  body: unknown
): "active" | "disabled" | GatewayError {
  if (!hasExactObjectKeys(body, ["state"])) {
    return invalidRequest("Body must contain exactly state.");
  }
  if (body.state !== "active" && body.state !== "disabled") {
    return invalidRequest("state must be active or disabled.");
  }
  return body.state;
}

function hasExactObjectKeys(
  value: unknown,
  expected: readonly string[]
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  const expectedKeys = [...expected].sort();
  return (
    keys.length === expectedKeys.length &&
    keys.every((key, index) => key === expectedKeys[index])
  );
}

function parseCreateSubjectRequest(
  request: FastifyRequest
):
  | {
      idempotencyKey: string;
      provider: string;
      externalUserId: string;
      displayName: string | null;
      phone: string | null;
      scopeAllowlist: Scope[];
      metadata: Record<string, unknown> | null;
      payloadHash: string;
    }
  | GatewayError {
  const idempotencyKey = headerString(request.headers["idempotency-key"]);
  if (!idempotencyKey || !validateBillingIdempotencyKey(idempotencyKey)) {
    return new GatewayError({
      code: "invalid_request",
      message: "Idempotency-Key is required and must match [A-Za-z0-9._:-]{1,200}.",
      httpStatus: 400
    });
  }
  const body = objectBody(request.body);
  if (body instanceof GatewayError) {
    return body;
  }
  const provider = requiredString(body.provider, "provider");
  const externalUserId = requiredString(body.external_user_id, "external_user_id");
  if (provider instanceof GatewayError) {
    return provider;
  }
  if (externalUserId instanceof GatewayError) {
    return externalUserId;
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(externalUserId)) {
    return new GatewayError({
      code: "invalid_external_user_id",
      message: "external_user_id must match [A-Za-z0-9._-]{1,128}.",
      httpStatus: 400
    });
  }
  const scopeAllowlist = parseScopeAllowlist(body.scope_allowlist);
  if (scopeAllowlist instanceof GatewayError) {
    return scopeAllowlist;
  }
  const metadata = optionalMetadata(body.metadata);
  if (metadata instanceof GatewayError) {
    return metadata;
  }
  const phone = body.phone === undefined ? null
    : typeof body.phone === "string" ? normalizeMainlandChinaPhone(body.phone) : null;
  if (body.phone !== undefined && !phone) {
    return invalidRequest("phone must be a supported mainland China phone number.");
  }
  return {
    idempotencyKey,
    provider,
    externalUserId,
    displayName: optionalString(body.display_name),
    phone,
    scopeAllowlist,
    metadata,
    payloadHash: billingPayloadHash(body)
  };
}

function parseRotateSubjectRequest(
  request: FastifyRequest<{ Params: { subjectId: string } }>
):
  | {
      idempotencyKey: string;
      subjectId: string;
      reason: string | null;
      revokePrevious: boolean;
      gracePeriodSeconds: number;
      payloadHash: string;
    }
  | GatewayError {
  const idempotencyKey = headerString(request.headers["idempotency-key"]);
  if (!idempotencyKey || !validateBillingIdempotencyKey(idempotencyKey)) {
    return new GatewayError({
      code: "invalid_request",
      message: "Idempotency-Key is required and must match [A-Za-z0-9._:-]{1,200}.",
      httpStatus: 400
    });
  }
  const body = objectBody(request.body ?? {});
  if (body instanceof GatewayError) {
    return body;
  }
  const gracePeriodSeconds = optionalInteger(body.grace_period_seconds, "grace_period_seconds");
  if (gracePeriodSeconds instanceof GatewayError) {
    return gracePeriodSeconds;
  }
  if (gracePeriodSeconds !== null && (gracePeriodSeconds < 0 || gracePeriodSeconds > 3600)) {
    return invalidRequest("grace_period_seconds must be between 0 and 3600.");
  }
  return {
    idempotencyKey,
    subjectId: request.params.subjectId,
    reason: optionalString(body.reason),
    revokePrevious: body.revoke_previous !== false,
    gracePeriodSeconds: gracePeriodSeconds ?? 0,
    payloadHash: billingPayloadHash({
      subject_id: request.params.subjectId,
      ...body
    })
  };
}

function parseDisableSubjectRequest(
  request: FastifyRequest<{ Params: { subjectId: string } }>
):
  | {
      idempotencyKey: string;
      subjectId: string;
      reason: string | null;
      payloadHash: string;
    }
  | GatewayError {
  const idempotencyKey = headerString(request.headers["idempotency-key"]);
  if (!idempotencyKey || !validateBillingIdempotencyKey(idempotencyKey)) {
    return new GatewayError({
      code: "invalid_request",
      message: "Idempotency-Key is required and must match [A-Za-z0-9._:-]{1,200}.",
      httpStatus: 400
    });
  }
  const body = objectBody(request.body ?? {});
  if (body instanceof GatewayError) {
    return body;
  }
  return {
    idempotencyKey,
    subjectId: request.params.subjectId,
    reason: optionalString(body.reason),
    payloadHash: billingPayloadHash({
      subject_id: request.params.subjectId,
      ...body
    })
  };
}

function parseBillingQuotaResetRequest(
  request: FastifyRequest<{ Params: { subjectId: string } }>
):
  | {
      subjectId: string;
      credentialPrefix: string | null;
      requestWindows: RateLimitResetWindow[];
      tokenWindows: TokenWindowKind[];
      reason: string | null;
    }
  | GatewayError {
  const body = objectBody(request.body ?? {});
  if (body instanceof GatewayError) {
    return body;
  }
  const requestWindows = parseWindowList(
    body.request_windows,
    ["minute", "day"],
    ["day"],
    "request_windows"
  );
  if (requestWindows instanceof GatewayError) {
    return requestWindows;
  }
  const tokenWindows = parseWindowList(
    body.token_windows,
    ["minute", "day", "month"],
    ["day"],
    "token_windows"
  );
  if (tokenWindows instanceof GatewayError) {
    return tokenWindows;
  }
  if (requestWindows.length === 0 && tokenWindows.length === 0) {
    return invalidRequest("At least one request or token window must be selected.");
  }
  return {
    subjectId: request.params.subjectId,
    credentialPrefix: optionalString(body.credential_prefix),
    requestWindows: requestWindows as RateLimitResetWindow[],
    tokenWindows: tokenWindows as TokenWindowKind[],
    reason: optionalString(body.reason)
  };
}

function parseWindowList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T[],
  field: string
): T[] | GatewayError {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (!Array.isArray(value)) {
    return invalidRequest(`${field} must be an array.`);
  }
  const windows: T[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !allowed.includes(item as T)) {
      return invalidRequest(`${field} contains an unsupported window.`);
    }
    if (!windows.includes(item as T)) {
      windows.push(item as T);
    }
  }
  return windows;
}

function parseScopeAllowlist(value: unknown): Scope[] | GatewayError {
  if (value === undefined || value === null) {
    return ["code"];
  }
  if (!Array.isArray(value) || value.length === 0) {
    return invalidRequest("scope_allowlist must be a non-empty array.");
  }
  const scopes: Scope[] = [];
  for (const item of value) {
    if (item !== "code" && item !== "medical") {
      return invalidRequest("scope_allowlist can only contain code or medical.");
    }
    if (!scopes.includes(item)) {
      scopes.push(item);
    }
  }
  return scopes;
}

function parseUsageQuery(
  query: BillingUsageQuery
): {
  subjectId: string;
  from: Date;
  to: Date;
  groupBy: BillingUsageGroupBy;
  publicModelId?: string;
  limit?: number;
  cursor?: string;
} | GatewayError {
  const subjectId = requiredString(query.subject_id, "subject_id");
  if (subjectId instanceof GatewayError) {
    return subjectId;
  }
  const from = requiredOffsetDate(query.from, "from");
  if (from instanceof GatewayError) {
    return from;
  }
  const to = requiredOffsetDate(query.to, "to");
  if (to instanceof GatewayError) {
    return to;
  }
  if (to.getTime() <= from.getTime()) {
    return invalidRequest("to must be after from.");
  }
  if (to.getTime() - from.getTime() > 90 * 24 * 60 * 60 * 1000) {
    return invalidRequest("usage query range cannot exceed 90 days.");
  }
  const groupBy = (query.group_by ?? "day") as BillingUsageGroupBy;
  if (groupBy !== "day" && groupBy !== "month" && groupBy !== "none" && groupBy !== "model") {
    return invalidRequest("group_by must be day, month, none, or model.");
  }
  return {
    subjectId,
    from,
    to,
    groupBy,
    publicModelId: optionalString(query.public_model_id) ?? undefined,
    limit: parseLimit(query.limit, 90),
    cursor: optionalString(query.cursor) ?? undefined
  };
}

function publicApplyResult(result: ApplyBillingEntitlementEventResult) {
  return {
    applied: result.applied,
    idempotent_replay: result.idempotentReplay,
    billing_event: publicBillingEvent(result.billingEvent, false),
    subject_id: result.subjectId,
    ...(result.plan
      ? {
          plan: {
            id: result.plan.id,
            display_name: result.plan.displayName
          }
        }
      : {}),
    ...(result.entitlement ? { entitlement: publicEntitlement(result.entitlement) } : {}),
    cancelled_entitlement_ids: result.cancelledEntitlementIds
  };
}

function publicBillingEvent(event: BillingEventRecord, includeIdempotency = true) {
  return {
    id: event.id,
    ...(includeIdempotency ? { idempotency_key: event.idempotencyKey } : {}),
    provider: event.provider,
    external_order_id: event.externalOrderId,
    external_event_id: event.externalEventId,
    event_type: event.eventType,
    apply_mode: event.applyMode,
    status: event.status,
    subject_id: event.subjectId,
    plan_id: event.planId,
    entitlement_id: event.entitlementId,
    amount_minor: event.amountMinor,
    currency: event.currency,
    period_kind: event.periodKind,
    period_start: event.periodStart?.toISOString() ?? null,
    period_end: event.periodEnd?.toISOString() ?? null,
    applied_at: event.appliedAt?.toISOString() ?? null,
    error_message: event.errorMessage,
    created_at: event.createdAt.toISOString()
  };
}

function publicPlan(plan: Plan) {
  return {
    id: plan.id,
    display_name: plan.displayName,
    state: plan.state,
    scope_allowlist: plan.scopeAllowlist,
    token_policy: publicTokenPolicy(plan.policy),
    feature_policy: publicFeaturePolicy(plan.featurePolicy)
  };
}

function publicEntitlement(entitlement: Entitlement) {
  return {
    id: entitlement.id,
    plan_id: entitlement.planId,
    state: entitlement.state,
    period_kind: entitlement.periodKind,
    period_start: entitlement.periodStart.toISOString(),
    period_end: entitlement.periodEnd?.toISOString() ?? null,
    scope_allowlist: entitlement.scopeAllowlist,
    token_policy: publicTokenPolicy(entitlement.policySnapshot),
    feature_policy: publicFeaturePolicy(entitlement.featurePolicySnapshot)
  };
}

function publicUsageResult(
  result: BillingUsageReportResult,
  publicModels: BillingPublicModel[] | undefined
) {
  return {
    subject_id: result.subjectId,
    from: result.from.toISOString(),
    to: result.to.toISOString(),
    group_by: result.groupBy,
    rows: result.rows.map((row) => ({
      period_start: row.periodStart?.toISOString() ?? null,
      ...(row.publicModelId !== undefined
        ? {
            public_model_id: row.publicModelId,
            model_display_name: modelDisplayName(row.publicModelId, publicModels)
          }
        : {}),
      request_count: row.requestCount,
      success_count: row.successCount,
      error_count: row.errorCount,
      prompt_tokens: row.promptTokens,
      completion_tokens: row.completionTokens,
      total_tokens: row.totalTokens,
      estimated_tokens: row.estimatedTokens
    })),
    next_cursor: result.nextCursor
  };
}

function billingPublicModels(publicModels: BillingPublicModel[] | undefined): BillingPublicModel[] {
  // Max is still a historical reporting category. Current aliases belong to the live registry.
  const models = (publicModels ?? []).filter(model => !(model.id === "medcode" && model.displayName === "Max"));
  return models.some(model => model.id === "max")
    ? models
    : [{ id: "max", displayName: "Max", aliases: [] }, ...models];
}

function renderBillingUsagePage(input: { publicModels: BillingPublicModel[] }): string {
  const models = input.publicModels.map((model) => ({
    id: model.id,
    displayName: model.displayName
  }));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Billing Usage</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --panel: #ffffff;
      --line: #d9dee7;
      --line-strong: #aeb8c8;
      --text: #141821;
      --muted: #5b6574;
      --accent: #1459b8;
      --accent-dark: #0e438c;
      --ok: #067647;
      --bad: #b42318;
      --warn-bg: #fff6df;
      --warn-line: #edc967;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 22px;
      border-bottom: 1px solid var(--line);
      background: var(--panel);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    h1 {
      margin: 0;
      font-size: 20px;
      line-height: 1.2;
      font-weight: 700;
      letter-spacing: 0;
    }
    main {
      width: min(1480px, 100%);
      margin: 0 auto;
      padding: 16px 22px 30px;
    }
    .token {
      display: grid;
      grid-template-columns: auto minmax(260px, 360px);
      gap: 10px;
      align-items: center;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }
    .toolbar {
      display: grid;
      grid-template-columns: minmax(220px, 1.3fr) 150px 150px 150px minmax(150px, 190px) 96px auto;
      gap: 10px;
      align-items: end;
      padding: 14px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
    }
    label {
      display: grid;
      gap: 5px;
      min-width: 0;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }
    input, select, button {
      height: 36px;
      min-width: 0;
      border: 1px solid var(--line-strong);
      border-radius: 6px;
      background: #fff;
      color: var(--text);
      font: inherit;
      font-size: 14px;
      letter-spacing: 0;
    }
    input, select { padding: 0 10px; width: 100%; }
    button {
      padding: 0 14px;
      border-color: var(--accent);
      background: var(--accent);
      color: #fff;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
    }
    button:hover { background: var(--accent-dark); }
    button:disabled {
      cursor: progress;
      opacity: 0.72;
    }
    .quick {
      display: flex;
      gap: 6px;
      align-items: end;
      height: 36px;
    }
    .quick button {
      width: 42px;
      padding: 0;
      border-color: var(--line-strong);
      background: #fff;
      color: var(--text);
      font-size: 12px;
      font-weight: 700;
    }
    .quick button:hover { background: #eef3fa; }
    .custom-model { display: none; }
    .custom-model.visible { display: grid; }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      padding: 12px 2px;
      color: var(--muted);
      font-size: 13px;
    }
    .meta strong { color: var(--text); }
    .status-ok { color: var(--ok); }
    .status-bad { color: var(--bad); }
    .notice {
      margin: 0 0 12px;
      padding: 10px 12px;
      border: 1px solid var(--warn-line);
      border-radius: 6px;
      background: var(--warn-bg);
      color: #684b00;
      font-size: 14px;
    }
    .notice.bad {
      border-color: #efb5ae;
      background: #fff1ef;
      color: var(--bad);
    }
    .summary {
      display: grid;
      grid-template-columns: repeat(6, minmax(120px, 1fr));
      gap: 1px;
      margin-bottom: 14px;
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--line);
    }
    .metric {
      min-height: 76px;
      padding: 12px;
      background: var(--panel);
    }
    .metric span {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }
    .metric strong {
      display: block;
      margin-top: 8px;
      overflow-wrap: anywhere;
      font-size: 22px;
      line-height: 1.1;
      font-weight: 750;
    }
    .chart {
      margin-bottom: 14px;
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      background: var(--panel);
    }
    .chart-row {
      display: grid;
      grid-template-columns: 180px 1fr 120px;
      gap: 10px;
      align-items: center;
      padding: 9px 12px;
      border-bottom: 1px solid var(--line);
      font-size: 13px;
    }
    .chart-row:last-child { border-bottom: 0; }
    .bar-track {
      height: 10px;
      overflow: hidden;
      border-radius: 999px;
      background: #e8edf4;
    }
    .bar {
      height: 100%;
      min-width: 2px;
      background: linear-gradient(90deg, #1459b8, #2d7d56);
    }
    .table-wrap {
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
    }
    table {
      width: 100%;
      min-width: 1080px;
      border-collapse: collapse;
      table-layout: fixed;
    }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
      vertical-align: top;
      text-align: right;
      font-size: 13px;
    }
    th {
      position: sticky;
      top: 0;
      z-index: 1;
      background: #f0f3f7;
      color: #3c4655;
      font-size: 12px;
      font-weight: 750;
    }
    th:first-child, td:first-child,
    th:nth-child(2), td:nth-child(2) {
      text-align: left;
    }
    tbody tr:hover { background: #f7fbff; }
    .period { width: 170px; }
    .model { width: 170px; }
    .number {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .muted { color: var(--muted); }
    .hidden { display: none; }
    @media (max-width: 1120px) {
      header {
        align-items: stretch;
        flex-direction: column;
      }
      .token {
        grid-template-columns: 1fr;
      }
      .toolbar {
        grid-template-columns: 1fr 1fr;
      }
      .summary {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      main { padding: 12px; }
    }
  </style>
</head>
<body>
  <header>
    <h1>Billing Usage</h1>
    <a href="/gateway/admin/billing/v1/token-dashboard-ui" style="color:inherit">Token 消耗看板</a>
    <a href="/gateway/admin/billing/v1/token-ranking-ui" style="color:inherit">万怡 Token 排行导出</a>
    <a href="/gateway/admin/billing/v1/trial-orders-ui" style="color:inherit">小店试用统计</a>
    <label class="token">Billing token
      <input id="token" type="password" autocomplete="off" placeholder="Paste billing admin token">
    </label>
  </header>
  <main>
    <section class="toolbar">
      <label>Subject ID
        <input id="subjectId" autocomplete="off" placeholder="subj_...">
      </label>
      <label>From
        <input id="from" type="date">
      </label>
      <label>To
        <input id="to" type="date">
      </label>
      <label>Group
        <select id="groupBy">
          <option value="model">model</option>
          <option value="day">day</option>
          <option value="month">month</option>
          <option value="none">none</option>
        </select>
      </label>
      <label>Model
        <select id="model"></select>
      </label>
      <label id="customModelWrap" class="custom-model">Custom
        <input id="customModel" autocomplete="off" placeholder="model id">
      </label>
      <div class="quick" aria-label="range shortcuts">
        <button type="button" data-range="7">7d</button>
        <button type="button" data-range="30">30d</button>
        <button type="button" data-range="90">90d</button>
      </div>
      <button id="refresh" type="button">Refresh</button>
    </section>
    <div class="meta">
      <span>Status: <strong id="status">idle</strong></span>
      <span>Rows: <strong id="rowCount">0</strong></span>
      <span>Generated: <strong id="generated">-</strong></span>
    </div>
    <div class="notice" id="notice" hidden></div>
    <section class="summary" id="summary"></section>
    <section class="chart hidden" id="chart"></section>
    <section class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="period">Period</th>
            <th class="model">Model</th>
            <th>Requests</th>
            <th>Success</th>
            <th>Errors</th>
            <th>Prompt</th>
            <th>Completion</th>
            <th>Total</th>
            <th>Estimated</th>
          </tr>
        </thead>
        <tbody id="rows"></tbody>
      </table>
    </section>
  </main>
  <script>
    const knownModels = ${JSON.stringify(models)};
    const els = {
      token: document.getElementById("token"),
      subjectId: document.getElementById("subjectId"),
      from: document.getElementById("from"),
      to: document.getElementById("to"),
      groupBy: document.getElementById("groupBy"),
      model: document.getElementById("model"),
      customModelWrap: document.getElementById("customModelWrap"),
      customModel: document.getElementById("customModel"),
      refresh: document.getElementById("refresh"),
      status: document.getElementById("status"),
      rowCount: document.getElementById("rowCount"),
      generated: document.getElementById("generated"),
      notice: document.getElementById("notice"),
      summary: document.getElementById("summary"),
      chart: document.getElementById("chart"),
      rows: document.getElementById("rows")
    };
    const numberFormat = new Intl.NumberFormat();
    init();

    function init() {
      els.token.value = sessionStorage.getItem("gatewayBillingAdminToken") || "";
      els.subjectId.value = localStorage.getItem("gatewayBillingSubjectId") || "";
      els.token.addEventListener("input", () => sessionStorage.setItem("gatewayBillingAdminToken", els.token.value));
      els.subjectId.addEventListener("input", () => localStorage.setItem("gatewayBillingSubjectId", els.subjectId.value));
      initDates(30);
      renderModelOptions();
      els.model.addEventListener("change", () => {
        els.customModelWrap.classList.toggle("visible", els.model.value === "__custom__");
        if (els.model.value !== "__custom__") load();
      });
      els.customModel.addEventListener("keydown", (event) => {
        if (event.key === "Enter") load();
      });
      for (const button of document.querySelectorAll("[data-range]")) {
        button.addEventListener("click", () => {
          initDates(Number(button.getAttribute("data-range")));
          load();
        });
      }
      for (const control of [els.from, els.to, els.groupBy]) {
        control.addEventListener("change", () => load());
      }
      els.refresh.addEventListener("click", () => load());
      if (els.token.value && els.subjectId.value) {
        load();
      } else {
        renderEmpty();
      }
    }

    function renderModelOptions() {
      const options = [{ id: "", displayName: "All models" }, ...knownModels, { id: "__custom__", displayName: "Custom" }];
      els.model.innerHTML = options.map((model) =>
        "<option value=\\"" + escapeAttr(model.id) + "\\">" + escapeHtml(model.displayName + (model.id && model.id !== model.displayName ? " (" + model.id + ")" : "")) + "</option>"
      ).join("");
    }

    async function load() {
      const token = els.token.value.trim();
      const subjectId = els.subjectId.value.trim();
      if (!token) {
        setStatus("missing token", false);
        showNotice("Billing admin token required.", false);
        els.token.focus();
        renderEmpty();
        return;
      }
      if (!subjectId) {
        setStatus("missing subject", false);
        showNotice("Subject ID required.", false);
        els.subjectId.focus();
        renderEmpty();
        return;
      }
      const params = new URLSearchParams();
      params.set("subject_id", subjectId);
      params.set("from", dateInputToIso(els.from.value));
      params.set("to", dateInputToIso(els.to.value));
      params.set("group_by", els.groupBy.value);
      const model = selectedModelId();
      if (model) params.set("public_model_id", model);

      setStatus("loading", true);
      showNotice("", true);
      els.refresh.disabled = true;
      els.refresh.textContent = "Loading";
      try {
        const response = await fetch("/gateway/admin/billing/v1/usage?" + params.toString(), {
          headers: { authorization: "Bearer " + token },
          cache: "no-store"
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.error && payload.error.message ? payload.error.message : "request failed");
        }
        renderUsage(payload);
        setStatus("ok", true);
      } catch (error) {
        setStatus(error.message || String(error), false);
        showNotice(error.message || String(error), false);
      } finally {
        els.refresh.disabled = false;
        els.refresh.textContent = "Refresh";
      }
    }

    function renderUsage(payload) {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      els.rowCount.textContent = String(rows.length);
      els.generated.textContent = formatDateTime(new Date());
      renderSummary(rows);
      renderChart(rows, payload.group_by);
      els.rows.innerHTML = rows.length
        ? rows.map(renderRow).join("")
        : "<tr><td colspan=\\"9\\" class=\\"muted\\">No usage rows match the current filters.</td></tr>";
    }

    function renderSummary(rows) {
      const totals = rows.reduce((acc, row) => {
        acc.requests += num(row.request_count);
        acc.success += num(row.success_count);
        acc.errors += num(row.error_count);
        acc.prompt += num(row.prompt_tokens);
        acc.completion += num(row.completion_tokens);
        acc.total += num(row.total_tokens);
        acc.estimated += num(row.estimated_tokens);
        return acc;
      }, { requests: 0, success: 0, errors: 0, prompt: 0, completion: 0, total: 0, estimated: 0 });
      const metrics = [
        ["Requests", totals.requests],
        ["Success", totals.success],
        ["Errors", totals.errors],
        ["Prompt", totals.prompt],
        ["Completion", totals.completion],
        ["Total tokens", totals.total],
        ["Estimated", totals.estimated]
      ];
      els.summary.innerHTML = metrics.map(([label, value]) =>
        "<div class=\\"metric\\"><span>" + escapeHtml(label) + "</span><strong>" + formatNumber(value) + "</strong></div>"
      ).join("");
    }

    function renderChart(rows, groupBy) {
      if (!rows.length) {
        els.chart.classList.add("hidden");
        els.chart.innerHTML = "";
        return;
      }
      const max = Math.max(...rows.map((row) => num(row.total_tokens)), 1);
      els.chart.classList.remove("hidden");
      els.chart.innerHTML = rows.slice(0, 20).map((row) => {
        const value = num(row.total_tokens);
        const pct = Math.max(1, Math.round((value / max) * 100));
        const label = groupBy === "model"
          ? modelLabel(row)
          : periodLabel(row.period_start) + (row.public_model_id ? " / " + modelLabel(row) : "");
        return "<div class=\\"chart-row\\">" +
          "<div>" + escapeHtml(label) + "</div>" +
          "<div class=\\"bar-track\\"><div class=\\"bar\\" style=\\"width:" + pct + "%\\"></div></div>" +
          "<div class=\\"number\\">" + formatNumber(value) + "</div>" +
        "</div>";
      }).join("");
    }

    function renderRow(row) {
      return "<tr>" +
        "<td>" + escapeHtml(periodLabel(row.period_start)) + "</td>" +
        "<td>" + escapeHtml(modelLabel(row)) + "</td>" +
        numberCell(row.request_count) +
        numberCell(row.success_count) +
        numberCell(row.error_count) +
        numberCell(row.prompt_tokens) +
        numberCell(row.completion_tokens) +
        numberCell(row.total_tokens) +
        numberCell(row.estimated_tokens) +
      "</tr>";
    }

    function renderEmpty() {
      els.rowCount.textContent = "0";
      els.generated.textContent = "-";
      renderSummary([]);
      els.chart.classList.add("hidden");
      els.chart.innerHTML = "";
      els.rows.innerHTML = "<tr><td colspan=\\"9\\" class=\\"muted\\">No usage loaded.</td></tr>";
    }

    function numberCell(value) {
      return "<td class=\\"number\\">" + formatNumber(value) + "</td>";
    }

    function selectedModelId() {
      if (els.model.value === "__custom__") {
        return els.customModel.value.trim();
      }
      return els.model.value;
    }

    function initDates(days) {
      const to = new Date();
      to.setUTCDate(to.getUTCDate() + 1);
      const from = new Date(to);
      from.setUTCDate(from.getUTCDate() - days);
      els.from.value = toDateInput(from);
      els.to.value = toDateInput(to);
    }

    function toDateInput(date) {
      return date.toISOString().slice(0, 10);
    }

    function dateInputToIso(value) {
      return value + "T00:00:00.000Z";
    }

    function modelLabel(row) {
      if (row.model_display_name && row.public_model_id && row.model_display_name !== row.public_model_id) {
        return row.model_display_name + " (" + row.public_model_id + ")";
      }
      return row.public_model_id || "-";
    }

    function periodLabel(value) {
      return value ? value.slice(0, 10) : "Total";
    }

    function num(value) {
      return Number.isFinite(Number(value)) ? Number(value) : 0;
    }

    function formatNumber(value) {
      return numberFormat.format(num(value));
    }

    function formatDateTime(value) {
      return new Intl.DateTimeFormat(undefined, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      }).format(value);
    }

    function setStatus(text, ok) {
      els.status.textContent = text;
      els.status.className = ok ? "status-ok" : "status-bad";
    }

    function showNotice(text, ok) {
      if (!text) {
        els.notice.hidden = true;
        els.notice.textContent = "";
        return;
      }
      els.notice.hidden = false;
      els.notice.className = ok ? "notice" : "notice bad";
      els.notice.textContent = text;
    }

    function escapeHtml(value) {
      return String(value).replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\\"": "&quot;",
        "'": "&#39;"
      }[char]));
    }

    function escapeAttr(value) {
      return escapeHtml(value).replace(/\\n/g, " ");
    }
  </script>
</body>
</html>`;
}

function modelDisplayName(
  publicModelId: string | null | undefined,
  publicModels: BillingPublicModel[] | undefined
): string | null {
  if (!publicModelId) {
    return publicModelId ?? null;
  }
  const model = publicModels?.find((candidate) => candidate.id === publicModelId);
  return model?.displayName ?? publicModelId;
}

function resolveQuotaResetCredentials(
  store: AccessCredentialStore,
  subjectId: string,
  credentialPrefix: string | null,
  now: Date
): AccessCredentialRecord[] | GatewayError {
  if (credentialPrefix) {
    const credential = store.getAccessCredentialByPrefix(credentialPrefix);
    if (!credential || credential.subjectId !== subjectId || !isCredentialActive(credential, now)) {
      return credentialNotFound();
    }
    return [credential];
  }

  const credentials = store
    .listAccessCredentials({ subjectId, includeRevoked: false })
    .filter((credential) => isCredentialActive(credential, now));
  if (credentials.length === 0) {
    return credentialNotFound();
  }
  return credentials;
}

function resetRequestQuota(
  options: BillingAdminRouteOptions,
  credentials: AccessCredentialRecord[],
  windows: RateLimitResetWindow[]
) {
  if (windows.length === 0) {
    return {
      status: "skipped",
      reason: "no_request_windows",
      windows
    };
  }
  if (!options.credentialRateLimiter?.reset) {
    throw serviceUnavailable("Request quota reset is not configured.");
  }

  return {
    status: "reset",
    windows,
    credentials: credentials.map((credential) => ({
      credential_id: credential.id,
      credential_prefix: credential.prefix,
      reset: publicRateLimitResetResult(
        options.credentialRateLimiter!.reset!({
          key: credential.credentialClass === "desktop" ? options.desktopRateKey?.(credential.subjectId) ?? credential.id : credential.id,
          windows
        })
      )
    }))
  };
}

async function resetTokenQuota(
  options: BillingAdminRouteOptions,
  credential: AccessCredentialRecord,
  windows: TokenWindowKind[],
  now: Date
) {
  if (windows.length === 0) {
    return {
      status: "skipped",
      reason: "no_token_windows",
      windows
    };
  }
  if (!options.tokenBudgetLimiter?.resetUsage) {
    throw serviceUnavailable("Token quota reset is not configured.");
  }

  const context = tokenResetContext(options, credential, now);
  if (!context) {
    return {
      status: "skipped",
      reason: "no_token_policy",
      windows
    };
  }

  const result = await options.tokenBudgetLimiter.resetUsage({
    subjectId: credential.subjectId,
    entitlementId: context.entitlementId,
    entitlementPeriodStart: context.entitlementPeriodStart,
    entitlementPeriodEnd: context.entitlementPeriodEnd,
    policy: context.policy,
    windows,
    now
  });
  return {
    status: "reset",
    source: result.before.source,
    entitlement_id: context.entitlementId,
    windows: result.windows,
    expired_reservations: result.expiredReservations,
    usage_before: publicTokenUsage(result.before),
    usage_after: publicTokenUsage(result.after)
  };
}

function tokenResetContext(
  options: BillingAdminRouteOptions,
  credential: AccessCredentialRecord,
  now: Date
): {
  entitlementId: string | null;
  entitlementPeriodStart: Date | null;
  entitlementPeriodEnd: Date | null;
  policy: TokenLimitPolicy;
} | null {
  const access = options.planEntitlementStore?.entitlementAccessForSubject(credential.subjectId, now);
  if (access?.status === "active") {
    return {
      entitlementId: access.entitlement.id,
      entitlementPeriodStart: access.entitlement.periodStart,
      entitlementPeriodEnd: access.entitlement.periodEnd,
      policy: mergeEntitlementTokenPolicy(
        access.entitlement.policySnapshot,
        credential.rate.token ?? null
      )
    };
  }
  if (credential.rate.token) {
    return {
      entitlementId: null,
      entitlementPeriodStart: null,
      entitlementPeriodEnd: null,
      policy: credential.rate.token
    };
  }
  return null;
}

function publicRateLimitResetResult(result: RateLimitResetResult) {
  return {
    found: result.found,
    windows: result.windows,
    before: result.before ? publicRateLimitResetSnapshot(result.before) : null,
    after: result.after ? publicRateLimitResetSnapshot(result.after) : null
  };
}

function publicRateLimitResetSnapshot(snapshot: RateLimitResetResult["before"]) {
  if (!snapshot) {
    return null;
  }
  return {
    minute_window: snapshot.minuteWindow,
    minute_count: snapshot.minuteCount,
    day_window: snapshot.dayWindow,
    day_count: snapshot.dayCount,
    active: snapshot.active
  };
}

function recordBillingQuotaResetAudit(
  options: BillingAdminRouteOptions,
  parsed: {
    subjectId: string;
    credentialPrefix: string | null;
    requestWindows: RateLimitResetWindow[];
    tokenWindows: TokenWindowKind[];
    reason: string | null;
  },
  status: "ok" | "error",
  errorMessage: string | null,
  params: Record<string, unknown> | null = null
): void {
  if (!options.adminAuditStore) {
    return;
  }
  try {
    options.adminAuditStore.insertAdminAuditEvent({
      id: `audit_${randomUUID()}`,
      action: "quota-reset",
      targetUserId: parsed.subjectId,
      targetCredentialId: null,
      targetCredentialPrefix: parsed.credentialPrefix,
      status,
      params: params ?? {
        credential_prefix: parsed.credentialPrefix,
        request_windows: parsed.requestWindows,
        token_windows: parsed.tokenWindows,
        reason: parsed.reason
      },
      errorMessage,
      createdAt: billingNow(options)
    });
  } catch {
    // Do not fail the reset after quota state has already been changed.
  }
}

function isCredentialActive(credential: AccessCredentialRecord, now: Date): boolean {
  return !credential.revokedAt && credential.expiresAt.getTime() > now.getTime();
}

const realUserIssueTimeoutMs = 45_000;
const realUserDesktopPublicModelIds = desktopPublicModelIds;

function billingActorTokenPrefix(request: FastifyRequest): string | null {
  const authorization = request.headers.authorization;
  if (!authorization) {
    return null;
  }
  const [scheme, token] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return null;
  }
  // Active and next env tokens are distinct owners, without storing either secret.
  return extractBillingAdminTokenPrefix(token) ?? `env:${createHash("sha256").update(token).digest("hex")}`;
}

function issuancePersistence(options: BillingAdminRouteOptions): IssuanceTaskStore | undefined {
  const candidate = options.billingStore as (BillingAdminStore & Partial<IssuanceTaskStore>) | undefined;
  return candidate && [candidate.insertIssuanceTask, candidate.getIssuanceTask, candidate.listIssuanceTasks,
    candidate.claimIssuanceTask, candidate.saveIssuanceTask, candidate.releaseIssuanceTask].every(fn => typeof fn === "function")
    ? candidate as BillingAdminStore & IssuanceTaskStore : undefined;
}

function realUserIssueReadiness(
  options: BillingAdminRouteOptions
): { publicBaseUrl: string } | GatewayError {
  if (!options.billingStore) {
    return serviceUnavailable("Billing subject store is not configured.");
  }
  if (!options.planEntitlementStore) {
    return serviceUnavailable("Billing plan store is not configured.");
  }
  if (!options.credentialStore) {
    return serviceUnavailable("Gateway credential store is not configured.");
  }
  if (!options.subjectMetadataStore) {
    return serviceUnavailable("Subject metadata store is not configured.");
  }
  if (!options.upstreamV2Client) {
    return serviceUnavailable("MedEvidence v2 provisioning is not configured.");
  }
  if (!options.apiKeyEncryptionSecret) {
    return serviceUnavailable("Gateway API key encryption secret is not configured.");
  }
  if (!options.externalIdentityStore) {
    return serviceUnavailable("External identity coordination is not configured.");
  }
  if (!options.unifiedKeyRecoverySecret || options.phoneAuthService?.mode !== "transition") {
    return serviceUnavailable(
      "Phone auth and unified key recovery must be configured before real-user issuance."
    );
  }
  const publicBaseUrl = options.publicBaseUrl?.trim().replace(/\/+$/, "");
  if (!publicBaseUrl) {
    return serviceUnavailable(
      "GATEWAY_PUBLIC_BASE_URL must be configured before real-user issuance."
    );
  }
  return { publicBaseUrl };
}

function parseRealUserIssueRequest(
  request: FastifyRequest,
  options: BillingAdminRouteOptions
): RealUserIssueInput | GatewayError {
  const body = objectBody(request.body);
  if (body instanceof GatewayError) {
    return body;
  }
  const name = requiredString(body.name, "name");
  if (name instanceof GatewayError) {
    return name;
  }
  const rawPhone = requiredString(body.phone, "phone");
  if (rawPhone instanceof GatewayError) {
    return rawPhone;
  }
  const phone = normalizeMainlandChinaPhone(rawPhone);
  if (!phone) {
    return invalidRealUserIssueRequest(
      "phone must be a supported mainland China mobile number (11 digits or +86 followed by 11 digits)."
    );
  }
  const externalUserId = optionalString(body.external_user_id) ?? defaultExternalUserId(phone);
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(externalUserId)) {
    return invalidRealUserIssueRequest("external_user_id must match [A-Za-z0-9._-]{1,128}.");
  }

  const planId = optionalString(body.plan_id) ?? defaultRealUserPlanId;
  const plan = options.planEntitlementStore?.getPlan(planId) ?? null;
  if (!plan) {
    return invalidRealUserIssueRequest(`Plan does not exist: ${planId}`);
  }
  if (plan.state !== "active") {
    return invalidRealUserIssueRequest(`Plan is not active: ${planId}`);
  }

  const scope = optionalString(body.scope) ?? plan.scopeAllowlist[0] ?? "code";
  if (scope !== "code" || !plan.featurePolicy.capabilities.includes("chat")) {
    return invalidRealUserIssueRequest(`Scope ${scope}: real-user issuance requires code scope and a chat-capable plan.`);
  }
  if (body.provider !== undefined && body.provider !== defaultRealUserProvider) {
    return invalidRealUserIssueRequest("Real-user issuance provider must be manual_trial.");
  }
  if (!plan.scopeAllowlist.includes(scope as Scope)) {
    return invalidRealUserIssueRequest(
      `Scope ${scope} is not allowed by plan ${planId}; allowed: ${plan.scopeAllowlist.join(", ")}`
    );
  }

  const validityDays = positiveIntegerField(body.validity_days, defaultRealUserValidityDays);
  if (validityDays instanceof GatewayError) {
    return validityDays;
  }
  if (validityDays < minRealUserValidityDays) {
    return invalidRealUserIssueRequest(
      `validity_days must be at least ${minRealUserValidityDays}.`
    );
  }

  const requestsPerMinute = positiveIntegerField(
    body.rpm,
    defaultRealUserIssueRate.requestsPerMinute
  );
  if (requestsPerMinute instanceof GatewayError) {
    return requestsPerMinute;
  }
  if (requestsPerMinute < minimumRealUserRequestsPerMinute) {
    return invalidRealUserIssueRequest(
      `rpm must be at least ${minimumRealUserRequestsPerMinute}.`
    );
  }
  const requestsPerDay = positiveIntegerField(
    body.rpd,
    defaultRealUserIssueRate.requestsPerDay ?? 500
  );
  if (requestsPerDay instanceof GatewayError) {
    return requestsPerDay;
  }
  const concurrentRequests = positiveIntegerField(
    body.concurrent,
    defaultRealUserIssueRate.concurrentRequests ?? 4
  );
  if (concurrentRequests instanceof GatewayError) {
    return concurrentRequests;
  }

  const now = billingNow(options);
  const expiry = addDays(now, validityDays);
  const entitlementEnd = body.entitlement_end === undefined ? expiry : new Date(String(body.entitlement_end));
  const keyExpiresAt = body.key_expires_at === undefined ? expiry : new Date(String(body.key_expires_at));
  if (![entitlementEnd, keyExpiresAt].every(date => Number.isFinite(date.getTime()) && date >= addDays(now, minRealUserValidityDays))) {
    return invalidRealUserIssueRequest("entitlement_end and key_expires_at must be valid dates at least 90 days in the future.");
  }
  if (body.require_image_capability === true && !plan.featurePolicy.capabilities.includes("image_generation")) {
    return invalidRealUserIssueRequest("The requested plan does not include image_generation.");
  }
  return {
    name,
    phone,
    externalUserId,
    provider: defaultRealUserProvider,
    planId,
    scope,
    rate: { requestsPerMinute, requestsPerDay, concurrentRequests },
    entitlementEnd,
    keyExpiresAt,
    requireImageCapability: plan.featurePolicy.capabilities.includes("image_generation")
  };
}

function positiveIntegerField(value: unknown, fallback: number): number | GatewayError {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return invalidRealUserIssueRequest("Numeric fields must be positive integers.");
  }
  return parsed;
}

function invalidRealUserIssueRequest(message: string): GatewayError {
  return new GatewayError({ code: "invalid_request", message, httpStatus: 400 });
}

function buildRealUserIssueDeps(
  options: BillingAdminRouteOptions,
  publicBaseUrl: string,
  assertOwner: () => void,
  job: RealUserIssueJob
): RealUserIssueRunnerDeps {
  const taskId = job.id;
  const originalInput = job.input!;
  const inspect = (subjectId: string, extra: Pick<BillingIssuanceInspection, "disabled" | "normalize" | "requireEntitlement"> = {}) =>
    options.billingStore!.inspectBillingIssuance({
      ...originalInput, subjectId, taskId,
      allowedPublicModels: realUserDesktopPublicModelIds,
      phoneHash: options.phoneAuthService!.phoneHash(originalInput.phone),
      periodStart: issuancePeriodStart(job),
      credentialLabel: credentialLabel(job.createdAt, originalInput.name),
      now: billingNow(options), assertOwnership: assertOwner, ...extra
    });
  return {
    publicBaseUrl,
    now: () => billingNow(options),
    assertAccountUnchanged: subjectId => { inspect(subjectId); },
    normalizeAccount: subjectId => { inspect(subjectId, {normalize: true, requireEntitlement: true}); },
    canDiscardFailedCreate(input) {
      const existing = options.billingStore!.getBillingSubjectByExternal(input.provider, input.externalUserId);
      const registration = options.externalIdentityStore!.getExternalSubjectRegistration(input);
      return Boolean(existing) || Boolean(registration?.releasedAt) || registration?.compensationState === "disabled" ||
        (!options.billingStore!.hasBillingProvisioningAttempt(input) &&
        registration?.state !== "creating" && !registration?.upstreamUserId && !registration?.upstreamKeyId);
    },

    async createSubject(input): Promise<CreatedSubject> {
      assertOwner();
      const billingStore = options.billingStore;
      if (!billingStore) {
        throw serviceUnavailable("Billing subject store is not configured.");
      }
      const payloadHash = billingPayloadHash({
        provider: input.provider,
        external_user_id: input.externalUserId,
        phone: input.phone,
        display_name: input.displayName,
        scope_allowlist: [input.scope],
        metadata: input.metadata,
        key_expires_at: input.keyExpiresAt?.toISOString(), rate: input.rate
      });
      const replay = billingStore.replayBillingSubjectCreate(input.idempotencyKey, payloadHash);
      if (replay) {
        inspect(replay.subject.id);
        return {
          subjectId: replay.subject.id,
          opaqueKey: input.recoveryTaskId ? recoverIssuanceKey(options, replay, input) : null,
          created: false,
          idempotentReplay: true
        };
      }
      const identityStore = options.externalIdentityStore;
      if (!identityStore || !options.unifiedKeyRecoverySecret || options.phoneAuthService?.mode !== "transition") {
        throw serviceUnavailable(
          "Identity linking, phone auth and unified key recovery must be configured before issuance."
        );
      }
      identityStore.resolveExternalSubject({
        provider: input.provider,
        externalUserId: input.externalUserId,
        phone: input.phone,
        requestId: `real-user-issue:${input.idempotencyKey}`,
        now: billingNow(options)
      }, {createOnly: true, phoneHash: options.phoneAuthService.phoneHash(input.phone)});
      if (billingStore.getBillingSubjectByExternal(input.provider, input.externalUserId)) {
        throw new GatewayError({
          code: "subject_already_exists",
          message: "该手机号已存在计费主体，请查看已有账号；人工开户不会修改或轮换该账号。",
          httpStatus: 409
        });
      }
      const provisioned = await provisionBillingSubject(options, {
        idempotencyKey: input.idempotencyKey,
        payloadHash,
        provider: input.provider,
        externalUserId: input.externalUserId,
        displayName: input.displayName,
        scopeAllowlist: [input.scope as Scope],
        metadata: input.metadata,
        phoneSignupGrantDefaultEntitlement: false,
        keyExpiresAt: input.keyExpiresAt,
        credentialRate: input.rate,
        assertOwner
      });
      return {
        subjectId: provisioned.result.subject.id,
        opaqueKey: provisioned.token ?? (input.recoveryTaskId ? recoverIssuanceKey(options, provisioned.result, input) : null),
        created: provisioned.result.created,
        idempotentReplay: provisioned.result.idempotentReplay
      };
    },

    async grantEntitlement(input) {
      assertOwner();
      const billingStore = options.billingStore;
      if (!billingStore) {
        throw serviceUnavailable("Billing event store is not configured.");
      }
      const result = billingStore.applyBillingEntitlementEvent({
        assertOwnership: () => { inspect(input.subjectId); },
        idempotencyKey: input.idempotencyKey,
        eventType: "purchase",
        applyMode: "apply",
        provider: input.provider,
        externalOrderId: input.externalOrderId,
        externalEventId: input.externalEventId,
        subjectId: input.subjectId,
        planId: input.planId,
        periodKind: "one_off",
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        replaceCurrent: false,
        amountMinor: 0,
        currency: "USD",
        metadata: {
          purpose: "real_user_manual_trial",
          note: "No-charge internal real-user trial entitlement"
        },
        payloadHash: billingPayloadHash({
          subject_id: input.subjectId,
          plan_id: input.planId,
          external_order_id: input.externalOrderId,
          period_end: input.periodEnd.toISOString()
        })
      });
      if (result.idempotentReplay && result.entitlement?.state !== "active") {
        throw new GatewayError({code: "issue_recovery_requires_review", message: "Original issuance entitlement has changed; recovery must not replace later purchases or cancellations.", httpStatus: 409});
      }
      return { applied: result.applied, entitlementState: result.entitlement?.state ?? null };
    },

    async resolveUnifiedKey(opaqueKey): Promise<ResolvedUnifiedKey> {
      const payload = await realUserIssueFetchJson(`${publicBaseUrl}/gateway/unified-keys/resolve`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opaqueKey}`,
          "content-type": "application/json",
          ...(options.desktopClientVersion
            ? { [desktopVersionHeader]: options.desktopClientVersion }
            : {})
        },
        body: "{}"
      });
      return {
        valid: payload.valid === true,
        subjectId: nestedString(payload, "subject", "id"),
        codexApiKey: nestedString(payload, "codex_gateway", "api_key"),
        codexKeyPrefix: nestedString(payload, "codex_gateway", "key_prefix"),
        medevidenceApiKey: nestedString(payload, "medevidence", "api_key"),
        medevidencePrefix: nestedString(payload, "medevidence", "key_prefix"),
        endpointBaseUrl: nestedString(payload, "codex_gateway", "endpoint_base_url"),
        credentialValidationUrl: nestedString(payload, "codex_gateway", "credential_validation_url")
      };
    },

    updateSubjectMetadata(subjectId, input) {
      assertOwner();
      const store = options.subjectMetadataStore;
      if (!store) {
        throw serviceUnavailable("Subject metadata store is not configured.");
      }
      store.updateSubject(subjectId, {
        label: input.label,
        name: input.name,
        phoneNumber: input.phoneNumber
      });
    },

    updateCredential(prefix, input) {
      assertOwner();
      const store = options.credentialStore;
      if (!store) {
        throw serviceUnavailable("Gateway credential store is not configured.");
      }
      const updated = store.updateAccessCredentialByPrefix(prefix, {
        label: input.label,
        expiresAt: input.expiresAt,
        rate: input.rate
      });
      if (!updated) {
        throw new GatewayError({
          code: "credential_not_found",
          message: `Backing Gateway credential not found: ${prefix}`,
          httpStatus: 404
        });
      }
    },

    async currentCredential(codexApiKey): Promise<CurrentCredential> {
      const payload = await realUserIssueFetchJson(`${publicBaseUrl}/gateway/credentials/current`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${codexApiKey}`,
          ...(options.desktopClientVersion
            ? { [desktopVersionHeader]: options.desktopClientVersion }
            : {})
        }
      });
      const capabilities = nested(payload, "entitlement", "feature_policy", "capabilities");
      return {
        valid: payload.valid === true,
        subjectId: nestedString(payload, "subject", "id"),
        entitlementState: nestedString(payload, "entitlement", "state"),
        capabilities: Array.isArray(capabilities) ? capabilities.map((item) => String(item)) : []
      };
    },

    preparePhoneIdentity(input) {
      // Identity/current key were enrolled in the create transaction. A resumed
      // task must only verify them, never reactivate or repoint phone login.
      inspect(input.subjectId, {requireEntitlement: true});
    },

    async disableSubject(subjectId, reason) {
      assertOwner();
      const billingStore = options.billingStore;
      if (!billingStore) {
        throw serviceUnavailable("Billing store is not configured.");
      }
      const idempotencyKey = `real-user-issue:${subjectId}:disable`;
      const payloadHash = billingPayloadHash({subject_id: subjectId, reason});
      const wasDisabled = () => Boolean(billingStore.replayBillingSubjectDisable(idempotencyKey, payloadHash));
      const fenceDisable = () => inspect(subjectId, {disabled: wasDisabled()});
      billingStore.disableBillingSubject({
        assertOwnership: fenceDisable,
        idempotencyKey,
        payloadHash,
        subjectId,
        reason,
        upstreamDisableConfirmed: false,
        now: billingNow(options)
      });
      // Recheck after commit, before the external effect. Target IDs come from
      // the immutable creation registration, including on idempotent replay.
      const {upstreamUserId: userId} = inspect(subjectId, {disabled: true});
      if (!options.upstreamV2Client) throw serviceUnavailable("Original upstream disable target is unavailable.");
      const response = await options.upstreamV2Client.disableUser({
        externalUserId: subjectId, userId, reason, idempotencyKey: `medevidence:${subjectId}:disable_user`,
        signal: AbortSignal.timeout(60_000)
      });
      inspect(subjectId, {disabled: true});
      if (!response.disabled || response.user.id !== userId || (response.user.state && response.user.state !== "disabled")) throw serviceUnavailable("Upstream disable was not confirmed for the original user.");
      billingStore.confirmBillingSubjectUpstreamDisabled(subjectId, userId, billingNow(options));
    }
  };
}

function recoverIssuanceKey(
  options: BillingAdminRouteOptions,
  replay: CreateBillingSubjectResult,
  input: Parameters<RealUserIssueRunnerDeps["createSubject"]>[0]
): string {
  // Private, task-scoped recovery. Public create replay still never reveals keys.
  const key = replay.unifiedClientKey;
  const backing = replay.gatewayCredential;
  const task = input.recoveryTaskId;
  const now = billingNow(options);
  const current = options.billingStore!.getBillingSubjectActiveUnifiedKey(replay.subject.id);
  if (!task || input.idempotencyKey !== `${task}:create_subject` || input.metadata.issuance_task_id !== task ||
      replay.subject.id !== deterministicBillingSubjectId(input.provider, input.externalUserId) ||
      replay.subject.state !== "active" || replay.subject.externalProvider !== input.provider ||
      replay.subject.externalUserId !== input.externalUserId || normalizeMainlandChinaPhone(replay.subject.phoneNumber ?? "") !== input.phone ||
      replay.upstreamV2Binding?.state !== "active" || !key.isCurrent || current?.id !== key.id ||
      key.codexCredentialId !== backing.id || backing.revokedAt || backing.expiresAt <= now ||
      !key.tokenCiphertext || !options.unifiedKeyRecoverySecret) {
    throw new GatewayError({ code: "issue_recovery_requires_review", message: "Original account or key has changed; automatic issuance recovery is refused.", httpStatus: 409 });
  }
  const token = decryptSecret(key.tokenCiphertext, options.unifiedKeyRecoverySecret);
  const error = verifyUnifiedClientKeyToken(token, key, now);
  if (error) throw error;
  return token;
}

async function realUserIssueFetchJson(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string }
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(realUserIssueTimeoutMs)
    });
  } catch {
    throw new GatewayError({
      code: "issue_validation_unreachable",
      message: `无法访问公网校验地址 ${url}`,
      httpStatus: 502
    });
  }
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    // Keep a bounded machine-readable code, never persist arbitrary upstream
    // prose (which can include credentials). Preserve status for classification.
    const code = nestedString(payload ?? {}, "error", "code");
    throw new IssueValidationError(code && /^[a-z][a-z0-9_]{0,79}$/.test(code) ? code : "issue_validation_failed", response.status);
  }
  return payload ?? {};
}

function nested(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (!current || typeof current !== "object") {
      return null;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current ?? null;
}

function nestedString(value: unknown, ...keys: string[]): string | null {
  const found = nested(value, ...keys);
  return typeof found === "string" && found ? found : null;
}

function recordRealUserIssueAudit(
  options: BillingAdminRouteOptions,
  input: {
    subjectId: string | null;
    externalUserId: string;
    jobId: string;
    actorTokenPrefix: string | null;
    planId: string;
    status: "ok" | "error";
    errorMessage: string | null;
    phase: "started" | "finished" | "resumed" | "retry_disable" | "reviewed_resume" | "reviewed_retry-disable";
  }
): void {
  if (!options.adminAuditStore) {
    return;
  }
  try {
    options.adminAuditStore.insertAdminAuditEvent({
      id: `audit_${randomUUID()}`,
      action: "real-user-issue",
      targetUserId: input.subjectId,
      targetCredentialId: null,
      targetCredentialPrefix: null,
      status: input.status,
      params: {
        job_id: input.jobId,
        phase: input.phase,
        external_user_id: input.externalUserId,
        plan_id: input.planId,
        actor_token_prefix: input.actorTokenPrefix,
        authority_mode: "r760_only"
      },
      errorMessage: input.errorMessage,
      createdAt: billingNow(options)
    });
  } catch {
    // Auditing must never break issuance.
  }
}

function registerTrialOrder(options: BillingAdminRouteOptions, body: unknown) {
  const fields = ["order_id", "phone", "duration"];
  if (!hasExactObjectKeys(body, [...fields, "daily_tokens"]) && !hasExactObjectKeys(body, [...fields, "total_tokens"])) {
    throw invalidRequest("Expected order_id, phone, duration and exactly one of daily_tokens or total_tokens.");
  }
  const { order_id: orderId, duration, daily_tokens: dailyTokens, total_tokens: totalTokens } = body;
  const phone = typeof body.phone === "string" && normalizeMainlandChinaPhone(body.phone);
  if (!phone || typeof orderId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(orderId) ||
      (duration !== "1w" && duration !== "1m" && duration !== "3m")) {
    throw invalidRequest("Expected a supported phone, order ID and duration (1w, 1m, 3m).");
  }
  let order: BillingTrialOrder;
  if (duration === "1w" && totalTokens === 30_000_000) {
    order = { orderId, duration, dailyTokens: null, totalTokens,
      payloadHash: billingPayloadHash({ orderId, phone, duration, totalTokens }) };
  } else if (typeof dailyTokens === "number" && Number.isSafeInteger(dailyTokens) && dailyTokens > 0) {
    // Keep the original fingerprint for replays of existing daily orders.
    order = { orderId, duration, dailyTokens, totalTokens: null,
      payloadHash: billingPayloadHash({ orderId, phone, duration, dailyTokens }) };
  } else {
    throw invalidRequest("Expected positive integer daily_tokens or total_tokens=30000000 with duration=1w.");
  }
  const store = options.billingStore;
  if (!store) throw serviceUnavailable("Billing store is not configured.");
  if (!options.phoneAuthService) throw serviceUnavailable("Phone lookup is not configured.");
  return store.registerBillingTrialOrder(order, options.phoneAuthService.phoneHash(phone), phone.slice(-4), billingNow(options));
}

function trialOrderQuery(options: BillingAdminRouteOptions, raw: unknown): TrialOrderQuery {
  const body = objectBody(raw);
  if (body instanceof GatewayError) throw body;
  if (Object.keys(body).some(key => !["phone", "order_id", "subject_id", "status", "cursor", "limit"].includes(key))) {
    throw invalidRequest("Unknown trial order query field.");
  }
  const {status, cursor, order_id: orderId, subject_id: subjectId, limit = 50} = body;
  if ((status !== undefined && status !== "pending" && status !== "applied" && status !== "conflict") ||
      (orderId !== undefined && (typeof orderId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(orderId))) ||
      (subjectId !== undefined && (typeof subjectId !== "string" || !subjectId)) ||
      (cursor !== undefined && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 1)) ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalidRequest("Invalid trial order filter, cursor or page size.");
  }
  let phoneHash: string | undefined;
  if (body.phone !== undefined) {
    const phone = typeof body.phone === "string" && normalizeMainlandChinaPhone(body.phone);
    if (!phone) throw invalidRequest("Invalid phone number.");
    if (!options.phoneAuthService) throw serviceUnavailable("Phone lookup is not configured.");
    phoneHash = options.phoneAuthService.phoneHash(phone);
  }
  return {status, cursor, orderId, subjectId, phoneHash, limit};
}

function billingNow(options: BillingAdminRouteOptions): Date {
  return options.now?.() ?? new Date();
}

export interface ProvisionBillingSubjectInput {
  idempotencyKey: string;
  payloadHash: string;
  provider: string;
  externalUserId: string;
  displayName: string | null;
  scopeAllowlist: Scope[];
  metadata: Record<string, unknown> | null;
  phoneSignupGrantDefaultEntitlement?: boolean;
  /** Fences a resumed manual worker before any post-await local commit. */
  assertOwner?: () => void;
  keyExpiresAt?: Date;
  credentialRate?: RateLimitPolicy;
}

export interface ProvisionedBillingSubject {
  result: CreateBillingSubjectResult;
  token: string | null;
}

/**
 * Provisions the MedEvidence v2 user, the backing Gateway credential and the
 * unified client key for a new billing subject.
 *
 * Shared by the public create-subject route and background real-user issuance
 * so both paths provision identically. Callers are responsible for replay and
 * duplicate checks. Throws GatewayError on any failure.
 */
async function provisionBillingSubject(
  options: BillingAdminRouteOptions,
  parsed: ProvisionBillingSubjectInput
): Promise<ProvisionedBillingSubject> {
  if (!options.billingStore) {
    throw serviceUnavailable("Billing subject store is not configured.");
  }
  if (!options.upstreamV2Client) {
    throw serviceUnavailable("MedEvidence v2 provisioning is not configured.");
  }
  if (!options.apiKeyEncryptionSecret) {
    throw serviceUnavailable("Gateway API key encryption secret is not configured.");
  }

  let signupPhone: string | null = null;
  // May's create contract remains valid without a phone or a reservation.
  // A reservation comes from optional resolve or from create's phone field.
  if (options.externalIdentityStore?.getExternalSubjectRegistrationState(parsed) != null) {
    if (!options.externalIdentityStore || !options.unifiedKeyRecoverySecret || options.phoneAuthService?.mode !== "transition") {
      throw serviceUnavailable("Identity linking, phone auth and unified key recovery must be configured before signup.");
    }
    if (parsed.scopeAllowlist.length !== 1 || parsed.scopeAllowlist[0] !== "code") {
      throw invalidRequest("Phone signup requires scope_allowlist [code].");
    }
    signupPhone = options.externalIdentityStore.claimExternalSubjectCreate(parsed);
  }

  const subjectId = deterministicBillingSubjectId(parsed.provider, parsed.externalUserId);
  const v2IdempotencyKey = `medevidence:${subjectId}:create_user`;
  let upstream;
  try {
    parsed.assertOwner?.();
    options.billingStore.recordBillingProvisioningAttempt(parsed, billingNow(options));
    upstream = await options.upstreamV2Client.createUser({
      externalProvider: "medevidence_backend",
      externalUserId: subjectId,
      displayName: parsed.displayName ?? `internal:${subjectId}`,
      metadata: {
        source: "billing_signup",
        billing_provider: parsed.provider
      },
      idempotencyKey: v2IdempotencyKey,
      // Keep network work below the 120s issuance lease, even with a larger global timeout.
      signal: AbortSignal.timeout(60_000)
    });
  } catch (error) {
    recordProvisioningFailure(options, parsed, signupPhone, "upstream_create_failed");
    throw error;
  }

  try {
    parsed.assertOwner?.();
    if (signupPhone) {
      options.externalIdentityStore!.recordExternalSubjectUpstream({
        ...parsed,
        upstreamUserId: upstream.user.id,
        upstreamKeyId: upstream.key.id,
        now: billingNow(options)
      });
    }

    if (upstream.user.state && upstream.user.state !== "active") {
      throw new GatewayError({code: "account_disabled", message: "The original upstream account is not active; manual reconciliation is required.", httpStatus: 409});
    }

    const now = billingNow(options);
    const expiresAt = parsed.keyExpiresAt ?? addDays(now, 365);
    const gatewayCredential = issueAccessCredential({
      subjectId,
      label: `Billing ${parsed.provider}`,
      scope: parsed.scopeAllowlist[0] ?? "code",
      expiresAt,
      allowedPublicModels: realUserDesktopPublicModelIds,
      knownPublicModelIds: realUserDesktopPublicModelIds,
      credentialClass: options.unifiedKeyRecoverySecret && parsed.scopeAllowlist[0] === "code" ? "desktop" : "unknown",
      ...(parsed.credentialRate ? {rate: parsed.credentialRate} : signupPhone ? { rate: defaultRealUserIssueRate } : {}),
      now
    });
    const gatewayRecord = {
      ...gatewayCredential.record,
      tokenCiphertext: encryptSecret(gatewayCredential.token, options.apiKeyEncryptionSecret)
    };
    const unified = issueUnifiedClientKey({
      subjectId,
      label: `Billing ${parsed.provider}`,
      expiresAt,
      codexCredentialId: gatewayRecord.id,
      codexCredentialPrefix: gatewayRecord.prefix,
      codexKeyCiphertext: encryptSecret(gatewayCredential.token, options.apiKeyEncryptionSecret),
      medevidenceKeyCiphertext: encryptSecret(upstream.key.key, options.apiKeyEncryptionSecret),
      medevidenceKeyPrefix: upstream.key.keyPrefix,
      metadata: { medevidence_base_url: phoneAuthMedevidenceOrigin,
        ...(parsed.metadata?.issuance_task_id ? {issuance_task_id: parsed.metadata.issuance_task_id} : {}) },
      credentialClass: gatewayRecord.credentialClass ?? "unknown",
      isCurrent: Boolean(options.unifiedKeyRecoverySecret),
      now
    });
    if (options.unifiedKeyRecoverySecret) {
      unified.record.tokenCiphertext = encryptSecret(unified.token, options.unifiedKeyRecoverySecret);
    }
    const result = options.billingStore.createBillingSubject({
      assertOwnership: parsed.assertOwner,
      idempotencyKey: parsed.idempotencyKey,
      payloadHash: parsed.payloadHash,
      subjectId,
      provider: parsed.provider,
      externalUserId: parsed.externalUserId,
      displayName: parsed.displayName,
      scopeAllowlist: parsed.scopeAllowlist,
      metadata: parsed.metadata,
      gatewayCredential: gatewayRecord,
      unifiedClientKey: unified.record,
      upstreamV2Binding: {
        subjectId,
        v2UserId: upstream.user.id,
        v2KeyId: upstream.key.id,
        state: "active",
        lastSyncedAt: now,
        metadata: {
          idempotency_key: v2IdempotencyKey,
          key_prefix: upstream.key.keyPrefix ?? null
        },
        createdAt: now,
        updatedAt: now
      },
      ...(signupPhone ? {
        phoneSignup: options.phoneAuthService!.identityPreparation({
          phone: signupPhone, subjectId, unifiedKey: unified.token,
          key: unified.record, requestId: `billing-signup:${parsed.idempotencyKey}`, now
        }),
        smsVerifiedSignup: parsed.provider === options.externalIdentityProvider,
        phoneSignupGrantDefaultEntitlement: parsed.phoneSignupGrantDefaultEntitlement
      } : {}),
      now
    });
    return { result, token: result.idempotentReplay ? null : unified.token };
  } catch (error) {
    recordProvisioningFailure(
      options,
      parsed,
      signupPhone,
      error instanceof GatewayError ? error.code : "local_provisioning_failed"
    );
    throw error;
  }
}

function recordProvisioningFailure(
  options: BillingAdminRouteOptions,
  parsed: ProvisionBillingSubjectInput,
  signupPhone: string | null,
  errorCode: string
): void {
  if (!signupPhone || !options.externalIdentityStore) return;
  try {
    options.externalIdentityStore.recordExternalSubjectCreateFailure({
      ...parsed,
      errorCode,
      now: billingNow(options)
    });
  } catch {
    // Preserve the provisioning error. The registration remains in creating,
    // so operators still know the event needs reconciliation.
  }
}

function linkedPhoneOptions(options: BillingAdminRouteOptions, requestId: string, phone: string): ResolveExternalSubjectOptions {
  return {
    smsVerified: true,
    phoneHash: options.phoneAuthService?.mode === "transition" ? options.phoneAuthService.phoneHash(phone) : undefined,
    prepareLinkedPhoneIdentity: subject => {
      if (!options.phoneAuthService || options.phoneAuthService.mode !== "transition") {
        throw serviceUnavailable("Phone enrollment is not configured.");
      }
      return options.phoneAuthService.linkedIdentityPreparation(subject, requestId, billingNow(options));
    }
  };
}

function publicCreateSubjectResult(result: CreateBillingSubjectResult, key: string | null) {
  const visibleCredential = result.unifiedClientKey;
  return {
    created: result.created,
    idempotent_replay: result.idempotentReplay,
    ...publicSubjectDetails(result),
    credential: {
      id: visibleCredential.id,
      ...(key ? { key } : {}),
      key_prefix: `cgu_live_${visibleCredential.prefix}`,
      issued_at: visibleCredential.createdAt.toISOString(),
      expires_at: visibleCredential.expiresAt.toISOString(),
      state: visibleCredential.revokedAt ? "revoked" : "active"
    }
  };
}

function publicRotateSubjectResult(result: RotateBillingSubjectResult, key: string | null) {
  const visibleCredential = result.unifiedClientKey;
  return {
    rotated: result.rotated,
    idempotent_replay: result.idempotentReplay,
    ...publicSubjectDetails(result),
    credential: {
      id: visibleCredential.id,
      ...(key ? { key } : {}),
      key_prefix: `cgu_live_${visibleCredential.prefix}`,
      issued_at: visibleCredential.createdAt.toISOString(),
      expires_at: visibleCredential.expiresAt.toISOString(),
      state: visibleCredential.revokedAt ? "revoked" : "active"
    },
    revoked_credential_ids: result.revokedCredentialIds,
    revoked_unified_key_ids: result.revokedUnifiedKeyIds
  };
}

function publicDisableSubjectResult(result: DisableBillingSubjectResult) {
  return {
    disabled: result.disabled,
    idempotent_replay: result.idempotentReplay,
    ...publicSubjectDetails(result),
    revoked_credential_ids: result.revokedCredentialIds,
    revoked_unified_key_ids: result.revokedUnifiedKeyIds,
    cancelled_entitlement_ids: result.cancelledEntitlementIds
  };
}

function publicSubjectDetails(details: BillingSubjectDetails) {
  return {
    subject: {
      id: details.subject.id,
      provider: details.subject.externalProvider,
      external_user_id: details.subject.externalUserId,
      display_name: details.subject.displayName,
      scope_allowlist: details.scopeAllowlist,
      state: details.subject.state,
      created_at: details.subject.createdAt.toISOString()
    },
    credentials: details.credentials.map((credential) => ({
      id: credential.id,
      key_prefix: credential.keyPrefix,
      issued_at: credential.issuedAt.toISOString(),
      expires_at: credential.expiresAt?.toISOString() ?? null,
      state: credential.state
    }))
  };
}

function publicTokenPolicy(policy: TokenLimitPolicy) {
  return {
    tokens_per_minute: policy.tokensPerMinute,
    tokens_per_day: policy.tokensPerDay,
    tokens_per_month: policy.tokensPerMonth,
    tokens_total: policy.tokensTotal,
    max_prompt_tokens_per_request: policy.maxPromptTokensPerRequest,
    max_total_tokens_per_request: policy.maxTotalTokensPerRequest
  };
}

function billingSecurityHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header("cache-control", "no-store")
    .header("x-robots-tag", "noindex, nofollow")
    .header("x-content-type-options", "nosniff");
}

function billingPageSecurityHeaders(reply: FastifyReply, localScripts = false): FastifyReply {
  return billingSecurityHeaders(reply).header(
    "content-security-policy",
    [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      localScripts ? "script-src 'unsafe-inline' 'self'" : "script-src 'unsafe-inline'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'"
    ].join("; ")
  );
}

function sendBillingError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: GatewayError
): FastifyReply {
  markGatewayError(request, error);
  return billingSecurityHeaders(reply).code(error.httpStatus).send({
    error: {
      code: error.code,
      message: error.message,
      request_id: request.id,
      ...(error.retryAfterSeconds ? { retry_after_seconds: error.retryAfterSeconds } : {})
    }
  });
}

function toBillingGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) {
    return err;
  }
  return serviceUnavailable("Billing admin request failed.");
}

function serviceUnavailable(message: string): GatewayError {
  return new GatewayError({
    code: "service_unavailable",
    message,
    httpStatus: 503
  });
}

function subjectNotFound(): GatewayError {
  return new GatewayError({
    code: "subject_not_found",
    message: "Subject does not exist.",
    httpStatus: 404
  });
}

function credentialNotFound(): GatewayError {
  return new GatewayError({
    code: "credential_not_found",
    message: "Active credential does not exist for subject.",
    httpStatus: 404
  });
}

function invalidRequest(message: string): GatewayError {
  return new GatewayError({
    code: "invalid_request",
    message,
    httpStatus: 400
  });
}

function objectBody(body: unknown): Record<string, unknown> | GatewayError {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return invalidRequest("JSON body must be an object.");
  }
  return body as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string | GatewayError {
  const normalized = optionalString(value);
  return normalized ?? invalidRequest(`${name} is required.`);
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalPeriodKind(value: unknown): PeriodKind | null | GatewayError {
  if (value === undefined || value === null) {
    return null;
  }
  if (value === "monthly" || value === "one_off" || value === "unlimited") {
    return value;
  }
  return new GatewayError({
    code: "invalid_period",
    message: "period_kind must be monthly, one_off, or unlimited.",
    httpStatus: 400
  });
}

function requiredOffsetDate(value: unknown, name: string): Date | GatewayError {
  return optionalOffsetDate(value, name) ?? invalidRequest(`${name} is required.`);
}

function optionalOffsetDate(value: unknown, name: string): Date | null | GatewayError {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return new GatewayError({
      code: "invalid_period",
      message: `${name} must be an RFC 3339 timestamp with an explicit offset.`,
      httpStatus: 400
    });
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return new GatewayError({
      code: "invalid_period",
      message: `${name} is not a valid timestamp.`,
      httpStatus: 400
    });
  }
  return parsed;
}

function optionalInteger(value: unknown, name: string): number | null | GatewayError {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return invalidRequest(`${name} must be an integer.`);
  }
  return value;
}

function optionalCurrency(value: unknown): string | null {
  const currency = optionalString(value);
  return currency ? currency.toUpperCase() : null;
}

function optionalMetadata(value: unknown): Record<string, unknown> | null | GatewayError {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return invalidRequest("metadata must be an object.");
  }
  const json = JSON.stringify(value);
  if (json.length > 4_096) {
    return invalidRequest("metadata is too large.");
  }
  const sensitivePath = findSensitiveMetadataPath(value, []);
  if (sensitivePath) {
    return invalidRequest(`metadata contains sensitive field: ${sensitivePath}`);
  }
  return value as Record<string, unknown>;
}

function findSensitiveMetadataPath(value: unknown, path: string[]): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSensitiveMetadataPath(value[index], [...path, String(index)]);
      if (found) {
        return found;
      }
    }
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveMetadataKey(key)) {
      return [...path, key].join(".");
    }
    const found = findSensitiveMetadataPath(child, [...path, key]);
    if (found) {
      return found;
    }
  }
  return null;
}

function isSensitiveMetadataKey(key: string): boolean {
  return /card|cvv|cvc|pan|email|phone|billing.*address|address|invoice|account/i.test(key);
}

function parseLimit(value: string | undefined, fallback: number): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    throw invalidRequest("limit must be between 1 and 200.");
  }
  return parsed || fallback;
}

function headerString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value ?? null;
}

function safeEqual(received: string, expected: string): boolean {
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(receivedBuffer, expectedBuffer);
}

function deterministicBillingSubjectId(provider: string, externalUserId: string): string {
  return `subj_${createHash("sha256")
    .update(`${provider}:${externalUserId}`, "utf8")
    .digest("base64url")
    .slice(0, 24)}`;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60_000);
}
