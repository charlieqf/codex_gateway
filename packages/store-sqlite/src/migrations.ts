import type { DatabaseSync } from "node:sqlite";
import {
  applyMigration,
  columnExists,
  tableExists
} from "./sqlite-managed.js";
import type { SqliteStoreLogger } from "./types.js";
import { migrateDailyFreeAllowancesToOnce, paidPlanSql, recoverReplacedFreeAllowance } from "./free-allowance.js";
import { identityRequestAuditSchema } from "./identity-request-audit.js";
import { modelCallSchema, modelCallCapacitySchema } from "./model-calls.js";
import { tokenSettlementSchema } from "./token-settlements.js";
import { tokenCreditSchema } from "./token-credits.js";
import { deviceAuthorizationSchema } from "./device-authorization.js";

export function migrateGatewaySchema(db: DatabaseSync, logger?: SqliteStoreLogger): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  applyMigration(
    db,
    1,
    `
      CREATE TABLE IF NOT EXISTS subjects (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upstream_accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        label TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        image_api_key_env TEXT,
        state TEXT NOT NULL,
        health_json TEXT,
        last_used_at TEXT,
        cooldown_until TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS access_credentials (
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
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(rotates_id) REFERENCES access_credentials(id)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        upstream_account_id TEXT NOT NULL,
        provider_session_ref TEXT,
        title TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(upstream_account_id) REFERENCES upstream_accounts(id)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_subject_updated
        ON sessions(subject_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS request_events (
        request_id TEXT PRIMARY KEY,
        credential_id TEXT,
        subject_id TEXT,
        scope TEXT,
        session_id TEXT,
        upstream_account_id TEXT,
        provider TEXT,
        started_at TEXT NOT NULL,
        duration_ms INTEGER,
        first_byte_ms INTEGER,
        status TEXT NOT NULL,
        error_code TEXT,
        rate_limited INTEGER NOT NULL DEFAULT 0
      );
    `,
    logger
  );

  applyMigration(
    db,
    2,
    `
      CREATE INDEX IF NOT EXISTS idx_request_events_started_at
        ON request_events(started_at);

      CREATE INDEX IF NOT EXISTS idx_request_events_credential_started
        ON request_events(credential_id, started_at);

      CREATE INDEX IF NOT EXISTS idx_request_events_subject_started
        ON request_events(subject_id, started_at);
    `,
    logger
  );

  applyMigration(
    db,
    3,
    `
      CREATE TABLE IF NOT EXISTS admin_audit_events (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        target_user_id TEXT,
        target_credential_id TEXT,
        target_credential_prefix TEXT,
        status TEXT NOT NULL,
        params_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at
        ON admin_audit_events(created_at);

      CREATE INDEX IF NOT EXISTS idx_admin_audit_user_created
        ON admin_audit_events(target_user_id, created_at);

      CREATE INDEX IF NOT EXISTS idx_admin_audit_action_created
        ON admin_audit_events(action, created_at);
    `,
    logger
  );

  applyMigration(
    db,
    4,
    `
      ALTER TABLE request_events ADD COLUMN prompt_tokens INTEGER;
      ALTER TABLE request_events ADD COLUMN completion_tokens INTEGER;
      ALTER TABLE request_events ADD COLUMN total_tokens INTEGER;
      ALTER TABLE request_events ADD COLUMN cached_prompt_tokens INTEGER;
      ALTER TABLE request_events ADD COLUMN estimated_tokens INTEGER;
      ALTER TABLE request_events ADD COLUMN usage_source TEXT;
    `,
    logger
  );

  applyMigration(
    db,
    5,
    `
      ALTER TABLE subjects ADD COLUMN name TEXT;
      ALTER TABLE subjects ADD COLUMN phone_number TEXT;
    `,
    logger
  );

  applyMigration(
    db,
    6,
    `
      ALTER TABLE access_credentials ADD COLUMN token_ciphertext TEXT;
    `,
    logger
  );

  applyMigration(db, 7, () => migrateLegacyUpstreamAccountSchema(db), logger);

  applyMigration(
    db,
    8,
    `
      ALTER TABLE request_events ADD COLUMN limit_kind TEXT;
      ALTER TABLE request_events ADD COLUMN reservation_id TEXT;
      ALTER TABLE request_events ADD COLUMN over_request_limit INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE request_events ADD COLUMN identity_guard_hit INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS token_windows (
        subject_id TEXT NOT NULL,
        window_kind TEXT NOT NULL CHECK (window_kind IN ('minute', 'day', 'month')),
        window_start TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(subject_id, window_kind, window_start),
        FOREIGN KEY(subject_id) REFERENCES subjects(id)
      );

      CREATE TABLE IF NOT EXISTS token_reservations (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('reservation', 'soft_write')),
        credential_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        upstream_account_id TEXT,
        provider TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        finalized_at TEXT,
        estimated_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_total_tokens INTEGER NOT NULL DEFAULT 0,
        reserved_tokens INTEGER NOT NULL DEFAULT 0,
        final_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        final_completion_tokens INTEGER NOT NULL DEFAULT 0,
        final_total_tokens INTEGER NOT NULL DEFAULT 0,
        final_cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        final_estimated_tokens INTEGER NOT NULL DEFAULT 0,
        final_usage_source TEXT,
        charge_policy_snapshot TEXT NOT NULL CHECK (charge_policy_snapshot IN ('none', 'estimate', 'reserve')),
        minute_window_start TEXT NOT NULL,
        day_window_start TEXT NOT NULL,
        month_window_start TEXT NOT NULL,
        max_prompt_tokens_per_request INTEGER,
        max_total_tokens_per_request INTEGER,
        over_request_limit INTEGER NOT NULL DEFAULT 0,
        policy_json TEXT,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(credential_id) REFERENCES access_credentials(id)
      );

      CREATE INDEX IF NOT EXISTS idx_token_reservations_subject_created
        ON token_reservations(subject_id, created_at);

      CREATE INDEX IF NOT EXISTS idx_token_reservations_subject_active_minute
        ON token_reservations(subject_id, minute_window_start, finalized_at, expires_at);

      CREATE INDEX IF NOT EXISTS idx_token_reservations_subject_active_day
        ON token_reservations(subject_id, day_window_start, finalized_at, expires_at);

      CREATE INDEX IF NOT EXISTS idx_token_reservations_subject_active_month
        ON token_reservations(subject_id, month_window_start, finalized_at, expires_at);

      CREATE INDEX IF NOT EXISTS idx_token_reservations_finalized
        ON token_reservations(finalized_at);
    `,
    logger
  );

  applyMigration(
    db,
    9,
    () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS plans (
          id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          policy_json TEXT NOT NULL,
          scope_allowlist_json TEXT NOT NULL,
          priority_class INTEGER NOT NULL DEFAULT 5,
          team_pool_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('active', 'deprecated')),
          created_at TEXT NOT NULL,
          metadata_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_plans_state
          ON plans(state);

        CREATE TRIGGER IF NOT EXISTS trg_plans_policy_immutable
        BEFORE UPDATE OF policy_json ON plans
        BEGIN
          SELECT RAISE(ABORT, 'plans.policy_json is immutable');
        END;

        CREATE TABLE IF NOT EXISTS entitlements (
          id TEXT PRIMARY KEY,
          subject_id TEXT NOT NULL,
          plan_id TEXT NOT NULL,
          policy_snapshot_json TEXT NOT NULL,
          scope_allowlist_json TEXT NOT NULL,
          period_kind TEXT NOT NULL CHECK (period_kind IN ('monthly', 'one_off', 'unlimited')),
          period_start TEXT NOT NULL,
          period_end TEXT,
          state TEXT NOT NULL CHECK (state IN ('scheduled', 'active', 'paused', 'expired', 'cancelled')),
          team_seat_id TEXT,
          created_at TEXT NOT NULL,
          cancelled_at TEXT,
          cancelled_reason TEXT,
          notes TEXT,
          FOREIGN KEY(subject_id) REFERENCES subjects(id),
          FOREIGN KEY(plan_id) REFERENCES plans(id)
        );

        CREATE INDEX IF NOT EXISTS idx_entitlements_subject_active
          ON entitlements(subject_id, state, period_end);

        CREATE INDEX IF NOT EXISTS idx_entitlements_plan
          ON entitlements(plan_id);

        CREATE TABLE IF NOT EXISTS entitlement_token_windows (
          entitlement_id TEXT NOT NULL,
          window_kind TEXT NOT NULL CHECK (window_kind IN ('minute', 'day', 'month')),
          window_start TEXT NOT NULL,
          prompt_tokens INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_tokens INTEGER NOT NULL DEFAULT 0,
          requests INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(entitlement_id, window_kind, window_start),
          FOREIGN KEY(entitlement_id) REFERENCES entitlements(id)
        );

        CREATE INDEX IF NOT EXISTS idx_entitlement_token_windows_kind
          ON entitlement_token_windows(entitlement_id, window_kind, window_start DESC);
      `);
      if (!columnExists(db, "token_reservations", "entitlement_id")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN entitlement_id TEXT REFERENCES entitlements(id)");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_token_reservations_entitlement_created
          ON token_reservations(entitlement_id, created_at);
      `);
    },
    logger
  );

  applyMigration(
    db,
    10,
    `
      CREATE TABLE IF NOT EXISTS unified_client_keys (
        id TEXT PRIMARY KEY,
        prefix TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL UNIQUE,
        subject_id TEXT NOT NULL,
        label TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        codex_credential_id TEXT NOT NULL,
        codex_credential_prefix TEXT NOT NULL,
        codex_key_ciphertext TEXT NOT NULL,
        medevidence_key_ciphertext TEXT NOT NULL,
        medevidence_key_prefix TEXT,
        created_at TEXT NOT NULL,
        metadata_json TEXT,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(codex_credential_id) REFERENCES access_credentials(id)
      );

      CREATE INDEX IF NOT EXISTS idx_unified_client_keys_subject_created
        ON unified_client_keys(subject_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_unified_client_keys_codex_credential
        ON unified_client_keys(codex_credential_id);
    `,
    logger
  );

  applyMigration(
    db,
    11,
    () => {
      if (!columnExists(db, "plans", "feature_policy_json")) {
        db.exec(
          `ALTER TABLE plans ADD COLUMN feature_policy_json TEXT NOT NULL DEFAULT '{"capabilities":["chat","tools"]}'`
        );
      }
      if (!columnExists(db, "entitlements", "feature_policy_snapshot_json")) {
        db.exec(
          `ALTER TABLE entitlements ADD COLUMN feature_policy_snapshot_json TEXT NOT NULL DEFAULT '{"capabilities":["chat","tools"]}'`
        );
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_plans_feature_policy_immutable
        BEFORE UPDATE OF feature_policy_json ON plans
        BEGIN
          SELECT RAISE(ABORT, 'plans.feature_policy_json is immutable');
        END;
      `);
    },
    logger
  );

  applyMigration(
    db,
    12,
    `
      CREATE TABLE IF NOT EXISTS billing_events (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_order_id TEXT NOT NULL,
        external_event_id TEXT,
        event_type TEXT NOT NULL,
        apply_mode TEXT NOT NULL DEFAULT 'apply',
        subject_id TEXT NOT NULL,
        plan_id TEXT,
        entitlement_id TEXT,
        status TEXT NOT NULL,
        amount_minor INTEGER,
        currency TEXT,
        period_kind TEXT,
        period_start TEXT,
        period_end TEXT,
        applied_at TEXT,
        error_message TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(subject_id) REFERENCES subjects(id),
        FOREIGN KEY(plan_id) REFERENCES plans(id),
        FOREIGN KEY(entitlement_id) REFERENCES entitlements(id)
      );

      CREATE INDEX IF NOT EXISTS idx_billing_events_provider_order_type
        ON billing_events(provider, external_order_id, event_type);

      CREATE INDEX IF NOT EXISTS idx_billing_events_subject_created
        ON billing_events(subject_id, created_at DESC);
    `,
    logger
  );

  applyMigration(
    db,
    13,
    () => {
      if (!columnExists(db, "subjects", "external_provider")) {
        db.exec("ALTER TABLE subjects ADD COLUMN external_provider TEXT");
      }
      if (!columnExists(db, "subjects", "external_user_id")) {
        db.exec("ALTER TABLE subjects ADD COLUMN external_user_id TEXT");
      }
      if (!columnExists(db, "subjects", "display_name")) {
        db.exec("ALTER TABLE subjects ADD COLUMN display_name TEXT");
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_subjects_external_provider_user
          ON subjects(external_provider, external_user_id)
          WHERE external_provider IS NOT NULL AND external_user_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS upstream_v2_bindings (
          subject_id TEXT PRIMARY KEY,
          v2_user_id TEXT NOT NULL,
          v2_key_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('active', 'disabled', 'pending')),
          last_synced_at TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(subject_id) REFERENCES subjects(id)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_upstream_v2_user
          ON upstream_v2_bindings(v2_user_id);

        CREATE TABLE IF NOT EXISTS billing_subject_events (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          payload_hash TEXT NOT NULL,
          event_type TEXT NOT NULL,
          provider TEXT NOT NULL,
          external_user_id TEXT NOT NULL,
          subject_id TEXT NOT NULL,
          credential_id TEXT,
          credential_prefix TEXT,
          unified_key_id TEXT,
          unified_key_prefix TEXT,
          status TEXT NOT NULL,
          error_message TEXT,
          metadata_json TEXT,
          applied_at TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY(subject_id) REFERENCES subjects(id),
          FOREIGN KEY(credential_id) REFERENCES access_credentials(id),
          FOREIGN KEY(unified_key_id) REFERENCES unified_client_keys(id)
        );

        CREATE INDEX IF NOT EXISTS idx_billing_subject_events_external
          ON billing_subject_events(provider, external_user_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_billing_subject_events_subject_created
          ON billing_subject_events(subject_id, created_at DESC);
      `);
    },
    logger
  );

  applyMigration(
    db,
    14,
    () => {
      if (!columnExists(db, "upstream_accounts", "image_api_key_env")) {
        db.exec("ALTER TABLE upstream_accounts ADD COLUMN image_api_key_env TEXT");
      }
    },
    logger
  );

  applyMigration(
    db,
    15,
    `
      CREATE TABLE IF NOT EXISTS billing_admin_tokens (
        id TEXT PRIMARY KEY,
        prefix TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('test', 'live')),
        state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_billing_admin_tokens_state_expires
        ON billing_admin_tokens(state, expires_at);
    `,
    logger
  );

  applyMigration(
    db,
    16,
    () => {
      if (!columnExists(db, "request_events", "public_model_id")) {
        db.exec("ALTER TABLE request_events ADD COLUMN public_model_id TEXT");
      }
      if (!columnExists(db, "request_events", "upstream_runtime")) {
        db.exec("ALTER TABLE request_events ADD COLUMN upstream_runtime TEXT");
      }
      if (!columnExists(db, "request_events", "upstream_model")) {
        db.exec("ALTER TABLE request_events ADD COLUMN upstream_model TEXT");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_request_events_public_model_started
          ON request_events(public_model_id, started_at);

        CREATE INDEX IF NOT EXISTS idx_request_events_runtime_started
          ON request_events(upstream_runtime, started_at);
      `);
    },
    logger
  );

  applyMigration(
    db,
    17,
    () => {
      if (!columnExists(db, "request_events", "reasoning_effort")) {
        db.exec("ALTER TABLE request_events ADD COLUMN reasoning_effort TEXT");
      }
      if (!columnExists(db, "request_events", "reasoning_tokens")) {
        db.exec("ALTER TABLE request_events ADD COLUMN reasoning_tokens INTEGER");
      }
      if (!columnExists(db, "token_reservations", "public_model_id")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN public_model_id TEXT");
      }
      if (!columnExists(db, "token_reservations", "upstream_runtime")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN upstream_runtime TEXT");
      }
      if (!columnExists(db, "token_reservations", "upstream_model")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN upstream_model TEXT");
      }
      if (!columnExists(db, "token_reservations", "reasoning_effort")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN reasoning_effort TEXT");
      }
      if (!columnExists(db, "token_reservations", "final_reasoning_tokens")) {
        db.exec("ALTER TABLE token_reservations ADD COLUMN final_reasoning_tokens INTEGER");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_token_reservations_public_model_created
          ON token_reservations(public_model_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_token_reservations_runtime_created
          ON token_reservations(upstream_runtime, created_at);
      `);
    },
    logger
  );

  applyMigration(
    db,
    18,
    () => {
      const columns: Array<[string, string]> = [
        ["client_turn_id", "TEXT"],
        ["turn_code", "TEXT"],
        ["client_session_id", "TEXT"],
        ["client_message_id", "TEXT"],
        ["client_app_version", "TEXT"],
        ["tool_choice", "TEXT"],
        ["upstream_finish_reason", "TEXT"],
        ["upstream_request_id", "TEXT"],
        ["upstream_http_status", "INTEGER"],
        ["upstream_content_chars", "INTEGER"],
        ["upstream_tool_call_count", "INTEGER"],
        ["upstream_tool_names_json", "TEXT"],
        ["upstream_raw_response_hash", "TEXT"],
        ["upstream_raw_response_chars", "INTEGER"],
        ["upstream_empty_stop", "INTEGER"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_request_events_client_turn_started
          ON request_events(client_turn_id, started_at DESC)
          WHERE client_turn_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_request_events_turn_code_started
          ON request_events(turn_code, started_at DESC)
          WHERE turn_code IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_request_events_client_message_started
          ON request_events(client_message_id, started_at DESC)
          WHERE client_message_id IS NOT NULL;
      `);
    },
    logger
  );

  applyMigration(
    db,
    19,
    () => {
      const columns: Array<[string, string]> = [
        ["upstream_attempt_count", "INTEGER"],
        ["upstream_attempts_json", "TEXT"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }
    },
    logger
  );

  applyMigration(
    db,
    20,
    () => {
      const columns: Array<[string, string]> = [
        ["gateway_estimated_prompt_tokens", "INTEGER"],
        ["gateway_prompt_estimate_method", "TEXT"],
        ["model_context_tokens", "INTEGER"],
        ["model_max_output_tokens", "INTEGER"],
        ["active_tool_count", "INTEGER"],
        ["client_tool_mode", "TEXT"],
        ["tool_loop_guard_json", "TEXT"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }
    },
    logger
  );

  applyMigration(
    db,
    21,
    () => {
      if (tableExists(db, "plans")) {
        db.exec(`
          DROP TRIGGER IF EXISTS trg_plans_policy_immutable;
          UPDATE plans
          SET policy_json = json_set(policy_json, '$.tokensPerMinute', 300000)
          WHERE json_valid(policy_json)
            AND json_type(policy_json, '$.tokensPerMinute') IN ('integer', 'real')
            AND json_extract(policy_json, '$.tokensPerMinute') < 300000;
          CREATE TRIGGER IF NOT EXISTS trg_plans_policy_immutable
          BEFORE UPDATE OF policy_json ON plans
          BEGIN
            SELECT RAISE(ABORT, 'plans.policy_json is immutable');
          END;
        `);
      }
      if (tableExists(db, "entitlements")) {
        db.exec(`
          UPDATE entitlements
          SET policy_snapshot_json = json_set(policy_snapshot_json, '$.tokensPerMinute', 300000)
          WHERE json_valid(policy_snapshot_json)
            AND json_type(policy_snapshot_json, '$.tokensPerMinute') IN ('integer', 'real')
            AND json_extract(policy_snapshot_json, '$.tokensPerMinute') < 300000;
        `);
      }
      if (tableExists(db, "access_credentials")) {
        db.exec(`
          UPDATE access_credentials
          SET rate_json = json_set(rate_json, '$.token.tokensPerMinute', 300000)
          WHERE json_valid(rate_json)
            AND json_type(rate_json, '$.token.tokensPerMinute') IN ('integer', 'real')
            AND json_extract(rate_json, '$.token.tokensPerMinute') < 300000;
        `);
      }
    },
    logger
  );

  applyMigration(
    db,
    22,
    () => {
      if (!tableExists(db, "access_credentials")) {
        return;
      }
      if (!columnExists(db, "access_credentials", "allowed_public_models_json")) {
        db.exec(
          "ALTER TABLE access_credentials ADD COLUMN allowed_public_models_json TEXT"
        );
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_access_credentials_allowed_public_models_insert
        BEFORE INSERT ON access_credentials
        WHEN NEW.allowed_public_models_json IS NOT NULL
        BEGIN
          SELECT CASE
            WHEN json_valid(NEW.allowed_public_models_json) = 0
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN json_type(NEW.allowed_public_models_json) <> 'array'
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN json_array_length(NEW.allowed_public_models_json) = 0
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN EXISTS (
              SELECT 1
              FROM json_each(NEW.allowed_public_models_json)
              WHERE type <> 'text'
                 OR value = ''
                 OR value <> trim(value)
                 OR length(value) > 64
                 OR value <> lower(value)
                 OR value NOT GLOB '[a-z]*'
                 OR value GLOB '*[^a-z0-9._-]*'
            )
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN (
              SELECT COUNT(*) FROM json_each(NEW.allowed_public_models_json)
            ) <> (
              SELECT COUNT(DISTINCT value) FROM json_each(NEW.allowed_public_models_json)
            )
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
          END;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_access_credentials_allowed_public_models_update
        BEFORE UPDATE OF allowed_public_models_json ON access_credentials
        WHEN NEW.allowed_public_models_json IS NOT NULL
        BEGIN
          SELECT CASE
            WHEN json_valid(NEW.allowed_public_models_json) = 0
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN json_type(NEW.allowed_public_models_json) <> 'array'
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN json_array_length(NEW.allowed_public_models_json) = 0
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN EXISTS (
              SELECT 1
              FROM json_each(NEW.allowed_public_models_json)
              WHERE type <> 'text'
                 OR value = ''
                 OR value <> trim(value)
                 OR length(value) > 64
                 OR value <> lower(value)
                 OR value NOT GLOB '[a-z]*'
                 OR value GLOB '*[^a-z0-9._-]*'
            )
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
            WHEN (
              SELECT COUNT(*) FROM json_each(NEW.allowed_public_models_json)
            ) <> (
              SELECT COUNT(DISTINCT value) FROM json_each(NEW.allowed_public_models_json)
            )
              THEN RAISE(ABORT, 'access_credentials.allowed_public_models_json is invalid')
          END;
        END;
      `);
    },
    logger
  );

  applyMigration(
    db,
    23,
    () => {
      if (
        tableExists(db, "sessions") &&
        !columnExists(db, "sessions", "public_model_id")
      ) {
        db.exec("ALTER TABLE sessions ADD COLUMN public_model_id TEXT");
      }
    },
    logger
  );

  applyMigration(
    db,
    24,
    () => {
      const columns: Array<[string, string]> = [
        ["prompt_chars", "INTEGER"],
        ["maximum_output_tokens", "INTEGER"],
        ["gateway_admitted_ms", "INTEGER"],
        ["provider_first_event_ms", "INTEGER"],
        ["provider_duration_ms", "INTEGER"],
        ["terminal_source", "TEXT"],
        ["cancel_requested", "INTEGER"],
        ["cancel_observed", "INTEGER"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_request_events_client_session_started
          ON request_events(client_session_id, started_at DESC)
          WHERE client_session_id IS NOT NULL;
      `);
    },
    logger
  );

  const hasAccessCredentials = tableExists(db, "access_credentials");
  const hasUnifiedClientKeys = tableExists(db, "unified_client_keys");
  const eventOnlySchema =
    tableExists(db, "request_events") &&
    !tableExists(db, "sessions") &&
    !hasAccessCredentials;
  if (
    !eventOnlySchema &&
    (!hasAccessCredentials || !hasUnifiedClientKeys)
  ) {
    throw new Error(
      "Migration 25 requires sessions, access_credentials and unified_client_keys."
    );
  }
  if (!eventOnlySchema) {
    applyMigration(
      db,
      25,
      () => {
        if (!columnExists(db, "access_credentials", "credential_class")) {
          db.exec(
            "ALTER TABLE access_credentials ADD COLUMN credential_class TEXT NOT NULL DEFAULT 'unknown' CHECK (credential_class IN ('desktop', 'service', 'operator', 'unknown'))"
          );
        }
        if (!columnExists(db, "unified_client_keys", "token_ciphertext")) {
          db.exec("ALTER TABLE unified_client_keys ADD COLUMN token_ciphertext TEXT");
        }
        if (!columnExists(db, "unified_client_keys", "credential_class")) {
          db.exec(
            "ALTER TABLE unified_client_keys ADD COLUMN credential_class TEXT NOT NULL DEFAULT 'unknown' CHECK (credential_class IN ('desktop', 'service', 'operator', 'unknown'))"
          );
        }
        if (!columnExists(db, "unified_client_keys", "is_current")) {
          db.exec(
            "ALTER TABLE unified_client_keys ADD COLUMN is_current INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1))"
          );
        }

        db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_unified_client_keys_current_subject
            ON unified_client_keys(subject_id)
            WHERE is_current = 1 AND revoked_at IS NULL;

          CREATE TABLE IF NOT EXISTS phone_auth_identities (
            phone_hash TEXT PRIMARY KEY,
            phone_ciphertext TEXT NOT NULL,
            subject_id TEXT NOT NULL UNIQUE,
            unified_key_id TEXT NOT NULL UNIQUE,
            state TEXT NOT NULL CHECK (state IN ('active', 'disabled')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(subject_id) REFERENCES subjects(id),
            FOREIGN KEY(unified_key_id) REFERENCES unified_client_keys(id)
          );

          CREATE TABLE IF NOT EXISTS phone_auth_sessions (
            id TEXT PRIMARY KEY,
            subject_id TEXT NOT NULL,
            phone_hash TEXT NOT NULL,
            device_id TEXT NOT NULL,
            client TEXT NOT NULL CHECK (client = 'medevidence-desktop'),
            auth_method TEXT NOT NULL CHECK (auth_method = 'transition_phone_only'),
            state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
            absolute_expires_at TEXT NOT NULL,
            revoked_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(subject_id) REFERENCES subjects(id),
            FOREIGN KEY(phone_hash) REFERENCES phone_auth_identities(phone_hash)
          );

          CREATE INDEX IF NOT EXISTS idx_phone_auth_sessions_subject_updated
            ON phone_auth_sessions(subject_id, updated_at DESC);

          CREATE TABLE IF NOT EXISTS phone_auth_refresh_tokens (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            prefix TEXT NOT NULL,
            hash TEXT NOT NULL UNIQUE,
            generation INTEGER NOT NULL CHECK (generation >= 0),
            state TEXT NOT NULL CHECK (state IN ('active', 'rotated', 'revoked')),
            expires_at TEXT NOT NULL,
            rotated_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES phone_auth_sessions(id)
          );

          CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_auth_refresh_active_session
            ON phone_auth_refresh_tokens(session_id)
            WHERE state = 'active';

          CREATE INDEX IF NOT EXISTS idx_phone_auth_refresh_session_generation
            ON phone_auth_refresh_tokens(session_id, generation DESC);

          CREATE TABLE IF NOT EXISTS phone_auth_audit_events (
            id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            action TEXT NOT NULL,
            phone_hash TEXT,
            subject_id TEXT,
            session_id TEXT,
            auth_method TEXT,
            outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error')),
            reason_code TEXT,
            created_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_phone_auth_audit_created
            ON phone_auth_audit_events(created_at DESC);
        `);
      },
      logger
    );
  }

  applyMigration(
    db,
    26,
    () => {
      const columns: Array<[string, string]> = [
        ["upstream_failure_origin", "TEXT"],
        ["upstream_failure_kind", "TEXT"],
        ["upstream_failure_stage", "TEXT"],
        ["upstream_transport_code", "TEXT"],
        ["upstream_failure_retry_count", "INTEGER"],
        ["upstream_recovery_attempt_count", "INTEGER"],
        ["upstream_unclassified_additional_attempt_count", "INTEGER"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }
      if (columnExists(db, "request_events", "started_at")) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_request_events_failure_started
            ON request_events(upstream_failure_origin, upstream_failure_kind, started_at DESC)
            WHERE upstream_failure_origin IS NOT NULL;
        `);
      }
    },
    logger
  );

  applyMigration(
    db,
    27,
    () => {
      const columns: Array<[string, string]> = [
        ["requested_reasoning_effort", "TEXT"],
        ["effective_reasoning_effort", "TEXT"],
        ["reasoning_effort_source", "TEXT"],
        ["reasoning_effort_normalized", "INTEGER NOT NULL DEFAULT 0"],
        ["reasoning_effort_normalization_reason", "TEXT"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "request_events", column)) {
          db.exec(`ALTER TABLE request_events ADD COLUMN ${column} ${type}`);
        }
      }
    },
    logger
  );

  applyMigration(db, 28, `
    CREATE TABLE external_subject_registrations (
      provider TEXT NOT NULL,
      external_user_id TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ready', 'creating', 'linked')),
      subject_id TEXT,
      idempotency_key TEXT,
      payload_hash TEXT,
      request_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, external_user_id),
      FOREIGN KEY (subject_id) REFERENCES subjects(id),
      CHECK ((state = 'linked' AND subject_id IS NOT NULL) OR
             (state != 'linked' AND subject_id IS NULL))
    );
    CREATE UNIQUE INDEX idx_external_subject_registration_subject
      ON external_subject_registrations(provider, subject_id)
      WHERE subject_id IS NOT NULL;
    CREATE UNIQUE INDEX idx_external_subject_registration_pending_phone
      ON external_subject_registrations(phone_number) WHERE state != 'linked';
  `, logger);

  if (!eventOnlySchema) applyMigration(db, 29, () => {
    const columns: Array<[string, string]> = [
      ["free_entitlement_id", "TEXT REFERENCES entitlements(id)"],
      ["free_reserved_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["free_policy_snapshot_json", "TEXT"],
      ["free_month_window_start", "TEXT"],
      ["final_free_tokens", "INTEGER"],
      ["final_paid_tokens", "INTEGER"]
    ];
    for (const [column, type] of columns) {
      if (!columnExists(db, "token_reservations", column)) {
        db.exec(`ALTER TABLE token_reservations ADD COLUMN ${column} ${type}`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_token_reservations_free_active
      ON token_reservations(free_entitlement_id, day_window_start, finalized_at, expires_at)
      WHERE free_entitlement_id IS NOT NULL`);
    const now = new Date();
    const paid = db.prepare(`SELECT DISTINCT subject_id FROM entitlements
      WHERE (${paidPlanSql}) AND state IN ('active', 'paused', 'scheduled')
        AND (period_end IS NULL OR period_end > ?)
        AND subject_id IN (SELECT id FROM subjects WHERE state = 'active')`)
      .all(now.toISOString()) as Array<{ subject_id: string }>;
    for (const row of paid) recoverReplacedFreeAllowance(db, row.subject_id, now);
  }, logger);

  applyMigration(
    db,
    30,
    () => {
      // The lifetime "period" window for one-off Free allowances requires the
      // window-kind CHECK to accept it; SQLite cannot ALTER a CHECK, so the
      // table is rebuilt with identical data plus the widened constraint.
      if (tableExists(db, "entitlement_token_windows")) {
        db.exec(`CREATE TABLE entitlement_token_windows_new (
            entitlement_id TEXT NOT NULL,
            window_kind TEXT NOT NULL CHECK (window_kind IN ('minute', 'day', 'month', 'period')),
            window_start TEXT NOT NULL,
            prompt_tokens INTEGER NOT NULL DEFAULT 0,
            completion_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
            estimated_tokens INTEGER NOT NULL DEFAULT 0,
            requests INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(entitlement_id, window_kind, window_start),
            FOREIGN KEY(entitlement_id) REFERENCES entitlements(id)
          )`);
        db.exec(`INSERT INTO entitlement_token_windows_new
          SELECT entitlement_id, window_kind, window_start, prompt_tokens, completion_tokens,
            total_tokens, cached_prompt_tokens, estimated_tokens, requests, updated_at
          FROM entitlement_token_windows`);
        db.exec("DROP TABLE entitlement_token_windows");
        db.exec("ALTER TABLE entitlement_token_windows_new RENAME TO entitlement_token_windows");
        db.exec(`CREATE INDEX IF NOT EXISTS idx_entitlement_token_windows_kind
          ON entitlement_token_windows(entitlement_id, window_kind, window_start DESC)`);
      }
      const result = migrateDailyFreeAllowancesToOnce(db, new Date());
      logger?.info(JSON.stringify({ migration: 30, free_allowances_migrated: result.migrated }));
    },
    logger
  );

  applyMigration(
    db,
    31,
    () => {
      const columns: Array<[string, string]> = [
        ["upstream_user_id", "TEXT"],
        ["upstream_key_id", "TEXT"],
        ["last_error_code", "TEXT"],
        ["last_error_at", "TEXT"]
      ];
      for (const [column, type] of columns) {
        if (!columnExists(db, "external_subject_registrations", column)) {
          db.exec(`ALTER TABLE external_subject_registrations ADD COLUMN ${column} ${type}`);
        }
      }
    },
    logger
  );
  applyMigration(db, 32, `
    CREATE TABLE real_user_issuance_tasks (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_user_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retryable', 'compensating', 'compensation_failed', 'succeeded', 'failed')),
      snapshot_ciphertext TEXT NOT NULL,
      lease_token TEXT, lease_expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(provider, external_user_id)
    );
    CREATE INDEX idx_real_user_issuance_actor_created ON real_user_issuance_tasks(actor_id, created_at DESC);
    ALTER TABLE external_subject_registrations ADD COLUMN compensation_state TEXT NOT NULL DEFAULT 'none'
    CHECK (compensation_state IN ('none', 'pending', 'disabled'));
  `, logger);
  applyMigration(db, 33, `
    ALTER TABLE external_subject_registrations ADD COLUMN released_at TEXT;
    ALTER TABLE external_subject_registrations ADD COLUMN release_reason TEXT;
    ALTER TABLE external_subject_registrations ADD COLUMN release_actor TEXT;
    ALTER TABLE external_subject_registrations ADD COLUMN release_eligible INTEGER NOT NULL DEFAULT 0;
    DROP INDEX idx_external_subject_registration_pending_phone;
    CREATE UNIQUE INDEX idx_external_subject_registration_pending_phone
      ON external_subject_registrations(phone_number) WHERE state != 'linked' AND released_at IS NULL;
    CREATE TABLE billing_provisioning_attempts (
      provider TEXT NOT NULL, external_user_id TEXT NOT NULL, started_at TEXT NOT NULL,
      PRIMARY KEY(provider, external_user_id)
    );
    CREATE TABLE real_user_issuance_tasks_v33 (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_user_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retryable', 'compensating', 'compensation_failed', 'succeeded', 'failed')),
      snapshot_ciphertext TEXT NOT NULL, lease_token TEXT, lease_expires_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, retired_at TEXT
    );
    INSERT INTO real_user_issuance_tasks_v33
      SELECT id, provider, external_user_id, actor_id, state, snapshot_ciphertext, lease_token, lease_expires_at, created_at, updated_at, NULL
      FROM real_user_issuance_tasks;
    DROP TABLE real_user_issuance_tasks;
    ALTER TABLE real_user_issuance_tasks_v33 RENAME TO real_user_issuance_tasks;
    CREATE UNIQUE INDEX idx_real_user_issuance_live_identity ON real_user_issuance_tasks(provider, external_user_id)
      WHERE state != 'failed' AND retired_at IS NULL;
    CREATE INDEX idx_real_user_issuance_actor_created ON real_user_issuance_tasks(actor_id, created_at DESC);
  `, logger);
  applyMigration(db, 34, identityRequestAuditSchema, logger);
  applyMigration(
    db,
    35,
    () => {
      if (!columnExists(db, "request_events", "vision_observation_json")) {
        db.exec("ALTER TABLE request_events ADD COLUMN vision_observation_json TEXT");
      }
    },
    logger
  );
  applyMigration(db, 36, modelCallSchema, logger);
  applyMigration(db, 37, modelCallCapacitySchema, logger);
  const settlementTables = ["token_reservations", "token_windows", "entitlement_token_windows"];
  if (settlementTables.some(table => tableExists(db, table))) {
    if (!settlementTables.every(table => tableExists(db, table))) {
      throw new Error("Migration 38 requires all token accounting tables.");
    }
    applyMigration(db, 38, tokenSettlementSchema, logger);
    applyMigration(db, 39, `CREATE TABLE IF NOT EXISTS token_charge_decisions (
      reservation_id TEXT PRIMARY KEY REFERENCES token_reservations(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK (reason = 'empty_response'),
      state TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'invalidated')),
      decision_json TEXT NOT NULL,
      observed_usage_json TEXT NOT NULL,
      charged_usage_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS token_charge_pending ON token_charge_decisions(reservation_id) WHERE state = 'pending';`, logger);
  }
  if (columnExists(db, "request_events", "started_at") && columnExists(db, "request_events", "duration_ms")) {
    applyMigration(db, 40, `
    CREATE INDEX IF NOT EXISTS idx_request_events_completed_ms ON request_events(
      CAST(ROUND((julianday(started_at) - 2440587.5) * 86400000) AS INTEGER) + MAX(COALESCE(duration_ms, 0), 0)
    );
    `, logger);
  }
  // Permanent 600K TPM floor. Preserve unlimited/higher policies and every
  // other quota field; historical usage and reservation snapshots stay intact.
  applyMigration(db, 41, () => {
    for (const [table, column, jsonPath] of [
      ["plans", "policy_json", "$.tokensPerMinute"],
      ["entitlements", "policy_snapshot_json", "$.tokensPerMinute"],
      ["access_credentials", "rate_json", "$.token.tokensPerMinute"]
    ]) {
      if (!tableExists(db, table)) continue;
      let triggerSql: string | undefined;
      if (table === "plans") {
        const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_plans_policy_immutable'")
          .get() as { sql: string } | undefined;
        if (!trigger?.sql) throw new Error("Migration 41 requires the immutable Plan policy trigger.");
        triggerSql = trigger.sql;
        db.exec("DROP TRIGGER trg_plans_policy_immutable");
      }
      db.prepare(`UPDATE ${table} SET ${column} = json_set(${column}, ?, 600000)
        WHERE json_valid(${column}) AND json_type(${column}, ?) IN ('integer', 'real')
          AND json_extract(${column}, ?) < 600000`).run(jsonPath, jsonPath, jsonPath);
      if (triggerSql) db.exec(triggerSql);
    }
  }, logger);
  if (tableExists(db, "access_credentials")) applyMigration(db, 42, `
    UPDATE access_credentials
       SET rate_json = json_set(rate_json, '$.requestsPerDay', 500)
     WHERE revoked_at IS NULL
       AND json_valid(rate_json)
       AND json_type(rate_json, '$.requestsPerDay') IN ('integer', 'real')
       AND json_extract(rate_json, '$.requestsPerDay') < 500;
  `, logger);
  if (tableExists(db, "subjects") && tableExists(db, "token_reservations")) {
    applyMigration(db, 43, tokenCreditSchema, logger);
  }
  // Extend only the previous standard Desktop model set. Restricted one-model
  // and custom credentials, unrestricted keys, plans and quotas are unchanged.
  if (columnExists(db, "access_credentials", "allowed_public_models_json")) {
    applyMigration(db, 44, `
      UPDATE access_credentials
         SET allowed_public_models_json = '["goldencode","goldencode-d","goldencode-local"]'
       WHERE json_valid(allowed_public_models_json)
         AND json_array_length(allowed_public_models_json) = 2
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode')
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-local');
    `, logger);
    // The long-document model joins the standard Desktop set. Service keys and
    // custom restrictions remain explicit; revoked credentials stay untouched.
    applyMigration(db, 45, `
      UPDATE access_credentials
         SET allowed_public_models_json = '["goldencode","goldencode-d","goldencode-d-long","goldencode-local"]'
       WHERE credential_class IN ('desktop', 'unknown')
         AND revoked_at IS NULL
         AND json_valid(allowed_public_models_json)
         AND json_array_length(allowed_public_models_json) = 3
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode')
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-d')
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-local');
    `, logger);
    // Retire the unused long ID without expanding any credential's access.
    // The existing nonempty-array trigger rejects a sole-long credential.
    applyMigration(db, 46, `
      UPDATE access_credentials
         SET allowed_public_models_json = (
           SELECT json_group_array(value) FROM json_each(allowed_public_models_json)
            WHERE value <> 'goldencode-d-long'
         )
       WHERE json_valid(allowed_public_models_json)
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-d-long');
    `, logger);
    // Add Flash to the standard Desktop set only, including legacy unclassified keys.
    applyMigration(db, 47, `
      UPDATE access_credentials
         SET allowed_public_models_json = '["goldencode","goldencode-d","goldencode-flash","goldencode-local"]'
       WHERE credential_class IN ('desktop', 'unknown') AND revoked_at IS NULL
         AND json_valid(allowed_public_models_json)
         AND json_array_length(allowed_public_models_json) = 3
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode')
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-d')
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json) WHERE value = 'goldencode-local');
    `, logger);
  }
  if (tableExists(db, "billing_events")) applyMigration(db, 48, `
    CREATE TABLE billing_trial_orders (
      order_id TEXT PRIMARY KEY NOT NULL,
      payload_hash TEXT NOT NULL
    );
  `, logger);
  if (tableExists(db, "billing_trial_orders")) applyMigration(db, 49, `
    ALTER TABLE billing_trial_orders ADD COLUMN phone_hash TEXT;
    ALTER TABLE billing_trial_orders ADD COLUMN phone_tail TEXT;
    ALTER TABLE billing_trial_orders ADD COLUMN subject_id TEXT REFERENCES subjects(id);
    ALTER TABLE billing_trial_orders ADD COLUMN registered_at TEXT;
    ALTER TABLE billing_trial_orders ADD COLUMN processed_at TEXT;
    ALTER TABLE billing_trial_orders ADD COLUMN activation_context TEXT CHECK(activation_context IN ('signup','existing'));
    ALTER TABLE billing_trial_orders ADD COLUMN duration TEXT CHECK(duration IN ('1w','1m','3m'));
    ALTER TABLE billing_trial_orders ADD COLUMN daily_tokens INTEGER CHECK(daily_tokens > 0);
    ALTER TABLE billing_trial_orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending','applied','conflict'));
    UPDATE billing_trial_orders AS o SET status='applied', subject_id=e.subject_id,
      duration=json_extract(e.metadata_json,'$.duration'), daily_tokens=json_extract(e.metadata_json,'$.daily_tokens'),
      registered_at=e.created_at, processed_at=e.applied_at
      FROM billing_events e WHERE e.idempotency_key='shop_trial:order:' || o.order_id AND e.status='applied';
    CREATE INDEX idx_trial_orders_pending_phone ON billing_trial_orders(phone_hash) WHERE status='pending';
    CREATE INDEX idx_trial_orders_subject ON billing_trial_orders(subject_id);
  `, logger);
  if (columnExists(db, "access_credentials", "allowed_public_models_json")) {
    // Extend the previous standard Desktop set, including legacy unclassified keys.
    applyMigration(db, 50, `
      UPDATE access_credentials
         SET allowed_public_models_json = '["goldencode","goldencode-d","goldencode-flash","medcode-m","goldencode-local"]'
       WHERE credential_class IN ('desktop', 'unknown') AND revoked_at IS NULL
         AND json_valid(allowed_public_models_json)
         AND json_array_length(allowed_public_models_json) = 4
         AND (SELECT count(DISTINCT value) FROM json_each(allowed_public_models_json)
               WHERE value IN ('goldencode','goldencode-d','goldencode-flash','goldencode-local')) = 4;
    `, logger);
    applyMigration(db, 51, `
      UPDATE access_credentials
         SET allowed_public_models_json = '["goldencode","goldencode-d","goldencode-flash","medcode-m","medcode-x","goldencode-local"]'
       WHERE credential_class IN ('desktop', 'unknown') AND revoked_at IS NULL
         AND json_valid(allowed_public_models_json)
         AND json_array_length(allowed_public_models_json) = 5
         AND (SELECT count(DISTINCT value) FROM json_each(allowed_public_models_json)
               WHERE value IN ('goldencode','goldencode-d','goldencode-flash','medcode-m','goldencode-local')) = 5;
    `, logger);
    // Rename only existing grants. Keep the first occurrence for mixed old/new lists.
    applyMigration(db, 52, `
      UPDATE access_credentials
         SET allowed_public_models_json = (
           SELECT json_group_array(model) FROM (
             SELECT CASE WHEN value IN ('goldencode','goldencode-d','goldencode-flash','goldencode-local')
                         THEN 'medcode' || substr(value, 11) ELSE value END AS model
               FROM json_each(allowed_public_models_json)
              GROUP BY model ORDER BY min(key)
           )
         )
       WHERE revoked_at IS NULL AND json_valid(allowed_public_models_json)
         AND EXISTS (SELECT 1 FROM json_each(allowed_public_models_json)
                      WHERE value IN ('goldencode','goldencode-d','goldencode-flash','goldencode-local'));
    `, logger);
  }
  if (!eventOnlySchema) applyMigration(db, 53, deviceAuthorizationSchema, logger);
  if (!eventOnlySchema) applyMigration(db, 54, `
    CREATE TABLE device_grant_sessions (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES phone_auth_sessions(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL REFERENCES device_grants(id)
    );
    CREATE INDEX idx_device_grant_sessions_grant ON device_grant_sessions(grant_id);
    CREATE TRIGGER revoke_device_grant_sessions AFTER UPDATE OF revoked_at ON device_grants
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      UPDATE phone_auth_refresh_tokens SET state='revoked'
        WHERE state='active' AND session_id IN
          (SELECT session_id FROM device_grant_sessions WHERE grant_id=NEW.id);
      UPDATE phone_auth_sessions SET state='revoked',
        revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ', NEW.revoked_at / 1000.0, 'unixepoch'),
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', NEW.revoked_at / 1000.0, 'unixepoch')
        WHERE state='active' AND id IN
          (SELECT session_id FROM device_grant_sessions WHERE grant_id=NEW.id);
    END;
  `, logger);
  if (tableExists(db, "billing_trial_orders")) applyMigration(db, 55, `
    ALTER TABLE billing_trial_orders ADD COLUMN total_tokens INTEGER
      CHECK(total_tokens IS NULL OR (duration IS '1w' AND daily_tokens IS NULL AND total_tokens = 30000000));
  `, logger);
  if (!eventOnlySchema) applyMigration(db, 56, `
    CREATE TABLE device_accounts (
      subject_id TEXT PRIMARY KEY NOT NULL REFERENCES subjects(id),
      switched_at INTEGER NOT NULL,
      rate_key TEXT NOT NULL,
      v2_user_id TEXT NOT NULL UNIQUE,
      exempt INTEGER NOT NULL DEFAULT 0 CHECK(exempt IN (0,1))
    );
    CREATE TABLE device_credentials (
      digest TEXT PRIMARY KEY NOT NULL,
      grant_id TEXT NOT NULL REFERENCES device_grants(id),
      key_id TEXT NOT NULL REFERENCES unified_client_keys(id),
      credential_id TEXT NOT NULL REFERENCES access_credentials(id),
      purpose TEXT NOT NULL CHECK(purpose IN ('resolve','gateway','medevidence')),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX idx_device_credentials_expiry ON device_credentials(expires_at);
    CREATE TABLE device_model_calls (
      grant_id TEXT NOT NULL REFERENCES device_grants(id),
      call_id TEXT NOT NULL,
      PRIMARY KEY(grant_id, call_id)
    );
  `, logger);
  if (tableExists(db, "billing_trial_orders")) applyMigration(db, 57, `
    CREATE TABLE billing_plan_reservations (
      reservation_id TEXT PRIMARY KEY NOT NULL,
      phone_hash TEXT NOT NULL,
      phone_tail TEXT NOT NULL,
      plan_id TEXT NOT NULL REFERENCES plans(id),
      duration TEXT NOT NULL CHECK(duration IN ('1w','1m','3m','6m')),
      registered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','conflict')),
      processed_at TEXT,
      subject_id TEXT REFERENCES subjects(id),
      entitlement_id TEXT UNIQUE REFERENCES entitlements(id)
    );
    CREATE UNIQUE INDEX idx_pending_plan_phone ON billing_plan_reservations(phone_hash) WHERE status='pending';
  `, logger);
}

export function migrateClientEventsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  applyMigration(
    db,
    1,
    `
      CREATE TABLE IF NOT EXISTS client_message_events (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        agent TEXT,
        provider_id TEXT,
        model_id TEXT,
        engine TEXT,
        text TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        app_name TEXT,
        app_version TEXT,
        created_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        UNIQUE(subject_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_client_message_events_received_at
        ON client_message_events(received_at);

      CREATE INDEX IF NOT EXISTS idx_client_message_events_subject_received
        ON client_message_events(subject_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_message_events_credential_received
        ON client_message_events(credential_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_message_events_session_received
        ON client_message_events(session_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_message_events_text_sha256
        ON client_message_events(text_sha256);
    `
  );

  applyMigration(
    db,
    2,
    `
      CREATE TABLE IF NOT EXISTS client_diagnostic_events (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        session_id TEXT,
        message_id TEXT,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        method TEXT,
        path TEXT,
        duration_ms INTEGER,
        http_status INTEGER,
        error_code TEXT,
        error_message TEXT,
        metadata_json TEXT NOT NULL,
        app_name TEXT,
        app_version TEXT,
        created_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        UNIQUE(subject_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_client_diagnostic_events_received_at
        ON client_diagnostic_events(received_at);

      CREATE INDEX IF NOT EXISTS idx_client_diagnostic_events_subject_received
        ON client_diagnostic_events(subject_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_diagnostic_events_credential_received
        ON client_diagnostic_events(credential_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_diagnostic_events_session_received
        ON client_diagnostic_events(session_id, received_at);

      CREATE INDEX IF NOT EXISTS idx_client_diagnostic_events_action_received
        ON client_diagnostic_events(action, received_at);
    `
  );

  applyMigration(
    db,
    3,
    () => {
      if (!columnExists(db, "client_diagnostic_events", "tool_call_id")) {
        db.exec("ALTER TABLE client_diagnostic_events ADD COLUMN tool_call_id TEXT");
      }
      if (!columnExists(db, "client_diagnostic_events", "provider_id")) {
        db.exec("ALTER TABLE client_diagnostic_events ADD COLUMN provider_id TEXT");
      }
      if (!columnExists(db, "client_diagnostic_events", "model_id")) {
        db.exec("ALTER TABLE client_diagnostic_events ADD COLUMN model_id TEXT");
      }
      if (!columnExists(db, "client_diagnostic_events", "mono_ms")) {
        db.exec("ALTER TABLE client_diagnostic_events ADD COLUMN mono_ms REAL");
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_client_diag_session_message
          ON client_diagnostic_events(session_id, message_id, received_at);

        CREATE INDEX IF NOT EXISTS idx_client_diag_category_action
          ON client_diagnostic_events(category, action, status, received_at DESC);

        CREATE INDEX IF NOT EXISTS idx_client_diag_tool_call
          ON client_diagnostic_events(tool_call_id, received_at DESC)
          WHERE tool_call_id IS NOT NULL;
      `);
    }
  );

  applyMigration(
    db,
    4,
    `
      CREATE INDEX IF NOT EXISTS idx_client_diag_metadata_client_turn
        ON client_diagnostic_events(json_extract(metadata_json, '$.client_turn_id'), received_at DESC)
        WHERE json_extract(metadata_json, '$.client_turn_id') IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_client_diag_metadata_turn_code
        ON client_diagnostic_events(json_extract(metadata_json, '$.turn_code'), received_at DESC)
        WHERE json_extract(metadata_json, '$.turn_code') IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_client_diag_metadata_gateway_request
        ON client_diagnostic_events(json_extract(metadata_json, '$.gateway_request_id'), received_at DESC)
        WHERE json_extract(metadata_json, '$.gateway_request_id') IS NOT NULL;
    `
  );

  applyMigration(db, 5, `
    CREATE TABLE client_support_reports (
      report_id TEXT PRIMARY KEY,
      failure_id TEXT NOT NULL,
      subject_id TEXT,
      content_hash TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      has_diagnostics INTEGER NOT NULL CHECK(has_diagnostics IN (0, 1)),
      received_at INTEGER NOT NULL
    );
    CREATE INDEX idx_client_support_received ON client_support_reports(received_at);
    CREATE INDEX idx_client_support_subject ON client_support_reports(subject_id, received_at);
    CREATE INDEX idx_client_support_failure ON client_support_reports(failure_id, received_at);
  `);
}

function migrateLegacyUpstreamAccountSchema(db: DatabaseSync): void {
  if (tableExists(db, "subscriptions") && !tableExists(db, "upstream_accounts")) {
    db.exec("ALTER TABLE subscriptions RENAME TO upstream_accounts");
  }
  if (columnExists(db, "sessions", "subscription_id")) {
    db.exec("ALTER TABLE sessions RENAME COLUMN subscription_id TO upstream_account_id");
  }
  if (columnExists(db, "request_events", "subscription_id")) {
    db.exec("ALTER TABLE request_events RENAME COLUMN subscription_id TO upstream_account_id");
  }
}
