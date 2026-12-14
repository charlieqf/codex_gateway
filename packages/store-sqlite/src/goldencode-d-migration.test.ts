import { describe, expect, it } from "vitest";
import { issueAccessCredential, type CredentialClass } from "@codex-gateway/core";
import { createSqliteStore } from "./index.js";
import { migrateGatewaySchema } from "./migrations.js";

describe("DeepSeek model entitlement migration", () => {
  it("extends only the old standard set, preserves all other fields and is idempotent", () => {
    const store = createSqliteStore({ path: ":memory:" });
    const now = new Date("2026-10-23T00:00:00Z");
    try {
      store.upsertSubject({ id: "migration-test", label: "Migration test", state: "active", createdAt: now });
      const allowlists = [["goldencode", "goldencode-local"], ["goldencode-local", "goldencode"],
        ["goldencode"], ["goldencode-local"], ["goldencode", "custom"], null];
      for (const [i, models] of allowlists.entries()) {
        const issued = issueAccessCredential({ subjectId: "migration-test", scope: "code", label: String(i), now,
          expiresAt: new Date("2027-01-01T00:00:00Z"), allowedPublicModels: models,
          knownPublicModelIds: ["goldencode", "goldencode-local", "custom"] });
        store.insertAccessCredential(issued.record);
      }
      const rows = () => store.database.prepare("SELECT * FROM access_credentials ORDER BY label").all();
      const before = rows();
      store.database.exec("DELETE FROM schema_migrations WHERE version=44");
      migrateGatewaySchema(store.database);
      const after = rows();
      for (let i = 0; i < after.length; i++) {
        expect(after[i]).toEqual({ ...before[i], allowed_public_models_json: i < 2
          ? '["goldencode","goldencode-d","goldencode-local"]' : before[i].allowed_public_models_json });
      }
      migrateGatewaySchema(store.database);
      expect(rows()).toEqual(after);
      expect(store.database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); }
  });
});

describe.each([
  [45, "goldencode-d-long", []],
  [47, "goldencode-flash", []],
  [50, "medcode-m", ["goldencode-flash"]],
  [51, "medcode-x", ["goldencode-flash", "medcode-m"]]
] as const)("Desktop model migration %i (%s)", (version, model, extra) => {
  it("extends standard Desktop credentials only, preserves other fields and is idempotent", () => {
    const store = createSqliteStore({ path: ":memory:" });
    const now = new Date("2026-11-15T00:00:00Z");
    const cloud = ["goldencode", "goldencode-d", ...extra];
    const standard = [...cloud, "goldencode-local"];
    const extended = [...cloud, model, "goldencode-local"];
    const cases: Array<{ kind: CredentialClass; models: string[] | null; extend?: boolean; revoked?: boolean }> = [
      { kind: "desktop", models: standard, extend: true },
      { kind: "desktop", models: [...standard].reverse(), extend: true },
      { kind: "unknown", models: standard, extend: true },
      { kind: "service", models: standard },
      { kind: "operator", models: standard },
      { kind: "desktop", models: ["goldencode-d"] },
      { kind: "desktop", models: ["goldencode", "goldencode-d", "custom"] },
      { kind: "desktop", models: null },
      { kind: "desktop", models: standard, revoked: true },
      { kind: "desktop", models: extended }
    ];
    try {
      store.upsertSubject({ id: "long-migration", label: "Long migration", state: "active", createdAt: now });
      for (const [i, item] of cases.entries()) {
        const issued = issueAccessCredential({ subjectId: "long-migration", scope: "code", label: String(i).padStart(2, "0"), now,
          expiresAt: new Date("2027-01-01T00:00:00Z"), credentialClass: item.kind, allowedPublicModels: item.models,
          rate: { requestsPerMinute: 17, concurrentRequests: 2, token: {
            tokensPerMinute: null, tokensPerDay: null, tokensPerMonth: null, tokensTotal: null,
            maxPromptTokensPerRequest: 12345, maxTotalTokensPerRequest: null,
            reserveTokensPerRequest: 8192, missingUsageCharge: "estimate"
          } },
          knownPublicModelIds: [...extended, "custom"] });
        store.insertAccessCredential(issued.record);
        if (item.revoked) store.revokeAccessCredentialByPrefix(issued.record.prefix, now);
      }
      const rows = () => store.database.prepare("SELECT * FROM access_credentials ORDER BY label").all();
      const before = rows();
      store.database.prepare("DELETE FROM schema_migrations WHERE version=?").run(version);
      migrateGatewaySchema(store.database);
      const after = rows();
      for (const [i, row] of after.entries()) {
        expect(row).toEqual({ ...before[i], allowed_public_models_json: cases[i].extend
          ? JSON.stringify(extended) : before[i].allowed_public_models_json });
      }
      migrateGatewaySchema(store.database);
      expect(rows()).toEqual(after);
      expect(store.database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); }
  });
});

describe("MedCode ID migration", () => {
  it("renames grants without expanding restricted credentials or duplicating aliases", () => {
    const store = createSqliteStore({ path: ":memory:" });
    const now = new Date("2026-12-15T00:00:00Z");
    try {
      store.upsertSubject({ id: "rename", label: "Rename", state: "active", createdAt: now });
      const lists = [["goldencode", "goldencode-d", "goldencode-flash", "goldencode-local", "medcode-m", "medcode-x"],
        ["custom", "goldencode-d", "medcode-d"], ["goldencode-local"], null];
      for (const [i, list] of lists.entries()) {
        store.insertAccessCredential(issueAccessCredential({
          subjectId: "rename", scope: "code", label: String(i), credentialClass: i === 1 ? "service" : "desktop",
          now, expiresAt: new Date("2027-01-01T00:00:00Z"), allowedPublicModels: list, knownPublicModelIds: list ?? []
        }).record);
      }
      const rows = () => store.database.prepare("SELECT * FROM access_credentials ORDER BY label").all();
      const before = rows();
      store.database.exec("DELETE FROM schema_migrations WHERE version=52");
      migrateGatewaySchema(store.database);
      const expected = [["medcode", "medcode-d", "medcode-flash", "medcode-local", "medcode-m", "medcode-x"],
        ["custom", "medcode-d"], ["medcode-local"], null];
      expect(rows()).toEqual(before.map((row, i) => ({ ...row,
        allowed_public_models_json: expected[i] ? JSON.stringify(expected[i]) : null })));
    } finally { store.close(); }
  });
});

describe("Retired long model migration", () => {
  it("removes only the retired permission across classes and preserves quotas and revocation", () => {
    const store = createSqliteStore({ path: ":memory:" });
    const now = new Date("2026-11-15T00:00:00Z");
    try {
      store.upsertSubject({ id: "retire-long", label: "Retire long", state: "active", createdAt: now });
      const cases: Array<{ kind: CredentialClass; models: string[] | null; revoked?: boolean }> = [
        { kind: "desktop", models: ["goldencode", "goldencode-d", "goldencode-d-long", "goldencode-local"] },
        { kind: "service", models: ["goldencode-d-long", "goldencode-d"] },
        { kind: "unknown", models: ["goldencode-d", "goldencode-d-long"], revoked: true },
        { kind: "operator", models: ["custom", "goldencode-d-long"] },
        { kind: "desktop", models: ["goldencode-d"] },
        { kind: "service", models: null }
      ];
      for (const [i, item] of cases.entries()) {
        const issued = issueAccessCredential({ subjectId: "retire-long", label: String(i), scope: "code", now,
          expiresAt: new Date("2027-01-01T00:00:00Z"),
          credentialClass: item.kind, allowedPublicModels: item.models,
          knownPublicModelIds: ["goldencode", "goldencode-d", "goldencode-d-long", "goldencode-local", "custom"],
          rate: { requestsPerMinute: 17, concurrentRequests: 2 } });
        store.insertAccessCredential(issued.record);
        if (item.revoked) store.revokeAccessCredentialByPrefix(issued.record.prefix, now);
      }
      const rows = () => store.database.prepare("SELECT * FROM access_credentials ORDER BY label").all();
      const before = rows();
      store.database.exec("DELETE FROM schema_migrations WHERE version=46");
      migrateGatewaySchema(store.database);
      expect(rows()).toEqual(before.map((row, i) => ({ ...row, allowed_public_models_json: cases[i].models
        ? JSON.stringify(cases[i].models!.filter(model => model !== "goldencode-d-long")) : null })));
      const after = rows(); migrateGatewaySchema(store.database); expect(rows()).toEqual(after);
      expect(store.database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); }
  });
  it("never turns a sole retired-model permission into unrestricted access", () => {
    const store = createSqliteStore({ path: ":memory:" });
    try {
      store.upsertSubject({ id: "sole-long", label: "Sole long", state: "active", createdAt: new Date() });
      const issued = issueAccessCredential({ subjectId: "sole-long", scope: "code", label: "Sole long",
        expiresAt: new Date("2027-01-01T00:00:00Z"),
        allowedPublicModels: ["goldencode-d-long"], knownPublicModelIds: ["goldencode-d-long"] });
      store.insertAccessCredential(issued.record);
      store.database.exec("DELETE FROM schema_migrations WHERE version=46");
      expect(() => migrateGatewaySchema(store.database)).toThrow("allowed_public_models_json is invalid");
      expect(store.database.prepare("SELECT allowed_public_models_json FROM access_credentials").get())
        .toMatchObject({ allowed_public_models_json: '["goldencode-d-long"]' });
    } finally { store.close(); }
  });
});
