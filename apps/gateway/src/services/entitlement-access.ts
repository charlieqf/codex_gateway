import {
  GatewayError,
  mergeEntitlementTokenPolicy,
  type EntitlementAccessDecision,
  type PlanEntitlementStore,
  type RateLimitPolicy,
  type Scope,
  type Subject
} from "@codex-gateway/core";

export interface CredentialAccessContext {
  subject: Subject;
  scope: Scope;
  credential: {
    id: string | null;
    rate: RateLimitPolicy | null;
  };
}

export interface ResolvedEntitlementAccess {
  decision: EntitlementAccessDecision | null;
  entitlementId: string | null;
  entitlementPeriodStart: Date | null;
  entitlementPeriodEnd: Date | null;
  tokenPolicy: NonNullable<RateLimitPolicy["token"]> | null;
}

export interface ResolveEntitlementAccessInput {
  context: CredentialAccessContext;
  entitlementStore?: PlanEntitlementStore;
  requireEntitlement?: boolean;
  now?: Date;
}

export function resolveEntitlementAccessForChat(
  input: ResolveEntitlementAccessInput
): ResolvedEntitlementAccess | GatewayError {
  const { context } = input;
  const access = context.credential.id
    ? input.entitlementStore?.entitlementAccessForSubject(context.subject.id, input.now)
    : undefined;
  const error = chatEntitlementError(access, context.scope, input.requireEntitlement);
  if (error) return error;
  const entitlement = access?.status === "active" ? access.entitlement : null;
  const token = context.credential.rate?.token ?? null;
  return {
    decision: access ?? null,
    entitlementId: entitlement?.id ?? null,
    entitlementPeriodStart: entitlement?.periodStart ?? null,
    entitlementPeriodEnd: entitlement?.periodEnd ?? null,
    tokenPolicy: entitlement ? mergeEntitlementTokenPolicy(entitlement.policySnapshot, token) : token
  };
}

export function chatEntitlementError(
  access: EntitlementAccessDecision | undefined,
  scope: Scope,
  requireEntitlement?: boolean
): GatewayError | null {
  if (access?.status === "active" && !access.entitlement.scopeAllowlist.includes(scope)) {
    return new GatewayError({
      code: "forbidden_scope",
      message: "Credential scope is not allowed by the active plan.",
      httpStatus: 403
    });
  }
  if (access?.status === "expired") {
    return new GatewayError({
      code: "plan_expired",
      message: "Plan entitlement has expired.",
      httpStatus: 402
    });
  }
  if (access?.status === "inactive") {
    return new GatewayError({
      code: "plan_inactive",
      message: "Plan entitlement is inactive.",
      httpStatus: 402
    });
  }
  if (access?.status === "legacy" && requireEntitlement) {
    return new GatewayError({
      code: "plan_inactive",
      message: "Plan entitlement is required.",
      httpStatus: 402
    });
  }
  return null;
}
