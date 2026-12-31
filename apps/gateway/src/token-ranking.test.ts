import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import Fastify from "fastify";
import { extractBillingAdminTokenPrefix, issueBillingAdminToken } from "@codex-gateway/core";
import { createSqliteStore } from "@codex-gateway/store-sqlite";
import { registerBillingAdminRoutes } from "./billing-admin.js";
import { expect, it } from "vitest";
import {
  collectRankings,
  periodsForExport,
  readRoster,
} from "./token-ranking-data.js";
import { rankingWorkbook } from "./token-ranking-workbook.js";

it("accepts the ranking reader only on its export route and honors revocation", async () => {
  const store = createSqliteStore({ path: ":memory:" });
  const app = Fastify();
  try {
    const reader = issueBillingAdminToken({
      label: "ranking reader", kind: "test", rankingOnly: true,
      expiresAt: new Date(Date.now() + 86400000)
    });
    store.insertBillingAdminToken(reader.record);
    registerBillingAdminRoutes(app, { access: null, tokenMode: "db", tokenStore: store });
    const base = "/gateway/admin/billing/v1";
    const headers = { authorization: `Bearer ${reader.token}` };
    const exportRequest = () => app.inject({ method: "POST", url: base + "/token-ranking.xlsx", headers, payload: { periods: [] } });
    expect(extractBillingAdminTokenPrefix(reader.token)).toBeNull();
    expect((await exportRequest()).statusCode).toBe(400);
    expect((await app.inject({ url: base + "/usage", headers })).statusCode).toBe(403);
    const dashboard = { method: "POST" as const, url: base + "/token-dashboard/query", payload: {} };
    expect((await app.inject(dashboard)).statusCode).toBe(401);
    expect((await app.inject({ ...dashboard, headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: base + "/subjects", headers, payload: {} })).statusCode).toBe(403);
    store.revokeBillingAdminTokenByPrefix(reader.record.prefix);
    expect((await exportRequest()).statusCode).toBe(401);
  } finally {
    await app.close();
    store.close();
  }
});

it("uses Beijing request dates, joins settlements by either identifier, and preserves unknown and tied accounts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranking-"));
  const path = join(dir, "fixture.db");
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE subjects (id TEXT PRIMARY KEY,phone_number TEXT,external_user_id TEXT);
      CREATE TABLE external_subject_registrations (subject_id TEXT,phone_number TEXT,state TEXT);
      CREATE TABLE request_events(request_id TEXT PRIMARY KEY,subject_id TEXT,started_at TEXT,public_model_id TEXT,client_session_id TEXT,reservation_id TEXT,total_tokens INTEGER,estimated_tokens INTEGER);
      CREATE TABLE token_reservations(id TEXT PRIMARY KEY,request_id TEXT UNIQUE,subject_id TEXT,created_at TEXT,finalized_at TEXT,final_usage_source TEXT,final_total_tokens INTEGER);
      INSERT INTO subjects VALUES ('a','+8613800000001',NULL),('b','13800000002',NULL),('c','13800000003',NULL);
      INSERT INTO request_events VALUES
        ('old','a','2026-11-22T15:59:59.999Z','m','one',NULL,100,0),
        ('q1','a','2026-11-22T16:00:00.000Z','m','one',NULL,10,0),
        ('q2','a','2026-11-29T15:59:59.999Z','m','one','r2',NULL,0),
        ('q3','b','2026-11-24T00:00:00.000Z','m',NULL,NULL,NULL,12),
        ('next','b','2026-11-29T16:00:00.000Z','m','s',NULL,100,0);
      INSERT INTO token_reservations VALUES
        ('r1','q1','a','2026-11-22T16:00:00.000Z','done','provider',10),
        ('r2','q2','a','2026-11-29T16:00:00.000Z','done','estimate',2),
        ('r3','orphan','a','2026-11-26T14:00:00.000Z','done','reserve',5);
    `);
    db.close();
    const roster = readRoster(
      "姓名\t手机号\t备注\t部门\n甲\t13800000001\t\t研发部\n乙\t13800000002\t\t运营部\n丙\t13800000003\n未知\t13800000004\t\t市场部\n无手机\t",
    );
    const periods = periodsForExport(
      [{ from: "2026-11-23", to: "2026-11-29" }],
      Date.UTC(2026, 11, 1),
    );
    const reports = collectRankings(path, roster, periods);
    expect(reports[0]).toMatchObject({
      tokens: 24,
      calls: 3,
      sessions: 1,
      ledgerTokens: 15,
      unmatchedTokens: 5,
      outsideTokens: 2,
      missingSession: 1,
    });
    const file = await rankingWorkbook(reports);
    const read = new ExcelJS.Workbook();
    await read.xlsx.load(
      file as unknown as Parameters<typeof read.xlsx.load>[0],
    );
    const sheet = read.worksheets[0];
    expect(["H6", "H7", "H8", "H9", "H10"].map((addr) => sheet.getCell(addr).value))
      .toEqual(["部门", "研发部", "运营部", null, "市场部"]);
    expect(
      ["A7", "A8", "A9", "A10", "C10"].map((addr) => sheet.getCell(addr).value),
    ).toEqual([1, 1, "—", "未匹配", null]);
    expect(sheet.getCell("C11").value).toEqual({
      formula: "SUM(C7:C10)",
      result: 24,
    });
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true });
  }
});
it("leaves the department blank for a legacy roster", () => {
  expect(readRoster("姓名\t手机号\n甲\t13800000001")[0].department).toBeNull();
});
it("rejects impossible dates, a partial Beijing day and repeated periods", () => {
  const now = Date.parse("2026-11-30T16:01:00Z");
  const p = { from: "2026-11-01", to: "2026-11-30" };
  expect(periodsForExport([p], now)).toEqual([p]);
  for (const windows of [
    [{ ...p, to: "2026-12-01" }],
    [{ ...p, from: "2026-02-30" }],
    [p, p],
  ])
    expect(() => periodsForExport(windows, now)).toThrow();
});
