import { afterEach, expect, it, vi } from "vitest";
import { GatewayError, issueAccessCredential, phoneSignupFreePlan, type Scope, type TokenLimitPolicy } from "@codex-gateway/core";
import { createSqliteStore, createSqliteTokenBudgetLimiter } from "@codex-gateway/store-sqlite";
import { buildGateway } from "./index.js";
import { resolveEntitlementAccessForChat } from "./services/entitlement-access.js";

const now = new Date("2026-12-23T00:00:00Z");
const subjectId = "usage-fixture";
const unrestricted = { ...phoneSignupFreePlan(now).policy, tokensTotal: null };
const monthly = { ...unrestricted, tokensPerDay: 160_000, tokensPerMonth: 900_000, reserveTokensPerRequest: 200 };
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of close.splice(0)) await cleanup();
});

function fixture(options: { gift?: Scope; plan?: Scope; token?: TokenLimitPolicy } = {}) {
  const store = createSqliteStore({ path: ":memory:" });
  const subject = { id: subjectId, label: "Usage", state: "active" as const, createdAt: now };
  store.upsertSubject(subject);
  if (options.gift) {
    const gift = store.createPlan({ id: "plan_gift_once_fixture_v1", displayName: "Gift", now,
      scopeAllowlist: [options.gift], policy: { ...unrestricted, tokensTotal: 80_000 } });
    store.grantEntitlement({ subjectId, planId: gift.id, periodKind: "unlimited", now });
  }
  if (options.plan) {
    const plan = store.createPlan({ id: "plan_paid_monthly_v1", displayName: "Monthly", now,
      scopeAllowlist: [options.plan], policy: monthly });
    store.grantEntitlement({ subjectId, planId: plan.id, periodKind: "monthly", now });
  }
  const issued = issueAccessCredential({ subjectId, label: "Usage", scope: "code", now,
    rate: { token: options.token }, expiresAt: new Date("2027-02-01T00:00:00Z") });
  store.insertAccessCredential(issued.record);
  const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
  const app = buildGateway({ authMode: "credential", sessionStore: store, tokenBudgetLimiter: limiter,
    now: () => now, logger: false });
  close.push(() => app.close());
  const headers = { authorization: `Bearer ${issued.token}` };
  const current = async () => {
    const response = await app.inject({ url: "/gateway/credentials/current", headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().valid).toBe(true);
    return response.json().token_usage;
  };
  const grant = (tokens: number, id = "gift") => store.grantTokenCredits({ subjectId, tokens, now,
    eventType: "gift", provider: "test", reason: "Fixture", externalEventId: id, idempotencyKey: id });
  const reserve = (requestId: string, amount: number) => {
    const credential = issued.record;
    const access = resolveEntitlementAccessForChat({ context: { subject, scope: credential.scope, credential },
      entitlementStore: store, requireEntitlement: process.env.GATEWAY_REQUIRE_ENTITLEMENT === "1", now });
    if (access instanceof GatewayError) throw access;
    const { entitlementId, entitlementPeriodStart, entitlementPeriodEnd, tokenPolicy } = access;
    if (!tokenPolicy) throw new Error("Missing fixture token policy");
    return limiter.acquire({ subjectId, requestId, credentialId: credential.id, scope: credential.scope, now,
      entitlementId, entitlementPeriodStart, entitlementPeriodEnd, provider: null, upstreamAccountId: null,
      policy: tokenPolicy, estimatedPromptTokens: amount - tokenPolicy.reserveTokensPerRequest });
  };
  return { app, headers, current, grant, reserve, limiter };
}

it("reports the exact gift, plan and wallet reservation boundary without reserving on GET", async () => {
  const f = fixture({ gift: "code", plan: "code" });
  f.grant(260_000);
  expect(await f.current()).toMatchObject({ available_tokens: 500_000, token_credits: { available_tokens: 260_000 } });
  expect((await f.current()).available_tokens).toBe(500_000);
  expect(f.limiter.listReservations()).toHaveLength(0);
  expect(await f.reserve("over", 500_001)).toMatchObject({ ok: false, error: { code: "token_credit_exhausted" } });
  f.grant(1, "extra");
  expect((await f.current()).available_tokens).toBe(500_001);
  expect((await f.reserve("fits", 500_001)).ok).toBe(true);
  expect(await f.current()).toMatchObject({ available_tokens: 0, day: { reserved: 160_000 },
    free_allowance: { total: { reserved: 80_000 } }, token_credits: { reserved_tokens: 260_001 } });
});

it("applies the stricter credential cap only to the plan share", async () => {
  const f = fixture({ gift: "code", plan: "code", token: { ...unrestricted, tokensPerMonth: 100_000 } });
  expect((await f.current()).available_tokens).toBe(180_000);
  expect(await f.reserve("over", 180_001)).toMatchObject({ ok: false, limitKind: "token_month" });
  expect((await f.reserve("fits", 180_000)).ok).toBe(true);
  expect((await f.current()).available_tokens).toBe(0);
});

it("releases gift and wallet reservations when actual usage fits in the plan", async () => {
  const f = fixture({ gift: "code", plan: "code" });
  f.grant(360_000);
  expect((await f.current()).available_tokens).toBe(600_000);
  const pending = await f.reserve("pending", 250_000);
  if (!pending.ok) throw pending.error;
  expect(await f.current()).toMatchObject({
    accounting_mode: "free_then_plan_then_credits_v1", plan_first: true, available_tokens: 350_000,
    day: { reserved: 160_000 }, free_allowance: { total: { reserved: 80_000 } }, token_credits: { reserved_tokens: 10_000 }
  });
  await f.limiter.finalize({ reservationId: pending.reservationId, now,
    usage: { promptTokens: 39_000, completionTokens: 1_000, totalTokens: 40_000 } });
  expect(await f.current()).toMatchObject({
    available_tokens: 560_000, day: { used: 40_000, reserved: 0 },
    free_allowance: { total: { used: 0, reserved: 0 } }, token_credits: { available_tokens: 360_000, reserved_tokens: 0 }
  });
});

it("excludes an out-of-scope gift but keeps the eligible plan and wallet", async () => {
  const f = fixture({ gift: "medical", plan: "code" });
  f.grant(260_000);
  const usage = await f.current();
  expect(usage).not.toHaveProperty("free_allowance");
  expect(usage.available_tokens).toBe(420_000);
  expect((await f.reserve("over", 420_001)).ok).toBe(false);
  expect((await f.reserve("fits", 420_000)).ok).toBe(true);
});

it.each([
  ["medical", 403, "forbidden_scope"],
  [undefined, 402, "plan_inactive"]
] as const)("preserves usage details but omits the balance when chat rejects plan %s", async (plan, status, code) => {
  vi.stubEnv("GATEWAY_REQUIRE_ENTITLEMENT", "1");
  const f = fixture({ plan, token: monthly });
  f.grant(50_000);
  const usage = await f.current();
  expect(usage).toMatchObject({ day: { remaining: 160_000 }, token_credits: { available_tokens: 50_000 } });
  expect(usage).not.toHaveProperty("available_tokens");
  const chat = await f.app.inject({ method: "POST", url: "/v1/chat/completions", headers: f.headers,
    payload: { model: "medcode", messages: [{ role: "user", content: "Test" }] } });
  expect(chat.statusCode).toBe(status);
  expect(chat.json().error.code).toBe(code);
});

it("distinguishes unlimited legacy usage, missing policy and failed reads", async () => {
  vi.stubEnv("GATEWAY_REQUIRE_ENTITLEMENT", "0");
  const f = fixture({ token: unrestricted });
  expect((await f.current()).available_tokens).toBeNull();
  vi.spyOn(f.limiter, "getCurrentUsage").mockRejectedValueOnce(new Error("unavailable"));
  expect(await f.current()).toBeUndefined();
  expect(await fixture().current()).toBeUndefined();
});
