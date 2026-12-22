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

function login(deviceId: string, operationId = deviceId): DeviceRegistration {
  return { subjectId: "s", deviceId, operationId, proofBinding: "key-" + deviceId };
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
  it("only logs out the matching account, installation, binding and current grant", () => {
    const { devices, grant } = fixture();
    const a = grant(login("A"));
    const b = grant(login("B"));
    const other = grant({ ...login("A", "other-A"), subjectId: "other" });
    const active = { ...login("A"), grantId: a };
    for (const change of [{ subjectId: "other" }, { deviceId: "B" }, { proofBinding: "key-B" },
      { grantId: b }, { grantId: other }]) {
      expect(devices.logout({ ...active, ...change })).toBe(false);
    }
    expect(devices.usage("s")).toEqual({ active: 2, rolling: 2, limits: paid });
    expect(devices.logout(active)).toBe(true);
    expect(devices.logout(active)).toBe(false);
    expect(devices.recordActivity("s", a)).toBe("inactive");
    expect(devices.recordActivity("s", b)).toBe("recorded");
    expect(devices.usage("other").active).toBe(1);
    expect(devices.usage("s")).toMatchObject({ active: 1, rolling: 2 });
  });

  it("does not allow a copied install ID to displace an active grant or delayed logout to revoke its successor", () => {
    const { devices, grant } = fixture();
    const a = grant(login("A"));
    expect(devices.register({ ...login("A", "copy"), proofBinding: "key-B" })).toEqual({ status: "binding_mismatch" });
    expect(devices.result(login("A"))).toMatchObject({ status: "granted", grantId: a });
    const next = grant(login("A", "again"));
    expect(next).not.toBe(a);
    expect(devices.logout({ ...login("A"), grantId: a })).toBe(false);
    expect(devices.recordActivity("s", next)).toBe("recorded");
    expect(devices.usage("s")).toMatchObject({ active: 1, rolling: 1 });
  });

  it("cannot replace a different installation at capacity, even with an old-style target field", () => {
    const { devices, grant, policy } = fixture();
    const a = grant(login("A"));
    const b = grant(login("B"));
    const c = { ...login("C"), replaceGrantId: b };
    expect(devices.register(c)).toEqual({ status: "active_limit", availableAt: start + policy.grantTtlMs });
    expect(devices.result(c)).toBeNull();
    expect(devices.result(login("B"))).toMatchObject({ status: "granted", grantId: b });
    expect(devices.logout({ ...login("B"), grantId: b })).toBe(true);
    grant(login("C"));
    expect(devices.result(login("A"))).toMatchObject({ status: "granted", grantId: a });
    expect(devices.usage("s")).toMatchObject({ active: 2, rolling: 3 });
    expect(devices.logout({ ...login("A"), grantId: a })).toBe(true);
    expect(devices.register(login("D")).status).toBe("rolling_limit");
  });

  it("rolls back a failed same-installation login without losing the previous grant", () => {
    const { devices, store, grant } = fixture();
    const a = grant(login("A"));
    const input = login("A", "again");
    store.database.exec(`CREATE TEMP TRIGGER simulate_failure BEFORE INSERT ON device_grants
      BEGIN SELECT RAISE(ABORT, 'grant write failed'); END;`);
    expect(() => devices.register(input)).toThrow("grant write failed");
    expect(devices.result(login("A"))).toMatchObject({ status: "granted", grantId: a });
    expect(devices.result(input)).toBeNull();
  });

  it("recovers a committed login without extending its activity or undoing logout", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-grant-"));
    cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
    const path = join(dir, "gateway.db");
    const { grant, time, policy, clock } = fixture(path);
    const input = login("A");
    const a = grant(input);
    time.now += 100;
    const reopened = createSqliteStore({ path });
    cleanup.push(() => reopened.close());
    const devices = new SqliteDeviceAuthorizations(reopened.database, () => policy, clock);
    const receipt = { status: "granted", grantId: a, expiresAt: start + policy.grantTtlMs, replay: true };
    expect(devices.register(input)).toEqual(receipt);
    expect(devices.result(input)).toEqual(receipt);
    for (const change of [{ deviceId: "D" }, { proofBinding: "other" }, { subjectId: "other" }]) {
      expect(devices.register({ ...input, ...change })).toEqual({ status: "operation_conflict" });
    }
    expect(devices.logout({ ...input, grantId: a })).toBe(true);
    expect(devices.register(input)).toEqual({ status: "revoked" });
    time.now = start + deviceWindowMs;
    expect(devices.usage("s").rolling).toBe(0);
  });

  it("keeps long-idle grants until local logout and preserves recent activity afterwards", () => {
    const { devices, grant, time } = fixture();
    const a = grant(login("A"));
    time.now += 100;
    for (const id of ["B", "C"]) devices.logout({ ...login(id), grantId: grant(login(id)) });
    time.now = start + deviceWindowMs;
    expect(devices.usage("s")).toMatchObject({ active: 1, rolling: 3 });
    expect(devices.preview("s", "D")).toEqual({ status: "rolling_limit", availableAt: time.now + 100 });
    expect(devices.recordActivity("s", a)).toBe("recorded");
    expect(devices.logout({ ...login("A"), grantId: a })).toBe(true);
    expect(devices.register(login("D")).status).toBe("rolling_limit");
    time.now += 100;
    expect(devices.register(login("D")).status).toBe("granted");
  });

  it("expires offline and preserves history without touching activity on failed attempts", () => {
    const { devices, time, policy, grant } = fixture();
    policy.grantTtlMs = 10;
    const a = grant(login("A"));
    time.now += 10;
    expect(devices.usage("s")).toMatchObject({ active: 0, rolling: 1 });
    expect(devices.logout({ ...login("A"), grantId: a })).toBe(false);
    expect(devices.recordActivity("s", a)).toBe("inactive");
    expect(devices.register(login("A"))).toEqual({ status: "expired" });
    time.now = start + deviceWindowMs;
    expect(devices.usage("s").rolling).toBe(0);
  });

  it("never evicts on downgrade and allows local logout even when over the new limit", () => {
    const { devices, grant, time, policy } = fixture();
    policy.limits = null;
    policy.grantTtlMs = 100;
    const a = grant(login("A"));
    const b = grant(login("B"));
    const c = grant(login("C"));
    policy.limits = free;
    expect(devices.reconcilePolicy("s")).toEqual({ active: 3, rolling: 3, limits: free });
    expect(devices.recordActivity("s", a)).toBe("active_limit");
    expect(devices.register(login("D")).status).toBe("active_limit");
    expect(devices.logout({ ...login("B"), grantId: b })).toBe(true);
    expect(devices.logout({ ...login("C"), grantId: c })).toBe(true);
    expect(devices.usage("s")).toMatchObject({ active: 1, rolling: 3 });
    expect(devices.recordActivity("s", a)).toBe("recorded");
    time.now += 100;
    expect(devices.preview("s", "B").status).toBe("rolling_limit");
    expect(devices.register({ ...login("A", "copy"), proofBinding: "key-B" })).toEqual({ status: "binding_mismatch" });
    const renewed = grant(login("A", "reverify"));
    devices.logout({ ...login("A"), grantId: renewed });
    expect(devices.preview("s", "A").status).toBe("rolling_limit");
  });

  it("clears the rolling-only downgrade exception on upgrade", () => {
    const { devices, grant, time, policy } = fixture();
    policy.grantTtlMs = 10;
    grant(login("A"));
    for (const id of ["B", "C"]) devices.logout({ ...login(id), grantId: grant(login(id)) });
    policy.limits = free;
    devices.reconcilePolicy("s");
    time.now += 10;
    devices.reconcilePolicy("s");
    expect(devices.preview("s", "A").status).toBe("direct");
    expect(devices.preview("s", "B").status).toBe("rolling_limit");
    policy.limits = paid;
    devices.reconcilePolicy("s");
    policy.limits = free;
    devices.reconcilePolicy("s");
    expect(devices.preview("s", "A").status).toBe("rolling_limit");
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
    expect(contender.register(login("C")).status).toBe("active_limit");
    expect(devices.usage("s")).toMatchObject({ active: 2, rolling: 2 });
  });
});
