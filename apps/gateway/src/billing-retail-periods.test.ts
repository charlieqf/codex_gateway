import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { issueAccessCredential } from "@codex-gateway/core";
import { createSqliteStore, createSqliteTokenBudgetLimiter } from "@codex-gateway/store-sqlite";
import { registerBillingAdminRoutes } from "./billing-admin.js";
import { buildGateway } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

it("returns invalid_period over Billing HTTP without applying a year tagged monthly, then accepts the corrected request", async () => {
  const store = createSqliteStore({ path: ":memory:" });
  const app = Fastify({ logger: false });
  cleanups.push(async () => { await app.close(); store.close(); });
  const token = "billing-period-test-token-only";
  registerBillingAdminRoutes(app, { access: { token, nextToken: null }, tokenMode: "env", billingStore: store, planEntitlementStore: store });
  store.upsertSubject({ id: "period-http-user", label: "Fixture", state: "active", createdAt: new Date() });
  store.createPlan({ id: "plan_paid_yearly_v1", displayName: "Yearly", scopeAllowlist: ["code"],
    policy: { tokensPerMinute: 300_000, tokensPerDay: 6_000_000, tokensPerMonth: 200_000_000, tokensTotal: null,
      maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" } });
  const request = (periodKind: string) => app.inject({ method: "POST", url: "/gateway/admin/billing/v1/entitlement-events",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": "period:year:purchase" },
    payload: { provider: "medevidence_billing", external_order_id: "period-order", subject_id: "period-http-user",
      event_type: "purchase", plan_id: "plan_paid_yearly_v1", period_kind: periodKind,
      period_start: "2030-09-14T03:41:27.867Z", period_end: "2031-09-14T03:41:27.867Z" } });
  const bad = await request("monthly");
  expect(bad.statusCode).toBe(400);
  expect(bad.json()).toMatchObject({ error: { code: "invalid_period" } });
  expect(store.listBillingEvents().events).toHaveLength(0);
  expect(store.listEntitlements({ subjectId: "period-http-user" })).toHaveLength(0);
  const valid = await request("one_off");
  expect(valid.statusCode).toBe(200);
  expect(valid.json()).toMatchObject({ applied: true, entitlement: { period_kind: "one_off" } });
  expect((await request("one_off")).json()).toMatchObject({ applied: true, idempotent_replay: true });
});

it.each(["rollover", "refund"])("reports consecutive monthly renewals, replay and %s through the public APIs", async scenario => {
  const [start, jan, feb, mar] = ["2026-12-09", "2027-01-09", "2027-02-09", "2027-03-09"]
    .map(date => date + "T09:27:57.524Z");
  let now = new Date(start);
  const store = createSqliteStore({ path: ":memory:" });
  const subjectId = "renewal-fixture";
  const planId = "plan_paid_monthly_v1";
  const billingToken = "renewal-fixture-admin-token";
  store.upsertSubject({ id: subjectId, label: "Renewal", state: "active", createdAt: now });
  const issued = issueAccessCredential({ subjectId, label: "Desktop", scope: "code", now, expiresAt: new Date(mar) });
  store.insertAccessCredential(issued.record);
  const plan = store.createPlan({ id: planId, displayName: "Monthly", scopeAllowlist: ["code"], now,
    policy: { tokensPerMinute: 300_000, tokensPerDay: null, tokensPerMonth: 100_000, tokensTotal: null,
      maxPromptTokensPerRequest: null, maxTotalTokensPerRequest: null, reserveTokensPerRequest: 0, missingUsageCharge: "none" } });
  const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
  const app = buildGateway({ authMode: "credential", sessionStore: store, tokenBudgetLimiter: limiter,
    billingAdminToken: billingToken, now: () => now, logger: false });
  cleanups.push(() => app.close());
  const post = async (order: string, event: string, fields: Record<string, string>) => {
    const response = await app.inject({ method: "POST", url: "/gateway/admin/billing/v1/entitlement-events",
      headers: { authorization: `Bearer ${billingToken}`, "idempotency-key": `${order}:${event}` },
      payload: { provider: "payment", subject_id: subjectId, external_order_id: order, event_type: event, ...fields } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().applied).toBe(true);
    return response;
  };
  const period = (from: string, to: string) => ({ plan_id: planId, period_kind: "monthly", period_start: from, period_end: to });
  const current = async (from: string, to: string, count: number, used: number) => {
    const response = await app.inject({ url: "/gateway/credentials/current", headers: { authorization: `Bearer ${issued.token}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      entitlement: { state: "active", period_kind: "monthly", period_start: from, period_end: to, scheduled_paid_period_count: count },
      token_usage: { available_tokens: 100_000 - used, month: { used } }
    });
  };

  const purchase = await post("initial", "purchase", period(start, jan));
  const reservation = await limiter.acquire({ requestId: "monthly-usage", subjectId, credentialId: issued.record.id,
    entitlementId: purchase.json().entitlement.id, entitlementPeriodStart: now, entitlementPeriodEnd: new Date(jan),
    scope: "code", upstreamAccountId: null, provider: null, estimatedPromptTokens: 250, policy: plan.policy, now });
  if (!reservation.ok) throw reservation.error;
  await limiter.finalize({ reservationId: reservation.reservationId, usage: { promptTokens: 200, completionTokens: 50, totalTokens: 250 }, now });
  await current(start, jan, 0, 250);
  const first = await post("first", "renew", period(jan, feb));
  expect(first.json()).toMatchObject({ entitlement: { state: "scheduled", ...period(jan, feb) }, cancelled_entitlement_ids: [] });
  await current(start, jan, 1, 250);
  const second = await post("second", "renew", period(feb, mar));
  expect(second.json()).toMatchObject({ entitlement: { state: "scheduled", ...period(feb, mar) }, cancelled_entitlement_ids: [] });
  await current(start, jan, 2, 250);
  const replay = await post("second", "renew", period(feb, mar));
  expect(replay.json()).toMatchObject({ idempotent_replay: true, entitlement: { id: second.json().entitlement.id } });
  await current(start, jan, 2, 250);
  if (scenario === "rollover") {
    now = new Date(jan);
    await current(jan, feb, 1, 0);
  } else {
    const refund = await post("first", "cancel", { entitlement_id: first.json().entitlement.id, reason: "payment_refunded" });
    expect(refund.json().entitlement).toMatchObject({ id: first.json().entitlement.id, state: "cancelled" });
    await current(start, jan, 1, 250);
    expect(store.getEntitlement(second.json().entitlement.id)?.state).toBe("scheduled");
  }
  now = new Date(feb);
  await current(feb, mar, 0, 0);
});
