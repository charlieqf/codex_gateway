import type { FastifyRequest } from "fastify";
import type {
  CredentialClass,
  GatewayErrorCode,
  LimitDetails,
  LimitKind,
  ProviderKind,
  ProviderAdapter,
  ProviderFailureClassification,
  ProviderContentFilter,
  RateLimitOrigin,
  RateLimitPolicy,
  RequestTokenUsageSource,
  Scope,
  Subject,
  UpstreamAccount,
  TokenUsage,
  TokenChargeDecision,
  UpstreamAttemptSummary,
  ToolLoopGuardDiagnostic
} from "@codex-gateway/core";
import type { ClientDisconnectHandle } from "./client-disconnect.js";
import type { RateLimitLease } from "./rate-limit-lease.js";
import type { VisionRequestRecovery } from "../services/vision-request-recovery.js";
import type { IdentityAuditOperation, VisionObservationSnapshot } from "@codex-gateway/core";
import type { IdentityRequestAuditContext } from "./identity-request-audit.js";

export type GatewayResponseDialect = "gateway" | "openai" | "research";

export interface GatewayRequestContext {
  grantId?: string;
  devicePrefix?: string;
  rateKey?: string;
  admitModel?: () => void;
  subject: Subject;
  upstreamAccount: UpstreamAccount;
  provider: ProviderAdapter;
  scope: Scope;
  credential: {
    id: string | null;
    prefix: string;
    label: string | null;
    expiresAt: Date | null;
    rate: RateLimitPolicy | null;
    allowedPublicModels: readonly string[] | null;
    credentialClass: CredentialClass;
  };
}

export type GatewayRequest = FastifyRequest & {
  gatewayContext: GatewayRequestContext;
};

declare module "fastify" {
  interface FastifyContextConfig {
    identityAuditOperation?: IdentityAuditOperation;
    public?: boolean;
    skipAuth?: boolean;
    skipRateLimit?: boolean;
    rateLimitProfile?: "vision_read_url" | "vision_upload" | "vision_control";
    skipObservation?: boolean;
    responseDialect?: GatewayResponseDialect;
  }

  interface FastifyRequest {
    gatewayTokenReservationRelease?: () => void;
    gatewayIdentityAudit?: IdentityRequestAuditContext;
    gatewayContext?: GatewayRequestContext;
    gatewayClientDisconnect?: ClientDisconnectHandle;
    gatewayRateLimitRelease?: () => void;
    gatewayRateLimitLease?: RateLimitLease;
    gatewayRateLimitStartedAt?: number;
    gatewayRateLimitObserved?: boolean;
    gatewayObservationStartedAt?: Date;
    gatewayObservationFirstByteAt?: Date;
    gatewayObservationRecorded?: boolean;
    gatewayErrorCode?: GatewayErrorCode | string;
    gatewayProviderFailoverEnabled?: boolean;
    gatewayVisionRecovery?: VisionRequestRecovery;
    gatewayVisionObservation?: VisionObservationSnapshot;
    gatewayRateLimited?: boolean;
    gatewayLimitKind?: LimitKind;
    gatewayLimitDetails?: LimitDetails;
    gatewayRateLimitOrigin?: RateLimitOrigin;
    gatewaySessionId?: string | null;
    gatewayTokenUsage?: TokenUsage;
    gatewayUserCharge?: TokenChargeDecision;
    gatewayEstimatedTokens?: number | null;
    gatewayEstimatedPromptTokens?: number | null;
    gatewayPromptEstimateMethod?: string | null;
    gatewayModelContextTokens?: number | null;
    gatewayModelMaxOutputTokens?: number | null;
    gatewayPromptChars?: number | null;
    gatewayMaximumOutputTokens?: number | null;
    gatewayAdmittedMs?: number | null;
    gatewayProviderStartedAt?: Date;
    gatewayProviderFirstEventMs?: number | null;
    gatewayProviderDurationMs?: number | null;
    gatewayTerminalSource?: string | null;
    gatewayCancelRequested?: boolean;
    gatewayCancelObserved?: boolean;
    gatewayActiveToolCount?: number | null;
    gatewayClientToolMode?: string | null;
    gatewayToolLoopGuard?: ToolLoopGuardDiagnostic | null;
    gatewayTokenUsageSource?: RequestTokenUsageSource;
    gatewayTokenReservationId?: string | null;
    gatewayTokenReservationKind?: "reservation" | "soft_write";
    gatewayOverRequestLimit?: boolean;
    gatewayIdentityGuardHit?: boolean;
    gatewayObservedCredential?: {
      id: string | null;
      subjectId: string | null;
      scope: Scope | null;
    };
    gatewayObservedUpstreamAccount?: {
      id: string | null;
      provider: ProviderKind | null;
    };
    gatewayPublicModelId?: string | null;
    gatewayUpstreamRuntime?: string | null;
    gatewayUpstreamModel?: string | null;
    gatewayReasoningEffort?: string | null;
    gatewayRequestedReasoningEffort?: string | null;
    gatewayEffectiveReasoningEffort?: string | null;
    gatewayReasoningEffortSource?: string | null;
    gatewayReasoningEffortNormalized?: boolean;
    gatewayReasoningEffortNormalizationReason?: string | null;
    gatewayClientTurnId?: string | null;
    gatewayTurnCode?: string | null;
    gatewayClientSessionId?: string | null;
    gatewayClientMessageId?: string | null;
    gatewayClientAppVersion?: string | null;
    gatewayToolChoice?: string | null;
    gatewayUpstreamFinishReason?: string | null;
    gatewayUpstreamContentFilter?: ProviderContentFilter[];
    gatewayUpstreamRequestId?: string | null;
    gatewayUpstreamHttpStatus?: number | null;
    gatewayUpstreamContentChars?: number | null;
    gatewayUpstreamToolCallCount?: number | null;
    gatewayUpstreamToolNames?: string[] | null;
    gatewayUpstreamRawResponseHash?: string | null;
    gatewayUpstreamRawResponseChars?: number | null;
    gatewayUpstreamEmptyStop?: boolean | null;
    gatewayUpstreamAttemptCount?: number | null;
    gatewayUpstreamAttempts?: UpstreamAttemptSummary[] | null;
    gatewayProviderFailure?: ProviderFailureClassification | null;
  }
}

export const researchRouteConfig = {
  responseDialect: "research",
  skipRateLimit: true
} as const satisfies import("fastify").FastifyContextConfig;

export function getGatewayContext(request: FastifyRequest): GatewayRequestContext {
  if (!request.gatewayContext) {
    throw new Error("Gateway request context is missing.");
  }
  return request.gatewayContext;
}
