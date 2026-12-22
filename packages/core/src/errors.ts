import type { ProviderFailureClassification } from "./provider-failure.js";
import type { IdentityAuditFacts } from "./identity-request-audit.js";
import type { RateLimitOrigin } from "./token-budget.js";

export const gatewayErrorCodes = [
  "missing_credential",
  "invalid_credential",
  "revoked_credential",
  "expired_credential",
  "access_token_invalid",
  "access_token_expired",
  "device_grant_invalid",
  "device_verification_required",
  "device_active_limit",
  "device_rolling_limit",
  "identity_link_required",
  "identity_conflict",
  "account_pending",
  "refresh_token_invalid",
  "phone_not_registered",
  "phone_login_disabled",
  "account_disabled",
  "capability_not_allowed",
  "phone_identity_conflict",
  "account_migration_required",
  "client_upgrade_required",
  "auth_rate_limited",
  "invalid_request",
  "unsupported_parameter",
  "unsupported_reasoning_effort",
  "invalid_event_type",
  "invalid_period",
  "invalid_external_user_id",
  "idempotency_conflict",
  "idempotency_in_progress",
  "idempotency_expired",
  "subject_not_found",
  "subject_already_exists",
  "plan_not_found",
  "entitlement_not_found",
  "credential_not_found",
  "entitlement_already_active",
  "invalid_entitlement_transition",
  "quota_reset_conflict",
  "free_quota_exhausted",
  "token_credit_exhausted",
  "token_credit_event_not_found",
  "model_not_found",
  "model_not_allowed_for_credential",
  "rate_limited",
  "forbidden_scope",
  "plan_inactive",
  "plan_expired",
  "plan_capability_required",
  "session_not_found",
  "unsupported_model",
  "unsupported_size",
  "unsupported_quality",
  "unsupported_format",
  "content_policy_violation",
  "context_length_exceeded",
  "context_compaction_required",
  "output_length_exceeded",
  "client_aborted",
  "upstream_timeout",
  "upstream_unavailable",
  "upstream_incomplete_stream",
  "upstream_empty_response",
  "tool_call_output_truncated",
  "tool_call_validation_failed",
  // Public compatibility error code; do not rename during upstream account cleanup.
  "subscription_unavailable",
  "provider_reauth_required",
  "research_capability_required",
  "resource_access_denied",
  "run_not_found",
  "artifact_not_found",
  "run_not_complete",
  "identity_selection_not_expected",
  "invalid_run_transition",
  "run_expired",
  "artifact_expired",
  "vision_asset_not_found",
  "vision_asset_expired",
  "vision_asset_invalid",
  "research_worker_unavailable",
  "research_storage_unavailable",
  "research_backup_stale",
  "issue_job_not_found",
  "issue_already_running",
  "issue_already_exists",
  "issue_lease_lost",
  "issue_not_resumable",
  "issue_recovery_requires_review",
  "registration_released",
  "registration_release_refused",
  "disable_target_changed",
  "issue_validation_unreachable",
  "issue_validation_failed",
  "service_unavailable"
] as const;

export type GatewayErrorCode = (typeof gatewayErrorCodes)[number];

export type ToolCallValidationFailureKind =
  | "invalid_json"
  | "schema_mismatch"
  | "undeclared_tool"
  | "tool_choice_mismatch"
  | "text_tool_protocol";

/** Bounded schema/syntax facts only; never argument values or JSON excerpts. */
export interface ToolCallValidationDiagnostic {
  /** Zero-based position in the validated tool-call array. */
  toolCallIndex?: number;
  toolName?: string;
  argumentBytes: number;
  /** Offset is in UTF-16 units in trimmed/fence-stripped JSON, when supplied by the parser. */
  jsonError?: { kind: "unexpected_end" | "syntax"; offset: number | null };
  issueCount?: number;
  // Instance paths may contain user-controlled dictionary keys; retain schema paths only.
  issues?: Array<{ keyword: string; schemaPath: string; missingProperty?: string }>;
}

export type GatewayFailureKind =
  | ToolCallValidationFailureKind
  | "confirmed_output_limit"
  | "argument_budget_exceeded"
  | "model_context_overflow"
  | "upstream_incomplete";

export type GatewayRecoveryOwner = "client" | "gateway";

export type GatewayContextTokenCountSource =
  | "provider_tokenizer"
  | "upstream_validation";

export interface GatewayContextWindowDetails {
  contextLimitTokens: number;
  promptTokens: number;
  requestedOutputTokens: number;
  totalTokens: number;
  overflowTokens: number;
  tokenCountSource: GatewayContextTokenCountSource;
}

export interface GatewayImageLimitDetails {
  kind: "image_count" | "image_bytes" | "inline_image_bytes" | "request_bytes";
  maximum: number;
  actual: number | null;
}

/** Upstream body limits are independent of local image and token budgets. */
export interface GatewayRequestLimitDetails {
  kind: "request_bytes";
  origin: "upstream";
  maximum: number | null;
  actual: number | null;
}

/** Non-content facts for the narrowly supported ordinary write length failure. */
export interface ToolValidationDetails {
  kind: "content_too_long";
  tool_name: "write";
  keyword: "maxLength";
  instance_path: "/content";
  schema_path: "#/properties/content/maxLength";
  limit_code_points: number;
  actual_code_points: number;
  actual_utf16_units: number;
  actual_utf8_bytes: number;
  arguments_utf8_bytes: number;
  gateway_retry_attempted: boolean;
  remaining_budget_ms: number | null;
  stop_reason: string;
}

export class GatewayError extends Error {
  readonly identityFailure?: IdentityAuditFacts;
  readonly code: GatewayErrorCode;
  readonly httpStatus: number;
  /** The router replaces the provider hint with its effective remaining cooldown. */
  retryAfterSeconds?: number;
  rateLimitOrigin?: RateLimitOrigin;
  readonly upstreamRetryAfterSeconds?: number;
  readonly upstreamStatus?: number;
  readonly contractVersion?: number;
  readonly failureKind?: GatewayFailureKind;
  readonly transformedRetryAllowed?: boolean;
  readonly recommendedAction?: string;
  readonly recoveryOwner?: GatewayRecoveryOwner;
  readonly providerFailure?: ProviderFailureClassification;
  readonly parameter?: string;
  readonly requestedValue?: string;
  readonly supportedValues?: readonly string[];
  readonly contextWindowDetails?: GatewayContextWindowDetails;
  readonly imageLimitDetails?: GatewayImageLimitDetails;
  readonly requestLimitDetails?: GatewayRequestLimitDetails;
  readonly toolValidationDetails?: ToolValidationDetails;
  readonly toolCallValidationDiagnostic?: ToolCallValidationDiagnostic;

  constructor(input: {
    identityFailure?: IdentityAuditFacts;
    code: GatewayErrorCode;
    message: string;
    httpStatus: number;
    retryAfterSeconds?: number;
    rateLimitOrigin?: RateLimitOrigin;
    upstreamRetryAfterSeconds?: number;
    upstreamStatus?: number;
    contractVersion?: number;
    failureKind?: GatewayFailureKind;
    transformedRetryAllowed?: boolean;
    recommendedAction?: string;
    recoveryOwner?: GatewayRecoveryOwner;
    providerFailure?: ProviderFailureClassification;
    parameter?: string;
    requestedValue?: string;
    supportedValues?: readonly string[];
    contextWindowDetails?: GatewayContextWindowDetails;
    imageLimitDetails?: GatewayImageLimitDetails;
    requestLimitDetails?: GatewayRequestLimitDetails;
    toolValidationDetails?: ToolValidationDetails;
    toolCallValidationDiagnostic?: ToolCallValidationDiagnostic;
  }) {
    super(input.message);
    this.name = "GatewayError";
    // Internal identity facts must not leak through generic error/Pino serialization.
    Object.defineProperty(this, "identityFailure", { value: input.identityFailure, enumerable: false });
    this.code = input.code;
    this.httpStatus = input.httpStatus;
    this.retryAfterSeconds = input.retryAfterSeconds;
    this.rateLimitOrigin = input.rateLimitOrigin;
    this.upstreamRetryAfterSeconds = input.upstreamRetryAfterSeconds;
    this.upstreamStatus = input.upstreamStatus;
    this.contractVersion = input.contractVersion;
    this.failureKind = input.failureKind;
    this.transformedRetryAllowed = input.transformedRetryAllowed;
    this.recommendedAction = input.recommendedAction;
    this.recoveryOwner = input.recoveryOwner;
    this.providerFailure = input.providerFailure;
    this.parameter = input.parameter;
    this.requestedValue = input.requestedValue;
    this.supportedValues = input.supportedValues;
    this.contextWindowDetails = input.contextWindowDetails;
    this.imageLimitDetails = input.imageLimitDetails;
    this.requestLimitDetails = input.requestLimitDetails;
    this.toolValidationDetails = input.toolValidationDetails;
    Object.defineProperty(this, "toolCallValidationDiagnostic", { value: input.toolCallValidationDiagnostic, enumerable: false });
  }
}

export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) {
    return err;
  }

  return new GatewayError({
    code: "service_unavailable",
    message: "Service temporarily unavailable.",
    httpStatus: 503
  });
}
