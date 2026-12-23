import type { TokenLimitPolicy, TokenUsageSnapshot, WindowSnapshot } from "./token-budget.js";
import { publicTokenCreditWallet } from "./token-credits.js";

export function publicTokenPolicy(policy: TokenLimitPolicy) {
  return {
    tokensPerMinute: policy.tokensPerMinute,
    tokensPerDay: policy.tokensPerDay,
    tokensPerMonth: policy.tokensPerMonth,
    tokensTotal: policy.tokensTotal,
    maxPromptTokensPerRequest: policy.maxPromptTokensPerRequest,
    maxTotalTokensPerRequest: policy.maxTotalTokensPerRequest
  };
}

export function publicTokenUsage(usage: TokenUsageSnapshot) {
  return {
    source: usage.source,
    ...(usage.availableTokens !== undefined ? { available_tokens: usage.availableTokens } : {}),
    minute: publicTokenWindow(usage.minute),
    day: publicTokenWindow(usage.day),
    month: publicTokenWindow(usage.month),
    ...(usage.total ? { total: publicTokenWindow(usage.total) } : {}),
    ...(usage.freeAllowance ? {
      // Preserve v1 accounting_mode values for existing clients. plan_first overrides their order.
      ...(usage.planFirst ? { plan_first: true } : {}),
      accounting_mode: "free_then_paid_v1",
      free_allowance: {
        entitlement_id: usage.freeAllowance.entitlementId,
        plan_id: usage.freeAllowance.planId,
        day: publicTokenWindow(usage.freeAllowance.day),
        month: publicTokenWindow(usage.freeAllowance.month),
        ...(usage.freeAllowance.total ? { total: publicTokenWindow(usage.freeAllowance.total) } : {})
      }
    } : {}),
    ...(usage.tokenCredits ? { accounting_mode: "free_then_plan_then_credits_v1",
      token_credits: publicTokenCreditWallet(usage.tokenCredits) } : {})
  };
}

export function publicTokenWindow(input: WindowSnapshot) {
  return {
    limit: input.limit,
    used: input.used,
    reserved: input.reserved,
    remaining: input.remaining,
    window_start: input.windowStart,
    window_end: input.windowEnd
  };
}
