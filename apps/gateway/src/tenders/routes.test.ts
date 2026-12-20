import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { issueAccessCredential, type ProviderAdapter } from "@codex-gateway/core";
import { createSqliteStore } from "@codex-gateway/store-sqlite";
import { buildGateway } from "../index.js";

const jpeg = Buffer.from([255, 216, 0, 255, 217]);
function library(path: string, extra: boolean) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE documents(doc TEXT, serial INTEGER, cat TEXT, lot TEXT);
    CREATE TABLE pages(doc TEXT, p INTEGER, body TEXT, captions TEXT);
    CREATE TABLE images(doc TEXT, p INTEGER, k INTEGER, jpeg BLOB);
    INSERT INTO documents VALUES ('设备-18',18,'设备','A/1');
    INSERT INTO pages VALUES ('设备-18',249,'话 筒 | ＡＢＣ断频','["现场","展台效果图"]');
    INSERT INTO pages VALUES ('设备-18',251,'${"场 地 ".repeat(100)}BJJQ-2026\n展位 | 12 m²','[]');
  `);
  db.prepare("INSERT INTO images VALUES ('设备-18',249,2,?)").run(jpeg);
  if (extra) db.exec("INSERT INTO pages VALUES ('设备-18',250,'备用接收机','[]')");
  db.close();
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "tender-"));
  const select = (name: string) => writeFileSync(join(directory, "CURRENT"), name);
  library(join(directory, "a.sqlite"), false);
  select("a.sqlite");
  const identity = createSqliteStore({ path: ":memory:" });
  const keys = ["a", "a", "b", "c"].map(subjectId => {
    identity.upsertSubject({ id: subjectId, label: subjectId, state: "active", createdAt: new Date() });
    const key = issueAccessCredential({ subjectId, scope: "code", label: "test", expiresAt: new Date(Date.now() + 60000) });
    identity.insertAccessCredential(key.record);
    return key.token;
  });
  const provider: ProviderAdapter = {
    kind: "fake", health: async () => ({ state: "healthy", checkedAt: new Date() }),
    async *message() { yield { type: "completed" }; }
  };
  const acquire = vi.fn(() => ({ release() {} }));
  const app = buildGateway({
    provider, tenderDirectory: directory, sessionStore: identity, authMode: "credential", rateLimiter: { acquire },
    logger: false, phoneAuthService: null, clientEventsStore: null, imagingService: null, aipalService: null,
    panechoService: null, echonetService: null, echonextService: null, alphafold3Service: null,
    documentEvidence: {}, subtitleService: {}
  });
  const call = (action: string, payload: object, key = 0) => app.inject({
    method: "POST", url: "/gateway/tenders/v1/" + action, payload,
    headers: key < 0 ? {} : { authorization: "Bearer " + keys[key] }
  });
  async function close() {
    await app.close();
    rmSync(directory, { recursive: true });
  }
  return { identity, acquire, call, directory, select, close };
}

const doc = "设备-18";
const image = { doc, p: 249, k: 2 };
const search = { groups: [["话筒", "麦克风"], ["abc断频"]], cat: "设备" };

it("looks up pages and original JPEGs without using the model limiter or recording model requests", async () => {
  const { call, identity, acquire, close } = setup();
  try {
    expect((await call("search", search, -1)).statusCode).toBe(401);
    expect((await call("search", search)).json()).toMatchObject({ total: 1, hits: [{ doc, p: 249, lot: "A/1" }] });
    const area = await call("search", { groups: [["12m2"]] });
    expect(area.json().hits[0].snippet).toContain("BJJQ-2026\n展位 | 12 m²");
    expect((await call("search", { ...search, offset: 1 })).json()).toEqual({ total: 1, hits: [] });
    expect((await call("search", { ...search, cat: "搭建" })).json().total).toBe(0);
    expect((await call("search", { groups: [["展台"]], field: "caption" })).json().hits[0]).toMatchObject(image);
    expect((await call("read", { doc, pages: [249] })).json().pages[0].body).toBe("话 筒 | ＡＢＣ断频");
    const result = await call("image", image);
    expect(result.headers["content-type"]).toBe("image/jpeg");
    expect(result.rawPayload).toEqual(jpeg);
    expect((await call("image", { ...image, k: 0 })).statusCode).toBe(400);
    expect((await call("image", { ...image, k: 3 })).statusCode).toBe(404);
    expect((await call("read", { doc, pages: [1, 2, 3, 4] })).statusCode).toBe(400);
    expect(acquire).not.toHaveBeenCalled();
    expect(identity.listRequestEvents({ limit: 10 })).toHaveLength(0);
  } finally { await close(); }
});

it("shares three slots across keys for one subject and eight across the process", async () => {
  const { call, close } = setup();
  try {
    const results = await Promise.all([
      call("search", search), call("image", image), call("image", image, 1), call("read", { doc, pages: [249] }, 1),
      ...[2, 2, 2, 3, 3, 3].map(i => call("search", search, i))
    ]);
    expect(results.map(r => r.statusCode)).toEqual([200, 200, 200, 429, 200, 200, 200, 200, 200, 429]);
    expect(results[3]!.json()).toEqual({ code: "tender_busy" });
    expect(results[3]!.headers["retry-after"]).toBe("1");
    expect((await call("search", search)).statusCode).toBe(200);
  } finally { await close(); }
});

it("switches and rolls back CURRENT without changing page references", async () => {
  const { call, directory, select, close } = setup();
  const read = () => call("read", { doc, pages: [249, 250] });
  try {
    expect((await read()).statusCode).toBe(404);
    library(join(directory, "b.sqlite"), true);
    select("b.sqlite");
    expect((await read()).json().pages[1].body).toBe("备用接收机");
    select("a.sqlite");
    expect((await read()).statusCode).toBe(404);
    expect((await call("image", image)).rawPayload).toEqual(jpeg);
  } finally { await close(); }
});
