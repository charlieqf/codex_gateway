// All times are server-side Unix milliseconds. A null limit policy is an explicit exemption.
export const deviceWindowMs = 30 * 24 * 60 * 60 * 1000;

export type DeviceLimits = { maxActive: number; maxRolling: number } | null;

export interface DevicePolicy {
  limits: DeviceLimits;
  grantTtlMs: number;
}

// One row per installation of a single subject. Revoked grants leave activity behind.
export interface DeviceInstallation {
  deviceId: string;
  lastActivityAt: number;
  grant: { id: string; expiresAt: number; retained: boolean } | null;
}

export function hasActiveDeviceGrant(device: DeviceInstallation, now: number):
  device is DeviceInstallation & { grant: NonNullable<DeviceInstallation["grant"]> } {
  return device.grant !== null && device.grant.expiresAt > now;
}

export interface DeviceUsage {
  active: number;
  rolling: number;
  limits: DeviceLimits;
}

export type DeviceAdmission =
  | { status: "direct" }
  | { status: "active_limit" | "rolling_limit"; availableAt: number };

function inventory(devices: readonly DeviceInstallation[], limits: DeviceLimits, now: number) {
  const active = new Set<string>();
  const recent = new Set<string>();
  for (const device of devices) {
    if (hasActiveDeviceGrant(device, now)) active.add(device.deviceId);
    if (device.lastActivityAt > now - deviceWindowMs) recent.add(device.deviceId);
  }
  const usage: DeviceUsage = {
    active: active.size,
    rolling: new Set([...active, ...recent]).size,
    limits
  };
  return { usage, active, recent };
}

export function deviceUsage(devices: readonly DeviceInstallation[], limits: DeviceLimits, now: number): DeviceUsage {
  return inventory(devices, limits, now).usage;
}

function admissionAt(
  devices: readonly DeviceInstallation[], limits: NonNullable<DeviceLimits>, target: string, now: number
): DeviceAdmission["status"] {
  const { usage, active, recent } = inventory(devices, limits, now);
  const alreadyActive = active.has(target);
  if (usage.active + (alreadyActive ? 0 : 1) > limits.maxActive) return "active_limit";
  if (alreadyActive) return "direct";

  const rolling = usage.rolling + (recent.has(target) ? 0 : 1);
  if (rolling <= limits.maxRolling) return "direct";
  // A rolling-only downgrade can preserve the same installation's right to reauthenticate.
  const retained = devices.find(device => device.deviceId === target)?.grant?.retained;
  return retained && recent.has(target) ? "direct" : "rolling_limit";
}

export function previewDeviceAdmission(
  devices: readonly DeviceInstallation[], limits: DeviceLimits, target: string, now: number
): DeviceAdmission {
  if (limits === null) return { status: "direct" };
  const current = admissionAt(devices, limits, target, now);
  if (current === "direct") return { status: "direct" };

  // Without new activity the two sets change only at these boundaries.
  const times = new Set<number>();
  for (const device of devices) {
    if (device.grant && device.grant.expiresAt > now) times.add(device.grant.expiresAt);
    const endsAt = device.lastActivityAt + deviceWindowMs;
    if (endsAt > now) times.add(endsAt);
  }
  for (const availableAt of [...times].sort((a, b) => a - b)) {
    if (admissionAt(devices, limits, target, availableAt) === "direct") return { status: current, availableAt };
  }
  throw new Error("Device limits must admit at least one device.");
}
