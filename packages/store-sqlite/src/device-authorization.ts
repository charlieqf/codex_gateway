import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  deviceUsage,
  hasActiveDeviceGrant,
  previewDeviceAdmission,
  type DeviceAdmission,
  type DeviceInstallation,
  type DevicePolicy
} from "@codex-gateway/core";
import { runInTransaction } from "./sql.js";

// Each successful registration creates exactly one grant. Its immutable operation
// fields double as the receipt, including after revocation or a same-device login.
export const deviceAuthorizationSchema = `
  CREATE TABLE device_installations (
    subject_id TEXT NOT NULL REFERENCES subjects(id),
    device_id TEXT NOT NULL,
    name TEXT,
    platform TEXT,
    last_activity_at INTEGER NOT NULL,
    PRIMARY KEY (subject_id, device_id)
  );
  CREATE TABLE device_grants (
    id TEXT PRIMARY KEY NOT NULL,
    subject_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    proof_binding TEXT NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    replaced_grant_id TEXT REFERENCES device_grants(id),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    revoked_at INTEGER,
    retained INTEGER NOT NULL DEFAULT 0 CHECK (retained IN (0, 1)),
    FOREIGN KEY (subject_id, device_id) REFERENCES device_installations(subject_id, device_id)
  );
  CREATE UNIQUE INDEX idx_device_grants_current ON device_grants(subject_id, device_id)
    WHERE revoked_at IS NULL;
`;

// Derived from the verified installation context, never a client-selected logout target.
export interface DeviceBinding {
  subjectId: string;
  deviceId: string;
  proofBinding: string;
}

export interface DeviceRegistration extends DeviceBinding {
  operationId: string;
  name?: string;
  platform?: string;
}

type Receipt =
  | { status: "granted"; grantId: string; expiresAt: number; replay: boolean }
  | { status: "revoked" | "expired" | "operation_conflict" };

export type DeviceRegistrationResult = Receipt
  | Exclude<DeviceAdmission, { status: "direct" }>
  | { status: "binding_mismatch" };

export class SqliteDeviceAuthorizations {
  constructor(
    private readonly db: DatabaseSync,
    // Synchronous, transaction-local policy lookup. No default enrollment or plan mapping.
    private readonly policyFor: (subjectId: string, now: number) => DevicePolicy,
    private readonly clock: () => number = Date.now
  ) {}

  private installations(subjectId: string): DeviceInstallation[] {
    const rows = this.db.prepare(`
      SELECT i.device_id, i.last_activity_at, g.id, g.expires_at, g.retained
      FROM device_installations i LEFT JOIN device_grants g
        ON g.subject_id=i.subject_id AND g.device_id=i.device_id AND g.revoked_at IS NULL
      WHERE i.subject_id=? ORDER BY i.device_id
    `).all(subjectId);
    return rows.map(row => ({
      deviceId: row.device_id as string,
      lastActivityAt: row.last_activity_at as number,
      grant: row.id === null ? null : {
        id: row.id as string, expiresAt: row.expires_at as number, retained: row.retained === 1
      }
    }));
  }

  private snapshot(subjectId: string, now: number) {
    const { limits, grantTtlMs } = this.policyFor(subjectId, now);
    if (limits !== null && ![limits.maxActive, limits.maxRolling].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError("Device limits must be positive integers.");
    }
    const devices = this.installations(subjectId);
    const active = devices.filter(d => hasActiveDeviceGrant(d, now));
    return { devices, active, limits, grantTtlMs };
  }

  usage(subjectId: string) {
    const now = this.clock();
    const { devices, limits } = this.snapshot(subjectId, now);
    return deviceUsage(devices, limits, now);
  }

  preview(subjectId: string, deviceId: string): DeviceAdmission {
    const now = this.clock();
    const { devices, limits } = this.snapshot(subjectId, now);
    return previewDeviceAdmission(devices, limits, deviceId, now);
  }

  result(input: DeviceRegistration): Receipt | null {
    return registrationResult(this.db, input, this.clock());
  }

  register(input: DeviceRegistration): DeviceRegistrationResult {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => this.registerInTransaction(input));
  }

  registerInTransaction(input: DeviceRegistration): DeviceRegistrationResult {
    const { subjectId, deviceId, operationId, proofBinding } = input;
    if (!deviceId || !operationId || !proofBinding) throw new Error("Missing device registration identity.");
    const prior = this.result(input);
    if (prior) return prior;

    const now = this.clock();
    const { devices, limits, grantTtlMs } = this.snapshot(subjectId, now);
    const admission = previewDeviceAdmission(devices, limits, deviceId, now);
    if (admission.status !== "direct") return admission;

    const retained = limits && deviceUsage(devices, limits, now).rolling > limits.maxRolling;
    const previous = devices.find(d => d.deviceId === deviceId)?.grant;
    if (previous) {
      // A copied installation ID must not rotate a live grant or inherit a downgrade exception.
      const retired = this.db.prepare(`
        UPDATE device_grants SET revoked_at=?
        WHERE id=? AND subject_id=? AND device_id=? AND revoked_at IS NULL
          AND (proof_binding=? OR (expires_at<=? AND ?=0))
      `).run(now, previous.id, subjectId, deviceId, proofBinding, now, retained ? 1 : 0);
      if (!retired.changes) return { status: "binding_mismatch" };
    }
    const expiresAt = now + grantTtlMs;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new RangeError("Invalid device grant lifetime.");
    const grantId = `dg_${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO device_installations (subject_id, device_id, name, platform, last_activity_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(subject_id, device_id) DO UPDATE SET
        name=COALESCE(excluded.name, name), platform=COALESCE(excluded.platform, platform),
        last_activity_at=MAX(last_activity_at, excluded.last_activity_at)
    `).run(subjectId, deviceId, input.name ?? null, input.platform ?? null, now);
    this.db.prepare(`
      INSERT INTO device_grants
        (id, subject_id, device_id, proof_binding, operation_id, issued_at, expires_at, retained)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(grantId, subjectId, deviceId, proofBinding, operationId, now, expiresAt, retained ? 1 : 0);
    return { status: "granted", grantId, expiresAt, replay: false };
  }

  logout(binding: DeviceBinding & { grantId: string }): boolean {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => logoutInTransaction(this.db, binding, this.clock()));
  }

  // Only a newly admitted model call may advance activity. Reads and recovery never do.
  recordActivity(subjectId: string, grantId: string): "recorded" | "inactive" | "active_limit" {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => this.recordActivityInTransaction(subjectId, grantId));
  }

  recordActivityInTransaction(subjectId: string, grantId: string): "recorded" | "inactive" | "active_limit" {
    const now = this.clock();
    const { active, limits } = this.snapshot(subjectId, now);
    const device = active.find(d => d.grant.id === grantId);
    if (!device) return "inactive";
    if (limits && active.length > limits.maxActive) return "active_limit";
    this.db.prepare(`
      UPDATE device_installations SET last_activity_at=MAX(last_activity_at, ?)
      WHERE subject_id=? AND device_id=?
    `).run(now, subjectId, device.deviceId);
    return "recorded";
  }

  // A plan change never revokes grants. Over-limit accounts wait for local logout or expiry.
  reconcilePolicy(subjectId: string) {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => this.reconcileInTransaction(subjectId));
  }

  reconcileInTransaction(subjectId: string) {
    const now = this.clock();
    const { devices, limits } = this.snapshot(subjectId, now);
    const usage = deviceUsage(devices, limits, now);
    const retain = limits && usage.rolling > limits.maxRolling ? 1 : 0;
    // Expiry alone must not erase an existing downgrade exception. Local logout still ends it.
    this.db.prepare(`
      UPDATE device_grants SET retained=? WHERE subject_id=? AND revoked_at IS NULL
        AND retained<>? AND (?=0 OR expires_at>?)
    `).run(retain, subjectId, retain, retain, now);
    return usage;
  }
}

export function registrationResult(db: DatabaseSync, input: DeviceRegistration, now: number): Receipt | null {
  const row = db.prepare(`
    SELECT id, subject_id, device_id, proof_binding, replaced_grant_id, expires_at, revoked_at
    FROM device_grants WHERE operation_id=?
  `).get(input.operationId);
  if (!row) return null;
  if (row.subject_id !== input.subjectId || row.device_id !== input.deviceId ||
      row.proof_binding !== input.proofBinding || row.replaced_grant_id !== null) {
    return { status: "operation_conflict" };
  }
  if (row.revoked_at !== null) return { status: "revoked" };
  const expiresAt = row.expires_at as number;
  if (expiresAt <= now) return { status: "expired" };
  return { status: "granted", grantId: row.id as string, expiresAt, replay: true };
}

export function logoutInTransaction(db: DatabaseSync, binding: DeviceBinding & { grantId: string }, now: number) {
  return db.prepare(`
    UPDATE device_grants SET revoked_at=?
    WHERE subject_id=? AND device_id=? AND proof_binding=? AND id=?
      AND revoked_at IS NULL AND expires_at>?
  `).run(now, binding.subjectId, binding.deviceId, binding.proofBinding, binding.grantId, now).changes === 1;
}
