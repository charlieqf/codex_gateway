import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import {
  modelCallSchema,
  modelCallCapacitySchema,
  SqliteModelCalls,
} from "../../../packages/store-sqlite/src/model-calls.js";
import {
  registerModelCallRecovery,
  modelCallHeader,
  modelCallContractHeader,
} from "./model-call-recovery.js";
import { setupSseResponse } from "./http/sse.js";
import type { GatewayRequestContext } from "./http/context.js";
import { createSqliteStore } from "@codex-gateway/store-sqlite";
import { buildGateway } from "./index.js";
import { issueAccessCredential, type ProviderAdapter } from "@codex-gateway/core";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

function credentialGateway(provider: ProviderAdapter, requestsPerMinute = 30, now = () => new Date()) {
  const store = createSqliteStore({ path: ":memory:" });
  store.upsertSubject({ id: "recovery-subject", label: "Recovery test", state: "active", createdAt: now() });
  const issued = issueAccessCredential({
    subjectId: "recovery-subject", label: "Recovery test", scope: "code",
    now: now(), expiresAt: new Date(now().getTime() + 86_400_000),
    rate: { requestsPerMinute, concurrentRequests: 1 },
  });
  store.insertAccessCredential(issued.record);
  const app = buildGateway({ authMode: "credential", logger: false, sessionStore: store, provider, now });
  cleanup.push(() => app.close());
  return { app, store, headers: { authorization: `Bearer ${issued.token}` } };
}

const modelPayload = { model: "medcode", stream: true, messages: [{ role: "user", content: "hello" }] };
const newCallId = () => `${Date.now()}_${randomUUID()}`;

function fixture(
  db = new DatabaseSync(":memory:"),
  now = Date.now,
  gate?: { entered(): void; wait: Promise<void> },
) {
  if (
    !db.prepare("SELECT name FROM sqlite_master WHERE name='model_calls'").get()
  )
    db.exec(modelCallSchema + modelCallCapacitySchema);
  const app = Fastify();
  const store = new SqliteModelCalls(db);
  app.addHook("onRequest", async (request, reply) => {
    if (!request.headers.authorization) return reply.code(401).send();
    request.gatewayContext = {
      subject: { id: request.headers.authorization },
      scope: "code",
    } as GatewayRequestContext;
    reply.header("x-request-id", request.id);
  });
  registerModelCallRecovery(app, store, now);
  const calls = { count: 0 };
  app.post("/v1/chat/completions", async (request, reply) => {
    calls.count++;
    reply.header("x-medcode-accepted-artifact-contract-version", "1");
    gate?.entered();
    await gate?.wait;
    if ((request.body as { stream?: boolean }).stream) {
      const stream = setupSseResponse(reply);
      stream.writeData({ choices: [{ delta: { content: "original" } }] });
      stream.writeDone();
      stream.end();
      return;
    }
    return { choices: [{ message: { content: "original" } }] };
  });
  cleanup.push(() => app.close());
  return { app, store, db, calls };
}

describe("durable model call recovery", () => {
  it("counts a strict-tool repair within the original receipt and deadline", async () => {
    let calls = 0, entered!: () => void, release!: () => void;
    let enteredFirst!: () => void, releaseFirst!: () => void;
    let now = new Date();
    const firstStarted = new Promise<void>(resolve => { enteredFirst = resolve; });
    const firstWait = new Promise<void>(resolve => { releaseFirst = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const f = credentialGateway({ kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() {
        if (++calls === 1) { enteredFirst(); await firstWait; yield { type: "completed" }; return; }
        entered(); await wait;
        yield { type: "message_delta", text: JSON.stringify({ type: "tool_calls",
          tool_calls: [{ name: "test_tool", arguments: { value: "ok" } }] }) };
        yield { type: "completed" };
      } }, 30, () => now);
    const id = newCallId();
    const post = f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id, "x-medcode-request-timeout-ms": "900000" },
      payload: { ...modelPayload, stream: false, tool_choice: "required", tools: [{ type: "function",
        function: { name: "test_tool", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } } }] }
    }).then(r => r);
    await firstStarted;
    try {
      const original = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).json().progress;
      expect(original.attempt_index).toBe(1);
      now = new Date(now.getTime() + 1000);
      releaseFirst();
      await started;
      const receipt = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).json();
      expect(receipt.progress).toMatchObject({ phase: "waiting_upstream", attempt_index: 2, last_model_activity_at: null });
      expect(receipt.progress.started_at).toBe(original.started_at);
      expect(receipt.progress.deadline_at).toBe(original.deadline_at);
    } finally { releaseFirst(); release(); await post; }
    const response = await post;
    expect(response.json().choices[0].message.tool_calls).toHaveLength(1);
    expect(calls).toBe(2);
    expect((await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).json().progress).toBeUndefined();
  });

  it.each([true, false])("exposes isolated running progress and removes it at terminal state (stream=%s)", async (stream) => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const f = credentialGateway({ kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message(input) {
        input.onModelProgress?.("reasoning");
        entered(); await wait;
        yield { type: "message_delta", text: "original" }; yield { type: "completed" };
      } });
    const id = newCallId();
    const post = f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id, "x-medcode-request-timeout-ms": "900000" },
      payload: { ...modelPayload, stream } }).then(r => r);
    await started;
    try {
      const get = () => f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers });
      const receipt = (await get()).json();
      expect(receipt).toMatchObject({ state: "running", version: 1,
        progress: { phase: "reasoning", attempt_index: 1 } });
      expect(Date.parse(receipt.progress.deadline_at) - Date.parse(receipt.progress.started_at)).toBe(900_000);
      expect(receipt.progress.last_model_activity_at).toMatch(/\.\d{3}Z$/);
      expect((await get()).json().progress.last_model_activity_at).toBe(receipt.progress.last_model_activity_at);
      const other = issueAccessCredential({ subjectId: "recovery-subject", scope: "medical", label: "other scope",
        expiresAt: new Date(Date.now() + 60_000) });
      f.store.insertAccessCredential(other.record);
      expect((await f.app.inject({ url: `/gateway/model-calls/${id}`,
        headers: { authorization: `Bearer ${other.token}` } })).json()).toEqual({ version: 1, id, state: "unknown" });
    } finally { release(); await post; }
    const terminal = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).json();
    expect(terminal.state).toBe("completed");
    expect(terminal.progress).toBeUndefined();
    expect(terminal.response.body).toContain("original");
  });

  it("queries an in-flight call and rejects concurrent duplicate execution", async () => {
    let entered!: () => void;
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(undefined, Date.now, { entered, wait });
    const id = `${Date.now()}_${randomUUID()}`;
    const headers = { authorization: "user-a", [modelCallHeader]: id };
    const request = {
      method: "POST" as const,
      url: "/v1/chat/completions",
      headers,
      payload: { stream: true },
    };
    const original = f.app.inject(request).then((response) => response);
    await running;
    try {
      expect(
        (
          await f.app.inject({ url: `/gateway/model-calls/${id}`, headers })
        ).json().state,
      ).toBe("running");
      const duplicate = await f.app.inject(request);
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error).toMatchObject({
        code: "model_call_pending",
        automatic_retry_allowed: false,
      });
      expect(f.calls.count).toBe(1);
    } finally {
      release();
    }
    await original;
    expect(
      (
        await f.app.inject({ url: `/gateway/model-calls/${id}`, headers })
      ).json().state,
    ).toBe("completed");
  });

  it("records the real Gateway model route before completion and serves it without provider work", async () => {
    const calls = { count: 0 };
    const app = buildGateway({
      authMode: "dev",
      accessToken: "recovery-test-only",
      logger: false,
      sessionStore: createSqliteStore({ path: ":memory:" }),
      provider: {
        kind: "recovery-test",
        health: async () => ({ state: "healthy", checkedAt: new Date() }),
        async *message() {
          calls.count++;
          yield { type: "message_delta", text: "original result" };
          yield { type: "completed", providerSessionRef: "recovery-test" };
        },
      },
    });
    cleanup.push(() => app.close());
    const id = `${Date.now()}_${randomUUID()}`;
    const headers = {
      authorization: "Bearer recovery-test-only",
      [modelCallHeader]: id,
    };
    const original = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      },
    });
    expect(original.statusCode).toBe(200);
    expect(original.headers[modelCallContractHeader]).toBe("1");
    expect(original.headers[modelCallHeader]).toBe(id);
    const receipt = await app.inject({
      url: `/gateway/model-calls/${id}`,
      headers,
    });
    expect(receipt.json()).toMatchObject({
      state: "completed",
      response: { body: original.body },
    });
    expect(calls.count).toBe(1);
  });
  it.each([true, false])(
    "recovers and deduplicates a completed response (stream=%s)",
    async (stream) => {
      const f = fixture();
      const id = `${Date.now()}_${randomUUID()}`;
      const request = {
        method: "POST" as const,
        url: "/v1/chat/completions",
        headers: {
          authorization: "user-a",
          [modelCallHeader]: id,
        },
        payload: { model: "goldencode", stream },
      };
      const original = await f.app.inject(request);
      const receipt = await f.app.inject({
        url: `/gateway/model-calls/${id}`,
        headers: { authorization: "user-a" },
      });
      expect(receipt.json()).toMatchObject({
        version: 1,
        state: "completed",
        response: { body: original.body },
      });
      const duplicate = await f.app.inject(request);
      expect(duplicate.body).toBe(original.body);
      expect(
        duplicate.headers["x-medcode-accepted-artifact-contract-version"],
      ).toBe("1");
      expect(f.calls.count).toBe(1);
      const conflict = await f.app.inject({
        ...request,
        payload: { ...request.payload, temperature: 1 },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe("model_call_conflict");
      expect(f.calls.count).toBe(1);
      expect(
        (await f.app.inject({ url: `/gateway/model-calls/${id}` })).statusCode,
      ).toBe(401);
      expect(
        (
          await f.app.inject({
            url: `/gateway/model-calls/${id}`,
            headers: { authorization: "user-b" },
          })
        ).json().state,
      ).toBe("unknown");
    },
  );

  it("retains completed results across restart and never replays an abandoned in-flight call", async () => {
    const first = fixture();
    const id = `${Date.now()}_${randomUUID()}`;
    await first.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: id },
      payload: {},
    });
    const abandoned = `${Date.now()}_${randomUUID()}`;
    first.store.admit({
      subject: "user-a",
      scope: "code",
      id: abandoned,
      request: "req-old",
      fingerprint: first.store.get("user-a", "code", id)!.fingerprint,
      owner: "old-process",
      now: Date.now(),
    });
    await first.app.close();
    const next = fixture(first.db);
    expect(
      (
        await next.app.inject({
          url: `/gateway/model-calls/${id}`,
          headers: { authorization: "user-a" },
        })
      ).json().state,
    ).toBe("completed");
    expect(
      (
        await next.app.inject({
          url: `/gateway/model-calls/${abandoned}`,
          headers: { authorization: "user-a" },
        })
      ).json().state,
    ).toBe("unknown");
    expect((await next.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: abandoned }, payload: {},
    })).json().error.code).toBe("model_call_unconfirmed");
    expect(next.calls.count).toBe(0);
  });

  it.each([
    [-300_001, 409],
    [-300_000, 200],
    [-120_000, 200],
    [69_000, 200],
    [120_000, 200],
    [120_001, 409],
  ])("checks the new call ID admission boundary (offset %i ms)", async (offsetMs, status) => {
    const serverTimeMs = 1_795_569_034_317;
    const f = fixture(undefined, () => serverTimeMs);
    const id = `${serverTimeMs + offsetMs}_${randomUUID()}`;
    const response = await f.app.inject({
      method: "POST", url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: id }, payload: {},
    });
    expect(response.statusCode).toBe(status);
    if (status === 200) {
      expect(f.calls.count).toBe(1);
      return;
    }
    expect(response.json().error).toMatchObject({
      code: "model_call_timestamp_out_of_window", server_time_ms: serverTimeMs,
      offset_ms: offsetMs, retry_contract_version: 1, automatic_retry_allowed: false,
    });
    expect(f.calls.count).toBe(0);
    expect(f.store.get("user-a", "code", id)).toBeUndefined();
  });

  it("expires stored content and rejects stale IDs after tombstone removal", async () => {
    const time = { now: Date.now() };
    const f = fixture(undefined, () => time.now);
    const id = `${time.now}_${randomUUID()}`;
    const request = {
      method: "POST" as const,
      url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: id },
      payload: {},
    };
    await f.app.inject(request);
    time.now += 86_400_001;
    f.store.prune(time.now);
    expect(f.store.get("user-a", "code", id)?.response_json).toBeNull();
    expect(
      (
        await f.app.inject({
          url: `/gateway/model-calls/${id}`,
          headers: { authorization: "user-a" },
        })
      ).json().state,
    ).toBe("expired");
    const expired = await f.app.inject(request);
    expect(expired.statusCode).toBe(409);
    expect(expired.json().error).toEqual({
      code: "model_call_expired", message: expect.any(String),
      retry_contract_version: 1, automatic_retry_allowed: false,
    });
    time.now += 8 * 86_400_000;
    f.store.prune(time.now);
    const removed = await f.app.inject(request);
    expect(removed.statusCode).toBe(409);
    expect(removed.json().error.code).toBe("model_call_timestamp_out_of_window");
    expect(f.calls.count).toBe(1);
  });

  it("never treats an oversized result as safe to execute again", () => {
    const f = fixture();
    f.store.admit({
      subject: "a",
      scope: "code",
      id: "call",
      fingerprint: "hash",
      request: "req",
      owner: "owner",
      now: Date.now(),
    });
    f.store.finish("a", "code", "call", {
      status: 200,
      headers: {},
      body: "x".repeat(8 * 1024 * 1024),
    });
    expect(f.store.get("a", "code", "call")).toMatchObject({
      state: "unknown",
      response_json: null,
    });
    expect(
      f.store.admit({
        subject: "a",
        scope: "code",
        id: "call",
        fingerprint: "hash",
        request: "req",
        owner: "owner",
        now: Date.now(),
      }),
    ).toBe(false);
  });

  it.each([false, true])("persists and replays a real SSE failure (partial=%s)", async (partial) => {
    let calls = 0;
    const f = credentialGateway({
      kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() {
        calls++;
        if (partial) yield { type: "message_delta", text: "partial" };
        yield { type: "error", code: "upstream_timeout", message: "Synthetic timeout" };
      },
    });
    const id = newCallId();
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: modelPayload };
    const original = await f.app.inject(request);
    expect(original.statusCode).toBe(partial ? 200 : 504);
    expect(original.body).toContain('"code":"upstream_timeout"');
    const receipt = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).json();
    expect(receipt).toMatchObject({ state: "failed", response: {
      status: original.statusCode, body: original.body,
      headers: { "content-type": original.headers["content-type"], "x-request-id": original.headers["x-request-id"] },
    } });
    const replay = await f.app.inject(request);
    expect(replay.statusCode).toBe(original.statusCode);
    expect(replay.body).toBe(original.body);
    expect(calls).toBe(1);
  });

  it("does not consume model frequency for replay and saves a model admission rejection", async () => {
    let calls = 0;
    const f = credentialGateway({
      kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() { calls++; yield { type: "message_delta", text: "original" }; yield { type: "completed" }; },
    }, 2);
    const id = newCallId();
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: modelPayload };
    const original = await f.app.inject(request);
    for (let n = 0; n < 3; n++) expect((await f.app.inject(request)).body).toBe(original.body);
    expect((await f.app.inject({ ...request, headers: { ...f.headers, [modelCallHeader]: newCallId() } })).statusCode).toBe(200);
    const rejectedId = newCallId();
    const rejected = await f.app.inject({ ...request, headers: { ...f.headers, [modelCallHeader]: rejectedId } });
    expect(rejected.statusCode).toBe(429);
    const receipt = (await f.app.inject({ url: `/gateway/model-calls/${rejectedId}`, headers: f.headers })).json();
    expect(receipt).toMatchObject({ state: "failed", response: { status: 429, body: rejected.body,
      headers: { "retry-after": rejected.headers["retry-after"], "x-gateway-limit-kind": "request_minute",
        "x-gateway-rate-limit-origin": "gateway" } } });
    expect((await f.app.inject(request)).statusCode).toBe(200);
    expect(calls).toBe(2);
  });

  it("allows same-subject credential rotation but isolates subjects and scopes", async () => {
    const f = credentialGateway({ kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() { yield { type: "message_delta", text: "private result" }; yield { type: "completed" }; } });
    const id = newCallId();
    await f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: modelPayload });
    f.store.upsertSubject({ id: "other", label: "Other", state: "active", createdAt: new Date() });
    for (const [subjectId, scope, expected] of [
      ["recovery-subject", "code", "completed"], ["recovery-subject", "medical", "unknown"], ["other", "code", "unknown"],
    ] as const) {
      const key = issueAccessCredential({ subjectId, scope, label: "Rotated or isolated", expiresAt: new Date(Date.now() + 60_000) });
      f.store.insertAccessCredential(key.record);
      const receipt = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: { authorization: `Bearer ${key.token}` } })).json();
      expect(receipt.state).toBe(expected);
      if (expected === "unknown") expect(receipt.response).toBeUndefined();
    }
  });

  it("can query and replay while the model concurrency slot is occupied", async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const f = credentialGateway({
      kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() {
        if (++calls === 2) { entered(); await wait; }
        yield { type: "message_delta", text: "original" }; yield { type: "completed" };
      },
    });
    const id = newCallId(), runningId = newCallId();
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: modelPayload };
    const original = await f.app.inject(request);
    const runningRequest = { ...request, headers: { ...f.headers, [modelCallHeader]: runningId } };
    const running = f.app.inject(runningRequest).then((r) => r);
    await started;
    try {
      expect((await f.app.inject({ url: `/gateway/model-calls/${runningId}`, headers: f.headers })).json().state).toBe("running");
      expect((await f.app.inject(runningRequest)).json().error.code).toBe("model_call_pending");
      expect((await f.app.inject(request)).body).toBe(original.body);
      const blocked = await f.app.inject({ ...request, headers: { ...f.headers, [modelCallHeader]: newCallId() } });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.limit_kind).toBe("concurrency");
      expect(calls).toBe(2);
    } finally { release(); await running; }
  });

  it("ignores observation headers and JSON property ordering, but binds arrays and execution headers", async () => {
    const f = fixture();
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: newCallId(), "x-medcode-client-app-version": "2.0.0-beta.85" },
      payload: { model: "medcode", messages: [{ role: "user", content: "one" }, { role: "user", content: "two" }] } };
    const original = await f.app.inject(request);
    const replay = await f.app.inject({ ...request,
      headers: { ...request.headers, "x-medcode-client-app-version": "2.0.0-beta.86", "x-medcode-client-message-id": "new-observation" },
      payload: { messages: request.payload.messages.map(({ role, content }) => ({ content, role })), model: "medcode" } });
    expect(replay.body).toBe(original.body);
    expect((await f.app.inject({ ...request, payload: { ...request.payload, messages: [...request.payload.messages].reverse() } })).json().error.code).toBe("model_call_conflict");
    for (const name of ["x-medcode-request-timeout-ms", "x-medcode-vision-recovery-contract", "x-medcode-client-capabilities",
      "x-medcode-client-session-id", "x-medcode-client-turn-id", "x-medcode-write-delivery-nonce"]) {
      expect((await f.app.inject({ ...request, headers: { ...request.headers, [name]: "changed" } })).json().error.code).toBe("model_call_conflict");
    }
    expect(f.calls.count).toBe(1);
  });

  it("fails closed before execution if admission cannot be stored", async () => {
    const f = fixture();
    vi.spyOn(f.store, "admit").mockImplementation(() => { throw new Error("Synthetic disk failure"); });
    const response = await f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: newCallId() }, payload: {} });
    expect(response.statusCode).toBe(500);
    expect(f.calls.count).toBe(0);
  });

  it("keeps the original stream intact but blocks reexecution if receipt storage fails", async () => {
    const f = fixture();
    const id = newCallId();
    vi.spyOn(f.store, "finish").mockImplementation(() => { throw new Error("Synthetic disk failure"); });
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: id }, payload: { stream: true } };
    const original = await f.app.inject(request);
    expect(original.body).toContain("data: [DONE]");
    expect((await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: request.headers })).json().state).toBe("unknown");
    expect((await f.app.inject(request)).json().error.code).toBe("model_call_unconfirmed");
    expect(f.calls.count).toBe(1);
  });

  it("limits receipt traffic independently and returns the actual reset delay", async () => {
    const now = Date.UTC(2026, 8, 28, 0, 0, 10);
    const f = fixture(undefined, () => now);
    const query = { url: `/gateway/model-calls/${now}_${randomUUID()}`, headers: { authorization: "user-a" } };
    for (let n = 0; n < 120; n++) expect((await f.app.inject(query)).statusCode).toBe(200);
    const limited = await f.app.inject(query);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("50");
    expect(limited.json().error.code).toBe("model_call_query_limited");
    expect((await f.app.inject({ ...query, headers: { authorization: "user-b" } })).statusCode).toBe(200);
    expect(f.calls.count).toBe(0);
  });

  it("does not let query exhaustion block new model calls", async () => {
    let calls = 0;
    const now = Date.UTC(2026, 8, 28, 0, 0, 10);
    const f = credentialGateway({ kind: "recovery-test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() { calls++; yield { type: "message_delta", text: "new result" }; yield { type: "completed" }; } }, 30, () => new Date(now));
    const id = `${now}_${randomUUID()}`;
    for (let n = 0; n < 120; n++) {
      expect((await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).statusCode).toBe(200);
    }
    expect((await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: f.headers })).statusCode).toBe(429);
    const response = await f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: modelPayload });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("data: [DONE]");
    expect(new SqliteModelCalls(f.store.database).get("recovery-subject", "code", id)?.state).toBe("completed");
    expect(calls).toBe(1);
  });

  it("does not let new-call admission exhaustion block query or replay", async () => {
    const now = Date.UTC(2026, 8, 28, 0, 0, 10);
    const f = fixture(undefined, () => now);
    const id = `${now}_${randomUUID()}`;
    const request = { method: "POST" as const, url: "/v1/chat/completions",
      headers: { authorization: "user-a", [modelCallHeader]: id }, payload: { stream: true } };
    const original = await f.app.inject(request);
    for (let n = 1; n < 120; n++) {
      expect((await f.app.inject({ ...request, headers: { ...request.headers, [modelCallHeader]: `${now}_${randomUUID()}` } })).statusCode).toBe(200);
    }
    const limited = await f.app.inject({ ...request, headers: { ...request.headers, [modelCallHeader]: `${now}_${randomUUID()}` } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("model_call_admission_limited");
    expect(limited.headers["retry-after"]).toBe("50");
    expect((await f.app.inject({ url: `/gateway/model-calls/${id}`, headers: request.headers })).json().state).toBe("completed");
    expect((await f.app.inject(request)).body).toBe(original.body);
    expect(f.calls.count).toBe(120);
  });

  it("keeps admission available after clients disconnect before their calls are admitted", async () => {
    let calls = 0;
    const f = credentialGateway({ kind: "test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message() { calls++; yield { type: "message_delta", text: "ready" }; yield { type: "completed" }; } });
    let entered!: () => void;
    let closed!: Promise<unknown>;
    f.app.addHook("preValidation", async (request, reply) => {
      if (!request.headers["x-delay-admission"]) return;
      closed = once(reply.raw, "close");
      entered();
      await closed;
    });
    const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const headers = { ...f.headers, "content-type": "application/json" };
    for (let n = 0; n < 4; n++) {
      const started = new Promise<void>(r => { entered = r; });
      const abort = new AbortController();
      const post = fetch(`${address}/v1/chat/completions`, { method: "POST", signal: abort.signal,
        headers: { ...headers, [modelCallHeader]: newCallId(), "x-delay-admission": "1" }, body: "{}" });
      await started;
      abort.abort();
      await expect(post).rejects.toMatchObject({ name: "AbortError" });
      await closed;
    }
    const next = await f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...headers, [modelCallHeader]: newCallId() }, payload: modelPayload });
    expect(next.statusCode).toBe(200);
    expect(calls).toBe(1);
  });

  it.each([true, false])("recovers the full result after a pre-header disconnect (stream=%s)", async stream => {
    let entered!: () => void, release!: () => void, closed!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const wait = new Promise<void>(r => { release = r; });
    const socketClosed = new Promise<void>(r => { closed = r; });
    let upstreamCalls = 0, modelPosts = 0;
    const f = credentialGateway({
      kind: "test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message(input) {
        upstreamCalls++;
        input.onModelProgress?.("reasoning");
        entered();
        await wait;
        input.signal!.throwIfAborted();
        yield { type: "message_delta", text: "part one" };
        yield { type: "message_delta", text: " and two" };
        yield { type: "completed" };
      },
    });
    f.app.addHook("onRequest", async (request, reply) => {
      if (request.url === "/v1/chat/completions") {
        modelPosts++;
        reply.raw.once("close", closed);
      }
    });
    const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const id = newCallId();
    const get = async () => (await fetch(`${address}/gateway/model-calls/${id}`, { headers: f.headers })).json();
    const abort = new AbortController();
    let receivedHeaders = false;
    const post = fetch(`${address}/v1/chat/completions`, {
      method: "POST", signal: abort.signal, body: JSON.stringify({ ...modelPayload, stream }),
      headers: { ...f.headers, [modelCallHeader]: id, "content-type": "application/json", "x-medcode-request-timeout-ms": "10000" },
    }).then(r => { receivedHeaders = true; return r.text(); }).catch(() => undefined);
    try {
      await started;
      const original = await get();
      abort.abort();
      await socketClosed;
      await post;
      expect(receivedHeaders).toBe(false);
      expect(await get()).toMatchObject({ state: "running", request_id: original.request_id,
        progress: { phase: "reasoning", deadline_at: original.progress.deadline_at } });
      release();
      await expect.poll(async () => (await get()).state).toBe("completed");
      const result = await get();
      expect(result.request_id).toBe(original.request_id);
      expect(result.response.headers["x-request-id"]).toBe(original.request_id);
      if (stream) {
        const frames = result.response.body.trimEnd().split("\n\n").map((frame: string) => frame.slice(6));
        expect(frames.pop()).toBe("[DONE]");
        expect(frames.map((frame: string) => JSON.parse(frame).choices[0].delta.content ?? "").join("")).toBe("part one and two");
      } else {
        expect(JSON.parse(result.response.body).choices[0].message.content).toBe("part one and two");
      }
      expect(modelPosts).toBe(1);
      expect(upstreamCalls).toBe(1);
    } finally { abort.abort(); release(); await post; }
  });

  it.each([
    [true, "throw"], [false, "throw"], [true, "buffered delta"], [false, "empty end"],
    [true, "transport error"], [false, "transport error"],
  ] as const)("stops the admitted upstream (stream=%s, adapter ends with %s)", async (stream, ending) => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const fallback = new Promise<void>(r => { release = r; });
    let upstreamSignal!: AbortSignal;
    const f = credentialGateway({
      kind: "test", health: async () => ({ state: "healthy", checkedAt: new Date() }),
      async *message(input) {
        upstreamSignal = input.signal!;
        entered();
        await Promise.race([fallback, new Promise<void>(r => upstreamSignal.addEventListener("abort", () => r(), { once: true }))]);
        if (ending === "throw") upstreamSignal.throwIfAborted();
        if (ending === "buffered delta") yield { type: "message_delta", text: "late output" };
        if (ending === "transport error") yield { type: "error", code: "upstream_unavailable", message: "Reader closed" };
      },
    });
    const id = newCallId(), url = `/gateway/model-calls/${id}`;
    const post = f.app.inject({ method: "POST", url: "/v1/chat/completions",
      headers: { ...f.headers, [modelCallHeader]: id }, payload: { ...modelPayload, stream } }).then(r => r);
    try {
      await started;
      const cancel = { method: "POST" as const, url: `${url}/cancel` };
      expect((await f.app.inject(cancel)).statusCode).toBe(401);
      const other = issueAccessCredential({ subjectId: "recovery-subject", scope: "medical", label: "other scope",
        expiresAt: new Date(Date.now() + 60_000) });
      f.store.insertAccessCredential(other.record);
      expect((await f.app.inject({ ...cancel, headers: { authorization: `Bearer ${other.token}` } })).statusCode).toBe(204);
      expect(upstreamSignal.aborted).toBe(false);
      f.app.gatewayLifecycle.drain();
      expect((await f.app.inject({ ...cancel, headers: f.headers })).statusCode).toBe(204);
      expect(upstreamSignal.aborted).toBe(true);
      expect(upstreamSignal.reason.code).toBe("client_aborted");
      const original = await post;
      expect(original.statusCode).toBe(499);
      expect(original.json().error.code).toBe("client_aborted");
      expect((await f.app.inject({ url, headers: f.headers })).json()).toMatchObject({
        state: "failed", response: { status: 499, body: original.body },
      });
    } finally { release(); await post; }
  });

  it("recovers a completed result when the real socket is destroyed before DONE is delivered", async () => {
    const f = fixture();
    let closed!: () => void;
    const socketClosed = new Promise<void>((resolve) => { closed = resolve; });
    f.app.addHook("preHandler", async (request, reply) => {
      if (request.method !== "POST") return;
      reply.raw.once("close", closed);
      const write = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((chunk: unknown, ...args: unknown[]) => {
        if (String(chunk) === "data: [DONE]\n\n") { reply.raw.destroy(); return false; }
        return Reflect.apply(write, reply.raw, [chunk, ...args]);
      }) as typeof reply.raw.write;
    });
    const address = await f.app.listen({ port: 0, host: "127.0.0.1" });
    const id = newCallId();
    const headers = { authorization: "user-a", [modelCallHeader]: id, "content-type": "application/json" };
    const received = fetch(`${address}/v1/chat/completions`, {
      method: "POST", headers, body: JSON.stringify({ stream: true }),
    }).then((response) => response.text()).catch(() => "");
    await socketClosed;
    expect(await received).not.toContain("data: [DONE]");
    const receipt = (await f.app.inject({ url: `/gateway/model-calls/${id}`, headers })).json();
    expect(receipt.state).toBe("completed");
    expect(receipt.response.body).toContain("original");
    expect(receipt.response.body).toContain("data: [DONE]");
    expect(f.calls.count).toBe(1);
  });
});
