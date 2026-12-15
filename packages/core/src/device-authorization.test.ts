import { describe, expect, it } from "vitest";
import { deviceUsage, deviceWindowMs, previewDeviceAdmission, type DeviceInstallation } from "./device-authorization.js";

const now = Date.UTC(2026, 11, 15);
const paid = { maxActive: 2, maxRolling: 3 };
const free = { maxActive: 1, maxRolling: 2 };

function device(deviceId: string, lastActivityAt: number, expiresAt?: number): DeviceInstallation {
  return {
    deviceId, name: null, platform: null, lastActivityAt,
    grant: expiresAt === undefined ? null : { id: "grant-" + deviceId, expiresAt, retained: false }
  };
}

describe("desktop device admission", () => {
  it("counts a long-idle grant until expiry, and recent activity until exactly 30 days", () => {
    const devices = [
      device("A", now - deviceWindowMs - 1, now + 1),
      device("B", now - deviceWindowMs, now - 10),
      device("C", now, now)
    ];
    expect(deviceUsage(devices, paid, now - 1)).toMatchObject({ active: 2, rolling: 3 });
    expect(deviceUsage(devices, paid, now)).toMatchObject({ active: 1, rolling: 2 });
    expect(deviceUsage(devices, paid, now + 1)).toMatchObject({ active: 0, rolling: 1 });
  });

  it("offers only the stale grant even when two active grants are replaceable by count", () => {
    const devices = [device("A", now - deviceWindowMs, now + 10), device("B", now, now + 10), device("C", now)];
    expect(previewDeviceAdmission(devices, paid, "D", now)).toEqual({ status: "replace", grantIds: ["grant-A"] });
    expect(previewDeviceAdmission(devices, paid, "C", now)).toEqual({
      status: "replace", grantIds: ["grant-A", "grant-B"]
    });
    expect(previewDeviceAdmission(devices, null, "D", now)).toEqual({ status: "direct" });
  });

  it("predicts the first feasible replacement, not simply the next expiry", () => {
    const devices = [
      device("A", now, now + deviceWindowMs),
      device("B", now - deviceWindowMs + 1, now + 1),
      device("C", now - deviceWindowMs + 10)
    ];
    expect(previewDeviceAdmission(devices, free, "D", now)).toEqual({ status: "retain_required" });
    expect(previewDeviceAdmission(devices, free, "D", now + 1)).toEqual({
      status: "rolling_limit", availableAt: now + 10, requiresReplacement: true
    });
    expect(previewDeviceAdmission(devices, free, "D", now + 10)).toEqual({
      status: "replace", grantIds: ["grant-A"]
    });
  });

  it("allows a direct login once enough history ages out even if grants expired earlier", () => {
    const devices = [device("A", now - 10, now + 1), device("B", now)];
    expect(previewDeviceAdmission(devices, free, "C", now)).toEqual({
      status: "rolling_limit", availableAt: now - 10 + deviceWindowMs, requiresReplacement: false
    });
  });
});
