import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  applyEntitlementRequestRateFloor,
  checkAccessCredentialState,
  extractAccessCredentialPrefix,
  extractUnifiedClientKeyPrefix,
  GatewayError,
  verifyAccessCredentialToken,
  verifyUnifiedClientKeyToken,
  type CredentialAuthStore,
  type PlanEntitlementStore,
  type ProviderAdapter,
  type UnifiedClientKeyStore,
  type UpstreamAccount
} from "@codex-gateway/core";
import type { GatewayRequestContext } from "./context.js";
import { sendDesktopVersionGateError, type DesktopVersionGate } from "../desktop-version-gate.js";
import { researchErrorPayload } from "./error-response.js";
import { markGatewayError } from "./observation.js";
import { openAIErrorPayload } from "../openai-compat.js";

export interface DevAuthOptions {
  accessToken: string | undefined;
  context: GatewayRequestContext;
}

export async function devAuthHook(
  request: FastifyRequest,
  reply: FastifyReply,
  options: DevAuthOptions
) {
  if (request.routeOptions.config?.public || request.routeOptions.config?.skipAuth) {
    return;
  }

  const error = authenticateDevBearer(request, options.accessToken);
  if (error) {
    sendGatewayError(request, reply, error);
    return;
  }

  request.gatewayContext = options.context;
}

export interface CredentialAuthOptions {
  desktopVersionGate?: DesktopVersionGate;
  devices?: import("../services/device-access.js").DesktopDevices;
  store: CredentialAuthStore;
  unifiedClientKeyStore?: UnifiedClientKeyStore;
  planEntitlementStore?: PlanEntitlementStore;
  provider: ProviderAdapter;
  upstreamAccount: UpstreamAccount;
  now?: () => Date;
}

export async function credentialAuthHook(
  request: FastifyRequest,
  reply: FastifyReply,
  options: CredentialAuthOptions
) {
  if (request.routeOptions.config?.public || request.routeOptions.config?.skipAuth) {
    return;
  }

  const legacy = () => authenticateCredentialBearer(request, options);
  const result = options.devices?.authenticate(request, options.provider, options.upstreamAccount, legacy) ?? legacy();
  if (result instanceof GatewayError) {
    if (result.code === "client_upgrade_required" && options.desktopVersionGate) {
      sendDesktopVersionGateError(request, reply, options.desktopVersionGate, result);
      return;
    }
    sendGatewayError(request, reply, result);
    return;
  }

  request.gatewayContext = result;
  const config = request.routeOptions.config;
  const needsCredentialRate = (!config?.skipRateLimit && !config?.rateLimitProfile) ||
    request.routeOptions.url === "/gateway/credentials/current";
  if (needsCredentialRate && result.credential.rate && options.planEntitlementStore) {
    try {
      result.credential.rate = applyEntitlementRequestRateFloor(
        result.credential.rate,
        options.planEntitlementStore.entitlementAccessForSubject(
          result.subject.id, options.now?.() ?? new Date()
        ),
        result.scope
      );
    } catch {
      sendGatewayError(request, reply, new GatewayError({
        code: "service_unavailable", message: "Plan entitlement service is unavailable.", httpStatus: 503
      }));
      return;
    }
  }
}

function authenticateDevBearer(
  request: FastifyRequest,
  accessToken: string | undefined
): GatewayError | null {
  if (!accessToken) {
    return new GatewayError({
      code: "service_unavailable",
      message: "Gateway dev access token is not configured.",
      httpStatus: 503
    });
  }

  const authorization = request.headers.authorization;
  if (!authorization) {
    return new GatewayError({
      code: "missing_credential",
      message: "Missing access credential.",
      httpStatus: 401
    });
  }

  const [scheme, token] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !safeEqual(token ?? "", accessToken)) {
    return new GatewayError({
      code: "invalid_credential",
      message: "Invalid access credential.",
      httpStatus: 401
    });
  }

  return null;
}

function authenticateCredentialBearer(
  request: FastifyRequest,
  options: CredentialAuthOptions
): GatewayRequestContext | GatewayError {
  const authorization = request.headers.authorization;
  if (!authorization) {
    return new GatewayError({
      code: "missing_credential",
      message: "Missing access credential.",
      httpStatus: 401
    });
  }

  const [scheme, token] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return new GatewayError({
      code: "invalid_credential",
      message: "Invalid access credential.",
      httpStatus: 401
    });
  }

  const unifiedPrefix = extractUnifiedClientKeyPrefix(token);
  if (unifiedPrefix) {
    return authenticateUnifiedClientKey(token, unifiedPrefix, request, options);
  }

  const prefix = extractAccessCredentialPrefix(token);
  if (!prefix) {
    return new GatewayError({
      code: "invalid_credential",
      message: "Invalid access credential.",
      httpStatus: 401
    });
  }

  const credential = options.store.getAccessCredentialByPrefix(prefix);
  if (!credential) {
    return new GatewayError({
      code: "invalid_credential",
      message: "Invalid access credential.",
      httpStatus: 401
    });
  }

  const tokenError = verifyAccessCredentialToken(token, credential, options.now?.() ?? new Date());
  if (tokenError) {
    if (tokenError.code !== "invalid_credential") {
      request.gatewayObservedCredential = {
        id: credential.id,
        subjectId: credential.subjectId,
        scope: credential.scope
      };
    }
    return tokenError;
  }

  const subject = options.store.getSubject(credential.subjectId);
  if (!subject || subject.state !== "active") {
    request.gatewayObservedCredential = {
      id: credential.id,
      subjectId: credential.subjectId,
      scope: credential.scope
    };
    return subject
      ? inactiveSubjectError(request)
      : invalidCredential();
  }

  return {
    subject,
    upstreamAccount: options.upstreamAccount,
    provider: options.provider,
    scope: credential.scope,
    credential: {
      id: credential.id,
      prefix: credential.prefix,
      label: credential.label,
      expiresAt: credential.expiresAt,
      rate: credential.rate,
      allowedPublicModels: credential.allowedPublicModels,
      credentialClass: credential.credentialClass ?? "unknown"
    }
  };
}

function authenticateUnifiedClientKey(
  token: string,
  prefix: string,
  request: FastifyRequest,
  options: CredentialAuthOptions
): GatewayRequestContext | GatewayError {
  const unifiedStore = options.unifiedClientKeyStore;
  if (!unifiedStore) {
    return invalidCredential();
  }

  const now = options.now?.() ?? new Date();
  const record = unifiedStore.getUnifiedClientKeyByPrefix(prefix);
  if (!record) {
    return invalidCredential();
  }

  const unifiedError = verifyUnifiedClientKeyToken(token, record, now);
  if (unifiedError) {
    if (unifiedError.code !== "invalid_credential") {
      const backingCredential = options.store.getAccessCredentialByPrefix(
        record.codexCredentialPrefix
      );
      if (
        backingCredential &&
        backingCredential.id === record.codexCredentialId &&
        backingCredential.subjectId === record.subjectId
      ) {
        request.gatewayObservedCredential = {
          id: backingCredential.id,
          subjectId: backingCredential.subjectId,
          scope: backingCredential.scope
        };
      }
    }
    return unifiedError;
  }

  const subject = options.store.getSubject(record.subjectId);
  if (!subject) {
    return invalidCredential();
  }
  if (subject.state !== "active") {
    return inactiveSubjectError(request);
  }

  const credential = options.store.getAccessCredentialByPrefix(record.codexCredentialPrefix);
  if (
    !credential ||
    credential.id !== record.codexCredentialId ||
    credential.subjectId !== record.subjectId
  ) {
    return invalidCredential();
  }

  const credentialStateError = checkAccessCredentialState(credential, now);
  if (credentialStateError) {
    request.gatewayObservedCredential = {
      id: credential.id,
      subjectId: credential.subjectId,
      scope: credential.scope
    };
    return credentialStateError;
  }

  return {
    subject,
    upstreamAccount: options.upstreamAccount,
    provider: options.provider,
    scope: credential.scope,
    credential: {
      id: credential.id,
      prefix: credential.prefix,
      label: credential.label,
      expiresAt: credential.expiresAt,
      rate: credential.rate,
      allowedPublicModels: credential.allowedPublicModels,
      credentialClass:
        record.credentialClass === credential.credentialClass
          ? record.credentialClass ?? "unknown"
          : "unknown"
    }
  };
}

function invalidCredential(): GatewayError {
  return new GatewayError({
    code: "invalid_credential",
    message: "Invalid access credential.",
    httpStatus: 401
  });
}

function inactiveSubjectError(request: FastifyRequest): GatewayError {
  if (
    request.url.split("?", 1)[0] === "/gateway/credentials/current"
  ) {
    return new GatewayError({
      code: "account_disabled",
      message: "This internal account is disabled.",
      httpStatus: 403
    });
  }
  return invalidCredential();
}

function sendGatewayError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: GatewayError
): void {
  markGatewayError(request, error);
  if (request.url.split("?", 1)[0] === "/gateway/credentials/current") {
    reply.header("cache-control", "no-store").header("pragma", "no-cache");
  }
  reply.code(error.httpStatus).send(errorPayload(request, error));
}

function safeEqual(received: string, expected: string): boolean {
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(receivedBuffer, expectedBuffer);
}

function errorPayload(request: FastifyRequest, error: GatewayError) {
  const dialect = request.routeOptions.config?.responseDialect;
  if (
    dialect === "research" ||
    request.url.startsWith("/gateway/research/v1/")
  ) {
    return researchErrorPayload(error, { requestId: request.id });
  }
  if (dialect === "openai" || (!dialect && request.url.startsWith("/v1/"))) {
    return openAIErrorPayload(error, { requestId: request.id });
  }

  return {
    error: {
      code: error.code,
      message: error.message,
      request_id: request.id,
      retry_after_seconds: error.retryAfterSeconds
    }
  };
}
