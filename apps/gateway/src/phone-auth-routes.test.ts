import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultImageGenerationFeaturePolicy,
  encryptSecret,
  issueAccessCredential,
  issueUnifiedClientKey,
  type MessageInput,
  type ProviderAdapter,
  type ProviderHealth,
  type StreamEvent,
  type UpstreamAccount
} from "@codex-gateway/core";
import {
  createResearchSqliteStore,
  deviceObservationReport,
  createSqliteClientEventsStore,
  createSqliteStore
} from "@codex-gateway/store-sqlite";
import type { ImageGenerationProvider } from "./image-generation.js";
import { buildGateway } from "./index.js";
import {
  phoneAuthLegacyMedevidenceOrigin,
  phoneAuthR760MedevidenceOrigin
} from "./medevidence-origin-policy.js";
import {
  createMedevidenceRuntimeKeyValidator,
  type MedevidenceRuntimeKeyValidator
} from "./medevidence-runtime-key.js";
import {
  PhoneAuthService,
  phoneAuthGatewayOrigin,
  phoneAuthMedevidenceOrigin
} from "./services/phone-auth-service.js";
import { InMemoryRequestRateLimiter } from "./services/rate-limiter.js";
import type {
  VisionAssetReadGrant,
  VisionAssetService,
  VisionAssetUploadGrant
} from "./services/vision-asset-service.js";

const start = new Date("2026-08-20T00:00:00.000Z");
const clientVersion = "1.2.3";
const versionHeader = { "x-medevidence-client-version": clientVersion };
const encryptionSecret = "resolver-encryption-secret-32-characters";
const recoverySecret = "unified-recovery-secret-32-characters-min";
const billingAdminToken = "billing-admin-token-phone-auth-test";
const savedEnvironment = new Map<string, string | undefined>();

for (const name of [
  "GATEWAY_DEVICE_INTERNAL_TOKEN",
  "GATEWAY_PUBLIC_BASE_URL",
  "GATEWAY_API_KEY_ENCRYPTION_SECRET",
  "GATEWAY_PHONE_AUTH_MODE",
  "GATEWAY_DESKTOP_VERSION_GATE",
  "GATEWAY_MINIMUM_DESKTOP_VERSION",
  "GATEWAY_DESKTOP_DOWNLOAD_URL",
  "GATEWAY_MEDEVIDENCE_R760_MINIMUM_DESKTOP_VERSION",
  "GATEWAY_BILLING_IDENTITY_PROVIDER"
]) {
  savedEnvironment.set(name, process.env[name]);
}

afterEach(() => {
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("internal phone auth v1 routes", () => {
  it("switches only verified paid logins, shares capacity, and revokes both runtimes on local logout", async () => {
    const holds: Array<() => void> = [];
    let now = start;
    let duringValidation: (() => Promise<void>) | undefined;
    const { app, subjectId, unified, backing, db, post, v1, body, ticket, login, bootstrap, resolve, med, current, subjects } =
      createDevicePilotFixture({ now: () => now, holds, onValidation: () => duringValidation?.() });
    try {
      const legacy = (await post(v1 + "login/start", body("a"))).json();
      expect((await current(backing.token)).statusCode).toBe(200);
      subjects.add(subjectId);
      const first = ticket("a");
      expect((await login("b", first)).statusCode).toBe(403);
      expect((await current(backing.token)).statusCode).toBe(200);
      const a = (await login("a", first)).json();
      expect(a.device_observed).toBe(true);
      subjects.clear();
      expect((await bootstrap(legacy.access_token)).statusCode).toBe(401);
      expect((await post(v1 + "login/start", body("b"))).statusCode).toBe(426);
      const blocked = await current(backing.token);
      expect(blocked.statusCode).toBe(426);
      expect(blocked.json().error).toMatchObject({ minimum_version: clientVersion, download_url: "https://updates.example/medevidence.exe" });
      expect((await post(v1 + "token/refresh", { ...body("a"), phone: undefined, refresh_token: legacy.refresh_token })).statusCode).toBe(401);
      expect((await current(unified.token)).statusCode).toBe(426);
      expect((await resolve(unified.token)).statusCode).toBe(426);
      expect((await post("billing/v1/subscription/pause", {}, backing.token)).statusCode).toBe(426);
      expect((await med({ principal_id: "principal" })).statusCode).toBe(403);
      expect((await med({ principal_id: "other" })).statusCode).toBe(200);
      const b = (await login("b")).json();
      expect((await login("c")).json().error.code).toBe("device_active_limit");
      const ar = (await bootstrap(a.access_token)).json().unified_key.key;
      const br = (await bootstrap(b.access_token)).json().unified_key.key;
      const ak = (await resolve(ar)).json(), bk = (await resolve(br)).json();
      const ag = ak.codex_gateway.api_key, bg = bk.codex_gateway.api_key, bm = bk.medevidence.api_key;
      expect((await current(ag)).json().credential.rate.concurrentRequests).toBe(4);
      expect((await current(ar)).statusCode).toBe(409);
      expect((await current(bm)).statusCode).toBe(409);
      expect((await resolve(bg)).statusCode).toBe(409);
      expect((await med({ token: bg })).statusCode).toBe(403);
      expect((await med({ token: bm })).json().principal_id).toBe("principal");
      const activity = () => db.prepare("SELECT last_activity_at t FROM device_installations WHERE device_id=?").get(body("b").device_id)?.t;
      now = new Date(+now + 1000);
      const call = { token: bm, call_id: randomUUID() };
      expect((await med(call, "admit")).statusCode).toBe(200);
      const accepted = +now;
      now = new Date(+now + 1000);
      expect((await med(call, "admit")).statusCode).toBe(200);
      expect(activity()).toBe(accepted);
      const chat = (token: string) => app.inject({ method: "POST", url: "/v1/chat/completions",
        headers: { authorization: "Bearer " + token }, payload: { model: "medcode", messages: [{ role: "user", content: "hello" }] }
      }).then(r => r);
      const running = [ag, ag, ag, bg].map(chat);
      await vi.waitFor(() => expect(holds).toHaveLength(4));
      expect(activity()).toBe(+now);
      now = new Date(+now + 1000);
      for (const key of [ag,bg]) expect((await chat(key)).json().error.limit_kind).toBe("concurrency");
      expect(activity()).toBe(+now - 1000);
      holds.shift()!();
      await Promise.race(running);
      running.push(chat(bg));
      await vi.waitFor(() => expect(holds).toHaveLength(4));
      duringValidation = async () => {
        expect((await post(v1 + "device/logout", { secret: "b".repeat(64) }, b.access_token)).statusCode).toBe(204);
      };
      expect((await resolve(br)).json().error.code).toBe("device_grant_invalid");
      holds.splice(0).forEach(done => done());
      expect((await Promise.all(running)).map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
      expect((await current(bg)).statusCode).toBe(409);
      expect((await med(call, "admit")).statusCode).toBe(403);
      expect((await current(ag)).statusCode).toBe(200);
      expect((await login("c")).statusCode).toBe(200);
      expect((await post(v1 + "device/logout", { secret: first.secret }, a.access_token)).statusCode).toBe(204);
      expect((await login("d")).json().error.code).toBe("device_rolling_limit");
      expect((await login("a", first)).statusCode).toBe(409);
    } finally {
      holds.splice(0).forEach(done => done());
      await app.close();
    }
  });

  it("keeps legacy access until both SMS proof and MedEvidence readiness succeed", async () => {
    let now = start;
    const prepare = vi.fn(async () => { throw new Error("MedEvidence offline"); });
    const f = createDevicePilotFixture({ now: () => now, prepare });
    try {
      f.subjects.add(f.subjectId);
      const expired = f.ticket("a");
      now = new Date(+start + 300000);
      expect((await f.login("a", expired)).statusCode).toBe(403);
      expect(prepare).not.toHaveBeenCalled();
      expect((await f.login("a")).statusCode).toBe(503);
      expect(prepare).toHaveBeenCalledTimes(1);
      const legacy = await f.post(f.v1 + "login/start", f.body("a"));
      expect(legacy.statusCode).toBe(200);
      expect((await f.bootstrap(legacy.json().access_token)).json().unified_key.key).toBe(f.unified.token);
      expect((await f.current(f.backing.token)).statusCode).toBe(200);
      expect((await f.med({ principal_id: "principal" })).statusCode).toBe(200);
      expect(f.store.deviceAccess.rateKey(f.subjectId)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  it("preserves occupied slots across a billing key rotation and allows bootstrap on the same grant", async () => {
    const holds: Array<() => void> = [];
    const f = createDevicePilotFixture({ holds });
    try {
      f.subjects.add(f.subjectId);
      const session = (await f.login("a")).json();
      const bootstrap = async () => (await f.bootstrap(session.access_token)).json().unified_key.key;
      const initial = await bootstrap();
      const keys = (await f.resolve(initial)).json();
      const chat = (token: string) => f.app.inject({ method: "POST", url: "/v1/chat/completions",
        headers: { authorization: "Bearer " + token }, payload: { model: "medcode", messages: [{ role: "user", content: "hello" }] }
      }).then(r => r);
      const running = Array.from({ length: 4 }, () => chat(keys.codex_gateway.api_key));
      await vi.waitFor(() => expect(holds).toHaveLength(4));
      const rotation = await f.app.inject({ method: "POST", url: "/gateway/admin/billing/v1/subjects/" + f.subjectId + "/keys",
        headers: { authorization: "Bearer " + billingAdminToken, "idempotency-key": randomUUID() },
        payload: { revoke_previous: true, grace_period_seconds: 0 } });
      expect(rotation.statusCode).toBe(200);
      expect((await f.resolve(initial)).statusCode).toBe(401);
      expect((await f.current(keys.codex_gateway.api_key)).json().error.code).toBe("revoked_credential");
      expect((await f.med({ token: keys.medevidence.api_key })).statusCode).toBe(403);
      const next = (await f.resolve(await bootstrap())).json();
      expect((await f.med({ token: next.medevidence.api_key })).statusCode).toBe(200);
      expect((await chat(next.codex_gateway.api_key)).statusCode).toBe(429);
      holds.splice(0).forEach(done => done());
      expect((await Promise.all(running)).every(r => r.statusCode === 200)).toBe(true);
    } finally {
      holds.splice(0).forEach(done => done());
      await f.app.close();
    }
  });

  it("rechecks free limits on both runtimes without losing history or preventing local logout", async () => {
    const f = createDevicePilotFixture();
    try {
      f.subjects.add(f.subjectId);
      const a = (await f.login("a")).json(), b = (await f.login("b")).json();
      const keys = (await f.resolve((await f.bootstrap(a.access_token)).json().unified_key.key)).json();
      const free = "plan_free_once_fixture_v1";
      f.store.createPlan({ ...f.store.getPlan("plan_paid_monthly_v1")!, id: free, now: start });
      f.db.prepare("UPDATE entitlements SET plan_id=? WHERE subject_id=?").run(free, f.subjectId);
      const status = await f.app.inject({ url: "/gateway/auth/v1/device/current",
        headers: { ...versionHeader, authorization: "Bearer " + a.access_token } });
      expect(status.json()).toMatchObject({ mode: "enforce", active: 2, rolling: 2,
        limits: { max_active: 1, max_rolling: 2, over_active: true } });
      const chat = () => f.app.inject({ method: "POST", url: "/v1/chat/completions",
        headers: { authorization: "Bearer " + keys.codex_gateway.api_key },
        payload: { model: "medcode", messages: [{ role: "user", content: "test" }] } });
      const call = { token: keys.medevidence.api_key, call_id: randomUUID() };
      const pending = () => f.db.prepare("SELECT COUNT(*) n FROM token_reservations WHERE finalized_at IS NULL").get()?.n;
      expect((await chat()).json().error.code).toBe("device_active_limit");
      expect(pending()).toBe(0);
      expect((await f.med(call, "admit")).statusCode).toBe(403);
      expect((await f.post(f.v1 + "device/logout", { secret: "b".repeat(64) }, b.access_token)).statusCode).toBe(204);
      expect((await f.med(call, "admit")).statusCode).toBe(200);
      expect((await chat()).statusCode).toBe(200);
    } finally { await f.app.close(); }
  });

  it("observes over-limit installations and only releases the proven local grant", async () => {
    let now = start;
    const { app, service, store, subjectId, unified } = createFixture({
      observe: true, now: () => now, planId: "plan_paid_monthly_v1",
      phoneRequestsPerMinute: 100, deviceRequestsPerMinute: 100, ipRequestsPerMinute: 100
    });
    try {
      const phone = "13800138000";
      service.prepareIdentity({ phone, subjectId, unifiedKey: unified.token, requestId: "prepare" });
      const post = (path: string, payload: object, token?: string) => app.inject({
        method: "POST", url: "/gateway/auth/v1/" + path, payload,
        headers: { ...versionHeader, ...(token && { authorization: "Bearer " + token }) }
      });
      const current = (token: string) => app.inject({ url: "/gateway/auth/v1/device/current",
        headers: { ...versionHeader, authorization: "Bearer " + token } });
      const client = (name: string) => ({ client: "medevidence-desktop", contract_version: 1, device_id: "desktop-test-device-" + name });
      const login = (name: string, intent = "login", op = name, secret = name.repeat(64)) =>
        post("login/start", { ...client(name), phone, device_observation: { intent, secret, operation_id: "test-operation-id-" + op } });
      const report = () => deviceObservationReport(store.database, now, subjectId).account;
      const legacy = (await post("login/start", { ...client("b"), phone })).json();
      expect(report()?.registration).toBeNull();
      expect((await post("device/logout", { secret: "b".repeat(64) }, legacy.access_token)).statusCode).toBe(401);
      const a = (await login("a")).json();
      const b = (await login("b")).json();
      const c = (await login("c")).json();
      expect(c.device_observed).toBe(true);
      expect((await app.inject({ url: "/gateway/auth/v1/device/current",
        headers: { authorization: "Bearer " + c.access_token } })).statusCode).toBe(426);
      const snapshot = (await current(c.access_token)).json();
      expect(snapshot).toEqual({ mode: "observe", active: 3, rolling: 3,
        expires_at: new Date(start.getTime() + 3600000).toISOString(),
        simulation: { max_active: 2, max_rolling: 3, over_active: true, over_rolling: false } });
      expect(report()?.sessionEstimate?.active).toBe(1);
      expect(report()?.registration).toMatchObject({ active: 3, recent: 3, overActive: true });
      expect((await login("b", "login", "fake", "a".repeat(64))).statusCode).toBe(409);
      expect((await login("b", "resume", "a")).statusCode).toBe(409);
      expect((await post("device/logout", { secret: "a".repeat(64), device_id: client("b").device_id }, a.access_token)).statusCode).toBe(400);
      expect((await post("device/logout", { secret: "a".repeat(64) }, b.access_token)).statusCode).toBe(401);
      now = new Date(start.getTime() + 60000);
      const retry = (await login("b")).json();
      expect(retry.session_absolute_expires_at).toBe(snapshot.expires_at);
      expect((await post("logout", {}, retry.access_token)).statusCode).toBe(204);
      const resumed = (await login("b", "resume")).json();
      const rotated = (await post("token/refresh", { ...client("b"), refresh_token: resumed.refresh_token })).json();
      expect(rotated.refresh_idle_expires_in_seconds).toBe(3540);
      expect((await current(rotated.access_token)).json()).toEqual(snapshot);
      expect(store.database.prepare("SELECT MAX(last_activity_at) AS t FROM device_installations").get()?.t).toBe(start.getTime());
      const release = () => post("device/logout", { secret: "b".repeat(64) }, rotated.access_token);
      expect((await release()).statusCode).toBe(204);
      expect((await release()).statusCode).toBe(401);
      expect((await login("b")).statusCode).toBe(409);
      expect((await login("b", "resume")).statusCode).toBe(409);
      expect((await post("token/refresh", { ...client("b"), refresh_token: b.refresh_token })).statusCode).toBe(401);
      expect((await post("session/bootstrap", {}, b.access_token)).statusCode).toBe(401);
      expect((await post("session/bootstrap", {}, legacy.access_token)).statusCode).toBe(200);
      expect((await current(a.access_token)).json()).toMatchObject({ active: 2, rolling: 3 });
      expect((await login("b", "login", "new")).statusCode).toBe(200);
      expect((await release()).statusCode).toBe(401);
      expect((await login("d")).statusCode).toBe(200);
      expect(report()?.registration).toMatchObject({ active: 4, rolling: 4, overRolling: true });
      now = new Date(snapshot.expires_at);
      expect((await login("a", "resume")).statusCode).toBe(409);
      expect(report()?.registration).toMatchObject({ active: 2, rolling: 4 });
    } finally { await app.close(); }
  });

  it("keeps recovery bound to its original grant after removing the account from observation", async () => {
    const subjects = new Set(["subj_internal"]);
    const { app, service, subjectId, unified, store } = createFixture({ subjects });
    try {
      const phone = "13800138000";
      service.prepareIdentity({ phone, subjectId, unifiedKey: unified.token, requestId: "prepare" });
      const secret = "b".repeat(64);
      const operationId = randomUUID();
      const login = (intent: "login" | "resume", op = operationId) =>
        service.login({ phone, deviceId: "desktop-device-test", requestId: randomUUID(),
          observation: { intent, operationId: op, secret } }).response;
      const first = login("login");
      subjects.clear();
      expect(login("login", randomUUID()).device_observed).toBeUndefined();
      expect(login("login").device_observed).toBe(true);
      expect(() => login("resume", randomUUID())).toThrow(/grant/);
      const recovery = login("resume");
      expect(recovery.device_observed).toBe(true);
      expect(recovery.session_absolute_expires_at).toBe(first.session_absolute_expires_at);
      service.logoutDevice(recovery.access_token, secret, randomUUID());
      expect(() => login("resume")).toThrow(/grant/);
      expect(() => login("login")).toThrow(/grant/);
      expect(deviceObservationReport(store.database, start, subjectId).account?.registration)
        .toMatchObject({ active: 0, rolling: 1 });
    } finally { await app.close(); }
  });

  it("leaves observation disabled by default and rolls back failed session binding", async () => {
    for (const observe of [false, "other", true] as const) {
      const { app, service, subjectId, unified, store } = createFixture({ observe });
      try {
        const phone = "13800138000";
        service.prepareIdentity({ phone, subjectId, unifiedKey: unified.token, requestId: "prepare" });
        store.database.exec(`CREATE TEMP TRIGGER fail_bind BEFORE INSERT ON device_grant_sessions
          BEGIN SELECT RAISE(ABORT,'simulated binding failure'); END;`);
        const login = () => service.login({ phone, deviceId: "desktop-test-device", requestId: "login",
          observation: { intent: "login", operationId: randomUUID(), secret: "a".repeat(64) } });
        if (observe === true) expect(login).toThrow("simulated binding failure");
        else expect(login().response.device_observed).toBeUndefined();
        for (const table of ["device_grants", "device_installations", "device_grant_sessions"])
          expect(store.database.prepare("SELECT * FROM " + table).all()).toHaveLength(0);
        for (const table of ["phone_auth_sessions", "phone_auth_refresh_tokens"])
          expect(store.database.prepare("SELECT * FROM " + table).all()).toHaveLength(observe === true ? 0 : 1);
      } finally { await app.close(); }
    }
  });
  it("accepts support using phone access before bootstrap and rejects revoked sessions without consuming model quota", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gateway-support-auth-"));
    const fixture = createFixture({ clientEventsPath: join(directory, "client-events.db") });
    try {
      fixture.service.prepareIdentity({ phone: "13800138000", subjectId: fixture.subjectId, unifiedKey: fixture.unified.token, requestId: "prepare-support-test" });
      const login = await fixture.app.inject({ method: "POST", url: "/gateway/auth/v1/login/start", headers: versionHeader,
        payload: { phone: "13800138000", client: "medevidence-desktop", device_id: "support-test-device", contract_version: 1 } });
      expect(login.statusCode).toBe(200);
      const token = login.json().access_token;
      const payload = { schema_version: 1, report_id: randomUUID(), failure_id: randomUUID(), kind: "automatic",
        occurred_at: start.toISOString(), app_name: "goldencode", app_version: "2.0.0-beta.152", platform: "win32", process: "main",
        operation: "bootstrap", error_code: "request_timeout", final_state: "failed", account_subject_id: fixture.subjectId };
      const submit = () => fixture.app.inject({ method: "POST", url: "/gateway/client-events/support", payload, headers: { authorization: `Bearer ${token}` } });
      const first = await submit(); expect(first.statusCode).toBe(201);
      const found = await fixture.app.inject({ method: "POST", url: "/gateway/admin/client-support/query",
        headers: { authorization: `Bearer ${billingAdminToken}` }, payload: { phone: "13800138000" } });
      expect(found.statusCode).toBe(200);
      expect(found.json().reports[0].subject_id).toBe(fixture.subjectId);
      expect((await submit()).statusCode).toBe(200);
      fixture.service.logout(token, "logout-support-test");
      expect((await submit()).statusCode).toBe(401);
      expect((await fixture.app.inject({ method: "POST", url: "/gateway/client-events/support", payload })).statusCode).toBe(200);
      expect(fixture.store.listRequestEvents().filter(row => row.requestId === first.headers["x-request-id"])).toHaveLength(0);
    } finally { await fixture.app.close(); rmSync(directory, { recursive: true, force: true }); }
  });
  it("takes a newly provisioned free account through the existing Desktop login and resolver contract", async () => {
    const fixture = createFixture({ billingIdentityCoordination: true });
    try {
      const adminHeaders = { authorization: `Bearer ${billingAdminToken}` };
      const body = { provider: "medevidence_billing_test", external_user_id: "medevidence_test_new" };
      const resolved = await fixture.app.inject({ method: "POST", url: "/gateway/admin/billing/v1/subjects/resolve",
        headers: adminHeaders, payload: { ...body, phone: "13900139000" } });
      expect(resolved.json().status).toBe("create_ready");
      const created = await fixture.app.inject({ method: "POST", url: "/gateway/admin/billing/v1/subjects",
        headers: { ...adminHeaders, "idempotency-key": "new-phone-signup" }, payload: { ...body, scope_allowlist: ["code"] } });
      expect(created.statusCode).toBe(200);
      const login = await fixture.app.inject({ method: "POST", url: "/gateway/auth/v1/login/start", headers: versionHeader,
        payload: { phone: "13900139000", client: "medevidence-desktop", device_id: "sms-signup-route-device", contract_version: 1 } });
      expect(login.statusCode).toBe(200);
      const headers = { ...versionHeader, authorization: `Bearer ${login.json().access_token}` };
      const bootstrap = await fixture.app.inject({ method: "POST", url: "/gateway/auth/v1/session/bootstrap", headers, payload: {} });
      expect(bootstrap.statusCode).toBe(200);
      expect(bootstrap.json().unified_key.key).toBe(created.json().credential.key);
      const account = await fixture.app.inject({ url: "/gateway/account/v1/current", headers });
      expect(account.statusCode).toBe(200);
      expect(account.json().subject.id).toBe(created.json().subject.id);
      const resolver = await fixture.app.inject({ method: "POST", url: "/gateway/unified-keys/resolve",
        headers: { ...versionHeader, authorization: `Bearer ${bootstrap.json().unified_key.key}` }, payload: {} });
      expect(resolver.statusCode).toBe(200);
      const current = await fixture.app.inject({ url: "/gateway/credentials/current",
        headers: { ...versionHeader, authorization: `Bearer ${resolver.json().codex_gateway.api_key}` } });
      expect(current.statusCode).toBe(200);
      expect(current.json().credential.token.tokensPerDay).toBeNull();
      expect(current.json().credential.token.tokensTotal).toBe(1_000_000);
      expect(fixture.store.listEntitlements({ subjectId: created.json().subject.id })[0]?.policySnapshot.tokensTotal).toBe(1_000_000);
      const unknown = await fixture.app.inject({ method: "POST", url: "/gateway/auth/v1/login/start", headers: versionHeader,
        payload: { phone: "13700137000", client: "medevidence-desktop", device_id: "temporary-route-device", contract_version: 1 } });
      expect(unknown.json().error.code).toBe("phone_not_registered");
      expect(fixture.store.listSubjects()).toHaveLength(2);
    } finally {
      await fixture.app.close();
    }
  });

  it("reuses the existing phone session and key after billing identity linking without an external token", async () => {
    const fixture = createFixture({ billingIdentityCoordination: true });
    try {
      const prepared = await fixture.app.inject({
        method: "POST", url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: { phone: "13800138000", subject_id: fixture.subjectId, unified_key: fixture.unified.token }
      });
      expect(prepared.statusCode).toBe(200);
      const linked = await fixture.app.inject({
        method: "POST", url: "/gateway/admin/billing/v1/subjects/resolve",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: { provider: "medevidence_billing_test", external_user_id: "medevidence_test_21", phone: "13800138000" }
      });
      expect(linked.json()).toMatchObject({ status: "linked", subject: { id: fixture.subjectId } });
      const login = await fixture.app.inject({
        method: "POST", url: "/gateway/auth/v1/login/start", headers: versionHeader,
        payload: { phone: "13800138000", client: "medevidence-desktop", device_id: "desktop-sms-phone-test", contract_version: 1 }
      });
      expect(login.statusCode).toBe(200);
      expect(login.json()).toMatchObject({ auth_method: "transition_phone_only", subject: { id: fixture.subjectId } });
      const authHeaders = { ...versionHeader, authorization: `Bearer ${login.json().access_token}` };
      const bootstrap = await fixture.app.inject({
        method: "POST", url: "/gateway/auth/v1/session/bootstrap", headers: authHeaders, payload: {}
      });
      const current = await fixture.app.inject({
        method: "GET", url: "/gateway/account/v1/current", headers: authHeaders
      });
      expect(bootstrap.statusCode).toBe(200);
      expect(bootstrap.json().unified_key.key).toBe(fixture.unified.token);
      expect(current.statusCode).toBe(200);
      expect(current.json().subject.id).toBe(fixture.subjectId);
      expect(fixture.store.listUnifiedClientKeys()).toHaveLength(1);
      expect(fixture.app.hasRoute({ method: "POST", url: "/gateway/auth/v2/runtime/authorize" })).toBe(false);
    } finally {
      await fixture.app.close();
    }
  });

  it("keeps legacy clients on nip.io and routes only fixed clients to R760", async () => {
    const fixture = createFixture({
      medevidenceR760MinimumDesktopVersion: "2.0.0-beta.47"
    });
    try {
      const health = await fixture.app.inject({
        method: "GET",
        url: "/gateway/health"
      });
      expect(health.json().medevidence_routing).toEqual({
        mode: "versioned",
        r760_minimum_desktop_version: "2.0.0-beta.47"
      });

      const resolve = (version?: string) =>
        fixture.app.inject({
          method: "POST",
          url: "/gateway/unified-keys/resolve",
          headers: {
            authorization: `Bearer ${fixture.unified.token}`,
            ...(version
              ? { "x-medevidence-client-version": version }
              : {})
          },
          payload: {}
        });

      const missingVersion = await resolve();
      const lowerVersion = await resolve("2.0.0-beta.46");
      const malformedVersion = await resolve("beta.47");
      const fixedVersion = await resolve("2.0.0-beta.47");

      expect(missingVersion.statusCode).toBe(200);
      expect(lowerVersion.statusCode).toBe(200);
      expect(malformedVersion.statusCode).toBe(200);
      expect(fixedVersion.statusCode).toBe(200);
      expect(missingVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(lowerVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(malformedVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(fixedVersion.json().medevidence.base_url).toBe(
        phoneAuthR760MedevidenceOrigin
      );
      expect(
        fixture.store.getUnifiedClientKeyByPrefix(
          fixture.unified.record.prefix
        )?.metadata
      ).toEqual({
        medevidence_base_url: phoneAuthLegacyMedevidenceOrigin
      });

      fixture.store.database
        .prepare("UPDATE unified_client_keys SET metadata_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            medevidence_base_url: phoneAuthR760MedevidenceOrigin
          }),
          fixture.unified.record.id
        );
      expect((await resolve()).json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect((await resolve("2.0.0-beta.47")).json().medevidence.base_url).toBe(
        phoneAuthR760MedevidenceOrigin
      );

      fixture.store.database
        .prepare("UPDATE unified_client_keys SET metadata_json = NULL WHERE id = ?")
        .run(fixture.unified.record.id);
      const missingMetadataWithoutVersion = await resolve();
      const missingMetadataLowerVersion = await resolve("2.0.0-beta.46");
      const missingMetadataMalformedVersion = await resolve("not-semver");
      const missingMetadataFixedVersion = await resolve("2.0.0-beta.47");

      expect(missingMetadataWithoutVersion.statusCode).toBe(200);
      expect(missingMetadataLowerVersion.statusCode).toBe(200);
      expect(missingMetadataMalformedVersion.statusCode).toBe(200);
      expect(missingMetadataFixedVersion.statusCode).toBe(200);
      expect(missingMetadataWithoutVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(missingMetadataLowerVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(missingMetadataMalformedVersion.json().medevidence.base_url).toBe(
        phoneAuthLegacyMedevidenceOrigin
      );
      expect(missingMetadataFixedVersion.json().medevidence.base_url).toBe(
        phoneAuthR760MedevidenceOrigin
      );
      expect(
        fixture.store.getUnifiedClientKeyByPrefix(
          fixture.unified.record.prefix
        )?.metadata
      ).toBeNull();
    } finally {
      await fixture.app.close();
    }
  });

  it.each([
    { name: "historical CN key with old client", version: "2.0.0-beta.46", origin: "cn", current: false, cn: true, r760: false, expected: 200 },
    { name: "historical CN key with new client", version: "2.0.0-beta.65", origin: "cn", current: false, cn: true, r760: false, expected: 409 },
    { name: "historical key without metadata", version: "2.0.0-beta.65", origin: "missing", current: false, cn: true, r760: false, expected: 409 },
    { name: "restored historical key with new client", version: "2.0.0-beta.65", origin: "missing", current: false, cn: true, r760: true, expected: 200 },
    { name: "current R760 key with stale CN metadata and old client", version: "2.0.0-beta.46", origin: "cn", current: true, cn: false, r760: true, expected: 409 },
    { name: "current R760 key with new client", version: "2.0.0-beta.65", origin: "cn", current: true, cn: false, r760: true, expected: 200 },
    { name: "current CN-only key with new client", version: "2.0.0-beta.65", origin: "cn", current: true, cn: true, r760: false, expected: 409 }
  ])("validates the exact runtime pair: $name", async scenario => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(new Headers(init?.headers).get("X-API-Key")).toBe("medevidence-runtime-key");
      const valid = String(url).startsWith(phoneAuthR760MedevidenceOrigin)
        ? scenario.r760 : scenario.cn;
      return valid ? Response.json({ valid: true }) : new Response(null, { status: 401 });
    });
    const fixture = createFixture({
      medevidenceR760MinimumDesktopVersion: "2.0.0-beta.47",
      medevidenceRuntimeKeyValidator: createMedevidenceRuntimeKeyValidator({ fetchImpl })
    });
    try {
      fixture.store.database.prepare("UPDATE unified_client_keys SET is_current=?, metadata_json=? WHERE id=?")
        .run(scenario.current ? 1 : 0, scenario.origin === "missing" ? null : JSON.stringify({
          medevidence_base_url: phoneAuthLegacyMedevidenceOrigin
        }), fixture.unified.record.id);
      const before = legacyKeySnapshot(fixture);
      const response = await fixture.app.inject({
        method: "POST", url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}`,
          "x-medevidence-client-version": scenario.version }, payload: {}
      });
      expect(response.statusCode).toBe(scenario.expected);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(response.headers["cache-control"]).toBe("no-store");
      if (scenario.expected === 200) {
        expect(response.json().medevidence.api_key).toBe("medevidence-runtime-key");
        expect(response.json().codex_gateway.api_key).toBe(fixture.backing.token);
      } else {
        expect(response.json().error.code).toBe("account_migration_required");
        expect(response.json()).not.toHaveProperty("medevidence");
        expect(response.json()).not.toHaveProperty("codex_gateway");
        expect(response.body).not.toContain("medevidence-runtime-key");
        expect(response.body).not.toContain(fixture.backing.token);
      }
      expect(legacyKeySnapshot(fixture)).toEqual(before);
    } finally { await fixture.app.close(); }
  });

  it("keeps a historical key usable after compatibility restoration without switching to another current key", async () => {
    let restored = false;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("X-API-Key")).toBe("medevidence-runtime-key");
      return restored ? Response.json({ valid: true }) : new Response(null, { status: 401 });
    });
    const fixture = createFixture({
      medevidenceR760MinimumDesktopVersion: "2.0.0-beta.47",
      medevidenceRuntimeKeyValidator: createMedevidenceRuntimeKeyValidator({ fetchImpl })
    });
    try {
      const current = issueUnifiedClientKey({
        subjectId: fixture.subjectId, label: "another-current", expiresAt: fixture.unified.record.expiresAt,
        codexCredentialId: fixture.backing.record.id, codexCredentialPrefix: fixture.backing.record.prefix,
        codexKeyCiphertext: encryptSecret(fixture.backing.token, encryptionSecret),
        medevidenceKeyCiphertext: encryptSecret("different-current-key", encryptionSecret),
        medevidenceKeyPrefix: "different-prefix", isCurrent: true,
        metadata: { medevidence_base_url: phoneAuthR760MedevidenceOrigin }, now: start
      });
      fixture.store.insertUnifiedClientKey(current.record);
      const resolve = () => fixture.app.inject({
        method: "POST", url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}`,
          "x-medevidence-client-version": "2.0.0-beta.65" }, payload: {}
      });
      expect((await resolve()).statusCode).toBe(409);
      restored = true;
      const response = await resolve();
      expect(response.statusCode).toBe(200);
      expect(response.json().medevidence.api_key).toBe("medevidence-runtime-key");
      expect(fixture.store.getUnifiedClientKeyByPrefix(current.record.prefix)).toEqual(current.record);
    } finally { await fixture.app.close(); }
  });

  it.each(["unified_revoked", "unified_expired", "backing_revoked", "backing_expired", "subject_disabled"].flatMap(
    state => (["valid", "unverified"] as const).map(outcome => [state, outcome] as const)))(
    "rejects %s before validation and if it happens during a %s validation", async (state, outcome) => {
      for (const duringValidation of [false, true]) {
        let invalidate = () => {};
        const validator = vi.fn<MedevidenceRuntimeKeyValidator>(async () => {
          if (duringValidation) invalidate();
          return outcome === "valid" ? { outcome } : { outcome, reason: "transport" };
        });
        const fixture = createFixture({ medevidenceRuntimeKeyValidator: validator });
        try {
          invalidate = () => {
            if (state === "unified_revoked") fixture.store.revokeUnifiedClientKeyByPrefix(fixture.unified.record.prefix, start);
            if (state === "unified_expired") fixture.store.database.prepare("UPDATE unified_client_keys SET expires_at=? WHERE id=?")
              .run(start.toISOString(), fixture.unified.record.id);
            if (state === "backing_revoked") fixture.store.revokeAccessCredentialByPrefix(fixture.backing.record.prefix, start);
            if (state === "backing_expired") fixture.store.setAccessCredentialExpiresAtByPrefix(fixture.backing.record.prefix, start);
            if (state === "subject_disabled") fixture.store.setSubjectState(fixture.subjectId, "disabled");
          };
          if (!duringValidation) invalidate();
          const response = await fixture.app.inject({
            method: "POST", url: "/gateway/unified-keys/resolve",
            headers: { authorization: `Bearer ${fixture.unified.token}`, ...versionHeader }, payload: {}
          });
          expect(response.statusCode).toBe(state === "subject_disabled" ? 403 : 401);
          expect(validator).toHaveBeenCalledTimes(duringValidation ? 1 : 0);
          expect(response.json()).not.toHaveProperty("medevidence");
        } finally { await fixture.app.close(); }
      }
    }
  );

  it.each([
    ["a transport error", async () => { throw new Error("private transport detail"); }],
    ["HTTP 503", async () => new Response("private upstream body", { status: 503 })],
    ["a 200 without a verdict", async () => Response.json({ detail: "private upstream body" })]
  ] as const)("still resolves both credentials when validation is unavailable (%s)", async (_name, fetchImpl) => {
    const fixture = createFixture({
      medevidenceRuntimeKeyValidator: createMedevidenceRuntimeKeyValidator({ fetchImpl })
    });
    try {
      const response = await fixture.app.inject({
        method: "POST", url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}`, ...versionHeader }, payload: {}
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().medevidence.api_key).toBe("medevidence-runtime-key");
      expect(response.json().codex_gateway.api_key).toBe(fixture.backing.token);
      expect(response.body).not.toContain("private");
    } finally { await fixture.app.close(); }
  });

  it("refuses an explicit valid=false like 401/403", async () => {
    const fixture = createFixture({
      medevidenceRuntimeKeyValidator: createMedevidenceRuntimeKeyValidator({
        fetchImpl: async () => Response.json({ valid: false })
      })
    });
    try {
      const response = await fixture.app.inject({
        method: "POST", url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}`, ...versionHeader }, payload: {}
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("account_migration_required");
      expect(response.json()).not.toHaveProperty("medevidence");
      expect(response.json()).not.toHaveProperty("codex_gateway");
    } finally { await fixture.app.close(); }
  });

  it("implements the frozen login, bootstrap, resolve and current contract", async () => {
    const fixture = createFixture();
    try {
      const health = await fixture.app.inject({
        method: "GET",
        url: "/gateway/health"
      });
      expect(health.statusCode).toBe(200);
      expect(health.json().phone_auth).toEqual({
        mode: "transition",
        version_gate_mode: "auth_only",
        minimum_desktop_version: clientVersion
      });
      expect(JSON.stringify(health.json().phone_auth)).not.toMatch(
        /phone|allowlist|session|secret|key_prefix/iu
      );

      const prepared = await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      expect(prepared.statusCode).toBe(200);
      expect(prepared.json()).toEqual({
        prepared: true,
        subject_id: fixture.subjectId,
        state: "active"
      });
      expect(prepared.body).not.toContain(fixture.unified.token);
      expect(prepared.body).not.toContain("13800138000");

      const upgradeRequired = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/login/start",
        payload: { unexpected: true }
      });
      const upgradeRequestId = upgradeRequired.headers["x-request-id"];
      expect(upgradeRequired.statusCode).toBe(426);
      expect(upgradeRequired.json()).toEqual({
        error: {
          code: "client_upgrade_required",
          message:
            "A newer MedEvidence Desktop version is required. Download the latest version: https://updates.example/medevidence.exe",
          request_id: upgradeRequestId,
          minimum_version: clientVersion,
          download_url: "https://updates.example/medevidence.exe"
        }
      });
      expect(upgradeRequired.headers["cache-control"]).toBe("no-store");

      const lowVersion = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/login/start",
        headers: { "x-medevidence-client-version": "1.2.2" },
        payload: { unexpected: true }
      });
      expect(lowVersion.statusCode).toBe(426);
      expect(lowVersion.json().error.code).toBe("client_upgrade_required");

      const malformedOldClient = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/login/start",
        headers: { "content-type": "application/json" },
        payload: "{"
      });
      expect(malformedOldClient.statusCode).toBe(426);

      const login = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/login/start",
        headers: versionHeader,
        payload: {
          phone: "13800138000",
          client: "medevidence-desktop",
          device_id: "desktop-device-example-01",
          contract_version: 1
        }
      });
      expect(login.statusCode).toBe(200);
      expect(login.headers["cache-control"]).toBe("no-store");
      const loginBody = login.json();
      expect(loginBody).toMatchObject({
        status: "authenticated",
        auth_method: "transition_phone_only",
        expires_in_seconds: 900,
        refresh_idle_expires_in_seconds: 2_592_000,
        subject: { id: fixture.subjectId, state: "active" }
      });

      const refresh = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/token/refresh",
        headers: versionHeader,
        payload: {
          refresh_token: loginBody.refresh_token,
          client: "medevidence-desktop",
          device_id: "desktop-device-example-01",
          contract_version: 1
        }
      });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh_token).not.toBe(loginBody.refresh_token);
      const replay = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/token/refresh",
        headers: versionHeader,
        payload: {
          refresh_token: loginBody.refresh_token,
          client: "medevidence-desktop",
          device_id: "desktop-device-example-01",
          contract_version: 1
        }
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().error.code).toBe("refresh_token_invalid");
      const replayedSession = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${refresh.json().access_token}`
        },
        payload: {}
      });
      expect(replayedSession.statusCode).toBe(401);
      expect(replayedSession.json().error.code).toBe("access_token_invalid");

      const replacementLogin = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/login/start",
        headers: versionHeader,
        payload: {
          phone: "13800138000",
          client: "medevidence-desktop",
          device_id: "desktop-device-example-02",
          contract_version: 1
        }
      });
      expect(replacementLogin.statusCode).toBe(200);
      const replacementLoginBody = replacementLogin.json();

      const authHeaders = {
        ...versionHeader,
        authorization: `Bearer ${replacementLoginBody.access_token}`
      };
      const bootstrap = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: authHeaders,
        payload: {}
      });
      const account = await fixture.app.inject({
        method: "GET",
        url: "/gateway/account/v1/current",
        headers: authHeaders
      });
      expect(bootstrap.statusCode).toBe(200);
      expect(account.statusCode).toBe(200);
      expect(account.json()).toMatchObject({
        subject: { id: fixture.subjectId },
        identity: { kind: "internal", plan_id: "plan_internal" },
        token_wallet: null,
        image_credits: null
      });

      const invalidResolverBearer = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: "Bearer invalid" },
        payload: {}
      });
      expect(invalidResolverBearer.statusCode).toBe(401);

      const configuredEncryptionSecret =
        process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      delete process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      const resolverUpgrade = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}` },
        payload: {}
      });
      process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET =
        configuredEncryptionSecret;
      expect(resolverUpgrade.statusCode).toBe(503);
      expect(resolverUpgrade.json().error.code).toBe("service_unavailable");

      const malformedResolver = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.unified.token}`,
          "content-type": "application/json"
        },
        payload: "{"
      });
      expect(malformedResolver.statusCode).toBe(400);
      expect(malformedResolver.json().error.code).toBe("invalid_request");
      expect(malformedResolver.headers["cache-control"]).toBe("no-store");

      const resolved = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.unified.token}`
        },
        payload: {}
      });
      const credentials = await fixture.app.inject({
        method: "GET",
        url: "/gateway/credentials/current",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.backing.token}`
        }
      });
      expect(resolved.statusCode).toBe(200);
      expect(credentials.statusCode).toBe(200);
      expect(resolved.json()).toMatchObject({
        unified_key: {
          prefix: bootstrap.json().unified_key.key_prefix,
          expires_at: bootstrap.json().unified_key.expires_at
        },
        subject: { id: fixture.subjectId },
        codex_gateway: {
          endpoint_base_url: `${phoneAuthGatewayOrigin}/v1`,
          credential_validation_url: `${phoneAuthGatewayOrigin}/gateway/credentials/current`,
          key_prefix: credentials.json().credential.prefix
        }
      });
      expect(
        resolved.json().codex_gateway.api_key.startsWith(
          `${resolved.json().codex_gateway.key_prefix}.`
        )
      ).toBe(true);
      expect(credentials.json().entitlement.feature_policy.capabilities).toContain(
        "chat"
      );
      expect(account.json().capabilities).toContain("chat");

      fixture.store.database
        .prepare("UPDATE unified_client_keys SET metadata_json = ? WHERE id = ?")
        .run(
          JSON.stringify({ medevidence_base_url: "https://wrong.example" }),
          fixture.unified.record.id
        );
      const driftedOrigin = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.unified.token}`
        },
        payload: {}
      });
      expect(driftedOrigin.statusCode).toBe(409);
      expect(driftedOrigin.json().error.code).toBe(
        "account_migration_required"
      );
      fixture.store.database
        .prepare("UPDATE unified_client_keys SET metadata_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            medevidence_base_url: phoneAuthMedevidenceOrigin
          }),
          fixture.unified.record.id
        );

      const invalidEmptyBody = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: authHeaders,
        payload: { extra: true }
      });
      expect(invalidEmptyBody.statusCode).toBe(400);
      expect(invalidEmptyBody.json().error).toMatchObject({
        code: "invalid_request",
        request_id: invalidEmptyBody.headers["x-request-id"]
      });

      const malformedJson = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: {
          ...authHeaders,
          "content-type": "application/json"
        },
        payload: "{"
      });
      expect(malformedJson.statusCode).toBe(400);
      expect(malformedJson.json().error.code).toBe("invalid_request");
      expect(malformedJson.headers["cache-control"]).toBe("no-store");

      const oversizedBody = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: {
          ...authHeaders,
          "content-type": "application/json"
        },
        payload: JSON.stringify({ value: "x".repeat(256) })
      });
      expect(oversizedBody.statusCode).toBe(400);
      expect(oversizedBody.json().error).toMatchObject({
        code: "invalid_request",
        request_id: oversizedBody.headers["x-request-id"]
      });
      expect(oversizedBody.headers["cache-control"]).toBe("no-store");

      const unsupportedContentType = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/session/bootstrap",
        headers: {
          ...authHeaders,
          "content-type": "application/xml"
        },
        payload: "<empty />"
      });
      expect(unsupportedContentType.statusCode).toBe(400);
      expect(unsupportedContentType.json().error.code).toBe("invalid_request");
      expect(unsupportedContentType.headers["cache-control"]).toBe("no-store");

      const firstLogout = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/logout",
        headers: authHeaders,
        payload: {}
      });
      const secondLogout = await fixture.app.inject({
        method: "POST",
        url: "/gateway/auth/v1/logout",
        headers: authHeaders
      });
      expect(firstLogout.statusCode).toBe(204);
      expect(secondLogout.statusCode).toBe(204);

      fixture.store.setSubjectState(fixture.subjectId, "disabled");
      const disabledResolver = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.unified.token}`
        },
        payload: {}
      });
      const disabledCurrent = await fixture.app.inject({
        method: "GET",
        url: "/gateway/credentials/current",
        headers: {
          ...versionHeader,
          authorization: `Bearer ${fixture.backing.token}`
        }
      });
      expect(disabledResolver.statusCode).toBe(403);
      expect(disabledResolver.json().error.code).toBe("account_disabled");
      expect(disabledCurrent.statusCode).toBe(403);
      expect(disabledCurrent.json().error.code).toBe("account_disabled");
      expect(disabledCurrent.headers["cache-control"]).toBe("no-store");
    } finally {
      await fixture.app.close();
    }
  });

  it("leaves legacy and business routes outside the auth_only gate", async () => {
    const fixture = createFixture();
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      const current = await fixture.app.inject({
        method: "GET",
        url: "/gateway/credentials/current",
        headers: { authorization: `Bearer ${fixture.backing.token}` }
      });
      expect(current.statusCode).toBe(200);

      const vision = await fixture.app.inject({
        method: "POST",
        url: "/gateway/vision/assets",
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {}
      });
      expect(vision.statusCode).not.toBe(426);

      const serviceCredential = issueAccessCredential({
        subjectId: fixture.subjectId,
        label: "Internal service",
        scope: "code",
        expiresAt: new Date("2027-08-20T00:00:00.000Z"),
        credentialClass: "service",
        now: start
      });
      fixture.store.insertAccessCredential(serviceCredential.record);
      const models = await fixture.app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${serviceCredential.token}` }
      });
      expect(models.statusCode).toBe(200);
    } finally {
      await fixture.app.close();
    }
  });

  it("keeps beta.38 no-version-header resolver, chat/tools, Research, image, and Vision outside the version gate", async () => {
    const fixture = createFixture();
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      fixture.store.database
        .prepare(
          "UPDATE access_credentials SET allowed_public_models_json = NULL WHERE id = ?"
        )
        .run(fixture.backing.record.id);

      const resolver = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}` },
        payload: {}
      });
      const current = await fixture.app.inject({
        method: "GET",
        url: "/gateway/credentials/current",
        headers: { authorization: `Bearer ${fixture.backing.token}` }
      });
      const chat = await fixture.app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "compatibility check" }]
        }
      });
      const tools = await fixture.app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "tool compatibility check" }],
          tools: [
            {
              type: "function",
              function: {
                name: "compatibility_probe",
                description: "Return compatibility status.",
                parameters: {
                  type: "object",
                  properties: {},
                  additionalProperties: false
                }
              }
            }
          ]
        }
      });
      const research = await fixture.app.inject({
        method: "POST",
        url: "/gateway/research/v1/doctor-runs",
        headers: {
          authorization: `Bearer ${fixture.backing.token}`,
          "idempotency-key": "research:beta38-no-header"
        },
        payload: {
          doctor: {
            name: "Compatibility Doctor",
            hospital: "Example Hospital",
            department: "Cardiology",
            title: null,
            city: "Sydney",
            orcid: null
          },
          mode: "brief",
          language: "en",
          options: {
            publication_years: 5,
            citation_style: "vancouver"
          },
          client_reference: "beta38-compatibility"
        }
      });
      const image = await fixture.app.inject({
        method: "POST",
        url: "/gateway/images/generations",
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {
          model: "medcode-image-default",
          prompt: "Create a compatibility diagram.",
          size: "1024x1024"
        }
      });
      const createVision = await fixture.app.inject({
        method: "POST",
        url: "/gateway/vision/assets",
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {
          content_type: "image/png",
          size_bytes: 68,
          sha256: "a".repeat(64)
        }
      });
      const assetId = "va1.compatibility.signature";
      const completeVision = await fixture.app.inject({
        method: "POST",
        url: `/gateway/vision/assets/${assetId}/complete`,
        headers: { authorization: `Bearer ${fixture.backing.token}` }
      });
      const readVision = await fixture.app.inject({
        method: "POST",
        url: `/gateway/vision/assets/${assetId}/read-url`,
        headers: { authorization: `Bearer ${fixture.backing.token}` },
        payload: {}
      });
      const deleteVision = await fixture.app.inject({
        method: "DELETE",
        url: `/gateway/vision/assets/${assetId}`,
        headers: { authorization: `Bearer ${fixture.backing.token}` }
      });

      expect(research.statusCode, research.body).toBe(202);

      expect({
        resolver: resolver.statusCode,
        current: current.statusCode,
        chat: chat.statusCode,
        tools: tools.statusCode,
        research: research.statusCode,
        image: image.statusCode,
        visionCreate: createVision.statusCode,
        visionComplete: completeVision.statusCode,
        visionRead: readVision.statusCode,
        visionDelete: deleteVision.statusCode
      }).toEqual({
        resolver: 200,
        current: 200,
        chat: 200,
        tools: 200,
        research: 202,
        image: 200,
        visionCreate: 403,
        visionComplete: 403,
        visionRead: 403,
        visionDelete: 403
      });
      for (const response of [
        createVision,
        completeVision,
        readVision,
        deleteVision
      ]) {
        expect(response.json().error.code).toBe(
          "model_not_allowed_for_credential"
        );
      }
    } finally {
      await fixture.app.close();
    }
  });

  it("rate limits by phone hash and records only bounded private minute samples", async () => {
    const fixture = createFixture({ phoneRequestsPerMinute: 1 });
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      const request = () =>
        fixture.app.inject({
          method: "POST",
          url: "/gateway/auth/v1/login/start",
          headers: versionHeader,
          payload: {
            phone: "13800138000",
            client: "medevidence-desktop",
            device_id: "desktop-device-example-01",
            contract_version: 1
          }
        });
      expect((await request()).statusCode).toBe(200);
      const limited = await request();
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error).toMatchObject({
        code: "auth_rate_limited",
        request_id: limited.headers["x-request-id"]
      });
      const audit = JSON.stringify(
        fixture.store.database
          .prepare(
            "SELECT phone_hash, reason_code FROM phone_auth_audit_events WHERE reason_code = 'auth_rate_limited'"
          )
          .all()
      );
      expect(audit).toBe("[]");
      const minutes = fixture.store.database.prepare("SELECT rejection_count,limit_dimension,first_phone_input FROM identity_rate_limit_minutes").all();
      expect(minutes).toEqual([{ rejection_count: 1, limit_dimension: "phone", first_phone_input: "13800138000" }]);
      const security = JSON.stringify(fixture.store.database.prepare("SELECT * FROM phone_auth_audit_events").all());
      expect(security).not.toContain("13800138000");
    } finally {
      await fixture.app.close();
    }
  });

  it("rate limits the client IP supplied by the trusted R760 proxy", async () => {
    const fixture = createFixture({ ipRequestsPerMinute: 1 });
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      const request = (forwardedFor: string) =>
        fixture.app.inject({
          method: "POST",
          url: "/gateway/auth/v1/login/start",
          headers: { ...versionHeader, "x-forwarded-for": forwardedFor },
          payload: {
            phone: "13800138000",
            client: "medevidence-desktop",
            device_id: "desktop-device-example-01",
            contract_version: 1
          }
        });

      expect((await request("203.0.113.10")).statusCode).toBe(200);
      expect((await request("203.0.113.11")).statusCode).toBe(200);
      expect((await request("203.0.113.11")).statusCode).toBe(429);
    } finally {
      await fixture.app.close();
    }
  });

  it("rate limits by a SHA-256 device bucket without retaining raw risk identifiers", async () => {
    const fixture = createFixture({ deviceRequestsPerMinute: 1 });
    const rawDeviceId = "desktop-device-sensitive-01";
    const rawIp = "203.0.113.25";
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      const request = () =>
        fixture.app.inject({
          method: "POST",
          url: "/gateway/auth/v1/login/start",
          headers: { ...versionHeader, "x-forwarded-for": rawIp },
          payload: {
            phone: "13800138000",
            client: "medevidence-desktop",
            device_id: rawDeviceId,
            contract_version: 1
          }
        });

      expect((await request()).statusCode).toBe(200);
      const limited = await request();
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe("auth_rate_limited");

      const limiterKeys = Array.from(
        (
          fixture.loginRateLimiter as unknown as {
            states: Map<string, unknown>;
          }
        ).states.keys()
      );
      expect(limiterKeys).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^phone-auth:phone:hmac-sha256:/u),
          expect.stringMatching(/^phone-auth:ip:[A-Za-z0-9_-]{43}$/u),
          expect.stringMatching(/^phone-auth:device:[A-Za-z0-9_-]{43}$/u)
        ])
      );
      const serializedKeys = JSON.stringify(limiterKeys);
      expect(serializedKeys).not.toContain("13800138000");
      expect(serializedKeys).not.toContain(rawIp);
      expect(serializedKeys).not.toContain(rawDeviceId);
    } finally {
      await fixture.app.close();
    }
  });

  it("returns phone_login_disabled only for identity disable and preserves the legacy Key path", async () => {
    const fixture = createFixture();
    try {
      await fixture.app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/phone-auth-identities",
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: {
          phone: "13800138000",
          subject_id: fixture.subjectId,
          unified_key: fixture.unified.token
        }
      });
      const before = legacyKeySnapshot(fixture);
      const disable = await fixture.app.inject({
        method: "PATCH",
        url: `/gateway/admin/billing/v1/phone-auth-identities/${fixture.subjectId}`,
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: { state: "disabled" }
      });
      expect(disable.statusCode).toBe(200);

      const login = () =>
        fixture.app.inject({
          method: "POST",
          url: "/gateway/auth/v1/login/start",
          headers: versionHeader,
          payload: {
            phone: "13800138000",
            client: "medevidence-desktop",
            device_id: "desktop-device-example-01",
            contract_version: 1
          }
        });
      const phoneDisabled = await login();
      expect(phoneDisabled.statusCode).toBe(403);
      expect(phoneDisabled.json().error.code).toBe("phone_login_disabled");
      expect(legacyKeySnapshot(fixture)).toEqual(before);

      const resolver = await fixture.app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${fixture.unified.token}` },
        payload: {}
      });
      expect(resolver.statusCode).toBe(200);
      expect(legacyKeySnapshot(fixture)).toEqual(before);

      await fixture.app.inject({
        method: "PATCH",
        url: `/gateway/admin/billing/v1/phone-auth-identities/${fixture.subjectId}`,
        headers: { authorization: `Bearer ${billingAdminToken}` },
        payload: { state: "active" }
      });
      fixture.store.setSubjectState(fixture.subjectId, "disabled");
      const accountDisabled = await login();
      expect(accountDisabled.statusCode).toBe(403);
      expect(accountDisabled.json().error.code).toBe("account_disabled");
    } finally {
      await fixture.app.close();
    }
  });

  it("refuses transition mode when the injected service is absent", () => {
    process.env.GATEWAY_PHONE_AUTH_MODE = "transition";
    process.env.GATEWAY_PUBLIC_BASE_URL = phoneAuthGatewayOrigin;
    const store = createSqliteStore({ path: ":memory:" });
    try {
      expect(() =>
        buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: store,
          phoneAuthService: null,
          desktopVersionGate: {
            mode: "auth_only",
            minimumVersion: clientVersion,
            downloadUrl: "https://updates.example/medevidence.exe"
          },
          logger: false
        })
      ).toThrow("requires an enabled PhoneAuthService");
    } finally {
      store.close();
    }
  });

  it("enforces the Desktop gate and transition startup matrices before listen", async () => {
    const fixture = createFixture();
    const createdApps: ReturnType<typeof buildGateway>[] = [];
    const gateFor = (
      mode: "disabled" | "auth_only" | "medevidence_all" | "all"
    ) => ({
      mode,
      minimumVersion: mode === "disabled" ? null : clientVersion,
      downloadUrl:
        mode === "disabled" ? null : "https://updates.example/medevidence.exe"
    });
    try {
      process.env.GATEWAY_PHONE_AUTH_MODE = "disabled";
      for (const mode of [
        "disabled",
        "auth_only",
        "medevidence_all",
        "all"
      ] as const) {
        const matrixStore = createSqliteStore({ path: ":memory:" });
        createdApps.push(
          buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: matrixStore,
            phoneAuthService: null,
            desktopVersionGate: gateFor(mode),
            logger: false
          })
        );
      }

      process.env.GATEWAY_PHONE_AUTH_MODE = "transition";
      for (const mode of ["disabled", "all"] as const) {
        expect(() =>
          buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: fixture.store,
            phoneAuthService: fixture.service,
            desktopVersionGate: gateFor(mode),
            logger: false
          })
        ).toThrow(
          "GATEWAY_DESKTOP_VERSION_GATE=auth_only or medevidence_all"
        );
      }
      const transitionMatrixStore = createSqliteStore({ path: ":memory:" });
      createdApps.push(
        buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: transitionMatrixStore,
          phoneAuthService: fixture.service,
          desktopVersionGate: gateFor("medevidence_all"),
          logger: false
        })
      );
      expect(fixture.app.server.listening).toBe(false);

      process.env.GATEWAY_DESKTOP_VERSION_GATE = "enabled";
      expect(() =>
        buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: fixture.store,
          phoneAuthService: fixture.service,
          logger: false
        })
      ).toThrow("legacy enabled value is invalid");
      for (const app of createdApps) {
        expect(app.server.listening).toBe(false);
      }
    } finally {
      await Promise.all(createdApps.map((app) => app.close()));
      await fixture.app.close();
    }
  });
});

class FakeProvider implements ProviderAdapter {
  readonly kind = "fake";

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    return { state: "healthy", checkedAt: start };
  }

  async *message(_input: MessageInput): AsyncIterable<StreamEvent> {
    yield { type: "message_delta", text: "ok" };
    yield { type: "completed", providerSessionRef: "provider-session" };
  }
}

function createDevicePilotFixture(options: {
  now?: () => Date;
  prepare?: () => Promise<void>;
  onValidation?: () => Promise<void> | undefined;
  holds?: Array<() => void>;
} = {}) {
  const now = options.now ?? (() => start);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const subjects = new Set<string>();
  const internal = randomUUID();
  process.env.GATEWAY_DEVICE_INTERNAL_TOKEN = internal;
  const { app, service, store, subjectId, unified, backing } = createFixture({
    pilot: { subjects, publicKey, grantTtlMs: 3600000 }, prepare: options.prepare, now, planId: "plan_paid_monthly_v1",
    phoneRequestsPerMinute: 100, deviceRequestsPerMinute: 100, ipRequestsPerMinute: 100,
    medevidenceRuntimeKeyValidator: async (_, key) => {
      expect(key.startsWith("cgd_m_")).toBe(true);
      await options.onValidation?.();
      return { outcome: "valid" };
    },
    provider: { kind: "fake", health: async () => ({ state: "healthy", checkedAt: now() }),
      async *message() {
        if (options.holds) await new Promise<void>(resolve => options.holds!.push(resolve));
        yield { type: "message_delta", text: "ok" };
        yield { type: "completed" };
      } }
  });
  const phone = "13800138000";
  const db = store.database;
  service.prepareIdentity({ phone, subjectId, unifiedKey: unified.token, requestId: "prepare" });
  db.prepare(`INSERT INTO upstream_v2_bindings(subject_id,v2_user_id,v2_key_id,state,created_at,updated_at)
    VALUES (?,'principal','key','active',?,?)`).run(subjectId, now().toISOString(), now().toISOString());
  const post = (url: string, payload: object, token?: string) => app.inject({
    method: "POST", url: "/gateway/" + url, payload, headers: { ...versionHeader, ...(token && { authorization: "Bearer " + token }) }
  });
  const v1 = "auth/v1/";
  const body = (name: string) => ({ phone, client: "medevidence-desktop", contract_version: 1, device_id: "desktop-test-device-" + name });
  const ticket = (name: string) => {
    const operation_id = randomUUID(), secret = name.repeat(64), stamp = String(Math.floor(+now() / 1000));
    const statement = JSON.stringify(["medevidence-device-v1", phone, body(name).device_id, operation_id,
      createHash("sha256").update(secret).digest("hex"), stamp]);
    return { intent: "login", operation_id, secret, proof: stamp + "." + sign(null, Buffer.from(statement), privateKey).toString("base64url") };
  };
  const login = (name: string, device = ticket(name)) => post(v1 + "login/start", { ...body(name), device_observation: device });
  const bootstrap = (token: string) => post(v1 + "session/bootstrap", {}, token);
  const resolve = (token: string) => post("unified-keys/resolve", {}, token);
  const med = (payload: object, action = "validate") => post("internal/devices/" + action, payload, internal);
  const current = (token: string) => app.inject({ url: "/gateway/credentials/current", headers: { authorization: "Bearer " + token } });
  return { app, store, subjectId, unified, backing, db, post, v1, body, ticket, login, bootstrap, resolve, med, current, subjects };
}

function createFixture(
  options: {
    observe?: boolean | "other";
    prepare?: () => Promise<void>;
    pilot?: { subjects: Set<string>; publicKey: KeyObject; grantTtlMs: number };
    provider?: ProviderAdapter;
    subjects?: Set<string>;
    planId?: string;
    now?: () => Date;
    phoneRequestsPerMinute?: number;
    ipRequestsPerMinute?: number;
    deviceRequestsPerMinute?: number;
    medevidenceR760MinimumDesktopVersion?: string | null;
    medevidenceRuntimeKeyValidator?: MedevidenceRuntimeKeyValidator;
    billingIdentityCoordination?: boolean;
    clientEventsPath?: string;
  } = {}
) {
  process.env.GATEWAY_PUBLIC_BASE_URL = phoneAuthGatewayOrigin;
  process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = encryptionSecret;
  process.env.GATEWAY_PHONE_AUTH_MODE = "disabled";
  delete process.env.GATEWAY_BILLING_IDENTITY_PROVIDER;
  if (options.billingIdentityCoordination) {
    process.env.GATEWAY_BILLING_IDENTITY_PROVIDER = "medevidence_billing_test";
  }
  const subjectId = "subj_internal";
  const store = createSqliteStore({ path: ":memory:" });
  store.upsertSubject({
    id: subjectId,
    label: "Internal user",
    phoneNumber: "+8613800138000",
    state: "active",
    createdAt: start
  });
  store.createPlan({
    id: options.planId ?? "plan_internal",
    displayName: "Internal",
    policy: {
      tokensPerMinute: null,
      tokensPerDay: null,
      tokensPerMonth: null,
      tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none"
    },
    featurePolicy: {
      capabilities: [
        "chat",
        "tools",
        "doctor_research",
        "image_generation"
      ],
      imageGeneration: defaultImageGenerationFeaturePolicy(),
      medcodeModels: null
    },
    scopeAllowlist: ["code"],
    now: start
  });
  store.grantEntitlement({
    subjectId,
    planId: options.planId ?? "plan_internal",
    periodKind: "unlimited",
    now: start
  });
  const backing = issueAccessCredential({
    subjectId,
    label: "Desktop backing",
    scope: "code",
    expiresAt: new Date("2027-08-20T00:00:00.000Z"),
    allowedPublicModels: ["goldencode"],
    knownPublicModelIds: ["goldencode"],
    now: start
  });
  store.insertAccessCredential(backing.record);
  const unified = issueUnifiedClientKey({
    subjectId,
    label: "medevidence-internal",
    expiresAt: new Date("2027-08-20T00:00:00.000Z"),
    codexCredentialId: backing.record.id,
    codexCredentialPrefix: backing.record.prefix,
    codexKeyCiphertext: encryptSecret(backing.token, encryptionSecret),
    medevidenceKeyCiphertext: encryptSecret(
      "medevidence-runtime-key",
      encryptionSecret
    ),
    medevidenceKeyPrefix: "medevidence-prefix",
    metadata: { medevidence_base_url: phoneAuthMedevidenceOrigin },
    now: start
  });
  store.insertUnifiedClientKey(unified.record);
  const { privateKey } = generateKeyPairSync("ed25519");
  const service = new PhoneAuthService({
    devicePilot: options.pilot,
    deviceObservation: options.observe || options.subjects
      ? { subjects: options.subjects ?? new Set([options.observe === true ? subjectId : "other"]), grantTtlMs: 3600000 } : undefined,
    mode: "transition",
    store,
    credentialStore: store,
    unifiedKeyStore: store,
    entitlementStore: store,
    publicGatewayBaseUrl: phoneAuthGatewayOrigin,
    issuer: `${phoneAuthGatewayOrigin}/gateway/auth/v1`,
    audience: "codex-gateway",
    activeKid: "phone-auth-test-key",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    phoneLookupSecret: "phone-lookup-secret-32-characters-minimum",
    phoneEncryptionSecret: "phone-encryption-secret-32-characters-min",
    unifiedKeyRecoverySecret: recoverySecret,
    apiKeyEncryptionSecret: encryptionSecret,
    now: options.now ?? (() => start)
  });
  const loginRateLimiter = new InMemoryRequestRateLimiter({ now: () => start });
  const researchStore = createResearchSqliteStore({
    path: ":memory:",
    limits: {
      dailyRunsPerSubject: 10,
      uniqueDoctors30dPerSubject: 10,
      globalActiveRuns: 100,
      needsInputPerSubject: 10
    }
  });
  const app = buildGateway({
    authMode: "credential",
    clientEventsStore: options.clientEventsPath ? createSqliteClientEventsStore({ path: options.clientEventsPath }) : undefined,
    adminMessagesToken: options.clientEventsPath ? billingAdminToken : undefined,
    provider: options.provider ?? new FakeProvider(),
    sessionStore: store,
    phoneAuthService: service,
    medevidenceRuntimeKeyValidator: options.medevidenceRuntimeKeyValidator ?? (async () => ({ outcome: "valid" })),
    unifiedKeyRecoverySecret: options.billingIdentityCoordination || options.pilot ? recoverySecret : undefined,
    desktopVersionGate: {
      mode: "auth_only",
      minimumVersion: clientVersion,
      downloadUrl: "https://updates.example/medevidence.exe"
    },
    medevidenceOriginPolicy: options.medevidenceR760MinimumDesktopVersion
      ? {
          mode: "versioned",
          r760MinimumDesktopVersion:
            options.medevidenceR760MinimumDesktopVersion
        }
      : {
          mode: "legacy_only",
          r760MinimumDesktopVersion: null
        },
    billingAdminToken,
    billingAdminTokenMode: "env",
    upstreamV2Client: options.billingIdentityCoordination || options.pilot ? {
      prepareDeviceCheck: async candidate => { expect(candidate.principalId).toBe("principal"); await options.prepare?.(); },
      createUser: async () => ({ status: "created", user: { id: "v2_new_phone_test" },
        key: { id: "v2_key_new_phone_test", key: "medevidence-new-phone-test-key", keyPrefix: "medevidence-new-phone-test" } }),
      revokeKey: async () => ({ revoked: true, key: { id: "v2_key_new_phone_test" } }),
      disableUser: async () => ({ disabled: true, user: { id: "v2_new_phone_test" } })
    } : undefined,
    phoneAuthLoginRateLimiter: loginRateLimiter,
    phoneAuthPhoneRequestsPerMinute: options.phoneRequestsPerMinute,
    phoneAuthIpRequestsPerMinute: options.ipRequestsPerMinute,
    phoneAuthDeviceRequestsPerMinute: options.deviceRequestsPerMinute,
    researchStore,
    researchAcceptWhenWorkerUnavailable: true,
    imageGenerationProvider: new CompatibilityImageProvider(),
    visionAssetService: new CompatibilityVisionAssetService(),
    now: options.now ?? (() => start),
    logger: false
  });
  return {
    app,
    store,
    researchStore,
    subjectId,
    backing,
    unified,
    service,
    loginRateLimiter
  };
}

function legacyKeySnapshot(fixture: ReturnType<typeof createFixture>) {
  const backing = fixture.store.getAccessCredentialByPrefix(
    fixture.backing.record.prefix
  );
  const unified = fixture.store.getUnifiedClientKeyByPrefix(
    fixture.unified.record.prefix
  );
  return {
    subjectState: fixture.store.getSubject(fixture.subjectId)?.state,
    backing: backing && {
      id: backing.id,
      expiresAt: backing.expiresAt.toISOString(),
      revokedAt: backing.revokedAt?.toISOString() ?? null,
      credentialClass: backing.credentialClass,
      allowedPublicModels: backing.allowedPublicModels
    },
    unified: unified && {
      id: unified.id,
      expiresAt: unified.expiresAt.toISOString(),
      revokedAt: unified.revokedAt?.toISOString() ?? null,
      credentialClass: unified.credentialClass,
      isCurrent: unified.isCurrent
    }
  };
}

class CompatibilityImageProvider implements ImageGenerationProvider {
  readonly providerKind = "openai-api" as const;

  async generate() {
    return {
      created: 1_776_123_456,
      data: [{ b64_json: "ZmFrZS1pbWFnZQ==" }]
    };
  }
}

class CompatibilityVisionAssetService implements VisionAssetService {
  createAsset(): VisionAssetUploadGrant {
    return {
      assetId: "va1.compatibility.signature",
      contentType: "image/png",
      sizeBytes: 68,
      sha256: "a".repeat(64),
      uploadUrl: "https://assets.example/upload",
      uploadHeaders: {
        "Content-Type": "image/png",
        "If-None-Match": "*"
      },
      uploadExpiresAt: new Date("2026-08-20T00:10:00.000Z"),
      assetExpiresAt: new Date("2026-08-21T00:00:00.000Z")
    };
  }

  async completeAsset(): Promise<VisionAssetReadGrant> {
    return this.readGrant();
  }

  async createReadUrl(): Promise<VisionAssetReadGrant> {
    return this.readGrant();
  }

  async deleteAsset(): Promise<void> {}

  private readGrant(): VisionAssetReadGrant {
    return {
      assetId: "va1.compatibility.signature",
      contentType: "image/png",
      sizeBytes: 68,
      sha256: "a".repeat(64),
      imageUrl: "https://assets.example/read",
      readUrlExpiresAt: new Date("2026-08-20T00:30:00.000Z"),
      assetExpiresAt: new Date("2026-08-21T00:00:00.000Z")
    };
  }
}
