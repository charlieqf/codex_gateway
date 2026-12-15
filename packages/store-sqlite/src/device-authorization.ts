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

export interface DeviceRegistration {
  subjectId: string;
  deviceId: string;
  operationId: string;
  // Verified public key identifier supplied by the future identity layer, never a bearer token.
  proofBinding: string;
  replaceGrantId?: string;
  name?: string;
  platform?: string;
}

type Receipt =
  | { status: "granted"; grantId: string; expiresAt: number; replay: boolean }
  | { status: "revoked" | "expired" | "operation_conflict" };

export type DeviceRegistrationResult = Receipt
  | Exclude<DeviceAdmission, { status: "direct" }>
  | { status: "stale_selection"; admission: DeviceAdmission };

export class SqliteDeviceAuthorizations {
  constructor(
    private readonly db: DatabaseSync,
    // Synchronous, transaction-local policy lookup. No default enrollment or plan mapping.
    private readonly policyFor: (subjectId: string, now: number) => DevicePolicy,
    private readonly clock: () => number = Date.now
  ) {}

  private installations(subjectId: string): DeviceInstallation[] {
    const rows = this.db.prepare(`
      SELECT i.device_id, i.name, i.platform, i.last_activity_at, g.id, g.expires_at, g.retained
      FROM device_installations i LEFT JOIN device_grants g
        ON g.subject_id=i.subject_id AND g.device_id=i.device_id AND g.revoked_at IS NULL
      WHERE i.subject_id=? ORDER BY i.device_id
    `).all(subjectId);
    return rows.map(row => ({
      deviceId: row.device_id as string,
      name: row.name as string | null,
      platform: row.platform as string | null,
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

  list(subjectId: string) {
    const now = this.clock();
    const { devices, active, limits } = this.snapshot(subjectId, now);
    return { devices: active, usage: deviceUsage(devices, limits, now) };
  }

  preview(subjectId: string, deviceId: string): DeviceAdmission {
    const now = this.clock();
    const { devices, limits } = this.snapshot(subjectId, now);
    return previewDeviceAdmission(devices, limits, deviceId, now);
  }

  result(input: DeviceRegistration): Receipt | null {
    const row = this.db.prepare(`
      SELECT id, subject_id, device_id, proof_binding, replaced_grant_id, expires_at, revoked_at
      FROM device_grants WHERE operation_id=?
    `).get(input.operationId);
    if (!row) return null;
    if (row.subject_id !== input.subjectId || row.device_id !== input.deviceId ||
        row.proof_binding !== input.proofBinding || row.replaced_grant_id !== (input.replaceGrantId ?? null)) {
      return { status: "operation_conflict" };
    }
    if (row.revoked_at !== null) return { status: "revoked" };
    const expiresAt = row.expires_at as number;
    if (expiresAt <= this.clock()) return { status: "expired" };
    return { status: "granted", grantId: row.id as string, expiresAt, replay: true };
  }

  register(input: DeviceRegistration): DeviceRegistrationResult {
    const { subjectId, deviceId, replaceGrantId, operationId, proofBinding } = input;
    if (!deviceId || !operationId || !proofBinding) throw new Error("Missing device registration identity.");
    return runInTransaction(this.db, "BEGIN IMMEDIATE", (): DeviceRegistrationResult => {
      const prior = this.result(input);
      if (prior) return prior;

      const now = this.clock();
      const { devices, limits, grantTtlMs } = this.snapshot(subjectId, now);
      const admission = previewDeviceAdmission(devices, limits, deviceId, now);
      if (replaceGrantId !== undefined) {
        if (admission.status !== "replace" || !admission.grantIds.includes(replaceGrantId)) {
          return { status: "stale_selection", admission };
        }
        this.revokeGrant(subjectId, replaceGrantId, now);
      } else if (admission.status !== "direct") {
        return admission;
      }

      const previous = devices.find(d => d.deviceId === deviceId)?.grant;
      if (previous) this.revokeGrant(subjectId, previous.id, now);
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
      const retained = limits && deviceUsage(devices, limits, now).rolling > limits.maxRolling;
      this.db.prepare(`
        INSERT INTO device_grants
          (id, subject_id, device_id, proof_binding, operation_id, replaced_grant_id, issued_at, expires_at, retained)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(grantId, subjectId, deviceId, proofBinding, operationId, replaceGrantId ?? null, now, expiresAt, retained ? 1 : 0);
      return { status: "granted", grantId, expiresAt, replay: false };
    });
  }

  private revokeGrant(subjectId: string, grantId: string, now: number): boolean {
    return this.db.prepare(`
      UPDATE device_grants SET revoked_at=? WHERE subject_id=? AND id=? AND revoked_at IS NULL
    `).run(now, subjectId, grantId).changes === 1;
  }

  revoke(subjectId: string, grantId: string): boolean {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => this.revokeGrant(subjectId, grantId, this.clock()));
  }

  // Only a newly admitted model call may advance activity. Reads and recovery never do.
  recordActivity(subjectId: string, grantId: string): "recorded" | "inactive" | "retain_required" {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const now = this.clock();
      const { active, limits } = this.snapshot(subjectId, now);
      const device = active.find(d => d.grant.id === grantId);
      if (!device) return "inactive";
      if (limits && active.length > limits.maxActive) return "retain_required";
      this.db.prepare(`
        UPDATE device_installations SET last_activity_at=MAX(last_activity_at, ?)
        WHERE subject_id=? AND device_id=?
      `).run(now, subjectId, device.deviceId);
      return "recorded";
    });
  }

  // Called on a policy transition. Only an excess of active devices needs confirmation.
  reconcilePolicy(subjectId: string, selection?: { expected: readonly string[]; keep: readonly string[] }):
    "retained" | "retain_required" | "stale_selection" | "invalid_selection" {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const now = this.clock();
      const { devices, active, limits } = this.snapshot(subjectId, now);
      const current = active.map(d => d.grant.id);
      if (limits && current.length > limits.maxActive) {
        if (!selection) return "retain_required";
        const { expected, keep } = selection;
        if (expected.length !== current.length || current.some(id => !expected.includes(id))) return "stale_selection";
        if (!keep.length || new Set(keep).size !== keep.length || keep.length > limits.maxActive ||
            keep.some(id => !current.includes(id))) return "invalid_selection";
        for (const device of active) {
          if (!keep.includes(device.grant.id)) this.revokeGrant(subjectId, device.grant.id, now);
        }
      } else if (selection) {
        return "stale_selection";
      }
      const remaining = selection ? this.installations(subjectId) : devices;
      const over = limits && deviceUsage(remaining, limits, now).rolling > limits.maxRolling;
      this.db.prepare(`
        UPDATE device_grants SET retained=(? AND expires_at>?) WHERE subject_id=? AND revoked_at IS NULL
      `).run(over ? 1 : 0, now, subjectId);
      return "retained";
    });
  }
}
