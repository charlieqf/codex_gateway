import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  billingPayloadHash,
  issueAccessCredential,
  issueUnifiedClientKey,
  type ClientDiagnosticEventRecord,
  type ClientMessageEventRecord,
  type Subject,
  type UpstreamAccount
} from "@codex-gateway/core";
import {
  buildQuotaDashboardData,
  createSqliteClientEventsStore,
  createSqliteTokenBudgetLimiter,
  createSqliteStore,
  type SqliteGatewayStore
} from "./index.js";
import { migrateGatewaySchema } from "./migrations.js";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteGatewayStore", () => {
  it("adds the completion-time index idempotently and uses it for window queries", () => {
    const store = createSqliteStore({ path: ":memory:" });
    try {
      store.database.exec("DROP INDEX idx_request_events_completed_ms; DELETE FROM schema_migrations WHERE version=40;");
      migrateGatewaySchema(store.database);
      migrateGatewaySchema(store.database);
      expect(store.database.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=40").get()).toEqual({ n: 1 });
      const plan = store.database.prepare(`EXPLAIN QUERY PLAN SELECT request_id FROM request_events
        WHERE CAST(ROUND((julianday(started_at) - 2440587.5) * 86400000) AS INTEGER) + MAX(COALESCE(duration_ms, 0), 0)
        BETWEEN ? AND ?`).all(0, Date.now());
      expect(JSON.stringify(plan)).toContain("USING INDEX idx_request_events_completed_ms");
      expect(store.database.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally { store.close(); }
  });

  it("migrates idempotently and persists sessions", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-store-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "gateway.db");

    const first = createSeededStore(dbPath);
    const session = first.create({
      subjectId: "subj_1",
      upstreamAccountId: "sub_openai_codex"
    });
    expect(session.providerSessionRef).toBeNull();
    expect(session.publicModelId).toBeNull();

    const updated = first.setProviderSessionRef(session.id, "thread_1");
    expect(updated?.providerSessionRef).toBe("thread_1");
    first.close();

    const second = createSeededStore(dbPath);
    expect(second.get(session.id)?.providerSessionRef).toBe("thread_1");
    expect(second.list("subj_1").map((item) => item.id)).toEqual([session.id]);
    second.close();
  });

  it("migrates legacy upstream account tables and columns without stdout", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-store-legacy-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "gateway.db");
    createLegacyUpstreamAccountDb(dbPath);

    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    let store: SqliteGatewayStore | undefined;
    try {
      store = createSqliteStore({ path: dbPath });
      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(store.get("sess_legacy")).toMatchObject({
        id: "sess_legacy",
        upstreamAccountId: "sub_legacy"
      });
      expect(store.listRequestEvents()).toMatchObject([
        {
          requestId: "req_legacy",
          upstreamAccountId: "sub_legacy"
        }
      ]);
    } finally {
      store?.close();
      stdoutWrite.mockRestore();
    }

    const reopened = createSqliteStore({ path: dbPath });
    reopened.close();

    const db = new DatabaseSync(dbPath);
    try {
      expect(tableExists(db, "upstream_accounts")).toBe(true);
      expect(tableExists(db, "subscriptions")).toBe(false);
      expect(columnNames(db, "sessions")).toContain("upstream_account_id");
      expect(columnNames(db, "sessions")).not.toContain("subscription_id");
      expect(columnNames(db, "request_events")).toContain("upstream_account_id");
      expect(columnNames(db, "request_events")).not.toContain("subscription_id");
      expect(columnNames(db, "upstream_accounts")).toContain("image_api_key_env");
      expect(tableExists(db, "phone_auth_identities")).toBe(true);
      expect(tableExists(db, "phone_auth_sessions")).toBe(true);
      expect(tableExists(db, "phone_auth_refresh_tokens")).toBe(true);
      expect(tableExists(db, "phone_auth_audit_events")).toBe(true);
      expect(columnNames(db, "external_subject_registrations")).toEqual(
        expect.arrayContaining([
          "upstream_user_id",
          "upstream_key_id",
          "last_error_code",
          "last_error_at"
        ])
      );
      expect(
        db.prepare(
          "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 25"
        ).get()
      ).toMatchObject({ count: 1 });
    } finally {
      db.close();
    }
  });

  it("does not overwrite upstream account runtime state during bootstrap upsert", () => {
    const store = createSqliteStore({ path: ":memory:" });
    const disabled: UpstreamAccount = {
      ...upstreamAccount(),
      state: "disabled",
      lastUsedAt: new Date("2026-01-02T00:00:00Z"),
      cooldownUntil: new Date("2026-01-03T00:00:00Z")
    };
    store.upsertUpstreamAccount(disabled);
    store.upsertUpstreamAccount({
      ...upstreamAccount(),
      label: "Updated Label",
      credentialRef: "CODEX_HOME:updated",
      imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A",
      state: "active",
      lastUsedAt: null,
      cooldownUntil: null
    });

    expect(store.getUpstreamAccount("sub_openai_codex")).toMatchObject({
      label: "Updated Label",
      credentialRef: "CODEX_HOME:updated",
      imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A",
      state: "disabled",
      lastUsedAt: new Date("2026-01-02T00:00:00Z"),
      cooldownUntil: new Date("2026-01-03T00:00:00Z")
    });

    store.close();
  });

  it("updates upstream account runtime state separately from bootstrap metadata", () => {
    const store = createSqliteStore({ path: ":memory:" });
    store.upsertUpstreamAccount(upstreamAccount());

    const updated = store.updateUpstreamAccountRuntimeState("sub_openai_codex", {
      state: "reauth_required",
      lastUsedAt: new Date("2026-01-02T00:00:00Z"),
      cooldownUntil: new Date("2026-01-03T00:00:00Z")
    });

    expect(updated).toMatchObject({
      id: "sub_openai_codex",
      state: "reauth_required",
      lastUsedAt: new Date("2026-01-02T00:00:00Z"),
      cooldownUntil: new Date("2026-01-03T00:00:00Z")
    });
    expect(store.getUpstreamAccount("sub_openai_codex")).toMatchObject({
      label: "Codex",
      credentialRef: "CODEX_HOME",
      state: "reauth_required"
    });

    store.close();
  });

  it("upgrades a version 31 database without losing interrupted registrations", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gateway-issuance-upgrade-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "gateway.db");
    let store = createSqliteStore({path: dbPath});
    const identity = {provider: "manual_trial", externalUserId: "migration-user"};
    store.resolveExternalSubject({...identity, phone: "13800138000", requestId: "migration-test"});
    store.claimExternalSubjectCreate({...identity, idempotencyKey: "original-create", payloadHash: "original-hash"});
    store.recordExternalSubjectUpstream({...identity, idempotencyKey: "original-create", payloadHash: "original-hash",
      upstreamUserId: "upstream-user-test", upstreamKeyId: "upstream-key-test"});
    store.database.exec(`DROP TABLE real_user_issuance_tasks;
      DROP TABLE billing_provisioning_attempts;
      DROP INDEX idx_external_subject_registration_pending_phone;
      ALTER TABLE external_subject_registrations DROP COLUMN released_at;
      ALTER TABLE external_subject_registrations DROP COLUMN release_actor;
      ALTER TABLE external_subject_registrations DROP COLUMN release_reason;
      ALTER TABLE external_subject_registrations DROP COLUMN release_eligible;
      CREATE UNIQUE INDEX idx_external_subject_registration_pending_phone
        ON external_subject_registrations(phone_number) WHERE state != 'linked';
      ALTER TABLE external_subject_registrations DROP COLUMN compensation_state;
      DELETE FROM schema_migrations WHERE version IN (32, 33);`);
    store.close();
    store = createSqliteStore({path: dbPath});
    try {
      expect(store.getExternalSubjectRegistration(identity)).toMatchObject({state: "creating", phone: "+8613800138000",
        idempotencyKey: "original-create", upstreamUserId: "upstream-user-test", upstreamKeyId: "upstream-key-test", compensationState: "none"});
      expect(store.listIssuanceTasks(null, 20)).toEqual([]);
      expect(store.database.prepare("SELECT version FROM schema_migrations WHERE version = 32").get()).toBeTruthy();
      expect(store.database.prepare("SELECT version FROM schema_migrations WHERE version = 33").get()).toBeTruthy();
    } finally {store.close();}
  });

  it("creates plan entitlement schema during migration", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-store-plan-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "gateway.db");

    const store = createSeededStore(dbPath);
    store.close();

    const db = new DatabaseSync(dbPath);
    try {
      expect(tableExists(db, "plans")).toBe(true);
      expect(tableExists(db, "entitlements")).toBe(true);
      expect(tableExists(db, "entitlement_token_windows")).toBe(true);
      expect(tableExists(db, "billing_events")).toBe(true);
      expect(columnNames(db, "token_reservations")).toContain("entitlement_id");
      expect(columnNames(db, "request_events")).toContain("reasoning_effort");
      expect(columnNames(db, "request_events")).toEqual(
        expect.arrayContaining([
          "requested_reasoning_effort",
          "effective_reasoning_effort",
          "reasoning_effort_source",
          "reasoning_effort_normalized",
          "reasoning_effort_normalization_reason"
        ])
      );
      expect(columnNames(db, "request_events")).toContain("reasoning_tokens");
      expect(columnNames(db, "request_events")).toContain("gateway_estimated_prompt_tokens");
      expect(columnNames(db, "request_events")).toContain("tool_loop_guard_json");
      expect(columnNames(db, "request_events")).toEqual(
        expect.arrayContaining([
          "upstream_failure_origin",
          "upstream_failure_kind",
          "upstream_failure_stage",
          "upstream_transport_code",
          "upstream_failure_retry_count",
          "upstream_recovery_attempt_count",
          "upstream_unclassified_additional_attempt_count"
        ])
      );
      expect(columnNames(db, "token_reservations")).toContain("public_model_id");
      expect(columnNames(db, "token_reservations")).toContain("final_reasoning_tokens");
      expect(columnNames(db, "access_credentials")).toContain(
        "allowed_public_models_json"
      );
      expect(columnNames(db, "sessions")).toContain("public_model_id");
      expect(columnNames(db, "access_credentials")).toContain("credential_class");
      expect(columnNames(db, "unified_client_keys")).toEqual(
        expect.arrayContaining(["token_ciphertext", "credential_class", "is_current"])
      );
      expect(tableExists(db, "phone_auth_identities")).toBe(true);
      expect(tableExists(db, "phone_auth_sessions")).toBe(true);
      expect(tableExists(db, "phone_auth_refresh_tokens")).toBe(true);
      expect(tableExists(db, "phone_auth_audit_events")).toBe(true);
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 25").get()
      ).toBeTruthy();
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 26").get()
      ).toBeTruthy();
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 27").get()
      ).toBeTruthy();
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 31").get()
      ).toBeTruthy();
      expect(indexNames(db, "request_events")).toContain(
        "idx_request_events_failure_started"
      );
    } finally {
      db.close();
    }
  });

  it("does not mark migration 25 on an event-only schema and rejects a half schema", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE request_events (request_id TEXT PRIMARY KEY);
      `);
      const insertMigration = db.prepare(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)"
      );
      for (let version = 1; version <= 24; version += 1) {
        insertMigration.run(version, "2026-01-01T00:00:00.000Z");
      }

      migrateGatewaySchema(db);
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 25").get()
      ).toBeUndefined();
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 26").get()
      ).toBeTruthy();
      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = 27").get()
      ).toBeTruthy();
      expect(columnNames(db, "request_events")).toContain("upstream_failure_kind");

      expect(tableExists(db, "device_installations")).toBe(false);
      expect(tableExists(db, "device_grants")).toBe(false);
      expect(tableExists(db, "device_grant_sessions")).toBe(false);
      db.exec("CREATE TABLE access_credentials (id TEXT PRIMARY KEY)");
      expect(() => migrateGatewaySchema(db)).toThrow(
        "Migration 25 requires sessions, access_credentials and unified_client_keys."
      );
    } finally {
      db.close();
    }
  });

  it("keeps plan policy snapshots immutable", () => {
    const store = createSeededStore(":memory:");
    store.createPlan({
      id: "plan_immutable_v1",
      displayName: "Immutable",
      policy: {
        tokensPerMinute: null,
        tokensPerDay: 10_000,
        tokensPerMonth: null,
    tokensTotal: null,
        maxPromptTokensPerRequest: null,
        maxTotalTokensPerRequest: null,
        reserveTokensPerRequest: 0,
        missingUsageCharge: "none"
      },
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });

    expect(() =>
      store.database
        .prepare("UPDATE plans SET policy_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            tokensPerMinute: null,
            tokensPerDay: 1,
            tokensPerMonth: null,
    tokensTotal: null,
            maxPromptTokensPerRequest: null,
            maxTotalTokensPerRequest: null,
            reserveTokensPerRequest: 0,
            missingUsageCharge: "none"
          }),
          "plan_immutable_v1"
        )
    ).toThrow("plans.policy_json is immutable");
    expect(store.getPlan("plan_immutable_v1")?.policy.tokensPerDay).toBe(10_000);

    store.close();
  });

  it("round-trips future stored capabilities while plan writers stay strict", () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: null,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    store.createPlan({
      id: "plan_future_capability_v1",
      displayName: "Future capability",
      policy,
      featurePolicy: {
        capabilities: ["chat", "tools"],
        imageGeneration: null,
        medcodeModels: null
      },
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.database.exec("DROP TRIGGER trg_plans_feature_policy_immutable");
    store.database
      .prepare("UPDATE plans SET feature_policy_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          capabilities: ["chat", "doctor_research", "future_capability"]
        }),
        "plan_future_capability_v1"
      );

    expect(
      store.getPlan("plan_future_capability_v1")?.featurePolicy.capabilities
    ).toEqual(["chat", "doctor_research", "future_capability"]);
    expect(
      store.listPlans().find((plan) => plan.id === "plan_future_capability_v1")
        ?.featurePolicy.capabilities
    ).toEqual(["chat", "doctor_research", "future_capability"]);
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_future_capability_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    expect(entitlement.featurePolicySnapshot.capabilities).toEqual([
      "chat",
      "doctor_research",
      "future_capability"
    ]);
    expect(
      store.entitlementAccessForSubject(
        "subj_1",
        new Date("2026-01-02T00:00:00Z")
      )
    ).toMatchObject({
      status: "active",
      entitlement: {
        featurePolicySnapshot: {
          capabilities: ["chat", "doctor_research", "future_capability"]
        }
      }
    });
    expect(() =>
      store.createPlan({
        id: "plan_typo_capability_v1",
        displayName: "Typo capability",
        policy,
        featurePolicy: {
          capabilities: ["chat", "doctor_reseach"],
          imageGeneration: null,
          medcodeModels: null
        },
        scopeAllowlist: ["code"]
      })
    ).toThrow("Unsupported feature capability: doctor_reseach");
    store.close();
  });

  it("migrates explicit per-minute token limits below the system minimum", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-store-token-floor-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "gateway.db");
    const store = createSeededStore(dbPath);
    const plan = store.createPlan({
      id: "plan_token_floor_v1",
      displayName: "Token floor",
      policy: {
        tokensPerMinute: 300_000,
        tokensPerDay: 5_000_000,
        tokensPerMonth: 100_000_000,
    tokensTotal: null,
        maxPromptTokensPerRequest: 200_000,
        maxTotalTokensPerRequest: 300_000,
        reserveTokensPerRequest: 0,
        missingUsageCharge: "none"
      },
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: plan.id,
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const credential = issueAccessCredential({
      subjectId: "subj_1",
      label: "token floor",
      scope: "code",
      expiresAt: new Date("2027-01-01T00:00:00Z"),
      rate: {
        token: plan.policy
      },
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(credential.record);

    store.database.exec("DROP TRIGGER trg_plans_policy_immutable");
    store.database
      .prepare(
        "UPDATE plans SET policy_json = json_set(policy_json, '$.tokensPerMinute', 100000) WHERE id = ?"
      )
      .run(plan.id);
    store.database
      .prepare(
        "UPDATE entitlements SET policy_snapshot_json = json_set(policy_snapshot_json, '$.tokensPerMinute', 100000) WHERE id = ?"
      )
      .run(entitlement.id);
    store.database
      .prepare(
        "UPDATE access_credentials SET rate_json = json_set(rate_json, '$.token.tokensPerMinute', 100000) WHERE id = ?"
      )
      .run(credential.record.id);
    store.database.prepare("DELETE FROM schema_migrations WHERE version IN (21, 41)").run();
    store.close();

    const migrated = createSqliteStore({ path: dbPath });
    expect(migrated.getPlan(plan.id)?.policy.tokensPerMinute).toBe(600_000);
    expect(migrated.getEntitlement(entitlement.id)?.policySnapshot.tokensPerMinute).toBe(600_000);
    expect(
      migrated.getAccessCredentialByPrefix(credential.record.prefix)?.rate.token?.tokensPerMinute
    ).toBe(600_000);
    expect(
      migrated.database
        .prepare("SELECT version FROM schema_migrations WHERE version = 21")
        .get()
    ).toBeTruthy();
    expect(() =>
      migrated.database
        .prepare("UPDATE plans SET policy_json = policy_json WHERE id = ?")
        .run(plan.id)
    ).toThrow("plans.policy_json is immutable");
    migrated.close();
  });

  it("applies billing purchase events with explicit periods and idempotent replay", () => {
    const store = createSeededStore(":memory:");
    store.createPlan({
      id: "plan_billing_monthly_v1",
      displayName: "Billing Monthly",
      policy: unrestrictedPolicy(),
      scopeAllowlist: ["code"],
      now: new Date("2026-05-01T00:00:00Z")
    });
    const payload = {
      event_type: "purchase",
      apply_mode: "apply",
      provider: "stripe",
      external_order_id: "pay_123",
      subject_id: "subj_1",
      plan_id: "plan_billing_monthly_v1",
      period_kind: "monthly",
      period_start: "2026-05-11T00:00:00.000Z",
      period_end: "2026-06-11T00:00:00.000Z"
    } as const;

    const result = store.applyBillingEntitlementEvent({
      idempotencyKey: "stripe:pay_123:purchase",
      eventType: "purchase",
      applyMode: "apply",
      provider: "stripe",
      externalOrderId: "pay_123",
      subjectId: "subj_1",
      planId: "plan_billing_monthly_v1",
      periodKind: "monthly",
      periodStart: new Date(payload.period_start),
      periodEnd: new Date(payload.period_end),
      payloadHash: billingPayloadHash(payload),
      now: new Date("2026-05-11T00:00:00Z")
    });

    expect(result.applied).toBe(true);
    expect(result.idempotentReplay).toBe(false);
    expect(result.billingEvent).toMatchObject({
      idempotencyKey: "stripe:pay_123:purchase",
      status: "applied",
      subjectId: "subj_1",
      planId: "plan_billing_monthly_v1"
    });
    expect(result.entitlement).toMatchObject({
      subjectId: "subj_1",
      planId: "plan_billing_monthly_v1",
      periodKind: "monthly",
      periodStart: new Date("2026-05-11T00:00:00.000Z"),
      periodEnd: new Date("2026-06-11T00:00:00.000Z"),
      state: "active"
    });

    const replay = store.applyBillingEntitlementEvent({
      ...resultToInput(payload),
      payloadHash: billingPayloadHash(payload)
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.entitlement?.id).toBe(result.entitlement?.id);

    expect(() =>
      store.applyBillingEntitlementEvent({
        ...resultToInput({ ...payload, external_order_id: "pay_changed" }),
        payloadHash: billingPayloadHash({ ...payload, external_order_id: "pay_changed" })
      })
    ).toThrow("Idempotency key was already used with a different payload.");

    expect(store.listAdminAuditEvents({ userId: "subj_1" })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "entitlement-grant",
          params: expect.objectContaining({
            source: "billing",
            billing_event_id: result.billingEvent.id,
            event_type: "purchase"
          })
        })
      ])
    );
    store.close();
  });

  it("records billing log-only notice events without changing entitlements", () => {
    const store = createSeededStore(":memory:");
    const payload = {
      event_type: "notice",
      apply_mode: "log_only",
      provider: "stripe",
      external_order_id: "refund_123",
      subject_id: "subj_1"
    } as const;

    const result = store.applyBillingEntitlementEvent({
      idempotencyKey: "stripe:refund_123:notice",
      eventType: "notice",
      applyMode: "log_only",
      provider: "stripe",
      externalOrderId: "refund_123",
      subjectId: "subj_1",
      payloadHash: billingPayloadHash(payload),
      now: new Date("2026-05-11T00:00:00Z")
    });

    expect(result.applied).toBe(false);
    expect(result.billingEvent.status).toBe("ignored");
    expect(store.listEntitlements({ subjectId: "subj_1" })).toEqual([]);
    store.close();
  });

  it("returns null when updating an unknown session", () => {
    const store = createSeededStore(":memory:");
    expect(store.setProviderSessionRef("missing", "thread_1")).toBeNull();
    store.close();
  });

  it("lists users and updates user state", () => {
    const store = createSeededStore(":memory:");
    store.upsertSubject({
      id: "alice",
      label: "Alice",
      name: "Alice Zhang",
      phoneNumber: "+15551234567",
      state: "active",
      createdAt: new Date("2026-01-02T00:00:00Z")
    });

    expect(store.listSubjects({ state: "active" }).map((subject) => subject.id)).toEqual([
      "alice",
      "subj_1"
    ]);

    const disabled = store.setSubjectState("alice", "disabled");
    expect(disabled).toMatchObject({
      id: "alice",
      label: "Alice",
      name: "Alice Zhang",
      phoneNumber: "+15551234567",
      state: "disabled"
    });
    const updated = store.updateSubject("alice", {
      label: "Alice managed",
      name: "Alice Chen",
      phoneNumber: null
    });
    expect(updated).toMatchObject({
      id: "alice",
      label: "Alice managed",
      name: "Alice Chen",
      phoneNumber: null,
      state: "disabled"
    });
    expect(store.listSubjects({ state: "active" }).map((subject) => subject.id)).toEqual([
      "subj_1"
    ]);
    expect(store.setSubjectState("missing", "disabled")).toBeNull();
    expect(store.updateSubject("missing", { name: "Nope" })).toBeNull();

    store.close();
  });

  it("does not overwrite subject state during bootstrap upserts", () => {
    const store = createSeededStore(":memory:");

    store.setSubjectState("subj_1", "disabled");
    store.upsertSubject({
      id: "subj_1",
      label: "Renamed Subject",
      name: "Test User",
      phoneNumber: "+15550000000",
      state: "active",
      createdAt: new Date("2026-01-02T00:00:00Z")
    });

    expect(store.getSubject("subj_1")).toMatchObject({
      id: "subj_1",
      label: "Renamed Subject",
      name: "Test User",
      phoneNumber: "+15550000000",
      state: "disabled"
    });

    store.close();
  });

  it("persists and revokes access credentials", () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Gateway token",
      scope: "code",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });

    store.insertAccessCredential({
      ...issued.record,
      tokenCiphertext: "v1.encrypted"
    });
    const unified = issueUnifiedClientKey({
      subjectId: "subj_1",
      label: "Unified token",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      codexCredentialId: issued.record.id,
      codexCredentialPrefix: issued.record.prefix,
      codexKeyCiphertext: "v1.codex",
      medevidenceKeyCiphertext: "v1.medevidence",
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.insertUnifiedClientKey(unified.record);
    expect(store.getAccessCredentialByPrefix(issued.record.prefix)).toMatchObject({
      id: issued.record.id,
      prefix: issued.record.prefix,
      hash: issued.record.hash,
      tokenCiphertext: "v1.encrypted",
      subjectId: "subj_1",
      scope: "code"
    });
    expect(store.listAccessCredentials({ includeRevoked: false })).toHaveLength(1);

    const updated = store.updateAccessCredentialByPrefix(issued.record.prefix, {
      label: "Updated token",
      scope: "medical",
      expiresAt: new Date("2026-03-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 5,
        requestsPerDay: 20,
        concurrentRequests: 2
      },
      credentialClass: "service"
    });
    expect(updated).toMatchObject({
      id: issued.record.id,
      label: "Updated token",
      scope: "medical",
      rate: {
        requestsPerMinute: 5,
        requestsPerDay: 500,
        concurrentRequests: 2
      },
      credentialClass: "service"
    });
    expect(updated?.expiresAt.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(
      store.getUnifiedClientKeyByPrefix(unified.record.prefix)?.credentialClass
    ).toBe("service");
    expect(store.updateAccessCredentialByPrefix("missing", { label: "Nope" })).toBeNull();

    const revoked = store.revokeAccessCredentialByPrefix(
      issued.record.prefix,
      new Date("2026-01-02T00:00:00Z")
    );
    expect(revoked?.revokedAt?.toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(store.listAccessCredentials({ includeRevoked: false })).toHaveLength(0);

    const expiring = store.setAccessCredentialExpiresAtByPrefix(
      issued.record.prefix,
      new Date("2026-01-03T00:00:00Z")
    );
    expect(expiring?.expiresAt.toISOString()).toBe("2026-01-03T00:00:00.000Z");
    store.close();
  });

  it("persists validated credential public model allowlists and rejects invalid JSON", () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Research model token",
      scope: "code",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      allowedPublicModels: ["max"],
      knownPublicModelIds: ["max", "standard"],
      now: new Date("2026-01-01T00:00:00Z")
    });

    store.insertAccessCredential(issued.record);
    expect(
      store.getAccessCredentialByPrefix(issued.record.prefix)?.allowedPublicModels
    ).toEqual(["max"]);

    const update = store.database.prepare(
      "UPDATE access_credentials SET allowed_public_models_json = ? WHERE id = ?"
    );
    expect(() => update.run("[]", issued.record.id)).toThrow(
      "access_credentials.allowed_public_models_json is invalid"
    );
    expect(() => update.run('["max","max"]', issued.record.id)).toThrow(
      "access_credentials.allowed_public_models_json is invalid"
    );
    expect(() => update.run('{"model":"max"}', issued.record.id)).toThrow(
      "access_credentials.allowed_public_models_json is invalid"
    );
    expect(() => update.run('[" Max "]', issued.record.id)).toThrow(
      "access_credentials.allowed_public_models_json is invalid"
    );

    update.run(null, issued.record.id);
    expect(
      store.getAccessCredentialByPrefix(issued.record.prefix)?.allowedPublicModels
    ).toBeNull();
    store.database.exec(
      "DROP TRIGGER trg_access_credentials_allowed_public_models_update"
    );
    update.run("[]", issued.record.id);
    expect(
      store.getAccessCredentialByPrefix(issued.record.prefix)
        ?.allowedPublicModels
    ).toEqual([]);
    expect(store.listAccessCredentials()).toEqual([
      expect.objectContaining({
        id: issued.record.id,
        allowedPublicModels: []
      })
    ]);
    store.close();
  });

  it("persists and revokes unified client broker keys", () => {
    const store = createSeededStore(":memory:");
    const issuedCredential = issueAccessCredential({
      subjectId: "subj_1",
      label: "Gateway token",
      scope: "code",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issuedCredential.record);
    const issued = issueUnifiedClientKey({
      subjectId: "subj_1",
      label: "Desktop unified key",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      codexCredentialId: issuedCredential.record.id,
      codexCredentialPrefix: issuedCredential.record.prefix,
      codexKeyCiphertext: "v1.codex",
      medevidenceKeyCiphertext: "v1.medevidence",
      medevidenceKeyPrefix: "mev2prefix",
      now: new Date("2026-01-01T00:00:00Z")
    });

    store.insertUnifiedClientKey(issued.record);
    expect(store.getUnifiedClientKeyByPrefix(issued.record.prefix)).toMatchObject({
      id: issued.record.id,
      subjectId: "subj_1",
      codexCredentialId: issuedCredential.record.id,
      codexCredentialPrefix: issuedCredential.record.prefix,
      medevidenceKeyPrefix: "mev2prefix"
    });
    expect(store.listUnifiedClientKeys({ includeRevoked: false })).toHaveLength(1);

    const revoked = store.revokeUnifiedClientKeyByPrefix(
      issued.record.prefix,
      new Date("2026-01-02T00:00:00Z")
    );
    expect(revoked?.revokedAt?.toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(store.listUnifiedClientKeys({ includeRevoked: false })).toHaveLength(0);
    store.close();
  });

  it("persists request events", () => {
    const store = createSeededStore(":memory:");
    const streamProgress = {
      responseBytes: 512, responseChunks: 4, firstResponseByteMs: 10,
      lastResponseByteMs: 110, sseDataEvents: 3, reasoningChars: 25,
      observedToolCallCount: 1, toolArgumentBytes: 4096
    };
    store.insertRequestEvent({
      requestId: "req_1",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      publicModelId: "medcode",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high",
      requestedReasoningEffort: "medium",
      effectiveReasoningEffort: "high",
      reasoningEffortSource: "legacy_normalization",
      reasoningEffortNormalized: true,
      reasoningEffortNormalizationReason: "legacy_alias",
      reasoningTokens: 3,
      clientTurnId: "msg_turn_1",
      turnCode: "T:7K3P2",
      clientSessionId: "ses_client_1",
      clientMessageId: "msg_turn_1",
      clientAppVersion: "1.9.0",
      toolChoice: "auto",
      upstreamFinishReason: "stop",
      upstreamRequestId: "up_req_1",
      upstreamHttpStatus: 200,
      upstreamContentChars: 0,
      upstreamToolCallCount: 0,
      upstreamToolNames: [],
      upstreamRawResponseHash: "a".repeat(64),
      upstreamRawResponseChars: 128,
      upstreamEmptyStop: true,
      upstreamAttemptCount: 2,
      upstreamAttempts: [
        {
          index: 1,
          kind: "native_initial",
          purpose: "primary",
          failure: null,
          toolChoice: "required",
          provider: "openrouter",
          upstreamRuntime: "openrouter",
          upstreamModel: "z-ai/glm-5-turbo",
          upstreamAccountId: "openrouter-main",
          finishReason: "tool_calls",
          upstreamRequestId: "up_req_1a",
          streamProgress,
          upstreamHttpStatus: 200,
          errorCode: null,
          contentChars: 0,
          toolCallCount: 1,
          toolNames: ["write_file"],
          rawResponseHash: "b".repeat(64),
          rawResponseChars: 64,
          emptyStop: false,
          durationMs: 120,
          promptTokens: 40,
          completionTokens: 6,
          totalTokens: 46,
          cachedPromptTokens: 0,
          reasoningTokens: null,
          maxToolArgumentBytes: 4096,
          totalToolArgumentBytes: 4096,
          maxToolArgumentCodeUnits: 4000,
          toolValidationFailureKind: "schema_mismatch",
          outputLimitHit: false,
          streamIncomplete: false,
          argumentBudgetCandidate: true,
          argumentBudgetExceeded: false,
          truncationConfidence: "none",
          gatewayRecoveryId: null,
          gatewayRecoveryOwner: null,
          gatewayRecoveryAction: "shadow",
          gatewayRecoveryResult: "tool_call_validation_failed",
          turnRecoveryCount: null
        },
        {
          index: 2,
          kind: "validation_failed_to_auto",
          purpose: "contract_recovery",
          failure: {
            origin: "provider",
            kind: "stream_protocol",
            stage: "streaming",
            transportCode: null,
            upstreamStatus: 200
          },
          toolChoice: "auto",
          provider: "openrouter",
          upstreamRuntime: "openrouter",
          upstreamModel: "z-ai/glm-5-turbo",
          upstreamAccountId: "openrouter-main",
          finishReason: "stop",
          upstreamRequestId: "up_req_1b",
          upstreamHttpStatus: 200,
          errorCode: null,
          contentChars: 0,
          toolCallCount: 0,
          toolNames: [],
          rawResponseHash: "c".repeat(64),
          rawResponseChars: 64,
          emptyStop: true
        }
      ],
      upstreamFailureOrigin: "provider",
      upstreamFailureKind: "stream_protocol",
      upstreamFailureStage: "streaming",
      upstreamTransportCode: null,
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 1,
      upstreamUnclassifiedAdditionalAttemptCount: 0,
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 25,
      firstByteMs: 10,
      status: "error",
      errorCode: "rate_limited",
      rateLimited: true,
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedPromptTokens: 4,
      estimatedTokens: null,
      gatewayEstimatedPromptTokens: 11,
      gatewayPromptEstimateMethod: "utf16_chars_div_3_v1",
      modelContextTokens: 200_000,
      modelMaxOutputTokens: 32_000,
      promptChars: 12_345,
      maximumOutputTokens: 8_000,
      gatewayAdmittedMs: 25,
      providerFirstEventMs: 100,
      providerDurationMs: 5_000,
      terminalSource: "provider_response",
      cancelRequested: false,
      cancelObserved: false,
      activeToolCount: 2,
      clientToolMode: "native",
      toolLoopGuard: {
        policyVersion: "tool_loop_shadow_v1",
        mode: "shadow",
        warningCalls: 8,
        hardCalls: 12,
        maxElapsedMs: 600_000,
        promptWarningTokens: 100_000,
        promptHardTokens: 120_000,
        assessmentStatus: "assessed",
        assessmentReason: null,
        decision: "shadow_warn",
        priorConsecutiveToolCalls: 7,
        candidateCallCount: 8,
        elapsedMs: 42_000,
        promptTokens: 11,
        warningReasons: ["calls"],
        hardReasons: [],
        wouldWarn: true,
        wouldFinalize: false
      },
      usageSource: "provider",
      visionObservation: {
        completeness: "complete",
        scannedImageCount: 3,
        wireImageCount: 3,
        imagesInLastUserMessage: 1,
        imagesOutsideLastUserMessage: 2,
        lastUserMessagePresent: true,
        detailCounts: { high: 2, low: 0, auto: 0, unspecified: 1 },
        duplicateWireEntryCount: 1,
        fingerprints: { version: 1, keyId: "key", keySource: "configured", scope: "session", scopeId: "scope",
          omittedEntries: 0, entries: [{ id: "digest", source: "content", container: 0, inLastUserMessage: false, detail: "high" }] }
      }
    });

    expect(store.listRequestEvents()).toMatchObject([
      {
        visionObservation: {
          completeness: "complete",
          wireImageCount: 3,
          imagesOutsideLastUserMessage: 2,
          duplicateWireEntryCount: 1,
          fingerprints: { scope: "session", entries: [{ id: "digest", source: "content" }] }
        },
        requestId: "req_1",
        credentialId: "cred_1",
        subjectId: "subj_1",
        scope: "code",
        sessionId: "sess_1",
        upstreamAccountId: "sub_openai_codex",
        provider: "openai-codex",
        publicModelId: "medcode",
        upstreamRuntime: "codex",
        upstreamModel: "gpt-5.5",
        reasoningEffort: "high",
        requestedReasoningEffort: "medium",
        effectiveReasoningEffort: "high",
        reasoningEffortSource: "legacy_normalization",
        reasoningEffortNormalized: true,
        reasoningEffortNormalizationReason: "legacy_alias",
        reasoningTokens: 3,
        clientTurnId: "msg_turn_1",
        turnCode: "T:7K3P2",
        clientSessionId: "ses_client_1",
        clientMessageId: "msg_turn_1",
        clientAppVersion: "1.9.0",
        toolChoice: "auto",
        upstreamFinishReason: "stop",
        upstreamRequestId: "up_req_1",
        upstreamHttpStatus: 200,
        upstreamContentChars: 0,
        upstreamToolCallCount: 0,
        upstreamToolNames: [],
        upstreamRawResponseHash: "a".repeat(64),
        upstreamRawResponseChars: 128,
        upstreamEmptyStop: true,
        upstreamAttemptCount: 2,
        upstreamAttempts: [
          expect.objectContaining({
            index: 1,
            kind: "native_initial",
            purpose: "primary",
            failure: null,
            streamProgress,
            toolChoice: "required",
            toolCallCount: 1,
            toolNames: ["write_file"],
            durationMs: 120,
            promptTokens: 40,
            completionTokens: 6,
            totalTokens: 46,
            cachedPromptTokens: 0,
            reasoningTokens: null,
            maxToolArgumentBytes: 4096,
            totalToolArgumentBytes: 4096,
            maxToolArgumentCodeUnits: 4000,
            toolValidationFailureKind: "schema_mismatch",
            outputLimitHit: false,
            streamIncomplete: false,
            argumentBudgetCandidate: true,
            argumentBudgetExceeded: false,
            truncationConfidence: "none",
            gatewayRecoveryAction: "shadow"
          }),
          expect.objectContaining({
            index: 2,
            kind: "validation_failed_to_auto",
            purpose: "contract_recovery",
            failure: {
              origin: "provider",
              kind: "stream_protocol",
              stage: "streaming",
              transportCode: null,
              upstreamStatus: 200
            },
            toolChoice: "auto",
            emptyStop: true
          })
        ],
        upstreamFailureOrigin: "provider",
        upstreamFailureKind: "stream_protocol",
        upstreamFailureStage: "streaming",
        upstreamTransportCode: null,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 1,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        durationMs: 25,
        firstByteMs: 10,
        status: "error",
        errorCode: "rate_limited",
        rateLimited: true,
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 4,
        estimatedTokens: null,
        gatewayEstimatedPromptTokens: 11,
        gatewayPromptEstimateMethod: "utf16_chars_div_3_v1",
        modelContextTokens: 200_000,
        modelMaxOutputTokens: 32_000,
        promptChars: 12_345,
        maximumOutputTokens: 8_000,
        gatewayAdmittedMs: 25,
        providerFirstEventMs: 100,
        providerDurationMs: 5_000,
        terminalSource: "provider_response",
        cancelRequested: false,
        cancelObserved: false,
        activeToolCount: 2,
        clientToolMode: "native",
        toolLoopGuard: expect.objectContaining({
          policyVersion: "tool_loop_shadow_v1",
          decision: "shadow_warn",
          candidateCallCount: 8,
          warningReasons: ["calls"]
        }),
        usageSource: "provider"
      }
    ]);
    expect(store.listRequestEvents({ turnCode: "T:7K3P2" })).toHaveLength(1);
    expect(store.listRequestEvents({ requestId: "req_1" })).toHaveLength(1);
    expect(store.listRequestEvents({ requestId: "req_missing" })).toEqual([]);
    expect(
      store.listRequestEvents({ clientSessionId: "ses_client_1" })
    ).toHaveLength(1);
    expect(store.listRequestEvents({ clientMessageIds: ["msg_turn_1"] })).toHaveLength(1);
    expect(store.listRequestEvents({ clientMessageIds: [] })).toEqual([]);
    store.close();
  });

  it("refreshes request event timestamps when a request id is reused", () => {
    const store = createSeededStore(":memory:");
    const event = {
      requestId: "req_reused",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code" as const,
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex" as const,
      publicModelId: "medcode",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 25,
      firstByteMs: 10,
      status: "ok" as const,
      errorCode: null,
      rateLimited: false,
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedPromptTokens: 4,
      estimatedTokens: null,
      upstreamAttemptCount: 1,
      upstreamFailureOrigin: null,
      upstreamFailureKind: null,
      upstreamFailureStage: null,
      upstreamTransportCode: null,
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 0,
      upstreamUnclassifiedAdditionalAttemptCount: 0,
      usageSource: "provider" as const
    };

    store.insertRequestEvent(event);
    store.insertRequestEvent({
      ...event,
      startedAt: new Date("2026-01-02T00:00:00Z"),
      promptTokens: 20,
      completionTokens: 3,
      totalTokens: 23,
      upstreamAttemptCount: 2,
      upstreamFailureOrigin: "network" as const,
      upstreamFailureKind: "connection_reset" as const,
      upstreamFailureStage: "streaming" as const,
      upstreamTransportCode: "ECONNRESET",
      upstreamFailureRetryCount: 1
    });

    expect(store.listRequestEvents({ credentialId: "cred_1" })).toMatchObject([
      {
        requestId: "req_reused",
        startedAt: new Date("2026-01-02T00:00:00Z"),
        promptTokens: 20,
        completionTokens: 3,
        totalTokens: 23,
        upstreamAttemptCount: 2,
        upstreamFailureOrigin: "network",
        upstreamFailureKind: "connection_reset",
        upstreamFailureStage: "streaming",
        upstreamTransportCode: "ECONNRESET",
        upstreamFailureRetryCount: 1,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0
      }
    ]);
    expect(
      store.reportRequestUsage({
        subjectId: "subj_1",
        since: new Date("2026-01-02T00:00:00Z"),
        until: new Date("2026-01-03T00:00:00Z")
      })
    ).toMatchObject([
      {
        date: "2026-01-02",
        publicModelId: "max",
        upstreamRuntime: "codex",
        upstreamModel: "gpt-5.5",
        totalTokens: 23
      }
    ]);
    store.close();
  });

  it("folds legacy public model aliases when reporting usage by model", () => {
    const store = createSeededStore(":memory:");
    const base = {
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code" as const,
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex" as const,
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      durationMs: 20,
      firstByteMs: 10,
      status: "ok" as const,
      errorCode: null,
      rateLimited: false,
      cachedPromptTokens: 0,
      estimatedTokens: null,
      usageSource: "provider" as const
    };
    store.insertRequestEvent({
      ...base,
      requestId: "req_model_legacy",
      publicModelId: "medcode",
      reasoningEffort: "high",
      reasoningTokens: 2,
      startedAt: new Date("2026-01-01T00:00:00Z"),
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      upstreamAttemptCount: 1,
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 0,
      upstreamUnclassifiedAdditionalAttemptCount: 0
    });
    store.insertRequestEvent({
      ...base,
      requestId: "req_model_canonical",
      publicModelId: "max",
      reasoningEffort: "high",
      reasoningTokens: 1,
      startedAt: new Date("2026-01-01T00:01:00Z"),
      promptTokens: 7,
      completionTokens: 1,
      totalTokens: 8,
      upstreamAttemptCount: 2,
      upstreamFailureRetryCount: 1,
      upstreamRecoveryAttemptCount: 0,
      upstreamUnclassifiedAdditionalAttemptCount: 0
    });

    const input = {
      since: new Date("2026-01-01T00:00:00Z"),
      until: new Date("2026-01-02T00:00:00Z"),
      groupBy: "model" as const
    };
    const rows = store.reportRequestUsage(input);
    const aliasFilteredRows = store.reportRequestUsage({
      ...input,
      publicModelId: "medcode"
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      date: "total",
      credentialId: null,
      subjectId: null,
      publicModelId: "max",
      upstreamRuntime: null,
      upstreamModel: null,
      reasoningEffort: null,
      requests: 2,
      ok: 2,
      promptTokens: 17,
      completionTokens: 3,
      totalTokens: 20,
      reasoningTokens: 3,
      modelCallRequests: 2,
      upstreamAttempts: 3,
      failureRetries: 1,
      recoveryAttempts: 0,
      unclassifiedAdditionalAttempts: 0,
      attemptCountMissing: 0,
      attemptPurposeMissing: 3
    });
    expect(aliasFilteredRows).toMatchObject(rows);

    for (const id of ["goldencode", "medcode"]) {
      store.insertRequestEvent({
        ...base, requestId: "req_" + id, publicModelId: id, upstreamRuntime: "tencent",
        upstreamModel: "glm-5.3", startedAt: new Date(id === "goldencode" ? "2026-11-12T00:01:00Z" : "2026-12-15T00:01:00Z"),
        promptTokens: 4, completionTokens: 1, totalTokens: 5
      });
    }
    const combined = { ...input, until: new Date("2026-12-16T00:00:00Z") };
    expect(store.reportRequestUsage(combined)).toHaveLength(2);
    expect(store.reportRequestUsage({ ...input, publicModelId: "medcode", until: new Date("2026-12-01") }))
      .toMatchObject([{ publicModelId: "medcode", requests: 1, totalTokens: 5 }]);
    for (const id of ["goldencode", "medcode"]) {
      expect(store.reportRequestUsage({ ...combined, publicModelId: id })).toMatchObject([
        { publicModelId: "medcode", requests: 2, totalTokens: 10 }
      ]);
    }
    store.close();
  });

  it("persists and filters admin audit events", () => {
    const store = createSeededStore(":memory:");
    store.insertAdminAuditEvent({
      id: "audit_1",
      action: "issue",
      targetUserId: "alice",
      targetCredentialId: "cred_1",
      targetCredentialPrefix: "prefix_1",
      status: "ok",
      params: {
        scope: "code",
        rpm: 30
      },
      errorMessage: null,
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAdminAuditEvent({
      id: "audit_2",
      action: "disable-user",
      targetUserId: "bob",
      targetCredentialId: null,
      targetCredentialPrefix: null,
      status: "error",
      params: null,
      errorMessage: "User not found: bob",
      createdAt: new Date("2026-01-02T00:00:00Z")
    });

    expect(store.listAdminAuditEvents({ userId: "alice" })).toEqual([
      {
        id: "audit_1",
        action: "issue",
        targetUserId: "alice",
        targetCredentialId: "cred_1",
        targetCredentialPrefix: "prefix_1",
        status: "ok",
        params: {
          scope: "code",
          rpm: 30
        },
        errorMessage: null,
        createdAt: new Date("2026-01-01T00:00:00Z")
      }
    ]);
    expect(store.listAdminAuditEvents({ status: "error" })).toMatchObject([
      {
        id: "audit_2",
        action: "disable-user",
        targetUserId: "bob",
        status: "error",
        errorMessage: "User not found: bob"
      }
    ]);
    store.close();
  });

  it("reports usage and prunes old request events", () => {
    const store = createSeededStore(":memory:");
    store.insertRequestEvent({
      requestId: "req_old",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2025-12-31T23:59:59Z"),
      durationMs: 10,
      firstByteMs: 5,
      status: "ok",
      errorCode: null,
      rateLimited: false
    });
    store.insertRequestEvent({
      requestId: "req_ok",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 20,
      firstByteMs: 10,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedPromptTokens: 4,
      estimatedTokens: null,
      usageSource: "provider"
    });
    store.insertRequestEvent({
      requestId: "req_limited",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T00:01:00Z"),
      durationMs: 40,
      firstByteMs: 20,
      status: "error",
      errorCode: "rate_limited",
      limitKind: "token_total",
      rateLimited: true
    });
    store.insertRequestEvent({
      requestId: "req_other_credential",
      credentialId: "cred_2",
      subjectId: "subj_1",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-02T00:00:00Z"),
      durationMs: 100,
      firstByteMs: 50,
      status: "ok",
      errorCode: null,
      rateLimited: false
    });

    expect(
      store.reportRequestUsage({
        since: new Date("2026-01-01T00:00:00Z"),
        until: new Date("2026-01-03T00:00:00Z"),
        credentialId: "cred_1"
      })
    ).toEqual([
      {
        date: "2026-01-01",
        credentialId: "cred_1",
        subjectId: "subj_1",
        scope: "code",
        upstreamAccountId: "sub_openai_codex",
        provider: "openai-codex",
        publicModelId: null,
        upstreamRuntime: null,
        upstreamModel: null,
        reasoningEffort: null,
        entitlementId: null,
        requests: 2,
        ok: 1,
        errors: 1,
        rateLimited: 1,
        avgDurationMs: 30,
        avgFirstByteMs: 15,
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 4,
        estimatedTokens: 0,
        reasoningTokens: 0,
        usageMissing: 1,
        modelCallRequests: 0,
        upstreamAttempts: 0,
        failureRetries: 0,
        recoveryAttempts: 0,
        unclassifiedAdditionalAttempts: 0,
        attemptCountMissing: 0,
        attemptPurposeMissing: 0,
        rateLimitedBy: {
          request_minute: 0,
          request_day: 0,
          concurrency: 0,
          token_minute: 0,
          token_day: 0,
          token_month: 0,
          token_total: 1,
          token_request_prompt: 0,
          token_request_total: 0
        },
        overRequestLimit: 0,
        identityGuardHit: 0
      }
    ]);

    const dryRun = store.pruneRequestEvents({
      before: new Date("2026-01-01T00:00:00Z"),
      dryRun: true
    });
    expect(dryRun).toEqual({
      before: new Date("2026-01-01T00:00:00Z"),
      dryRun: true,
      matched: 1,
      deleted: 0
    });
    expect(store.listRequestEvents({ limit: 10 }).map((event) => event.requestId)).toContain(
      "req_old"
    );

    const pruned = store.pruneRequestEvents({
      before: new Date("2026-01-01T00:00:00Z")
    });
    expect(pruned).toEqual({
      before: new Date("2026-01-01T00:00:00Z"),
      dryRun: false,
      matched: 1,
      deleted: 1
    });
    expect(store.listRequestEvents({ limit: 10 }).map((event) => event.requestId)).not.toContain(
      "req_old"
    );
    store.close();
  });

  it("keeps historical null classifications and deterministically aggregates legacy attempt JSON", () => {
    const store = createSeededStore(":memory:");
    store.database.prepare(
      `INSERT INTO request_events (
        request_id, credential_id, subject_id, scope, upstream_account_id, provider,
        started_at, status, rate_limited, upstream_attempts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "req_legacy_attempts",
      "cred_1",
      "subj_1",
      "code",
      "sub_openai_codex",
      "openai-codex",
      "2026-01-01T01:00:00.000Z",
      "error",
      0,
      JSON.stringify([
        { index: 1, kind: "native" },
        { index: 2, kind: "validation_failed_to_auto" },
        { index: 3, kind: "future_extra" }
      ])
    );

    expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
      requestId: "req_legacy_attempts",
      upstreamAttemptCount: null,
      upstreamFailureOrigin: null,
      upstreamFailureKind: null,
      upstreamFailureStage: null,
      upstreamTransportCode: null,
      upstreamFailureRetryCount: null,
      upstreamRecoveryAttemptCount: null,
      upstreamUnclassifiedAdditionalAttemptCount: null,
      upstreamAttempts: [
        { index: 1, kind: "native", purpose: null, failure: null },
        { index: 2, kind: "validation_failed_to_auto", purpose: null, failure: null },
        { index: 3, kind: "future_extra", purpose: null, failure: null }
      ]
    });

    expect(
      store.reportRequestUsage({
        since: new Date("2026-01-01T00:00:00.000Z"),
        until: new Date("2026-01-02T00:00:00.000Z")
      })[0]
    ).toMatchObject({
      requests: 1,
      modelCallRequests: 1,
      upstreamAttempts: 3,
      failureRetries: 0,
      recoveryAttempts: 1,
      unclassifiedAdditionalAttempts: 1,
      attemptCountMissing: 0,
      attemptPurposeMissing: 1
    });

    store.database.prepare(
      `INSERT INTO request_events (
        request_id, credential_id, subject_id, scope, upstream_account_id, provider,
        started_at, status, rate_limited, upstream_attempt_count,
        upstream_failure_retry_count, upstream_recovery_attempt_count,
        upstream_unclassified_additional_attempt_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "req_legacy_count_only",
      "cred_1",
      "subj_1",
      "code",
      "sub_openai_codex",
      "openai-codex",
      "2026-01-02T01:00:00.000Z",
      "ok",
      0,
      2,
      0,
      0,
      0
    );
    expect(
      store.reportRequestUsage({
        since: new Date("2026-01-02T00:00:00.000Z"),
        until: new Date("2026-01-03T00:00:00.000Z")
      })[0]
    ).toMatchObject({
      modelCallRequests: 1,
      upstreamAttempts: 2,
      attemptCountMissing: 0,
      attemptPurposeMissing: 2
    });

    store.database.prepare(
      `INSERT INTO request_events (
        request_id, credential_id, subject_id, scope, upstream_account_id, provider,
        started_at, status, rate_limited, upstream_attempt_count, upstream_attempts_json,
        upstream_failure_retry_count, upstream_recovery_attempt_count,
        upstream_unclassified_additional_attempt_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "req_persisted_count_unknown_purpose",
      "cred_1",
      "subj_1",
      "code",
      "sub_openai_codex",
      "openai-codex",
      "2026-01-03T01:00:00.000Z",
      "ok",
      0,
      1,
      JSON.stringify([{ index: 1, kind: "future_kind", purpose: "unknown" }]),
      0,
      0,
      0
    );
    expect(
      store.reportRequestUsage({
        since: new Date("2026-01-03T00:00:00.000Z"),
        until: new Date("2026-01-04T00:00:00.000Z")
      })[0]
    ).toMatchObject({
      upstreamAttempts: 1,
      attemptPurposeMissing: 1
    });
    store.database
      .prepare("UPDATE request_events SET upstream_attempts_json = ? WHERE request_id = ?")
      .run("{malformed", "req_legacy_attempts");
    expect(
      store.listRequestEvents({ requestId: "req_legacy_attempts", limit: 1 })[0]
        .upstreamAttempts
    ).toBeNull();
    store.close();
  });

  it("imports migration 24 usage history into migration 27 with additive fields defaulted", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-history-sync-"));
    cleanupDirs.push(dir);
    const sourcePath = path.join(dir, "source.db");
    const targetPath = path.join(dir, "target.db");
    const source = createSeededStore(sourcePath);
    source.insertRequestEvent({
      requestId: "req_sync_legacy",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T12:00:00.000Z"),
      durationMs: 20,
      firstByteMs: 10,
      status: "error",
      errorCode: "upstream_unavailable",
      rateLimited: false
    });
    source.close();
    createSeededStore(targetPath).close();

    const legacy = new DatabaseSync(sourcePath);
    try {
      legacy.exec("DROP INDEX IF EXISTS idx_request_events_failure_started");
      for (const column of [
        "upstream_failure_origin",
        "upstream_failure_kind",
        "upstream_failure_stage",
        "upstream_transport_code",
        "upstream_failure_retry_count",
        "upstream_recovery_attempt_count",
        "upstream_unclassified_additional_attempt_count",
        "requested_reasoning_effort",
        "effective_reasoning_effort",
        "reasoning_effort_source",
        "reasoning_effort_normalized",
        "reasoning_effort_normalization_reason"
      ]) {
        legacy.exec(`ALTER TABLE request_events DROP COLUMN ${column}`);
      }
      legacy.prepare("DELETE FROM schema_migrations WHERE version IN (25, 26, 27)").run();
    } finally {
      legacy.close();
    }

    const script = path.resolve("scripts/gateway-usage-history-transfer.cjs");
    const exported = spawnSync(
      process.execPath,
      [
        script,
        "export",
        "--db",
        sourcePath,
        "--since",
        "2026-01-01T00:00:00.000Z",
        "--until",
        "2026-01-02T00:00:00.000Z"
      ],
      { encoding: "utf8" }
    );
    expect(exported.status, exported.stderr).toBe(0);
    const applied = spawnSync(
      process.execPath,
      [script, "apply", "--db", targetPath],
      { encoding: "utf8", input: exported.stdout }
    );
    expect(applied.status, applied.stderr).toBe(0);

    const target = createSeededStore(targetPath);
    expect(target.listRequestEvents({ limit: 1 })[0]).toMatchObject({
      requestId: "req_sync_legacy",
      upstreamFailureOrigin: null,
      upstreamFailureKind: null,
      upstreamFailureStage: null,
      upstreamTransportCode: null,
      upstreamFailureRetryCount: null,
      upstreamRecoveryAttemptCount: null,
      upstreamUnclassifiedAdditionalAttemptCount: null,
      requestedReasoningEffort: null,
      effectiveReasoningEffort: null,
      reasoningEffortSource: null,
      reasoningEffortNormalized: false,
      reasoningEffortNormalizationReason: null
    });
    target.close();
  });

  it("reports 50,000 recent request events within the Phase 0 local target", () => {
    const store = createSeededStore(":memory:");
    const insert = store.database.prepare(
      `INSERT INTO request_events (
        request_id, credential_id, subject_id, scope, upstream_account_id, provider,
        started_at, duration_ms, status, rate_limited, usage_source,
        upstream_attempt_count, upstream_failure_retry_count,
        upstream_recovery_attempt_count, upstream_unclassified_additional_attempt_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    store.database.exec("BEGIN");
    try {
      for (let index = 0; index < 50_000; index += 1) {
        insert.run(
          `req_perf_${index}`,
          "cred_perf",
          "subj_perf",
          "code",
          "sub_openai_codex",
          "openai-codex",
          `2026-01-01T${String(Math.floor(index / 3600) % 24).padStart(2, "0")}:${String(Math.floor(index / 60) % 60).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          10,
          "ok",
          0,
          "none",
          1,
          0,
          0,
          0
        );
      }
      store.database.exec("COMMIT");
    } catch (error) {
      store.database.exec("ROLLBACK");
      throw error;
    }

    const startedAt = performance.now();
    const report = store.reportRequestUsage({
      since: new Date("2025-12-31T00:00:00.000Z"),
      until: new Date("2026-01-02T00:00:00.000Z")
    });
    const durationMs = performance.now() - startedAt;
    expect(report[0]).toMatchObject({
      requests: 50_000,
      modelCallRequests: 50_000,
      upstreamAttempts: 50_000,
      usageMissing: 0
    });
    expect(durationMs).toBeLessThan(500);
    store.close();
  });

  it("reports token usage from token reservations, not request event token copies", async () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Token budget credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 30,
        requestsPerDay: null,
        concurrentRequests: 1,
        token: {
          tokensPerMinute: 1_000,
          tokensPerDay: 10_000,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: null,
          maxTotalTokensPerRequest: null,
          reserveTokensPerRequest: 20,
          missingUsageCharge: "reserve"
        }
      }
    });
    store.insertAccessCredential(issued.record);

    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const acquired = await limiter.acquire({
      requestId: "req_token",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy: issued.record.rate.token!,
      estimatedPromptTokens: 5,
      now: new Date("2026-01-01T00:00:00Z")
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) {
      throw new Error("token acquire unexpectedly failed");
    }
    await limiter.finalize({
      reservationId: acquired.reservationId,
      usage: {
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 4
      },
      now: new Date("2026-01-01T00:00:01Z")
    });
    store.insertRequestEvent({
      requestId: "req_token",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 10,
      firstByteMs: 5,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      reservationId: acquired.reservationId
    });

    expect(
      store.reportRequestUsage({
        since: new Date("2026-01-01T00:00:00Z"),
        until: new Date("2026-01-02T00:00:00Z"),
        credentialId: issued.record.id
      })[0]
    ).toMatchObject({
      requests: 1,
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedPromptTokens: 4
    });

    store.close();
  });

  it("reports missing-provider-usage charges only as final Gateway estimates", async () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Fallback token credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 30,
        requestsPerDay: null,
        concurrentRequests: 1,
        token: {
          tokensPerMinute: 1_000,
          tokensPerDay: 10_000,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: null,
          maxTotalTokensPerRequest: null,
          reserveTokensPerRequest: 25,
          missingUsageCharge: "estimate"
        }
      }
    });
    store.insertAccessCredential(issued.record);
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const acquired = await limiter.acquire({
      requestId: "req_missing_provider_usage",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy: issued.record.rate.token!,
      estimatedPromptTokens: 100,
      now: new Date("2026-01-01T00:00:00Z")
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) {
      throw new Error("token acquire unexpectedly failed");
    }
    const finalized = await limiter.finalize({
      reservationId: acquired.reservationId,
      now: new Date("2026-01-01T00:00:01Z")
    });
    expect(finalized).toMatchObject({
      finalTotalTokens: 125,
      finalUsageSource: "estimate"
    });
    store.insertRequestEvent({
      requestId: "req_missing_provider_usage",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 10,
      firstByteMs: null,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      reservationId: acquired.reservationId
    });

    const report = store.reportRequestUsage({
      since: new Date("2026-01-01T00:00:00Z"),
      until: new Date("2026-01-02T00:00:00Z"),
      credentialId: issued.record.id
    })[0];
    expect(report).toMatchObject({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedTokens: 125
    });

    const dashboard = await buildQuotaDashboardData(store, {
      now: new Date("2026-01-01T02:00:00Z")
    });
    expect(dashboard.summary.today).toMatchObject({
      provider_total_tokens: 0,
      estimated_tokens: 125
    });
    expect(dashboard.users.find((user) => user.user.id === "subj_1")?.usage_today).toMatchObject({
      provider_total_tokens: 0,
      estimated_tokens: 125
    });

    store.close();
  });

  it("keeps entitlement token windows separate from legacy subject windows", async () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: 1_000,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 20,
      missingUsageCharge: "reserve" as const
    };
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Entitlement credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_pro_v1",
      displayName: "Pro",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_pro_v1",
      periodKind: "one_off",
      periodStart: new Date("2026-01-01T00:00:00Z"),
      periodEnd: new Date("2099-01-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });

    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const acquired = await limiter.acquire({
      requestId: "req_entitled",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 5,
      now: new Date("2026-01-01T00:00:00Z")
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) {
      throw new Error("token acquire unexpectedly failed");
    }
    await limiter.finalize({
      reservationId: acquired.reservationId,
      usage: {
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 4
      },
      now: new Date("2026-01-01T00:00:01Z")
    });
    store.insertRequestEvent({
      requestId: "req_entitled",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      sessionId: "sess_1",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 10,
      firstByteMs: 5,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      reservationId: acquired.reservationId
    });

    const entitlementUsage = await limiter.getCurrentUsage({
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      policy,
      now: new Date("2026-01-01T00:00:02Z")
    });
    const subjectUsage = await limiter.getCurrentUsage({
      subjectId: "subj_1",
      policy,
      now: new Date("2026-01-01T00:00:02Z")
    });
    const reservations = limiter.listReservations({
      subjectId: "subj_1",
      includeFinalized: true,
      limit: 1
    });
    const report = store.reportRequestUsage({
      since: new Date("2026-01-01T00:00:00Z"),
      until: new Date("2026-01-02T00:00:00Z"),
      groupBy: "entitlement"
    })[0];

    expect(entitlementUsage.source).toBe("entitlement");
    expect(entitlementUsage.day.used).toBe(12);
    expect(subjectUsage.source).toBe("subject");
    expect(subjectUsage.day.used).toBe(0);
    expect(reservations[0]).toMatchObject({
      id: acquired.reservationId,
      entitlementId: entitlement.id
    });
    expect(report).toMatchObject({
      entitlementId: entitlement.id,
      requests: 1,
      totalTokens: 12
    });

    store.close();
  });

  it("resets selected entitlement token windows and active reservations", async () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: 100,
      tokensPerMonth: 1_000,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 80,
      missingUsageCharge: "reserve" as const
    };
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Reset token credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_reset_v1",
      displayName: "Reset Plan",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_reset_v1",
      periodKind: "one_off",
      periodStart: new Date("2026-01-01T00:00:00Z"),
      periodEnd: new Date("2026-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });

    const finalized = await limiter.acquire({
      requestId: "req_reset_finalized",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 0,
      now: new Date("2026-01-01T00:00:00Z")
    });
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) {
      throw new Error("token acquire unexpectedly failed");
    }
    await limiter.finalize({
      reservationId: finalized.reservationId,
      usage: {
        promptTokens: 4,
        completionTokens: 6,
        totalTokens: 10
      },
      now: new Date("2026-01-01T00:00:01Z")
    });

    const reserved = await limiter.acquire({
      requestId: "req_reset_reserved",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 0,
      now: new Date("2026-01-01T00:00:02Z")
    });
    expect(reserved.ok).toBe(true);

    const reset = await limiter.resetUsage({
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      policy,
      windows: ["day"],
      now: new Date("2026-01-01T00:00:03Z")
    });
    expect(reset.windows).toEqual(["day"]);
    expect(reset.before.day).toMatchObject({ used: 10, reserved: 80, remaining: 10 });
    expect(reset.after.day).toMatchObject({ used: 0, reserved: 0, remaining: 100 });
    expect(reset.after.month).toMatchObject({ used: 10, reserved: 0, remaining: 990 });
    expect(reset.expiredReservations).toBe(1);
    if (!reserved.ok) {
      throw new Error("reserved token acquire unexpectedly failed");
    }

    const lateFinalize = await limiter.finalize({
      reservationId: reserved.reservationId,
      usage: {
        promptTokens: 20,
        completionTokens: 40,
        totalTokens: 60
      },
      now: new Date("2026-01-01T00:00:04Z")
    });
    const afterLateFinalizeUsage = await limiter.getCurrentUsage({
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      policy,
      now: new Date("2026-01-01T00:00:04Z")
    });
    expect(lateFinalize).toMatchObject({
      finalTotalTokens: 0,
      finalUsageSource: "none"
    });
    expect(afterLateFinalizeUsage.day).toMatchObject({ used: 0, reserved: 0, remaining: 100 });
    expect(afterLateFinalizeUsage.month).toMatchObject({ used: 10, reserved: 0, remaining: 990 });

    const afterReset = await limiter.acquire({
      requestId: "req_reset_after",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 0,
      now: new Date("2026-01-01T00:00:05Z")
    });
    expect(afterReset.ok).toBe(true);

    store.close();
  });

  it("uses entitlement period boundaries for monthly token windows", async () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: null,
      tokensPerMonth: 100,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 60,
      missingUsageCharge: "reserve" as const
    };
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Billing cycle credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_billing_cycle_v1",
      displayName: "Billing Cycle",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-05-01T00:00:00Z")
    });
    const payload = {
      event_type: "purchase",
      apply_mode: "apply",
      provider: "stripe",
      external_order_id: "pay_billing_cycle",
      subject_id: "subj_1",
      plan_id: "plan_billing_cycle_v1",
      period_kind: "monthly",
      period_start: "2026-05-11T00:00:00.000Z",
      period_end: "2026-06-11T00:00:00.000Z"
    } as const;
    const purchase = store.applyBillingEntitlementEvent({
      idempotencyKey: "stripe:pay_billing_cycle:purchase",
      eventType: "purchase",
      applyMode: "apply",
      provider: "stripe",
      externalOrderId: "pay_billing_cycle",
      subjectId: "subj_1",
      planId: "plan_billing_cycle_v1",
      periodKind: "monthly",
      periodStart: new Date(payload.period_start),
      periodEnd: new Date(payload.period_end),
      payloadHash: billingPayloadHash(payload),
      now: new Date("2026-05-11T00:00:00Z")
    });
    const entitlement = purchase.entitlement;
    if (!entitlement) {
      throw new Error("billing purchase did not create an entitlement");
    }
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });

    const first = await limiter.acquire({
      requestId: "req_billing_cycle_1",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 0,
      now: new Date("2026-05-31T23:59:00Z")
    });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("token acquire unexpectedly failed");
    }
    await limiter.finalize({
      reservationId: first.reservationId,
      usage: {
        promptTokens: 20,
        completionTokens: 40,
        totalTokens: 60
      },
      now: new Date("2026-06-01T00:00:01Z")
    });

    const usage = await limiter.getCurrentUsage({
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      policy,
      now: new Date("2026-06-01T00:00:02Z")
    });
    const second = await limiter.acquire({
      requestId: "req_billing_cycle_2",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      policy,
      estimatedPromptTokens: 0,
      now: new Date("2026-06-01T00:00:00Z")
    });

    expect(usage.month).toMatchObject({
      limit: 100,
      used: 60,
      remaining: 40,
      windowStart: "2026-05-11T00:00:00.000Z",
      windowEnd: "2026-06-11T00:00:00.000Z"
    });
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error("token acquire unexpectedly succeeded");
    }
    expect(second.limitKind).toBe("token_month");
    expect(second.error.retryAfterSeconds).toBe(864000);

    store.close();
  });

  it("expires the current entitlement before activating a scheduled renewal", () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    store.createPlan({
      id: "plan_monthly_v1",
      displayName: "Monthly",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const current = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_monthly_v1",
      periodKind: "monthly",
      periodStart: new Date("2026-01-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const renewal = store.renewEntitlement({
      subjectId: "subj_1",
      now: new Date("2026-01-15T00:00:00Z")
    });

    const access = store.entitlementAccessForSubject(
      "subj_1",
      new Date("2026-02-01T00:00:00Z")
    );

    expect(current.periodEnd?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(renewal.state).toBe("scheduled");
    expect(access).toMatchObject({
      status: "active",
      entitlement: {
        id: renewal.id,
        state: "active"
      }
    });
    expect(store.getEntitlement(current.id)?.state).toBe("expired");
    expect(store.getEntitlement(renewal.id)?.state).toBe("active");
    expect(store.listAdminAuditEvents({ userId: "subj_1", limit: 10 })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "entitlement-expire",
          targetUserId: "subj_1",
          params: expect.objectContaining({
            entitlement_id: current.id,
            plan_id: "plan_monthly_v1",
            from_state: "active",
            to_state: "expired"
          })
        }),
        expect.objectContaining({
          action: "entitlement-activate",
          targetUserId: "subj_1",
          params: expect.objectContaining({
            entitlement_id: renewal.id,
            plan_id: "plan_monthly_v1",
            from_state: "scheduled",
            to_state: "active"
          })
        })
      ])
    );

    store.close();
  });

  it("writes audit rows for explicit entitlement state transitions", () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    store.createPlan({
      id: "plan_audit_v1",
      displayName: "Audit",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_audit_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });

    store.pauseEntitlement({
      id: entitlement.id,
      reason: "billing hold",
      now: new Date("2026-01-02T00:00:00Z")
    });
    store.resumeEntitlement({ id: entitlement.id, now: new Date("2026-01-03T00:00:00Z") });
    store.cancelEntitlement({
      id: entitlement.id,
      reason: "customer request",
      now: new Date("2026-01-04T00:00:00Z")
    });

    const auditEvents = store.listAdminAuditEvents({ userId: "subj_1", status: "ok", limit: 10 });
    expect(auditEvents).toHaveLength(3);
    expect(auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "entitlement-pause",
          targetUserId: "subj_1",
          params: expect.objectContaining({
            entitlement_id: entitlement.id,
            plan_id: "plan_audit_v1",
            from_state: "active",
            to_state: "paused",
            reason: "billing hold"
          })
        }),
        expect.objectContaining({
          action: "entitlement-resume",
          targetUserId: "subj_1",
          params: expect.objectContaining({
            entitlement_id: entitlement.id,
            plan_id: "plan_audit_v1",
            from_state: "paused",
            to_state: "active"
          })
        }),
        expect.objectContaining({
          action: "entitlement-cancel",
          targetUserId: "subj_1",
          params: expect.objectContaining({
            entitlement_id: entitlement.id,
            plan_id: "plan_audit_v1",
            from_state: "active",
            to_state: "cancelled",
            reason: "customer request"
          })
        })
      ])
    );

    store.close();
  });

  it("writes error audit rows for failed entitlement state transitions", () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    store.createPlan({
      id: "plan_error_audit_v1",
      displayName: "Error Audit",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_error_audit_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.cancelEntitlement({
      id: entitlement.id,
      reason: "customer request",
      now: new Date("2026-01-02T00:00:00Z")
    });

    expect(() =>
      store.resumeEntitlement({
        id: entitlement.id,
        now: new Date("2026-01-03T00:00:00Z")
      })
    ).toThrow("Invalid entitlement state transition: cancelled -> active.");

    const errorAudits = store.listAdminAuditEvents({
      userId: "subj_1",
      status: "error",
      limit: 10
    });
    expect(errorAudits).toHaveLength(1);
    expect(errorAudits[0]).toMatchObject({
      action: "entitlement-resume",
      targetUserId: "subj_1",
      errorMessage: "Invalid entitlement state transition: cancelled -> active.",
      params: expect.objectContaining({
        entitlement_id: entitlement.id,
        plan_id: "plan_error_audit_v1",
        from_state: "cancelled",
        to_state: "active",
        reason: null
      })
    });

    store.close();
  });

  it("cancels scheduled renewals when an active replacement entitlement is granted", () => {
    const store = createSeededStore(":memory:");
    const policy = {
      tokensPerMinute: null,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    store.createPlan({
      id: "plan_replace_v1",
      displayName: "Replace",
      policy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const current = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_replace_v1",
      periodKind: "monthly",
      periodStart: new Date("2026-01-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const renewal = store.renewEntitlement({
      subjectId: "subj_1",
      now: new Date("2026-01-15T00:00:00Z")
    });
    const replacement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_replace_v1",
      periodKind: "unlimited",
      replace: true,
      now: new Date("2026-01-20T00:00:00Z")
    });

    expect(store.getEntitlement(current.id)?.state).toBe("cancelled");
    expect(store.getEntitlement(renewal.id)?.state).toBe("cancelled");
    expect(store.entitlementAccessForSubject("subj_1", new Date("2026-02-01T00:00:00Z"))).toMatchObject({
      status: "active",
      entitlement: {
        id: replacement.id,
        state: "active"
      }
    });
    expect(store.listAdminAuditEvents({ userId: "subj_1", limit: 10 })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "entitlement-cancel",
          params: expect.objectContaining({
            entitlement_id: current.id,
            from_state: "active",
            to_state: "cancelled",
            reason: "replaced"
          })
        }),
        expect.objectContaining({
          action: "entitlement-cancel",
          params: expect.objectContaining({
            entitlement_id: renewal.id,
            from_state: "scheduled",
            to_state: "cancelled",
            reason: "replaced"
          })
        })
      ])
    );

    store.close();
  });

  it("carries token windows into an audited replacement entitlement", () => {
    const store = createSeededStore(":memory:");
    const basePolicy = {
      tokensPerMinute: 1_000,
      tokensPerDay: 5_000,
      tokensPerMonth: 20_000,
    tokensTotal: null,
      maxPromptTokensPerRequest: 500,
      maxTotalTokensPerRequest: 800,
      reserveTokensPerRequest: 100,
      missingUsageCharge: "reserve" as const
    };
    store.createPlan({
      id: "plan_carry_v1",
      displayName: "Carry v1",
      policy: basePolicy,
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.createPlan({
      id: "plan_carry_v2",
      displayName: "Carry v2",
      policy: {
        ...basePolicy,
        tokensPerDay: 6_000
      },
      scopeAllowlist: ["code"],
      now: new Date("2026-01-01T00:00:00Z")
    });
    const current = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_carry_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.database
      .prepare(
        `INSERT INTO entitlement_token_windows (
           entitlement_id, window_kind, window_start, prompt_tokens,
           completion_tokens, total_tokens, cached_prompt_tokens,
           estimated_tokens, requests, updated_at
         ) VALUES (?, 'day', ?, 1200, 2300, 3500, 40, 50, 6, ?)`
      )
      .run(
        current.id,
        "2026-01-20T00:00:00.000Z",
        "2026-01-20T12:00:00.000Z"
      );

    const replacement = store.grantEntitlement({
      subjectId: "subj_1",
      planId: "plan_carry_v2",
      periodKind: "unlimited",
      replace: true,
      carryCurrentUsage: true,
      now: new Date("2026-01-20T12:30:00Z")
    });

    expect(store.getEntitlement(current.id)?.state).toBe("cancelled");
    expect(
      store.database
        .prepare(
          `SELECT prompt_tokens, completion_tokens, total_tokens,
                  cached_prompt_tokens, estimated_tokens, requests,
                  updated_at
             FROM entitlement_token_windows
            WHERE entitlement_id = ?
              AND window_kind = 'day'
              AND window_start = ?`
        )
        .get(replacement.id, "2026-01-20T00:00:00.000Z")
    ).toEqual({
      prompt_tokens: 1200,
      completion_tokens: 2300,
      total_tokens: 3500,
      cached_prompt_tokens: 40,
      estimated_tokens: 50,
      requests: 6,
      updated_at: "2026-01-20T12:00:00.000Z"
    });

    store.close();
  });

  it("cleans up stale soft-write reservations without charging tokens", async () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Legacy credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);

    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const softWrite = await limiter.beginSoftWrite({
      requestId: "req_soft_crash",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const cleanup = await limiter.cleanupExpired(new Date("2026-01-01T02:00:00Z"));
    const reservation = limiter.listReservations({
      subjectId: "subj_1",
      includeFinalized: true,
      limit: 1
    })[0];

    expect(cleanup).toEqual({
      count: 1,
      sampleIds: [softWrite.reservationId]
    });
    expect(reservation).toMatchObject({
      id: softWrite.reservationId,
      kind: "soft_write",
      finalUsageSource: "none",
      finalTotalTokens: 0,
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high"
    });
    expect(reservation.finalizedAt).not.toBeNull();

    store.close();
  });

  it("persists soft-write model attribution and reasoning token usage", async () => {
    const store = createSeededStore(":memory:");
    const issued = issueAccessCredential({
      subjectId: "subj_1",
      label: "Soft-write credential",
      scope: "code",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);

    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const softWrite = await limiter.beginSoftWrite({
      requestId: "req_soft_usage",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high",
      now: new Date("2026-01-01T00:00:00Z")
    });
    await limiter.finalizeSoftWrite({
      reservationId: softWrite.reservationId,
      usage: {
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 1,
        reasoningTokens: 4
      },
      now: new Date("2026-01-01T00:00:01Z")
    });
    store.insertRequestEvent({
      requestId: "req_soft_usage",
      credentialId: issued.record.id,
      subjectId: "subj_1",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      durationMs: 10,
      firstByteMs: 5,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      reservationId: softWrite.reservationId
    });

    const reservation = limiter.listReservations({
      subjectId: "subj_1",
      includeFinalized: true,
      limit: 1
    })[0];
    const report = store.reportRequestUsage({
      since: new Date("2026-01-01T00:00:00Z"),
      until: new Date("2026-01-02T00:00:00Z"),
      groupBy: "model"
    })[0];

    expect(reservation).toMatchObject({
      id: softWrite.reservationId,
      kind: "soft_write",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      reasoningEffort: "high",
      finalReasoningTokens: 4
    });
    expect(report).toMatchObject({
      date: "total",
      publicModelId: "max",
      requests: 1,
      totalTokens: 12,
      reasoningTokens: 4
    });

    store.close();
  });
});

describe("SqliteClientEventsStore", () => {
  it("supports exact counts, subject sets, search, and offset pagination", () => {
    const store = createSqliteClientEventsStore({ path: ":memory:" });
    store.insertClientMessageEvent(
      clientMessageEventRecord({
        id: "cme_page_1",
        eventId: "evt_page_1",
        messageId: "msg_page_1",
        text: "First vessel schedule",
        receivedAt: new Date("2026-04-29T10:00:00.000Z")
      })
    );
    store.insertClientMessageEvent(
      clientMessageEventRecord({
        id: "cme_page_2",
        eventId: "evt_page_2",
        messageId: "msg_page_2",
        text: "Second vessel schedule",
        receivedAt: new Date("2026-04-29T10:01:00.000Z")
      })
    );
    store.insertClientMessageEvent(
      clientMessageEventRecord({
        id: "cme_page_other",
        eventId: "evt_page_other",
        subjectId: "subj_2",
        messageId: "msg_page_other",
        text: "Other industry prompt",
        receivedAt: new Date("2026-04-29T10:02:00.000Z")
      })
    );

    const query = { subjectIds: ["subj_1"], search: "vessel" };
    expect(store.countClientMessageEvents(query)).toBe(2);
    expect(store.listClientMessageEvents({ ...query, limit: 1, offset: 0 })[0]?.messageId).toBe(
      "msg_page_2"
    );
    expect(store.listClientMessageEvents({ ...query, limit: 1, offset: 1 })[0]?.messageId).toBe(
      "msg_page_1"
    );
    expect(store.countClientMessageEvents({ subjectIds: [] })).toBe(0);
    store.close();
  });

  it("migrates idempotently and persists client message events", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-client-events-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "client-events.db");

    const first = createSqliteClientEventsStore({ path: dbPath });
    first.insertClientMessageEvent(clientMessageEventRecord());
    first.insertClientDiagnosticEvent(clientDiagnosticEventRecord());
    first.close();

    const second = createSqliteClientEventsStore({ path: dbPath });
    expect(second.getClientMessageEvent("subj_1", "evt_1")).toMatchObject({
      id: "cme_1",
      eventId: "evt_1",
      requestId: "req_1",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: "ses_1",
      messageId: "msg_1",
      text: "What is the evidence?",
      textSha256: "0".repeat(64),
      attachmentsJson: "[]",
      appName: "medevidence-desktop",
      appVersion: "1.4.6"
    });
    expect(second.findClientMessageEventByMessageId("subj_1", "msg_1")).toMatchObject({
      eventId: "evt_1",
      sessionId: "ses_1",
      messageId: "msg_1"
    });
    expect(
      second.findLatestClientMessageEventForSession(
        "subj_1",
        "ses_1",
        new Date("2026-04-29T10:01:00.000Z")
      )
    ).toMatchObject({
      eventId: "evt_1",
      sessionId: "ses_1",
      messageId: "msg_1"
    });
    expect(second.getClientDiagnosticEvent("subj_1", "diag_1")).toMatchObject({
      id: "cde_1",
      eventId: "diag_1",
      requestId: "req_1",
      credentialId: "cred_1",
      subjectId: "subj_1",
      scope: "code",
      sessionId: "ses_1",
      messageId: "msg_1",
      toolCallId: "toolu_1",
      providerId: "medcode",
      modelId: "medcode",
      category: "http",
      action: "GET /session/:sessionID/message",
      status: "ok",
      method: "GET",
      path: "/session/ses_1/message",
      monoMs: 12345,
      durationMs: 250,
      httpStatus: 200,
      metadataJson: "{\"count\":3}",
      appName: "medevidence-desktop",
      appVersion: "1.4.6"
    });
    second.close();
  });

  it("keeps subject-scoped event ids unique without overwriting existing rows", () => {
    const store = createSqliteClientEventsStore({ path: ":memory:" });
    store.insertClientMessageEvent(clientMessageEventRecord());

    expect(() =>
      store.insertClientMessageEvent({
        ...clientMessageEventRecord(),
        id: "cme_conflict",
        requestId: "req_conflict",
        text: "Changed text",
        textSha256: "1".repeat(64)
      })
    ).toThrow();
    expect(store.getClientMessageEvent("subj_1", "evt_1")?.text).toBe(
      "What is the evidence?"
    );

    store.insertClientMessageEvent(
      clientMessageEventRecord({
        id: "cme_other_subject",
        subjectId: "subj_2"
      })
    );
    expect(store.getClientMessageEvent("subj_2", "evt_1")?.id).toBe("cme_other_subject");
    store.insertClientDiagnosticEvent(clientDiagnosticEventRecord());
    expect(() =>
      store.insertClientDiagnosticEvent({
        ...clientDiagnosticEventRecord(),
        id: "cde_conflict",
        requestId: "req_conflict",
        action: "POST /session/:sessionID/prompt_async"
      })
    ).toThrow();
    expect(store.getClientDiagnosticEvent("subj_1", "diag_1")?.action).toBe(
      "GET /session/:sessionID/message"
    );
    store.close();
  });

  it("supports Phase 1A diagnostic query columns and indexes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-client-diag-"));
    cleanupDirs.push(dir);
    const dbPath = path.join(dir, "client-events.db");
    const store = createSqliteClientEventsStore({ path: dbPath });
    const commonMetadata = JSON.stringify({
      instance_id: "inst_1",
      process: "main",
      provider_id: "medcode",
      model_id: "gpt-5.5"
    });
    const records = [
      clientDiagnosticEventRecord({
        id: "cde_turn_http",
        eventId: "diag_turn_http",
        messageId: "msg_turn_1",
        toolCallId: null,
        category: "http",
        action: "prompt_async",
        status: "ok",
        method: "POST",
        path: "/session/:sessionID/prompt_async",
        monoMs: 10,
        httpStatus: 204,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_turn_started",
        eventId: "diag_turn_started",
        messageId: "msg_turn_1",
        toolCallId: null,
        category: "agent_turn",
        action: "turn",
        status: "started",
        monoMs: 20,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_stream_request",
        eventId: "diag_stream_request",
        messageId: "msg_turn_1",
        toolCallId: null,
        category: "provider_stream",
        action: "request",
        status: "started",
        monoMs: 30,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_stream_delta",
        eventId: "diag_stream_delta",
        messageId: "msg_turn_1",
        toolCallId: null,
        category: "provider_stream",
        action: "first_delta",
        status: "ok",
        monoMs: 40,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_tool",
        eventId: "diag_tool",
        messageId: "msg_turn_1",
        toolCallId: "toolu_1",
        category: "tool",
        action: "call",
        status: "ok",
        monoMs: 50,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_fs",
        eventId: "diag_fs",
        messageId: "msg_turn_1",
        toolCallId: "toolu_1",
        category: "fs",
        action: "read_file",
        status: "ok",
        monoMs: 60,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_turn_ok",
        eventId: "diag_turn_ok",
        messageId: "msg_turn_1",
        toolCallId: null,
        category: "agent_turn",
        action: "turn",
        status: "ok",
        monoMs: 70,
        metadataJson: commonMetadata
      }),
      clientDiagnosticEventRecord({
        id: "cde_auth_failed",
        eventId: "diag_auth_failed",
        messageId: "msg_auth_1",
        toolCallId: null,
        category: "http",
        action: "request",
        status: "error",
        method: "POST",
        path: "/gateway/client-events/diagnostics",
        monoMs: 80,
        httpStatus: 401,
        errorCode: "auth_failed",
        metadataJson: JSON.stringify({ instance_id: "inst_1", process: "main" })
      })
    ];
    for (const record of records) {
      store.insertClientDiagnosticEvent(record);
    }
    store.close();

    const db = new DatabaseSync(dbPath);
    try {
      expect(columnNames(db, "client_diagnostic_events")).toEqual(
        expect.arrayContaining([
          "message_id",
          "tool_call_id",
          "provider_id",
          "model_id",
          "method",
          "path",
          "mono_ms",
          "metadata_json"
        ])
      );
      expect(columnType(db, "client_diagnostic_events", "mono_ms")).toBe("REAL");
      expect(indexNames(db, "client_diagnostic_events")).not.toContain(
        "idx_client_diag_subject_time"
      );
      expect(indexNames(db, "client_diagnostic_events")).toEqual(
        expect.arrayContaining([
          "idx_client_diag_session_message",
          "idx_client_diag_category_action",
          "idx_client_diag_tool_call"
        ])
      );
      expect(indexSql(db, "idx_client_diag_tool_call")).toContain(
        "WHERE tool_call_id IS NOT NULL"
      );

      const turnRows = db
        .prepare(
          `SELECT category, action, status
           FROM client_diagnostic_events
           WHERE session_id = ? AND message_id = ?
           ORDER BY mono_ms`
        )
        .all("ses_1", "msg_turn_1") as Array<{
        category: string;
        action: string;
        status: string;
      }>;
      expect(turnRows).toEqual([
        { category: "http", action: "prompt_async", status: "ok" },
        { category: "agent_turn", action: "turn", status: "started" },
        { category: "provider_stream", action: "request", status: "started" },
        { category: "provider_stream", action: "first_delta", status: "ok" },
        { category: "tool", action: "call", status: "ok" },
        { category: "fs", action: "read_file", status: "ok" },
        { category: "agent_turn", action: "turn", status: "ok" }
      ]);

      const toolRows = db
        .prepare(
          `SELECT category
           FROM client_diagnostic_events
           WHERE tool_call_id = ?
           ORDER BY mono_ms`
        )
        .all("toolu_1") as Array<{ category: string }>;
      expect(toolRows.map((row) => row.category)).toEqual(["tool", "fs"]);

      const startupRows = db
        .prepare(
          `SELECT event_id
           FROM client_diagnostic_events
           WHERE json_extract(metadata_json, '$.instance_id') = ?
             AND json_extract(metadata_json, '$.process') = ?
           ORDER BY mono_ms`
        )
        .all("inst_1", "main") as Array<{ event_id: string }>;
      expect(startupRows.map((row) => row.event_id)).toContain("diag_turn_http");

      const authFailed = db
        .prepare(
          `SELECT http_status
           FROM client_diagnostic_events
           WHERE category = 'http' AND error_code = ?`
        )
        .get("auth_failed") as { http_status: number };
      expect(authFailed.http_status).toBe(401);
    } finally {
      db.close();
    }
  });
});

function createSeededStore(dbPath: string): SqliteGatewayStore {
  const store = createSqliteStore({ path: dbPath });
  store.upsertSubject(subject());
  store.upsertUpstreamAccount(upstreamAccount());
  return store;
}

function resultToInput(payload: {
  event_type: "purchase";
  apply_mode: "apply";
  provider: string;
  external_order_id: string;
  subject_id: string;
  plan_id: string;
  period_kind: "monthly";
  period_start: string;
  period_end: string;
}) {
  return {
    idempotencyKey: "stripe:pay_123:purchase",
    eventType: payload.event_type,
    applyMode: payload.apply_mode,
    provider: payload.provider,
    externalOrderId: payload.external_order_id,
    subjectId: payload.subject_id,
    planId: payload.plan_id,
    periodKind: payload.period_kind,
    periodStart: new Date(payload.period_start),
    periodEnd: new Date(payload.period_end),
    now: new Date("2026-05-11T00:00:00Z")
  };
}

function unrestrictedPolicy() {
  return {
    tokensPerMinute: null,
    tokensPerDay: null,
    tokensPerMonth: null,
    tokensTotal: null,
    maxPromptTokensPerRequest: null,
    maxTotalTokensPerRequest: null,
    reserveTokensPerRequest: 0,
    missingUsageCharge: "none" as const
  };
}

function subject(): Subject {
  return {
    id: "subj_1",
    label: "Test Subject",
    state: "active",
    createdAt: new Date("2026-01-01T00:00:00Z")
  };
}

function upstreamAccount(): UpstreamAccount {
  return {
    id: "sub_openai_codex",
    provider: "openai-codex",
    label: "Codex",
    credentialRef: "CODEX_HOME",
    state: "active",
    lastUsedAt: null,
    cooldownUntil: null
  };
}

function createLegacyUpstreamAccountDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, applied_at) VALUES
        (1, '2026-01-01T00:00:00.000Z'),
        (2, '2026-01-01T00:00:00.000Z'),
        (3, '2026-01-01T00:00:00.000Z'),
        (4, '2026-01-01T00:00:00.000Z'),
        (5, '2026-01-01T00:00:00.000Z'),
        (6, '2026-01-01T00:00:00.000Z');

      CREATE TABLE subjects (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        name TEXT,
        phone_number TEXT
      );
      CREATE TABLE access_credentials (
        id TEXT PRIMARY KEY,
        prefix TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        label TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        rate_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        rotates_id TEXT,
        token_ciphertext TEXT,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(rotates_id) REFERENCES access_credentials(id)
      );
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        label TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        state TEXT NOT NULL,
        health_json TEXT,
        last_used_at TEXT,
        cooldown_until TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        provider_session_ref TEXT,
        title TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(subscription_id) REFERENCES subscriptions(id)
      );
      CREATE TABLE request_events (
        request_id TEXT PRIMARY KEY,
        credential_id TEXT,
        subject_id TEXT,
        scope TEXT,
        session_id TEXT,
        subscription_id TEXT,
        provider TEXT,
        started_at TEXT NOT NULL,
        duration_ms INTEGER,
        first_byte_ms INTEGER,
        status TEXT NOT NULL,
        error_code TEXT,
        rate_limited INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        cached_prompt_tokens INTEGER,
        estimated_tokens INTEGER,
        usage_source TEXT
      );

      INSERT INTO subjects (id, label, state, created_at)
        VALUES ('subj_legacy', 'Legacy Subject', 'active', '2026-01-01T00:00:00.000Z');
      INSERT INTO subscriptions (
        id, provider, label, credential_ref, state, created_at, updated_at
      ) VALUES (
        'sub_legacy', 'openai-codex', 'Legacy Codex', 'CODEX_HOME', 'active',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO sessions (
        id, subject_id, subscription_id, provider_session_ref, title, state, created_at, updated_at
      ) VALUES (
        'sess_legacy', 'subj_legacy', 'sub_legacy', 'thread_legacy', 'Legacy', 'active',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO request_events (
        request_id, subject_id, session_id, subscription_id, provider, started_at, status
      ) VALUES (
        'req_legacy', 'subj_legacy', 'sess_legacy', 'sub_legacy', 'openai-codex',
        '2026-01-01T00:00:00.000Z', 'ok'
      );
    `);
  } finally {
    db.close();
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name
  );
}

function columnType(db: DatabaseSync, table: string, column: string): string | null {
  const row = (
    db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
      type: string;
    }>
  ).find((item) => item.name === column);
  return row?.type ?? null;
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name
  );
}

function indexSql(db: DatabaseSync, indexName: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(indexName) as { sql: string | null } | undefined;
  return row?.sql ?? "";
}

function clientMessageEventRecord(
  overrides: Partial<ClientMessageEventRecord> = {}
): ClientMessageEventRecord {
  return {
    id: "cme_1",
    eventId: "evt_1",
    requestId: "req_1",
    credentialId: "cred_1",
    subjectId: "subj_1",
    scope: "code",
    sessionId: "ses_1",
    messageId: "msg_1",
    agent: "research",
    providerId: "medcode",
    modelId: "medcode",
    engine: "agent",
    text: "What is the evidence?",
    textSha256: "0".repeat(64),
    attachmentsJson: "[]",
    appName: "medevidence-desktop",
    appVersion: "1.4.6",
    createdAt: new Date("2026-04-29T10:00:00Z"),
    receivedAt: new Date("2026-04-29T10:00:01Z"),
    ...overrides
  };
}

function clientDiagnosticEventRecord(
  overrides: Partial<ClientDiagnosticEventRecord> = {}
): ClientDiagnosticEventRecord {
  return {
    id: "cde_1",
    eventId: "diag_1",
    requestId: "req_1",
    credentialId: "cred_1",
    subjectId: "subj_1",
    scope: "code",
    sessionId: "ses_1",
    messageId: "msg_1",
    toolCallId: "toolu_1",
    providerId: "medcode",
    modelId: "medcode",
    category: "http",
    action: "GET /session/:sessionID/message",
    status: "ok",
    method: "GET",
    path: "/session/ses_1/message",
    monoMs: 12345,
    durationMs: 250,
    httpStatus: 200,
    errorCode: null,
    errorMessage: null,
    metadataJson: "{\"count\":3}",
    appName: "medevidence-desktop",
    appVersion: "1.4.6",
    createdAt: new Date("2026-04-29T10:00:00Z"),
    receivedAt: new Date("2026-04-29T10:00:01Z"),
    ...overrides
  };
}
