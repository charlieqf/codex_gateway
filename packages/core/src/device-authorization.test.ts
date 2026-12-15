import { describe, expect, it } from "vitest";
import { deviceUsage, deviceWindowMs, previewDeviceAdmission, type DeviceInstallation } from "./device-authorization.js";

const now = Date.UTC(2026, 11, 15);
const paid = { maxActive: 2, maxRolling: 3 };
const free = { maxActive: 1, maxRolling: 2 };

function device(deviceId: string, lastActivityAt: number, expiresAt?: number): DeviceInstallation {
  return {
    deviceId, lastActivityAt,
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

  it("waits for an active slot without disclosing other grants", () => {
    const devices = [device("A", now - deviceWindowMs, now + 10), device("B", now, now + 20), device("C", now)];
    for (const target of ["D", "C"]) {
      expect(previewDeviceAdmission(devices, paid, target, now)).toEqual({
        status: "active_limit", availableAt: now + 10
      });
    }
    expect(previewDeviceAdmission(devices, paid, "D", now + 10)).toEqual({ status: "direct" });
    expect(previewDeviceAdmission(devices, null, "D", now)).toEqual({ status: "direct" });
  });

  it("does not free an idle installation just because its last activity left the rolling window", () => {
    const devices = [device("A", now - deviceWindowMs, now + 10), device("B", now), device("C", now)];
    expect(previewDeviceAdmission(devices, paid, "D", now)).toEqual({
      status: "rolling_limit", availableAt: now + 10
    });
    expect(previewDeviceAdmission(devices, paid, "C", now)).toEqual({ status: "direct" });
  });

  it("waits for both limits, including the history of naturally expired grants", () => {
    const devices = [device("A", now - 10, now + 1), device("B", now)];
    const availableAt = now - 10 + deviceWindowMs;
    expect(previewDeviceAdmission(devices, free, "C", now)).toEqual({ status: "active_limit", availableAt });
    expect(previewDeviceAdmission(devices, free, "C", now + 1)).toEqual({ status: "rolling_limit", availableAt });
    expect(previewDeviceAdmission(devices, free, "C", availableAt)).toEqual({ status: "direct" });
  });
});
