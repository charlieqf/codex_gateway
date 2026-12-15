import { describe, expect, it } from "vitest";
import {
  issueAccessCredential,
  issueUnifiedClientKey,
  type PhoneAuthSession
} from "@codex-gateway/core";
import { createSqliteStore, deviceObservationReport, SqliteDeviceAuthorizations } from "./index.js";
import { migrateGatewaySchema } from "./migrations.js";

const now = new Date("2026-08-20T00:00:00.000Z");

describe("SQLite phone auth store", () => {
  it("prepares an existing recoverable account without creating a new subject or key", () => {
    const { store, credential, unified } = seededStore();

    const identity = store.preparePhoneAuthIdentity({
      phoneHash: "hmac-sha256:phone-one",
      phoneCiphertext: "v1.phone",
      subjectId: "subj_internal",
      unifiedKeyId: unified.record.id,
      unifiedKeyTokenCiphertext: "v1.unified",
      unifiedKeyMetadata: { medevidence_base_url: "https://medevidence.test" },
      backingAllowedPublicModels: ["goldencode"],
      requestId: "req_prepare",
      now
    });

    expect(identity).toMatchObject({
      phoneHash: "hmac-sha256:phone-one",
      subjectId: "subj_internal",
      unifiedKeyId: unified.record.id,
      state: "active"
    });
    expect(store.listSubjects()).toHaveLength(1);
    expect(store.listUnifiedClientKeys()).toHaveLength(1);
    expect(store.getUnifiedClientKeyByPrefix(unified.record.prefix)).toMatchObject({
      tokenCiphertext: "v1.unified",
      credentialClass: "desktop",
      isCurrent: true,
      metadata: { medevidence_base_url: "https://medevidence.test" }
    });
    expect(store.getAccessCredentialByPrefix(credential.record.prefix)).toMatchObject({
      credentialClass: "desktop",
      allowedPublicModels: ["goldencode"]
    });
    expect(
      store.database
        .prepare("SELECT action, phone_hash FROM phone_auth_audit_events")
        .get()
    ).toMatchObject({
      action: "prepare_identity",
      phone_hash: "hmac-sha256:phone-one"
    });
    store.close();
  });

  it("preserves existing login and keys through device migration without enrolling old sessions", () => {
    const { store, session } = signedInStore();
    const db = store.database;
    try {
      db.exec("DROP TABLE device_grant_sessions; DROP TABLE device_grants; DROP TABLE device_installations; DELETE FROM schema_migrations WHERE version IN (53,54);");
      const previous = () => ["phone_auth_sessions", "phone_auth_refresh_tokens", "phone_auth_identities",
        "unified_client_keys", "access_credentials"].map(table => db.prepare("SELECT * FROM " + table).all());
      const before = previous();
      migrateGatewaySchema(db);
      migrateGatewaySchema(db);
      expect(previous()).toEqual(before);
      expect(store.getPhoneAuthSession(session.id)).toEqual(session);
      expect(db.prepare("SELECT * FROM device_installations").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM device_grants").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM device_grant_sessions").all()).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }
  });

  function signedInStore() {
    const { store, unified } = seededStore();
    store.preparePhoneAuthIdentity({
      phoneHash: "hmac-sha256:phone-one",
      phoneCiphertext: "v1.phone",
      subjectId: "subj_internal",
      unifiedKeyId: unified.record.id,
      unifiedKeyTokenCiphertext: "v1.unified",
      unifiedKeyMetadata: { medevidence_base_url: "https://medevidence.test" },
      backingAllowedPublicModels: ["goldencode"],
      requestId: "req_prepare",
      now
    });
    const session = phoneSession();
    store.createPhoneAuthSession({
      session,
      refreshToken: {
        id: "phrt_first",
        sessionId: session.id,
        prefix: "first",
        hash: "sha256:first",
        generation: 0,
        state: "active",
        expiresAt: new Date("2026-09-19T00:00:00.000Z"),
        rotatedAt: null,
        createdAt: now
      },
      requestId: "req_login"
    });
    return { store, session };
  }

  it("estimates distinct unbound installations on a read-only G1 database, including the exact 30-day boundary", () => {
    const { store, session } = signedInStore();
    const db = store.database;
    try {
      db.exec("DROP TRIGGER revoke_device_grant_sessions; DROP TABLE device_grant_sessions; DELETE FROM schema_migrations WHERE version=54");
      const t = new Date("2026-09-19T00:00:00Z");
      for (const [device, state, expires] of [
        ["B", "revoked", session.absoluteExpiresAt], ["B", "revoked", session.absoluteExpiresAt],
        ["C", "active", t], ["D", "active", session.absoluteExpiresAt]
      ] as const) {
        db.prepare(`INSERT INTO phone_auth_sessions
          SELECT hex(randomblob(8)), subject_id, phone_hash, ?, client, auth_method, ?, ?, revoked_at, ?, updated_at
          FROM phone_auth_sessions WHERE id=?`).run(device, state, expires.toISOString(), t.toISOString(), session.id);
      }
      db.exec("PRAGMA query_only=ON");
      const report = deviceObservationReport(db, t, session.subjectId);
      expect(report.account).toEqual({ tier: "unclassified", limits: null, registration: null,
        sessionEstimate: { active: 2, recent: 3, rolling: 4, overActive: null, overRolling: null } });
      expect(report.registrations).toMatchObject({ accounts: 0, missing: 1, active: {} });
      expect(report.sessions).toMatchObject({ accounts: 1, active: { 2: 1 }, rolling: { 4: 1 }, unclassified: 1 });
      expect(JSON.stringify(report)).not.toContain(session.subjectId);
      expect(JSON.stringify(report)).not.toContain(session.deviceId);
    } finally { store.close(); }
  });

  it("simulates due membership and expiry without writing entitlements or classifying gifts, trials and team seats as personal", () => {
    const { store, session } = signedInStore();
    const db = store.database;
    try {
      const add = (plan: string, state = "active", end: string | null = null, team: string | null = null) => {
        db.prepare(`INSERT INTO plans (id, display_name, policy_json, scope_allowlist_json, state, created_at)
          VALUES (?, ?, '{}', '[]', 'active', ?)`).run(plan, plan, now.toISOString());
        db.prepare(`INSERT INTO entitlements (id, subject_id, plan_id, policy_snapshot_json, scope_allowlist_json,
            period_kind, period_start, period_end, state, team_seat_id, created_at)
          VALUES (?, ?, ?, '{}', '[]', ?, ?, ?, ?, ?, ?)`).run(plan, session.subjectId, plan,
          end ? "monthly" : "unlimited", now.toISOString(), end, state, team, now.toISOString());
      };
      const view = (date = now) => deviceObservationReport(db, date, session.subjectId).account;
      const expiry = new Date(now.getTime() + 86400000);
      add("plan_gift_once_10m_v1");
      expect(view()?.tier).toBe("unclassified");
      add("plan_free_once_1m_v1");
      add("plan_paid_monthly_v1", "scheduled", expiry.toISOString());
      expect(view()).toMatchObject({ tier: "paid", limits: { maxActive: 2, maxRolling: 3 } });
      expect(view(expiry)?.tier).toBe("free");
      expect(db.prepare("SELECT state FROM entitlements WHERE id='plan_paid_monthly_v1'").get()?.state).toBe("scheduled");
      add("plan_shop_trial_daily_v1");
      expect(view()?.tier).toBe("unclassified");
      db.exec("UPDATE entitlements SET state='cancelled' WHERE plan_id='plan_shop_trial_daily_v1'");
      add("plan_paid_yearly_v1", "active", expiry.toISOString(), "seat");
      expect(view()?.tier).toBe("unclassified");
      db.exec("UPDATE entitlements SET state='cancelled' WHERE plan_id='plan_paid_yearly_v1'");
      add("plan_internal_high_quota_image_v1");
      expect(view()).toMatchObject({ tier: "internal", limits: { maxActive: 3, maxRolling: 5 } });
    } finally { store.close(); }
  });

  it("revokes linked sessions and refresh tokens even if a grant is retired directly in the device store", () => {
    const { store, session } = signedInStore();
    const db = store.database;
    try {
      const grantTtlMs = 3600000;
      const devices = new SqliteDeviceAuthorizations(db, () => ({ limits: null, grantTtlMs }), () => +now);
      const proof = { subjectId: session.subjectId, deviceId: session.deviceId, proofBinding: "local" };
      for (const operationId of ["first", "second"]) {
        store.createPhoneAuthSession({
          session: { ...session, id: operationId },
          observation: { intent: "login", proofBinding: proof.proofBinding, operationId, grantTtlMs, now: () => now },
          refreshToken: { id: operationId, sessionId: operationId, prefix: operationId, hash: operationId,
            generation: 0, state: "active", expiresAt: session.absoluteExpiresAt, rotatedAt: null, createdAt: now },
          requestId: operationId
        });
        const grant = devices.result({ ...proof, operationId });
        if (grant?.status !== "granted") throw new Error("Missing grant");
        if (operationId === "first") devices.register({ ...proof, operationId: "rotate" });
        else expect(devices.logout({ ...proof, grantId: grant.grantId })).toBe(true);
        expect(store.getPhoneAuthSession(operationId)).toMatchObject({ state: "revoked", revokedAt: now });
        expect(db.prepare("SELECT state FROM phone_auth_refresh_tokens WHERE session_id=?").get(operationId)?.state)
          .toBe("revoked");
      }
      expect(store.getPhoneAuthSession(session.id)?.state).toBe("active");
    } finally { store.close(); }
  });

  it("rotates refresh tokens atomically and revokes the family on replay", () => {
    const { store, session } = signedInStore();
    expect(
      store.rotatePhoneAuthRefreshToken({
        refreshTokenHash: "sha256:first",
        deviceId: session.deviceId,
        replacement: {
          id: "phrt_second",
          prefix: "second",
          hash: "sha256:second",
          state: "active",
          expiresAt: new Date("2027-12-31T00:00:00.000Z"),
          rotatedAt: null,
          createdAt: new Date("2026-08-21T00:00:00.000Z")
        },
        requestId: "req_refresh",
        now: new Date("2026-08-21T00:00:00.000Z")
      })
    ).toMatchObject({ status: "ok", session: { id: session.id } });
    expect(
      store.database
        .prepare(
          "SELECT generation, state, expires_at FROM phone_auth_refresh_tokens WHERE id = 'phrt_second'"
        )
        .get()
    ).toMatchObject({
      generation: 1,
      state: "active",
      expires_at: session.absoluteExpiresAt.toISOString()
    });

    expect(
      store.rotatePhoneAuthRefreshToken({
        refreshTokenHash: "sha256:first",
        deviceId: session.deviceId,
        replacement: {
          id: "phrt_unused",
          prefix: "unused",
          hash: "sha256:unused",
          state: "active",
          expiresAt: new Date("2026-09-20T00:00:00.000Z"),
          rotatedAt: null,
          createdAt: new Date("2026-08-22T00:00:00.000Z")
        },
        requestId: "req_replay",
        now: new Date("2026-08-22T00:00:00.000Z")
      })
    ).toEqual({ status: "replay" });
    expect(store.getPhoneAuthSession(session.id)?.state).toBe("revoked");
    expect(
      store.database
        .prepare("SELECT state FROM phone_auth_refresh_tokens WHERE id = 'phrt_second'")
        .get()
    ).toMatchObject({ state: "revoked" });
    store.close();
  });

  it("revokes active sessions when an identity is disabled", () => {
    const { store, session } = signedInStore();

    store.setPhoneAuthIdentityState("hmac-sha256:phone-one", "disabled", {
      requestId: "req_disable",
      action: "identity_state",
      phoneHash: "hmac-sha256:phone-one",
      subjectId: "subj_internal",
      sessionId: null,
      authMethod: null,
      outcome: "ok",
      reasonCode: "disabled",
      now: new Date("2026-08-21T00:00:00.000Z")
    });

    expect(store.getPhoneAuthSession(session.id)).toMatchObject({
      state: "revoked",
      revokedAt: new Date("2026-08-21T00:00:00.000Z")
    });
    store.close();
  });
});

function seededStore() {
  const store = createSqliteStore({ path: ":memory:" });
  store.upsertSubject({
    id: "subj_internal",
    label: "Internal user",
    state: "active",
    createdAt: now
  });
  const credential = issueAccessCredential({
    subjectId: "subj_internal",
    label: "Desktop backing key",
    scope: "code",
    expiresAt: new Date("2027-08-20T00:00:00.000Z"),
    now
  });
  store.insertAccessCredential(credential.record);
  const unified = issueUnifiedClientKey({
    subjectId: "subj_internal",
    label: "medevidence-internal",
    expiresAt: new Date("2027-08-20T00:00:00.000Z"),
    codexCredentialId: credential.record.id,
    codexCredentialPrefix: credential.record.prefix,
    codexKeyCiphertext: "v1.codex",
    medevidenceKeyCiphertext: "v1.medevidence",
    medevidenceKeyPrefix: "medevidence-prefix",
    now
  });
  store.insertUnifiedClientKey(unified.record);
  return { store, credential, unified };
}

function phoneSession(): PhoneAuthSession {
  return {
    id: "phas_session",
    subjectId: "subj_internal",
    phoneHash: "hmac-sha256:phone-one",
    deviceId: "desktop-device-example-01",
    client: "medevidence-desktop",
    authMethod: "transition_phone_only",
    state: "active",
    absoluteExpiresAt: new Date("2027-02-16T00:00:00.000Z"),
    revokedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
