import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deviceWindowMs, type DevicePolicy } from "@codex-gateway/core";
import { createSqliteStore, SqliteDeviceAuthorizations, type DeviceRegistration } from "./index.js";

const start = Date.UTC(2026, 11, 15);
const paid = { maxActive: 2, maxRolling: 3 };
const free = { maxActive: 1, maxRolling: 2 };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function login(deviceId: string, operationId = deviceId, replaceGrantId?: string): DeviceRegistration {
  return { subjectId: "s", deviceId, operationId, proofBinding: "key-" + deviceId, replaceGrantId };
}

function fixture(path = ":memory:") {
  const store = createSqliteStore({ path });
  cleanup.push(() => store.close());
  for (const id of ["s", "other"]) store.upsertSubject({ id, label: id, state: "active", createdAt: new Date(start) });
  const policy: DevicePolicy = { limits: paid, grantTtlMs: 2 * deviceWindowMs };
  const time = { now: start };
  const clock = () => time.now;
  const devices = new SqliteDeviceAuthorizations(store.database, () => policy, clock);
  function grant(input: DeviceRegistration) {
    const result = devices.register(input);
    if (result.status !== "granted") throw new Error(result.status);
    return result.grantId;
  }
  return { store, devices, time, clock, policy, grant };
}

describe("SQLite device grants", () => {
  it("isolates subjects and revokes only the old generation on same-device login", () => {
    const { devices, grant, time } = fixture();
    const a = grant({ ...login("A"), name: "Home", platform: "Windows" });
    const other = grant({ ...login("A", "other-A"), subjectId: "other" });
    time.now++;
    const next = grant(login("A", "again"));
    expect(next).not.toBe(a);
    expect(devices.revoke("s", a)).toBe(false);
    expect(devices.revoke("s", other)).toBe(false);
    expect(devices.recordActivity("s", a)).toBe("inactive");
    expect(devices.recordActivity("s", other)).toBe("inactive");
    expect(devices.list("s")).toMatchObject({
      usage: { active: 1, rolling: 1 },
      devices: [{ name: "Home", platform: "Windows", grant: { id: next }, lastActivityAt: time.now }]
    });
    expect(devices.list("other").usage.active).toBe(1);
    expect(devices.result(login("A"))).toEqual({ status: "revoked" });
  });

  it("rechecks the selected grant after a concurrent re-login and never evicts the successor", () => {
    const { devices, grant } = fixture();
    const a = grant(login("A"));
    const b = grant(login("B"));
    const c = login("C", "replace", b);
    expect(devices.register(login("C"))).toEqual({ status: "replace", grantIds: [a, b] });
    const next = grant(login("B", "again"));
    expect(devices.register(c)).toEqual({
      status: "stale_selection", admission: { status: "replace", grantIds: [a, next] }
    });
    expect(devices.result(c)).toBeNull();
    expect(devices.list("s").usage).toMatchObject({ active: 2, rolling: 2 });
  });

  it("rolls back the selected revocation and activity on a failed grant insert", () => {
    const { devices, store, grant } = fixture();
    grant(login("A"));
    const b = grant(login("B"));
    const input = login("C", "replace", b);
    const before = devices.list("s");
    store.database.exec(`CREATE TEMP TRIGGER simulate_failure BEFORE INSERT ON device_grants
      BEGIN SELECT RAISE(ABORT, 'grant write failed'); END;`);
    expect(() => devices.register(input)).toThrow("grant write failed");
    expect(devices.list("s")).toEqual(before);
    expect(devices.result(input)).toBeNull();
    store.database.exec("DROP TRIGGER simulate_failure");
    grant(input);
    expect(devices.list("s").usage).toMatchObject({ active: 2, rolling: 3 });
  });

  it("recovers one committed result after reconnect without extending activity, expiry or resurrecting it", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-grant-"));
    cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
    const path = join(dir, "gateway.db");
    const { grant, time, policy, clock } = fixture(path);
    const a = grant(login("A"));
    const b = grant(login("B"));
    const input = login("C", "replace", b);
    const c = grant(input);
    time.now += 100;
    const reopened = createSqliteStore({ path });
    cleanup.push(() => reopened.close());
    const devices = new SqliteDeviceAuthorizations(reopened.database, () => policy, clock);
    const receipt = { status: "granted", grantId: c, expiresAt: start + policy.grantTtlMs, replay: true };
    expect(devices.register(input)).toEqual(receipt);
    expect(devices.result(input)).toEqual(receipt);
    for (const change of [{ replaceGrantId: a }, { deviceId: "D" }, { proofBinding: "other" }, { subjectId: "other" }]) {
      expect(devices.register({ ...input, ...change })).toEqual({ status: "operation_conflict" });
    }
    expect(devices.list("s").devices.map(d => [d.deviceId, d.lastActivityAt])).toEqual([["A", start], ["C", start]]);
    expect(devices.preview("s", "B")).toEqual({ status: "replace", grantIds: [a, c] });
    expect(devices.revoke("s", c)).toBe(true);
    expect(devices.register(input)).toEqual({ status: "revoked" });
    expect(devices.list("s").usage).toMatchObject({ active: 1, rolling: 3 });
    expect(devices.register(login("D"))).toEqual({
      status: "rolling_limit", availableAt: start + deviceWindowMs, requiresReplacement: false
    });
  });

  it("allows replacement at the exact cutoff unless the idle device becomes active first", () => {
    const { devices, grant, time } = fixture();
    const a = grant(login("A"));
    time.now += 100;
    const b = grant(login("B"));
    const c = grant(login("C", "replace-B", b));
    devices.revoke("s", c);
    time.now = start + deviceWindowMs - 1;
    expect(devices.preview("s", "D")).toEqual({
      status: "rolling_limit", availableAt: time.now + 1, requiresReplacement: true
    });
    time.now++;
    expect(devices.list("s").usage).toMatchObject({ active: 1, rolling: 3 });
    expect(devices.preview("s", "D")).toEqual({ status: "replace", grantIds: [a] });
    expect(devices.recordActivity("s", a)).toBe("recorded");
    expect(devices.register(login("D", "replace-A", a))).toMatchObject({
      status: "stale_selection", admission: { status: "rolling_limit" }
    });
    expect(devices.result(login("A"))).toMatchObject({ status: "granted", expiresAt: start + 2 * deviceWindowMs });
    time.now += 100;
    expect(devices.preview("s", "D")).toEqual({ status: "direct" });
  });

  it("expires offline and preserves history without touching activity on reads or failed attempts", () => {
    const { devices, time, policy, grant } = fixture();
    policy.grantTtlMs = 10;
    const a = grant(login("A"));
    time.now += 10;
    expect(devices.list("s")).toMatchObject({ devices: [], usage: { active: 0, rolling: 1 } });
    expect(devices.recordActivity("s", a)).toBe("inactive");
    expect(devices.register(login("A"))).toEqual({ status: "expired" });
    time.now = start + deviceWindowMs;
    expect(devices.list("s").usage.rolling).toBe(0);
  });

  it("requires a fresh selection after losing exemption, then protects only retained devices", () => {
    const { devices, grant, time, policy } = fixture();
    policy.limits = null;
    policy.grantTtlMs = 100;
    const a = grant(login("A"));
    const b = grant(login("B"));
    const c = grant(login("C"));
    policy.limits = free;
    expect(devices.recordActivity("s", a)).toBe("retain_required");
    expect(devices.register(login("A", "blocked"))).toEqual({ status: "retain_required" });
    expect(devices.reconcilePolicy("s")).toBe("retain_required");
    expect(devices.reconcilePolicy("s", { expected: [a, b], keep: [a] })).toBe("stale_selection");
    expect(devices.reconcilePolicy("s", { expected: [a, b, c], keep: [a, b] })).toBe("invalid_selection");
    expect(devices.reconcilePolicy("s", { expected: [a, b, c], keep: [a] })).toBe("retained");
    expect(devices.list("s").usage).toMatchObject({ active: 1, rolling: 3, requiresSelection: false });
    expect(devices.recordActivity("s", a)).toBe("recorded");
    expect(devices.recordActivity("s", b)).toBe("inactive");
    time.now += 100;
    expect(devices.preview("s", "B").status).toBe("rolling_limit");
    const renewed = grant(login("A", "reverify"));
    expect(devices.preview("s", "D").status).toBe("rolling_limit");
    devices.revoke("s", renewed);
    expect(devices.preview("s", "A").status).toBe("rolling_limit");
  });

  it("automatically retains the one active device on a rolling-only downgrade, ending the exception on upgrade", () => {
    const { devices, grant, time, policy } = fixture();
    policy.grantTtlMs = 10;
    grant(login("A"));
    for (const id of ["B", "C"]) devices.revoke("s", grant(login(id)));
    policy.limits = free;
    expect(devices.reconcilePolicy("s")).toBe("retained");
    time.now += 10;
    expect(devices.preview("s", "A").status).toBe("direct");
    expect(devices.preview("s", "B").status).toBe("rolling_limit");
    policy.limits = paid;
    devices.reconcilePolicy("s");
    policy.limits = free;
    devices.reconcilePolicy("s");
    expect(devices.preview("s", "A").status).toBe("rolling_limit");
  });

  it("commits an idle-device swap even with an active slot open", () => {
    const { devices, grant, time } = fixture();
    const a = grant(login("A"));
    time.now++;
    for (const id of ["B", "C"]) devices.revoke("s", grant(login(id)));
    time.now = start + deviceWindowMs;
    grant(login("D", "swap", a));
    expect(devices.list("s")).toMatchObject({ devices: [{ deviceId: "D" }], usage: { active: 1, rolling: 3 } });
    expect(devices.result(login("A"))).toEqual({ status: "revoked" });
  });

  it("serializes competing writers before reading policy and rechecks the last slot on retry", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-grant-"));
    cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
    const path = join(dir, "gateway.db");
    const { devices, store, policy, clock, grant } = fixture(path);
    grant(login("A"));
    const other = createSqliteStore({ path });
    cleanup.push(() => other.close());
    other.database.exec("PRAGMA busy_timeout=0");
    const contender = new SqliteDeviceAuthorizations(other.database, () => policy, clock);
    const winner = new SqliteDeviceAuthorizations(store.database, () => {
      expect(() => contender.register(login("C"))).toThrow(/locked/);
      return policy;
    }, clock);
    expect(contender.preview("s", "C").status).toBe("direct");
    expect(winner.register(login("B")).status).toBe("granted");
    expect(contender.register(login("C")).status).toBe("replace");
    expect(devices.list("s").usage).toMatchObject({ active: 2, rolling: 2 });
  });
});
