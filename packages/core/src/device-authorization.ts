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
  name: string | null;
  platform: string | null;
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
  requiresSelection: boolean;
}

export type DeviceAdmission =
  | { status: "direct" }
  | { status: "replace"; grantIds: string[] }
  | { status: "retain_required" }
  | { status: "rolling_limit"; availableAt: number; requiresReplacement: boolean };

function inventory(devices: readonly DeviceInstallation[], limits: DeviceLimits, now: number) {
  const active = new Map<string, string>();
  const recent = new Set<string>();
  for (const device of devices) {
    if (hasActiveDeviceGrant(device, now)) active.set(device.deviceId, device.grant.id);
    if (device.lastActivityAt > now - deviceWindowMs) recent.add(device.deviceId);
  }
  const usage: DeviceUsage = {
    active: active.size,
    rolling: new Set([...active.keys(), ...recent]).size,
    limits,
    requiresSelection: limits !== null && active.size > limits.maxActive
  };
  return { usage, active, recent };
}

export function deviceUsage(devices: readonly DeviceInstallation[], limits: DeviceLimits, now: number): DeviceUsage {
  return inventory(devices, limits, now).usage;
}

function admissionAt(
  devices: readonly DeviceInstallation[], limits: NonNullable<DeviceLimits>, target: string, now: number
): Exclude<DeviceAdmission, { status: "rolling_limit" }> | null {
  const { usage, active, recent } = inventory(devices, limits, now);
  if (usage.requiresSelection) return { status: "retain_required" };
  if (active.has(target)) return { status: "direct" };

  const rolling = usage.rolling + (recent.has(target) ? 0 : 1);
  if (usage.rolling > limits.maxRolling) {
    // A downgrade preserves only the selected installations, never every recent device.
    const retained = devices.find(device => device.deviceId === target)?.grant?.retained;
    return retained && recent.has(target) && usage.active < limits.maxActive ? { status: "direct" } : null;
  }
  if (usage.active < limits.maxActive && rolling <= limits.maxRolling) return { status: "direct" };

  const grantIds: string[] = [];
  for (const [deviceId, grantId] of active) {
    // Replacing an idle device can free a rolling slot even with spare active capacity.
    if (rolling - (recent.has(deviceId) ? 0 : 1) <= limits.maxRolling) grantIds.push(grantId);
  }
  return grantIds.length ? { status: "replace", grantIds } : null;
}

export function previewDeviceAdmission(
  devices: readonly DeviceInstallation[], limits: DeviceLimits, target: string, now: number
): DeviceAdmission {
  if (limits === null) return { status: "direct" };
  const current = admissionAt(devices, limits, target, now);
  if (current) return current;

  // Without new activity the two sets change only at these boundaries.
  const times = new Set<number>();
  for (const device of devices) {
    if (device.grant && device.grant.expiresAt > now) times.add(device.grant.expiresAt);
    const endsAt = device.lastActivityAt + deviceWindowMs;
    if (endsAt > now) times.add(endsAt);
  }
  for (const availableAt of [...times].sort((a, b) => a - b)) {
    const next = admissionAt(devices, limits, target, availableAt);
    if (next) return { status: "rolling_limit", availableAt, requiresReplacement: next.status === "replace" };
  }
  throw new Error("Device limits must admit at least one device.");
}
