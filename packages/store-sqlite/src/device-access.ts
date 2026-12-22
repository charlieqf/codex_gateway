import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GatewayError, type CreatePhoneAuthSessionInput, type DeviceCandidate } from "@codex-gateway/core";
import { registrationResult, SqliteDeviceAuthorizations } from "./device-authorization.js";
import { limits, tierLookup } from "./device-observation.js";
import { runInTransaction } from "./sql.js";

type Purpose = "resolve" | "gateway" | "medevidence";
const prefixes = { resolve: "cgd_r_", gateway: "cgd_g_", medevidence: "cgd_m_" };

function invalid(): never {
  throw new GatewayError({ code: "device_grant_invalid", httpStatus: 409, message: "Device grant unavailable." });
}

function unavailable(): never {
  throw new GatewayError({ code: "service_unavailable", httpStatus: 503, message: "Device authorization is unavailable." });
}

export function deviceAccount(db: DatabaseSync, subjectId: string) {
  return db.prepare("SELECT rate_key, exempt FROM device_accounts WHERE subject_id=?").get(subjectId);
}

function policy(db: DatabaseSync, subjectId: string, now: Date, grantTtlMs: number) {
  const tier = tierLookup(db, now)(subjectId);
  if (tier === "unclassified") throw new GatewayError({
    code: "plan_inactive", httpStatus: 403, message: "No supported device plan is active."
  });
  const exempt = deviceAccount(db, subjectId)?.exempt === 1;
  const grants = new SqliteDeviceAuthorizations(db, () => ({
    limits: exempt ? null : limits[tier], grantTtlMs
  }), () => now.getTime());
  grants.reconcileInTransaction(subjectId);
  return grants;
}

export function deviceCandidate(db: DatabaseSync, subject: string, now: Date) {
  if (deviceAccount(db, subject)) return null;
  const at = now.toISOString();
  const row = db.prepare(`
    SELECT c.id,u.id AS key_id,u.medevidence_key_prefix,v.v2_user_id,v.v2_key_id FROM phone_auth_identities p
    JOIN unified_client_keys u ON p.unified_key_id=u.id AND p.subject_id=u.subject_id
    JOIN access_credentials c ON c.id=u.codex_credential_id AND c.subject_id=p.subject_id
    JOIN upstream_v2_bindings v ON v.subject_id=p.subject_id
    WHERE p.subject_id=? AND p.state='active' AND v.state='active' AND v.v2_key_id IS NOT NULL
      AND u.is_current=1 AND u.revoked_at IS NULL AND u.expires_at>? AND u.credential_class='desktop'
      AND c.revoked_at IS NULL AND c.expires_at>? AND c.credential_class='desktop'
      AND NOT EXISTS (SELECT 1 FROM access_credentials x WHERE x.subject_id=p.subject_id
        AND x.credential_class='unknown' AND x.revoked_at IS NULL AND x.expires_at>?
        AND NOT EXISTS (SELECT 1 FROM unified_client_keys k WHERE k.subject_id=p.subject_id
          AND k.codex_credential_id=x.id AND k.credential_class='desktop'))
  `).get(subject, at, at, at);
  if (!row || !row.medevidence_key_prefix || tierLookup(db, now)(subject) !== "paid") {
    throw new GatewayError({ code: "account_migration_required", httpStatus: 409,
      message: "A verified personal membership and service binding are required." });
  }
  return { subjectId: subject, keyId: String(row.key_id), principalId: String(row.v2_user_id),
    apiKeyId: String(row.v2_key_id), keyPrefix: String(row.medevidence_key_prefix), rateKey: String(row.id) };
}

function switchAccount(db: DatabaseSync, subject: string, now: Date, prepared?: DeviceCandidate) {
  const at = now.toISOString();
  const current = deviceCandidate(db, subject, now);
  if (!current || !prepared || prepared.subjectId !== subject || prepared.keyId !== current.keyId ||
      prepared.principalId !== current.principalId || prepared.apiKeyId !== current.apiKeyId ||
      prepared.keyPrefix !== current.keyPrefix) unavailable();
  db.prepare("INSERT INTO device_accounts(subject_id,switched_at,rate_key,v2_user_id) VALUES (?,?,?,?)")
    .run(subject, now.getTime(), current.rateKey, current.principalId);
  // Keep old operation receipts invalid. Observation history is not admission history.
  db.prepare("UPDATE device_grants SET revoked_at=? WHERE subject_id=? AND revoked_at IS NULL").run(now.getTime(), subject);
  db.prepare("UPDATE device_installations SET last_activity_at=0 WHERE subject_id=?").run(subject);
  db.prepare(`UPDATE phone_auth_refresh_tokens SET state='revoked' WHERE state='active'
    AND session_id IN (SELECT id FROM phone_auth_sessions WHERE subject_id=?)`).run(subject);
  db.prepare(`UPDATE phone_auth_sessions SET state='revoked',revoked_at=?,updated_at=?
    WHERE subject_id=? AND state='active'`).run(at, at, subject);
}

// Called under the same write lock as session and refresh issuance.
export function loginGrant(db: DatabaseSync, input: CreatePhoneAuthSessionInput) {
  const { session: { subjectId, deviceId }, observation, pilot } = input;
  const switched = !!deviceAccount(db, subjectId);
  if (!observation) {
    if (switched) throw new GatewayError({ code: "client_upgrade_required", httpStatus: 426,
      message: "Sign in by SMS with a device-enabled Desktop version." });
    return;
  }
  const now = observation.now();
  const binding = { subjectId, deviceId, proofBinding: observation.proofBinding, operationId: observation.operationId };
  const receipt = registrationResult(db, binding, now.getTime());
  if (receipt) {
    if (receipt.status !== "granted") invalid();
    return receipt;
  }
  if (observation.intent !== "login") invalid();
  let grants: SqliteDeviceAuthorizations;
  if (switched || pilot?.selected) {
    if (!pilot) unavailable();
    if (!pilot.verifiedUntil || pilot.verifiedUntil <= now.getTime()) throw new GatewayError({
      code: "device_verification_required", httpStatus: 403, message: "A fresh SMS login is required."
    });
    if (!switched) switchAccount(db, subjectId, now, pilot.prepared);
    grants = policy(db, subjectId, now, pilot.grantTtlMs);
  } else {
    const { grantTtlMs } = observation;
    if (grantTtlMs === undefined) return;
    grants = new SqliteDeviceAuthorizations(db, () => ({ limits: null, grantTtlMs }), () => now.getTime());
  }
  const result = grants.registerInTransaction(binding);
  if (result.status === "active_limit" || result.status === "rolling_limit") {
    throw new GatewayError({ code: result.status === "active_limit" ? "device_active_limit" : "device_rolling_limit",
      httpStatus: 409, message: "Device limit reached.",
      retryAfterSeconds: Math.ceil((result.availableAt - now.getTime()) / 1000) });
  }
  if (result.status !== "granted") invalid();
  return result;
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export interface DeviceAccess {
  digest: string;
  grantId: string;
  subjectId: string;
  keyId: string;
  credentialId: string;
  rateKey: string;
  expiresAt: number;
  v2UserId: string;
  v2KeyId: string;
  v2Prefix: string;
}

export class SqliteDeviceAccess {
  constructor(private readonly db: DatabaseSync) {}

  rateKey(subject: string) {
    return deviceAccount(this.db, subject)?.rate_key as string | undefined;
  }

  private issue(purpose: Purpose, parent: { grantId: string; keyId: string; credentialId: string; expiresAt: number }) {
    const key = prefixes[purpose] + randomBytes(32).toString("hex");
    this.db.prepare(`INSERT INTO device_credentials(digest,grant_id,key_id,credential_id,purpose,expires_at)
      VALUES (?,?,?,?,?,?)`).run(digest(key), parent.grantId, parent.keyId, parent.credentialId, purpose, parent.expiresAt);
    return key;
  }

  resolver(sessionId: string, keyId: string, now: Date) {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const session = this.db.prepare("SELECT subject_id,state FROM phone_auth_sessions WHERE id=?").get(sessionId);
      if (!session || session.state !== "active") invalid();
      if (!deviceAccount(this.db, String(session.subject_id))) return null;
      const row = this.db.prepare(`
        SELECT g.id,u.codex_credential_id,u.expires_at,c.expires_at AS backing_expiry,g.expires_at AS end
        FROM device_grant_sessions b JOIN device_grants g ON b.grant_id=g.id
        JOIN unified_client_keys u ON u.subject_id=g.subject_id AND u.is_current=1
        JOIN access_credentials c ON c.id=u.codex_credential_id AND c.subject_id=g.subject_id
        WHERE b.session_id=? AND u.id=? AND g.revoked_at IS NULL AND u.revoked_at IS NULL AND c.revoked_at IS NULL
      `).get(sessionId, keyId);
      if (!row) invalid();
      const expiresAt = Math.min(Number(row.end), Date.parse(String(row.expires_at)), Date.parse(String(row.backing_expiry)));
      if (!(expiresAt > now.getTime())) invalid();
      this.db.prepare("DELETE FROM device_credentials WHERE expires_at<=?").run(now.getTime());
      const key = this.issue("resolve", { keyId, grantId: String(row.id), credentialId: String(row.codex_credential_id), expiresAt });
      return { key, expiresAt };
    });
  }

  lookup(token: string, purpose: Purpose, now: Date) {
    if (!token.startsWith(prefixes[purpose])) invalid();
    const device = this.read(digest(token), purpose, now);
    return { ...device, paid: purpose === "gateway" && tierLookup(this.db, now)(device.subjectId) === "paid" };
  }

  private read(hash: string, purpose: Purpose, now: Date): DeviceAccess {
    const row = this.db.prepare(`
      SELECT g.id,g.subject_id,d.key_id,d.credential_id,d.expires_at,a.rate_key,
        a.v2_user_id,v.v2_key_id,u.medevidence_key_prefix
      FROM device_credentials d JOIN device_grants g ON g.id=d.grant_id
      JOIN device_accounts a ON a.subject_id=g.subject_id
      JOIN subjects s ON s.id=g.subject_id AND s.state='active'
      JOIN phone_auth_identities p ON p.subject_id=s.id AND p.state='active' AND p.unified_key_id=d.key_id
      JOIN upstream_v2_bindings v ON v.subject_id=s.id AND a.v2_user_id=v.v2_user_id AND v.state='active'
      JOIN unified_client_keys u ON u.id=d.key_id AND u.subject_id=s.id AND u.is_current=1
      JOIN access_credentials c ON c.id=d.credential_id AND c.id=u.codex_credential_id AND c.subject_id=s.id
      WHERE d.digest=? AND d.purpose=? AND d.expires_at>? AND g.expires_at>? AND g.revoked_at IS NULL
        AND u.revoked_at IS NULL AND u.expires_at>? AND c.revoked_at IS NULL AND c.expires_at>?
        AND c.credential_class='desktop' AND u.credential_class='desktop'
    `).get(hash, purpose, now.getTime(), now.getTime(), now.toISOString(), now.toISOString());
    if (!row) {
      // A rotated parent requires bootstrap again, without clearing the still-valid installation.
      const rotated = this.db.prepare(`
        SELECT 1 FROM device_credentials d JOIN device_grants g ON g.id=d.grant_id
        JOIN phone_auth_identities p ON p.subject_id=g.subject_id AND p.state='active'
        WHERE d.digest=? AND d.purpose=? AND g.revoked_at IS NULL AND g.expires_at>? AND p.unified_key_id<>d.key_id
      `).get(hash, purpose, now.getTime());
      if (rotated) throw new GatewayError({
        code: "revoked_credential", httpStatus: 401, message: "Refresh the device credentials."
      });
      invalid();
    }
    if (!row.v2_key_id || !row.medevidence_key_prefix) invalid();
    const subjectId = String(row.subject_id);
    return { digest: hash, grantId: String(row.id), subjectId, keyId: String(row.key_id),
      credentialId: String(row.credential_id), rateKey: String(row.rate_key), expiresAt: Number(row.expires_at),
      v2UserId: String(row.v2_user_id), v2KeyId: String(row.v2_key_id), v2Prefix: String(row.medevidence_key_prefix) };
  }

  resolve(access: DeviceAccess, now: Date) {
    return runInTransaction(this.db, "BEGIN IMMEDIATE", () => {
      const current = this.read(access.digest, "resolve", now);
      return { gateway: this.issue("gateway", current), medevidence: this.issue("medevidence", current) };
    });
  }

  legacyAllowed(principal: string) {
    return !this.db.prepare("SELECT 1 FROM device_accounts WHERE v2_user_id=?").get(principal);
  }

  admit(access: DeviceAccess, clock: () => Date, medCallId?: string) {
    const record = () => {
      const now = clock();
      const current = this.read(access.digest, medCallId ? "medevidence" : "gateway", now);
      if (medCallId && !this.db.prepare("INSERT OR IGNORE INTO device_model_calls(grant_id,call_id) VALUES (?,?)")
        .run(current.grantId, medCallId).changes) return;
      const result = policy(this.db, current.subjectId, now, 0).recordActivityInTransaction(current.subjectId, current.grantId);
      if (result === "inactive") invalid();
      if (result === "active_limit") throw new GatewayError({
        code: "device_active_limit", httpStatus: 409, message: "Sign out on another installation before starting a new call."
      });
    };
    if (this.db.isTransaction) record();
    else runInTransaction(this.db, "BEGIN IMMEDIATE", record);
  }
}
