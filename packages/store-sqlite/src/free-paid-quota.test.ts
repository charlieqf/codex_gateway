import { afterEach, describe, expect, it } from "vitest";
import { issueAccessCredential, phoneSignupFreePlan, phoneSignupFreePlanId, publicTokenUsage, type ApplyBillingEntitlementEventInput, type Entitlement } from "@codex-gateway/core";
import { buildQuotaDashboardData, createSqliteStore, createSqliteTokenBudgetLimiter, type SqliteGatewayStore } from "./index.js";
import { isFreeAllowance, isFreeAllowancePlan, migrateDailyFreeAllowancesToOnce } from "./free-allowance.js";
import { migrateGatewaySchema } from "./migrations.js";

const stores: SqliteGatewayStore[] = [];
const start = new Date("2026-09-10T10:00:00Z");
const nextDay = new Date("2026-09-11T10:00:00Z");
const end = new Date("2026-10-10T10:00:00Z");
const paidPlan = "plan_paid_monthly_v1";
const fixtureFreePlanId = "plan_free_once_fixture_v1";
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function fixture(freeTotal = 10_000) {
  const store = createSqliteStore({ path: ":memory:" });
  stores.push(store);
  store.upsertSubject({ id: "subj_quota", label: "Quota fixture", state: "active", createdAt: start });
  const credential = issueAccessCredential({ subjectId: "subj_quota", label: "Quota fixture", scope: "code", expiresAt: new Date("2030-01-01Z") });
  store.insertAccessCredential(credential.record);
  const paidPolicy = { tokensPerMinute: 300_000, tokensPerDay: 50_000, tokensPerMonth: 100_000,
    tokensTotal: null,
    maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" as const };
  const freeTemplate = phoneSignupFreePlan(start);
  // A dedicated fixture plan so the migration-created default template does not
  // override the test's explicit allowance.
  store.createPlan({ ...freeTemplate, id: fixtureFreePlanId, policy: { ...freeTemplate.policy, tokensTotal: freeTotal } });
  store.createPlan({ id: paidPlan, displayName: "Monthly", policy: paidPolicy, scopeAllowlist: ["code"] });
  store.createPlan({ id: "plan_paid_yearly_v1", displayName: "Yearly", policy: { ...paidPolicy, tokensPerDay: 6_000_000, tokensPerMonth: 200_000_000 }, scopeAllowlist: ["code"] });
  const free = store.grantEntitlement({ subjectId: "subj_quota", planId: fixtureFreePlanId, periodKind: "unlimited", now: start });
  const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
  function event(overrides: Partial<ApplyBillingEntitlementEventInput> = {}) {
    return store.applyBillingEntitlementEvent({ idempotencyKey: "quota:purchase", payloadHash: "purchase-v1",
      provider: "medevidence_billing", externalOrderId: "QUOTA_ORDER", eventType: "purchase", applyMode: "apply",
      subjectId: "subj_quota", planId: paidPlan, periodKind: "monthly", periodStart: start, periodEnd: end,
      now: start, ...overrides });
  }
  async function acquire(entitlement: Entitlement, id: string, estimate: number, now = start) {
    return limiter.acquire({ requestId: id, credentialId: credential.record.id, subjectId: "subj_quota",
      entitlementId: entitlement.id, entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code", upstreamAccountId: null, provider: null, policy: entitlement.policySnapshot, estimatedPromptTokens: estimate, now });
  }
  async function consume(entitlement: Entitlement, id: string, total: number, now = start) {
    const acquired = await acquire(entitlement, id, total, now);
    if (!acquired.ok) throw acquired.error;
    await limiter.finalize({ reservationId: acquired.reservationId, usage: { promptTokens: total - 2, completionTokens: 2, totalTokens: total }, now });
    return acquired.reservationId;
  }
  function usage(entitlement: Entitlement, now = start) {
    return limiter.getCurrentUsage({ subjectId: "subj_quota", scope: "code", entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd, policy: entitlement.policySnapshot, now });
  }
  return { store, free, limiter, event, acquire, consume, usage };
}

describe("operator gift allowance", () => {
  const giftPlanId = "plan_gift_once_fixture_v1";
  const month = new Date("2026-10-11T10:00:00Z");
  // Mirrors production: a gift granted with --replace after the signup Free.
  function withGift(total = 30_000, now = nextDay) {
    const f = fixture();
    const template = phoneSignupFreePlan(start);
    f.store.createPlan({ ...template, id: giftPlanId, displayName: "Gift fixture", policy: { ...template.policy, tokensTotal: total } });
    const gift = f.store.grantEntitlement({ subjectId: "subj_quota", planId: giftPlanId, periodKind: "unlimited", replace: true, now });
    return { ...f, gift };
  }

  it("keeps the gift on a paid purchase sent without replace_current and leaves the unused gift intact", async () => {
    const f = withGift();
    expect(f.store.getEntitlement(f.free.id)).toMatchObject({ state: "cancelled", cancelledReason: "replaced" });
    await f.consume(f.gift, "gift-only", 5_000, nextDay);
    // The billing system never sends replace_current; the gift must not conflict.
    const purchase = f.event({ now: nextDay, periodStart: nextDay, periodEnd: month });
    const paid = purchase.entitlement!;
    expect(purchase.cancelledEntitlementIds).not.toContain(f.gift.id);
    expect(f.store.getEntitlement(f.gift.id)?.state).toBe("active");
    expect(f.store.getEntitlement(f.free.id)?.state).toBe("cancelled");
    await f.consume(paid, "after-purchase", 30_000, nextDay);
    expect(await f.usage(paid, nextDay)).toMatchObject({ day: { used: 30_000 },
      freeAllowance: { entitlementId: f.gift.id, total: { used: 5_000, remaining: 25_000 } } });
  });

  it.each(["a_signup", "z_signup"])("keeps the replacement gift when grant timestamps tie (old id %s)", async id => {
    const f = withGift(30_000, start);
    // Force both sort orders relative to the random ent_* gift ID.
    f.store.database.prepare("UPDATE entitlements SET id = ? WHERE id = ?").run(id, f.free.id);
    const paid = f.event().entitlement!;
    expect(f.store.getEntitlement(id)).toMatchObject({ state: "cancelled", cancelledReason: "replaced" });
    expect(await f.usage(paid)).toMatchObject({ availableTokens: 80_000, freeAllowance: { entitlementId: f.gift.id } });
    await f.consume(paid, "split-gift", 51_000);
    expect(await f.usage(paid)).toMatchObject({ availableTokens: 29_000, day: { used: 50_000 },
      freeAllowance: { total: { used: 1_000 } } });
  });

  it("survives cancellation of the paid membership", () => {
    const f = withGift();
    const paid = f.event({ now: nextDay, periodStart: nextDay, periodEnd: month }).entitlement!;
    f.event({ idempotencyKey: "gift:cancel", payloadHash: "cancel", eventType: "cancel", now: nextDay });
    expect(f.store.getEntitlement(paid.id)?.state).toBe("cancelled");
    expect(f.store.getEntitlement(f.gift.id)?.state).toBe("active");
    expect(f.store.entitlementAccessForSubject("subj_quota", nextDay)).toMatchObject({ entitlement: { id: f.gift.id } });
  });

  it("recognises only unlimited plan_gift_once_* entitlements as allowances", () => {
    const f = withGift();
    const base = f.store.getEntitlement(f.gift.id)!;
    expect(isFreeAllowance(base)).toBe(true);
    expect(isFreeAllowance({ ...base, periodKind: "one_off", periodEnd: month })).toBe(false);
    expect(isFreeAllowancePlan("plan_gift_once_10m_v1")).toBe(true);
    expect(isFreeAllowancePlan("plan_giftXonce_10m_v1")).toBe(false);
    expect(isFreeAllowancePlan("plan_internal_high_quota_v1")).toBe(false);
  });
});

describe("one-off Free and paid balances", () => {
  it.each([
    "plan_offline_0_trial_daily_15m_v1", "plan_offline_2_live_month_200m_v1",
    "plan_offline_3_standard_monthly_500m_v1", "plan_offline_4_standard_yearly_800m_v1", "plan_paid_yearly_v1"
  ])("activates a scheduled %s alongside an existing allowance", async planId => {
    const f = fixture();
    if (!f.store.getPlan(planId)) {
      f.store.createPlan({ ...phoneSignupFreePlan(start), id: planId, policy: f.store.getPlan(paidPlan)!.policy });
    }
    await f.consume(f.free, "signup", 1_000);
    const scheduled = f.store.grantEntitlement({ subjectId: "subj_quota", planId,
      periodKind: "one_off", periodStart: nextDay, periodEnd: end, now: start });
    expect(f.store.entitlementAccessForSubject("subj_quota", nextDay)).toMatchObject({ entitlement: { id: scheduled.id } });
    await f.consume(scheduled, "paid", 2_000, nextDay);
    expect(await f.usage(scheduled, nextDay)).toMatchObject({ day: { used: 2_000 },
      freeAllowance: { entitlementId: f.free.id, total: { used: 1_000 } } });
  });

  it("preserves Free on an offline live card, splits at its cap and resumes Free after expiry", async () => {
    const f = fixture();
    const planId = "plan_offline_1_live_week_30m_v1";
    const template = phoneSignupFreePlan(start);
    f.store.createPlan({ ...template, id: planId, policy: { ...template.policy, tokensTotal: null, tokensPerMonth: 30_000 } });
    const expiry = new Date(start.getTime() + 7 * 86_400_000);
    const paid = f.event({ planId, periodKind: "one_off", periodEnd: expiry, replaceCurrent: true }).entitlement!;
    await f.consume(paid, "live-card", 28_000);
    expect(await f.usage(paid)).toMatchObject({ month: { used: 28_000 }, freeAllowance: { total: { used: 0 } } });
    const id = await f.consume(paid, "overflow", 5_000);
    expect(f.limiter.listReservations({ includeFinalized: true }).find(r => r.id === id))
      .toMatchObject({ finalPaidTokens: 2_000, finalFreeTokens: 3_000 });
    expect(f.store.entitlementAccessForSubject("subj_quota", expiry)).toMatchObject({ entitlement: { id: f.free.id } });
    expect((await f.usage(f.free, expiry)).availableTokens).toBe(7_000);
  });

  it.each([false, true])("waives terminal empty attempts without consuming Free or paid balances (paid=%s)", async paid => {
    const f = fixture();
    await f.consume(f.free, "baseline", 9_000);
    const entitlement = paid ? f.event().entitlement! : f.free;
    const acquired = await f.acquire(entitlement, "empty", 500);
    if (!acquired.ok) throw acquired.error;
    await f.limiter.finalize({ reservationId: acquired.reservationId, now: start,
      usage: { promptTokens: 500, completionTokens: 0, totalTokens: 500 },
      charge: { reason: "empty_response", exemptAttempts: [1, 2],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } });
    const result = await f.usage(entitlement);
    expect(result.freeAllowance?.total?.used).toBe(9_000);
    expect(result.minute.used).toBe(paid ? 500 : 9_500);
    expect(f.store.database.prepare("SELECT final_free_tokens, final_paid_tokens, final_total_tokens FROM token_reservations WHERE id=?")
      .get(acquired.reservationId)).toMatchObject({ final_free_tokens: 0, final_paid_tokens: 0, final_total_tokens: 500 });
  });

  it("splits only the successful attempt across remaining Free and paid balances", async () => {
    const f = fixture();
    await f.consume(f.free, "baseline", 9_000);
    const paid = f.event().entitlement!;
    await f.consume(paid, "prior-paid", 49_000);
    const acquired = await f.acquire(paid, "recovered", 2_000);
    if (!acquired.ok) throw acquired.error;
    await f.limiter.finalize({ reservationId: acquired.reservationId, now: start,
      usage: { promptTokens: 1_900, completionTokens: 100, totalTokens: 2_000 },
      charge: { reason: "empty_response", exemptAttempts: [1],
        usage: { promptTokens: 1_400, completionTokens: 100, totalTokens: 1_500 } } });
    expect(await f.usage(paid)).toMatchObject({ minute: { used: 51_000 }, day: { used: 50_000 }, month: { used: 50_000 },
      freeAllowance: { total: { used: 9_500 } } });
  });

  it("corrects the Free share of a provisional split after the paid cap", async () => {
    const f = fixture();
    await f.consume(f.free, "baseline", 9_000);
    const paid = f.event().entitlement!;
    await f.consume(paid, "prior-paid", 49_000);
    const acquired = await f.acquire({ ...paid, policySnapshot: { ...paid.policySnapshot, missingUsageCharge: "estimate" } }, "split", 2_000);
    if (!acquired.ok) throw acquired.error;
    const expired = new Date(start.getTime() + 301_000);
    await f.limiter.cleanupExpired(expired);
    expect(await f.usage(paid, expired)).toMatchObject({ day: { used: 50_000 }, freeAllowance: { total: { used: 10_000 } } });
    await f.limiter.finalize({ reservationId: acquired.reservationId, now: expired,
      usage: { promptTokens: 1_300, completionTokens: 200, totalTokens: 1_500 } });
    const usage = await f.usage(paid, expired);
    expect(usage.day.used).toBe(50_000);
    expect(usage.freeAllowance?.total?.used).toBe(9_500);
  });
  it.each([false, true])("corrects expired usage without double-posting Free/paid windows (paid=%s)", async (paid) => {
    const f = fixture();
    await f.consume(f.free, "baseline", 9_000);
    const entitlement = paid ? f.event().entitlement! : f.free;
    const acquired = await f.acquire({ ...entitlement, policySnapshot: {
      ...entitlement.policySnapshot, missingUsageCharge: "estimate", reserveTokensPerRequest: 0
    } }, "provisional", 900);
    if (!acquired.ok) throw acquired.error;
    const expired = new Date(start.getTime() + 301_000);
    await f.limiter.cleanupExpired(expired);
    await f.limiter.finalize({ reservationId: acquired.reservationId, now: expired,
      usage: { promptTokens: 600, completionTokens: 100, totalTokens: 700 } });
    const result = await f.usage(entitlement, expired);
    expect(result.day.used).toBe(paid ? 700 : 0);
    expect(result.freeAllowance?.total?.used).toBe(paid ? 9_000 : 9_700);
    expect(f.store.database.prepare("SELECT final_free_tokens, final_total_tokens FROM token_reservations WHERE id=?")
      .get(acquired.reservationId)).toMatchObject({ final_free_tokens: paid ? 0 : 700, final_total_tokens: 700 });
  });
  it.each([false, true])("retains the one-off Free on purchase (replace_current=%s), splits a request and replays without resetting either balance", async (replaceCurrent) => {
    const f = fixture();
    await f.consume(f.free, "before-purchase", 4_000);
    const purchase = f.event({ replaceCurrent });
    const paid = purchase.entitlement!;
    expect(purchase.cancelledEntitlementIds).not.toContain(f.free.id);
    expect(f.store.getEntitlement(f.free.id)?.state).toBe("active");
    expect((await f.usage(paid)).freeAllowance?.total).toMatchObject({ used: 4_000, remaining: 6_000 });
    const reservationId = await f.consume(paid, "after-purchase", 52_000);
    expect(await f.usage(paid)).toMatchObject({ minute: { used: 52_000 }, day: { used: 50_000 }, month: { used: 50_000 },
      freeAllowance: { entitlementId: f.free.id, total: { used: 6_000, remaining: 4_000 } } });
    expect(f.store.database.prepare("SELECT final_total_tokens, final_free_tokens, final_paid_tokens FROM token_reservations WHERE id = ?").get(reservationId))
      .toMatchObject({ final_total_tokens: 52_000, final_free_tokens: 2_000, final_paid_tokens: 50_000 });
    await f.limiter.finalize({ reservationId, usage: { promptTokens: 999, completionTokens: 0, totalTokens: 999 }, now: start });
    expect(f.event({ replaceCurrent }).idempotentReplay).toBe(true);
    expect((await f.usage(paid)).month.used).toBe(50_000);
    expect(f.store.entitlementAccessForSubject("subj_quota", start)).toMatchObject({ status: "active", entitlement: { id: paid.id } });
  });

  it("does not reset the one-off Free allowance across UTC midnight; paid period usage continues", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    await f.consume(paid, "day1", 55_000);
    await f.consume(paid, "day2", 20_000, nextDay);
    expect(publicTokenUsage(await f.usage(paid, nextDay))).toMatchObject({
      plan_first: true, accounting_mode: "free_then_paid_v1", day: { used: 20_000 }, month: { used: 70_000 },
      free_allowance: { total: { used: 5_000, remaining: 5_000 } } });
  });

  it("rejects a Free-only request that exceeds the remaining one-off allowance, not only a fully spent one", async () => {
    const f = fixture(1_000);
    expect((await f.usage(f.free)).availableTokens).toBe(1_000);
    const overSpill = await f.acquire(f.free, "overshoot", 50_000);
    expect(overSpill.ok).toBe(false);
    if (!overSpill.ok) {
      expect(overSpill.error.code).toBe("free_quota_exhausted");
      expect(overSpill.limitKind).toBe("token_total");
    }
    // A request that fits the remainder still succeeds.
    expect((await f.acquire(f.free, "fits", 1_000)).ok).toBe(true);
    expect((await f.usage(f.free)).availableTokens).toBe(0);
  });

  it("rejects a Free-only request with free_quota_exhausted and no retry hint once the one-off allowance is spent", async () => {
    const f = fixture(1_000);
    await f.consume(f.free, "spend", 1_000);
    const rejected = await f.acquire(f.free, "exhausted", 1);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("free_quota_exhausted");
      expect(rejected.error.retryAfterSeconds).toBeUndefined();
      expect(rejected.limitKind).toBe("token_total");
    }
    // A paid request from the same account still succeeds after purchase.
    const paid = f.event().entitlement!;
    expect((await f.acquire(paid, "paid-ok", 1_000)).ok).toBe(true);
  });

  it("protects concurrent free reservations, releases failures and uses reported completion beyond the estimate", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    await f.consume(paid, "prior-paid", 40_000);
    const [a, b] = await Promise.all([f.acquire(paid, "concurrent-a", 8_000), f.acquire(paid, "concurrent-b", 8_000)]);
    if (!a.ok || !b.ok) throw new Error("reservation failed");
    expect(await f.usage(paid)).toMatchObject({ availableTokens: 4_000, day: { reserved: 10_000 }, freeAllowance: { total: { reserved: 6_000 } } });
    await f.limiter.finalize({ reservationId: a.reservationId, now: start });
    await f.limiter.finalize({ reservationId: b.reservationId, usage: { promptTokens: 8_000, completionTokens: 12_000, totalTokens: 20_000 }, now: start });
    expect(await f.usage(paid)).toMatchObject({ availableTokens: 0, day: { used: 50_000, reserved: 0 }, freeAllowance: { total: { used: 10_000, reserved: 0 } } });
  });

  it("shares Free reservations across an upgrade while a Free-only request is in flight", async () => {
    const f = fixture();
    const pending = await f.acquire(f.free, "free-before-upgrade", 8_000);
    const paid = f.event().entitlement!;
    const next = await f.acquire(paid, "paid-after-upgrade", 8_000);
    if (!pending.ok || !next.ok) throw new Error("reservation failed");
    expect(await f.usage(paid)).toMatchObject({ day: { reserved: 8_000 }, freeAllowance: { total: { reserved: 8_000 } } });
    await f.limiter.finalize({ reservationId: next.reservationId, usage: { promptTokens: 8_000, completionTokens: 0, totalTokens: 8_000 }, now: start });
    await f.limiter.finalize({ reservationId: pending.reservationId, usage: { promptTokens: 8_000, completionTokens: 0, totalTokens: 8_000 }, now: start });
    expect(await f.usage(paid)).toMatchObject({ day: { used: 8_000 }, freeAllowance: { total: { used: 8_000 } } });
  });

  it("allows no free tokens after the one-off allowance is exhausted and rejects only requests requiring paid tokens", async () => {
    const f = fixture(10_000);
    const paid = f.event().entitlement!;
    await f.consume(paid, "fill-month-1", 60_000);
    await f.consume(paid, "fill-month-2", 40_000, nextDay);
    const thirdDay = new Date("2026-09-12T10:00:00Z");
    expect((await f.acquire(paid, "paid-still-works", 5_000, thirdDay)).ok).toBe(true);
    const freeOnly = await f.acquire(f.free, "free-only-exhausted", 1, thirdDay);
    expect(freeOnly.ok).toBe(false);
    if (!freeOnly.ok) expect(freeOnly.error.code).toBe("free_quota_exhausted");
  });

  it("keeps a request on its original day even when it finishes after midnight", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    const before = new Date("2026-09-10T23:59:59Z");
    await f.consume(paid, "prior-paid", 40_000);
    const a = await f.acquire(paid, "midnight", 20_000, before);
    if (!a.ok) throw a.error;
    await f.limiter.finalize({ reservationId: a.reservationId, usage: { promptTokens: 20_000, completionTokens: 0, totalTokens: 20_000 }, now: new Date("2026-09-11T00:00:01Z") });
    expect((await f.usage(paid, nextDay)).freeAllowance?.total?.used).toBe(10_000);
    expect((await f.usage(paid, before)).freeAllowance?.total?.used).toBe(10_000);
  });

  it("expires reservations without charging missing usage and makes their allowance available again", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    await f.acquire(paid, "expires", 20_000);
    await f.limiter.cleanupExpired(new Date(start.getTime() + 6 * 60_000));
    expect(await f.usage(paid)).toMatchObject({ day: { used: 0, reserved: 0 }, freeAllowance: { total: { used: 0, reserved: 0 } } });
  });

  it("preserves an old daily-snapshot Free entitlement through monthly and yearly purchases", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    stores.push(store);
    store.upsertSubject({ id: "subj_legacy", label: "Legacy free", state: "active", createdAt: start });
    const credential = issueAccessCredential({ subjectId: "subj_legacy", label: "Legacy free", scope: "code", expiresAt: new Date("2030-01-01Z") });
    store.insertAccessCredential(credential.record);
    const template = phoneSignupFreePlan(start);
    // Legacy snapshot: daily 1M, no tokensTotal; retained until migrated.
    store.createPlan({ ...template, id: "plan_free_daily_1m_v1", displayName: "Free · 1,000,000 tokens/day",
      policy: { ...template.policy, tokensPerDay: 1_000_000, tokensTotal: null } });
    store.createPlan({ id: paidPlan, displayName: "Monthly", policy: { tokensPerMinute: 300_000, tokensPerDay: null, tokensPerMonth: 100_000, tokensTotal: null,
      maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" }, scopeAllowlist: ["code"] });
    store.createPlan({ id: "plan_paid_yearly_v1", displayName: "Yearly", policy: { tokensPerMinute: 300_000, tokensPerDay: 6_000_000, tokensPerMonth: 200_000_000, tokensTotal: null,
      maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" }, scopeAllowlist: ["code"] });
    const legacy = store.grantEntitlement({ subjectId: "subj_legacy", planId: "plan_free_daily_1m_v1", periodKind: "unlimited", now: start });
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const purchase = store.applyBillingEntitlementEvent({ idempotencyKey: "legacy:purchase", payloadHash: "purchase-v1",
      provider: "medevidence_billing", externalOrderId: "LEGACY_ORDER", eventType: "purchase", applyMode: "apply",
      subjectId: "subj_legacy", planId: paidPlan, periodKind: "monthly", periodStart: start, periodEnd: end, now: start });
    const paid = purchase.entitlement!;
    const acquired = await limiter.acquire({ requestId: "old-free", credentialId: credential.record.id, subjectId: "subj_legacy",
      entitlementId: paid.id, entitlementPeriodStart: paid.periodStart, entitlementPeriodEnd: paid.periodEnd,
      scope: "code", upstreamAccountId: null, provider: null, policy: paid.policySnapshot, estimatedPromptTokens: 200_000, now: start });
    if (!acquired.ok) throw acquired.error;
    await limiter.finalize({ reservationId: acquired.reservationId,
      usage: { promptTokens: 199_998, completionTokens: 2, totalTokens: 200_000 }, now: start });
    expect((await limiter.getCurrentUsage({ subjectId: "subj_legacy", entitlementId: paid.id,
      entitlementPeriodStart: paid.periodStart, entitlementPeriodEnd: paid.periodEnd, policy: paid.policySnapshot, now: start })).day.used)
      .toBe(0);
    const yearly = store.applyBillingEntitlementEvent({ idempotencyKey: "legacy:year", payloadHash: "year",
      provider: "medevidence_billing", externalOrderId: "LEGACY_YEAR", eventType: "purchase", applyMode: "apply",
      subjectId: "subj_legacy", planId: "plan_paid_yearly_v1", replaceCurrent: true, periodKind: "one_off",
      periodStart: start, periodEnd: new Date("2027-09-10T10:00:00Z"), now: start }).entitlement!;
    const usage = await limiter.getCurrentUsage({ subjectId: "subj_legacy", entitlementId: yearly.id,
      entitlementPeriodStart: yearly.periodStart, entitlementPeriodEnd: yearly.periodEnd, policy: yearly.policySnapshot, now: start });
    expect(usage).toMatchObject({ day: { limit: 6_000_000 }, month: { limit: 200_000_000 },
      freeAllowance: { entitlementId: legacy.id, day: { limit: 1_000_000, used: 200_000 } } });
  });

  it("migrates legacy daily Free allowances carrying month-window usage exactly once", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    stores.push(store);
    store.upsertSubject({ id: "subj_migrate", label: "Migrate", state: "active", createdAt: start });
    const template = phoneSignupFreePlan(start);
    store.createPlan({ ...template, id: "plan_free_daily_10k_v1", displayName: "Free · 10,000 tokens/day",
      policy: { ...template.policy, tokensPerDay: 10_000, tokensTotal: null } });
    const legacy = store.grantEntitlement({ subjectId: "subj_migrate", planId: "plan_free_daily_10k_v1", periodKind: "unlimited", now: start });
    // Settled usage is booked into BOTH a day and a month window row; the
    // migration must count it once (30,000 used), not twice.
    for (const [kind, windowStart] of [["day", "2026-09-10T00:00:00.000Z"], ["month", "2026-09-01T00:00:00.000Z"]] as const) {
      store.database.prepare(`INSERT INTO entitlement_token_windows (
          entitlement_id, window_kind, window_start, prompt_tokens, completion_tokens,
          total_tokens, cached_prompt_tokens, estimated_tokens, requests, updated_at
        ) VALUES (?, ?, ?, 25000, 5000, 30000, 0, 0, 1, ?)`)
        .run(legacy.id, kind, windowStart, start.toISOString());
    }
    const result = migrateDailyFreeAllowancesToOnce(store.database, start);
    expect(result.migrated).toBe(1);
    const migrated = store.getEntitlement(legacy.id)!;
    expect(migrated.planId).toBe(phoneSignupFreePlanId);
    expect(migrated.policySnapshot).toMatchObject({ tokensTotal: 1_000_000, tokensPerDay: null, tokensPerMonth: null });
    const period = store.database.prepare(`SELECT total_tokens FROM entitlement_token_windows
      WHERE entitlement_id = ? AND window_kind = 'period' AND window_start = ?`)
      .get(legacy.id, legacy.periodStart.toISOString()) as { total_tokens: number };
    expect(period.total_tokens).toBe(30_000);
    const usage = await createSqliteTokenBudgetLimiter({ db: store.database }).getCurrentUsage({
      subjectId: "subj_migrate", entitlementId: legacy.id,
      entitlementPeriodStart: legacy.periodStart, entitlementPeriodEnd: legacy.periodEnd,
      policy: migrated.policySnapshot, now: start });
    expect(usage.freeAllowance?.total).toMatchObject({ used: 30_000, remaining: 970_000 });
  });

  it("does not create the once Free template when no legacy allowances need migration", () => {
    const store = createSqliteStore({ path: ":memory:" });
    stores.push(store);
    expect(store.getPlan(phoneSignupFreePlanId)).toBeNull();
    const result = migrateDailyFreeAllowancesToOnce(store.database, start);
    expect(result.migrated).toBe(0);
    expect(store.getPlan(phoneSignupFreePlanId)).toBeNull();
  });

  it("anchors a monthly entitlement's month window to its billing period across calendar months", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    stores.push(store);
    store.upsertSubject({ id: "subj_month_window", label: "Month window", state: "active", createdAt: start });
    const credential = issueAccessCredential({ subjectId: "subj_month_window", label: "Month window", scope: "code", expiresAt: new Date("2030-01-01Z") });
    store.insertAccessCredential(credential.record);
    store.createPlan({ id: "plan_month_window_v1", displayName: "Monthly window", scopeAllowlist: ["code"],
      policy: { tokensPerMinute: 300_000, tokensPerDay: null, tokensPerMonth: 80_000, tokensTotal: null,
        maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" } });
    const entitlement = store.applyBillingEntitlementEvent({ idempotencyKey: "window:purchase", payloadHash: "purchase-v1",
      provider: "medevidence_billing", externalOrderId: "WINDOW_ORDER", eventType: "purchase", applyMode: "apply",
      subjectId: "subj_month_window", planId: "plan_month_window_v1", periodKind: "monthly",
      periodStart: start, periodEnd: end, now: start }).entitlement!;
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const consume = async (id: string, total: number, at: Date) => {
      const acquired = await limiter.acquire({ requestId: id, credentialId: credential.record.id, subjectId: "subj_month_window",
        entitlementId: entitlement.id, entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
        scope: "code", upstreamAccountId: null, provider: null, policy: entitlement.policySnapshot, estimatedPromptTokens: total, now: at });
      if (acquired.ok) {
        await limiter.finalize({ reservationId: acquired.reservationId,
          usage: { promptTokens: total - 2, completionTokens: 2, totalTokens: total }, now: at });
      }
      return acquired;
    };
    expect((await consume("september", 50_000, start)).ok).toBe(true);
    const october = new Date("2026-10-05T10:00:00Z");
    const rejected = await consume("october-inside-period", 50_000, october);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.limitKind).toBe("token_month");
    const usage = await limiter.getCurrentUsage({ subjectId: "subj_month_window", entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
      policy: entitlement.policySnapshot, now: october });
    expect(usage.month).toMatchObject({ limit: 80_000, used: 50_000, windowStart: start.toISOString() });
  });

  it("resets a one-off yearly entitlement's month window at UTC calendar-month boundaries", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    stores.push(store);
    store.upsertSubject({ id: "subj_year_window", label: "Year window", state: "active", createdAt: start });
    const credential = issueAccessCredential({ subjectId: "subj_year_window", label: "Year window", scope: "code", expiresAt: new Date("2030-01-01Z") });
    store.insertAccessCredential(credential.record);
    store.createPlan({ id: "plan_year_window_v1", displayName: "Yearly window", scopeAllowlist: ["code"],
      policy: { tokensPerMinute: 300_000, tokensPerDay: 50_000, tokensPerMonth: 80_000, tokensTotal: null,
        maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" } });
    const entitlement = store.grantEntitlement({ subjectId: "subj_year_window", planId: "plan_year_window_v1",
      periodKind: "one_off", periodStart: start, periodEnd: new Date("2027-09-10T10:00:00Z"), now: start });
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const consume = async (id: string, total: number, at: Date) => {
      const acquired = await limiter.acquire({ requestId: id, credentialId: credential.record.id, subjectId: "subj_year_window",
        entitlementId: entitlement.id, entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
        scope: "code", upstreamAccountId: null, provider: null, policy: entitlement.policySnapshot, estimatedPromptTokens: total, now: at });
      if (acquired.ok) {
        await limiter.finalize({ reservationId: acquired.reservationId,
          usage: { promptTokens: total - 2, completionTokens: 2, totalTokens: total }, now: at });
      }
      return acquired;
    };
    expect((await consume("september-a", 50_000, start)).ok).toBe(true);
    const septemberUsage = await limiter.getCurrentUsage({ subjectId: "subj_year_window", entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
      policy: entitlement.policySnapshot, now: start });
    expect(septemberUsage.month).toMatchObject({ limit: 80_000, used: 50_000, windowStart: "2026-09-01T00:00:00.000Z" });
    const rejected = await consume("september-b", 50_000, nextDay);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.limitKind).toBe("token_month");
    const october = new Date("2026-10-01T10:00:00Z");
    expect((await consume("october", 50_000, october)).ok).toBe(true);
    const octoberUsage = await limiter.getCurrentUsage({ subjectId: "subj_year_window", entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart, entitlementPeriodEnd: entitlement.periodEnd,
      policy: entitlement.policySnapshot, now: october });
    expect(octoberUsage.month).toMatchObject({ limit: 80_000, used: 50_000, windowStart: "2026-10-01T00:00:00.000Z" });
  });

  it("activates scheduled renewal alongside Free and falls back to the same Free entitlement at final expiry", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    const renewal = f.event({ idempotencyKey: "quota:renew", payloadHash: "renew", eventType: "renew",
      periodStart: end, periodEnd: new Date("2026-11-10T10:00:00Z") }).entitlement!;
    expect(renewal.state).toBe("scheduled");
    expect(f.store.entitlementAccessForSubject("subj_quota", end)).toMatchObject({ status: "active", entitlement: { id: renewal.id } });
    expect(f.store.getEntitlement(paid.id)?.state).toBe("expired");
    expect(f.store.entitlementAccessForSubject("subj_quota", new Date("2026-11-10T10:00:00Z")))
      .toMatchObject({ status: "active", entitlement: { id: f.free.id } });
  });

  it("preserves explicit Free suspension and does not grant an internal plan an extra Free balance", async () => {
    const f = fixture();
    f.store.pauseEntitlement({ id: f.free.id, now: start });
    const paid = f.event().entitlement!;
    expect((await f.usage(paid)).freeAllowance).toBeUndefined();
    expect(f.store.getEntitlement(f.free.id)?.state).toBe("paused");
    f.store.createPlan({ id: "plan_internal", displayName: "Internal", policy: paid.policySnapshot, scopeAllowlist: ["code"] });
    const internal = f.store.grantEntitlement({ subjectId: "subj_quota", planId: "plan_internal", periodKind: "unlimited", replace: true, now: start });
    expect((await f.usage(internal)).freeAllowance).toBeUndefined();
  });

  it("pauses and cancels paid membership without accidentally targeting the remaining Free allowance", () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    f.event({ idempotencyKey: "quota:pause", payloadHash: "pause", eventType: "pause" });
    expect(f.store.entitlementAccessForSubject("subj_quota", start)).toMatchObject({ entitlement: { id: f.free.id } });
    f.event({ idempotencyKey: "quota:cancel", payloadHash: "cancel", eventType: "cancel" });
    expect(f.store.getEntitlement(paid.id)?.state).toBe("cancelled");
    expect(f.store.getEntitlement(f.free.id)?.state).toBe("active");
  });

  it.each(["day", "month"] as const)("rejects a paid %s reset while shared usage is pending, then preserves the late settlement", async (window) => {
    const f = fixture(10_000);
    await f.consume(f.free, "before-reset", 4_000);
    const paid = f.event().entitlement!;
    await f.consume(paid, "settled-before-reset", 20_000);
    const pending = await f.acquire(paid, "pending-reset", 5_000);
    if (!pending.ok) throw pending.error;
    expect(f.limiter.listReservations()[0].freeReservedTokens).toBe(0);
    const before = await f.usage(paid);
    const resetInput = { subjectId: "subj_quota", entitlementId: paid.id,
      entitlementPeriodStart: paid.periodStart, entitlementPeriodEnd: paid.periodEnd,
      policy: paid.policySnapshot, windows: [window], now: start };
    await expect(f.limiter.resetUsage(resetInput)).rejects.toMatchObject({ code: "quota_reset_conflict", httpStatus: 409 });
    expect(await f.usage(paid)).toEqual(before);
    await f.limiter.finalize({ reservationId: pending.reservationId,
      usage: { promptTokens: 5_000, completionTokens: 0, totalTokens: 5_000 }, now: start });
    await f.limiter.resetUsage(resetInput);
    expect(await f.usage(paid)).toMatchObject({ [window]: { used: 0 } });
    expect((await f.usage(paid)).freeAllowance?.total?.used).toBe(4_000);
  });

  it("reconciles nothing new for an already-settled request and keeps the one-off Free balance stable", async () => {
    const f = fixture();
    const paid = f.event().entitlement!;
    await f.consume(paid, "settled", 20_000);
    expect(await f.usage(paid)).toMatchObject({ day: { used: 20_000 }, freeAllowance: { total: { used: 0 } } });
    expect(f.store.database.prepare("SELECT COUNT(*) AS n FROM token_reservations WHERE finalized_at IS NULL").get())
      .toMatchObject({ n: 0 });
  });

  it("uses the actual signup Free missing-usage policy instead of a hand-written test substitute", async () => {
    const f = fixture();
    const pending = await f.acquire(f.free, "free-without-usage", 7_000);
    if (!pending.ok) throw pending.error;
    expect(f.free.policySnapshot.missingUsageCharge).toBe("estimate");
    const result = await f.limiter.finalize({ reservationId: pending.reservationId, now: start });
    expect(result).toMatchObject({ finalTotalTokens: 7_000, finalUsageSource: "estimate" });
    expect((await f.usage(f.free)).freeAllowance?.total).toMatchObject({ used: 7_000, remaining: 3_000 });
  });

  it("keeps users with unspent one-off Free out of the exhausted dashboard filter", async () => {
    const f = fixture(1_000_000);
    const paid = f.event().entitlement!;
    await f.consume(paid, "dashboard-day1", 50_000);
    await f.consume(paid, "dashboard-day2", 50_000, nextDay);
    const thirdDay = new Date("2026-09-12T10:00:00Z");
    const dashboard = await buildQuotaDashboardData(f.store, { now: thirdDay });
    const entry = dashboard.users.find((item) => item.user.id === "subj_quota")!;
    const freeTotal = entry.token_usage?.free_allowance?.total;
    expect(entry.token_usage?.month.remaining).toBe(0);
    expect(freeTotal?.used).toBe(0);
    expect(freeTotal?.remaining).toBeGreaterThan(0);
    expect(entry.quota_exhausted).toBe(false);
    expect(dashboard.summary.exhausted_users).toBe(0);
  });
});
