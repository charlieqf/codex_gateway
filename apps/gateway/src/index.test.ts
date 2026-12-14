import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  defaultImageGenerationFeaturePolicy,
  encryptSecret,
  extractUnifiedClientKeyPrefix,
  GatewayError,
  issueAccessCredential,
  issueBillingAdminToken,
  issueUnifiedClientKey,
  phoneSignupFreePlan,
  phoneSignupFreePlanId,
  validateFeaturePolicy,
  type MessageInput,
  type ProviderAdapter,
  type ProviderHealth,
  type RateLimitPolicy,
  type StreamEvent,
  type TokenBudgetLimiter,
  type UpstreamAccount,
  type UpstreamAttemptSummary,
  type UpstreamAttemptPurpose
} from "@codex-gateway/core";
import {
  createSqliteClientEventsStore,
  createSqliteTokenBudgetLimiter,
  createSqliteStore
} from "@codex-gateway/store-sqlite";
import type { ImageGenerationProvider } from "./image-generation.js";
import { buildGateway, validateRuntimeEnvironment } from "./index.js";
import {
  PhoneAuthService,
  phoneAuthGatewayOrigin,
  phoneAuthMedevidenceOrigin
} from "./services/phone-auth-service.js";
import { chatMessagesToPrompt, type ChatCompletionRequest } from "./openai-compat.js";
import {
  InMemoryRequestRateLimiter,
  type RequestRateLimiter
} from "./services/rate-limiter.js";
import { ActiveRequestRegistry } from "./services/active-request-registry.js";
import { OpenAICompatibleProviderAdapter } from "./services/openai-compatible-provider.js";
import { estimatePromptTokens } from "./services/token-budget-hook.js";
import type { VisionAssetService } from "./services/vision-asset-service.js";
import {
  goldencodeMemberIds,
  goldencodePoolConfig,
  goldencodeRuntimeForMember,
  goldencodeUpstreamModelForMember,
  hrwAccountForKey,
  sessionIdForGoldencodeMember,
  type GoldencodeRuntime
} from "./test-support.js";
import type {
  UpstreamV2Client,
  UpstreamV2CreateUserInput
} from "./upstream-v2-client.js";

class FakeProvider implements ProviderAdapter {
  readonly kind = "fake";
  readonly messages: MessageInput[] = [];

  constructor(private readonly events?: StreamEvent[]) {}

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    return {
      state: "healthy",
      checkedAt: new Date("2026-01-01T00:00:00Z")
    };
  }

  async *message(input: MessageInput): AsyncIterable<StreamEvent> {
    this.messages.push(input);
    if (this.events) {
      for (const event of this.events) {
        yield event;
      }
      return;
    }

    yield { type: "message_delta", text: `echo:${input.message}` };
    yield { type: "completed", providerSessionRef: "provider_thread_1" };
  }
}

function testUpstreamAttempt(
  index: number,
  kind: string,
  purpose: UpstreamAttemptPurpose,
  overrides: Partial<UpstreamAttemptSummary> = {}
): UpstreamAttemptSummary {
  return {
    index,
    kind,
    purpose,
    failure: null,
    toolChoice: null,
    provider: "openai-codex",
    upstreamRuntime: "codex",
    upstreamModel: "gpt-5.5",
    upstreamAccountId: "sub_openai_codex_dev",
    finishReason: null,
    upstreamRequestId: null,
    upstreamHttpStatus: null,
    errorCode: null,
    contentChars: 0,
    toolCallCount: 0,
    toolNames: [],
    rawResponseHash: null,
    rawResponseChars: null,
    emptyStop: null,
    ...overrides
  };
}

class SequencedFakeProvider implements ProviderAdapter {
  readonly kind = "fake";
  readonly messages: MessageInput[] = [];
  private sequenceIndex = 0;

  constructor(private readonly eventSequences: StreamEvent[][]) {}

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    return {
      state: "healthy",
      checkedAt: new Date("2026-01-01T00:00:00Z")
    };
  }

  async *message(input: MessageInput): AsyncIterable<StreamEvent> {
    this.messages.push(input);
    const events =
      this.eventSequences[
        Math.min(this.sequenceIndex, Math.max(0, this.eventSequences.length - 1))
      ] ?? [];
    this.sequenceIndex += 1;
    yield* events;
  }
}

class HangingChatProvider implements ProviderAdapter {
  readonly kind = "fake";
  readonly messages: MessageInput[] = [];
  readonly started: Promise<void>;
  abortReason: unknown;
  private resolveStarted!: () => void;

  constructor() {
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    return {
      state: "healthy",
      checkedAt: new Date("2026-01-01T00:00:00Z")
    };
  }

  async *message(input: MessageInput): AsyncIterable<StreamEvent> {
    this.messages.push(input);
    this.resolveStarted();
    await new Promise<void>((resolve) => {
      if (input.signal?.aborted) {
        resolve();
        return;
      }
      input.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    this.abortReason = input.signal?.reason;
    const error =
      this.abortReason instanceof GatewayError
        ? this.abortReason
        : new GatewayError({
            code: "service_unavailable",
            message: "Unexpected abort reason.",
            httpStatus: 503
          });
    yield {
      type: "error",
      code: error.code,
      message: error.message
    };
  }
}

class HangingThenSuccessChatProvider implements ProviderAdapter {
  readonly kind = "fake";
  readonly messages: MessageInput[] = [];
  readonly firstStarted: Promise<void>;
  abortReason: unknown;
  activeCalls = 0;
  maximumActiveCalls = 0;
  private resolveFirstStarted!: () => void;

  constructor() {
    this.firstStarted = new Promise((resolve) => {
      this.resolveFirstStarted = resolve;
    });
  }

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    return {
      state: "healthy",
      checkedAt: new Date("2026-01-01T00:00:00Z")
    };
  }

  async *message(input: MessageInput): AsyncIterable<StreamEvent> {
    this.messages.push(input);
    const call = this.messages.length;
    this.activeCalls += 1;
    this.maximumActiveCalls = Math.max(this.maximumActiveCalls, this.activeCalls);
    try {
      if (call === 1) {
        this.resolveFirstStarted();
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            resolve();
            return;
          }
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        this.abortReason = input.signal?.reason;
        yield {
          type: "error",
          code: "client_aborted",
          message: "Client disconnected."
        };
        return;
      }

      yield { type: "message_delta", text: "retry-after-cleanup-ok" };
      yield { type: "completed", providerSessionRef: "provider_thread_2" };
    } finally {
      this.activeCalls -= 1;
    }
  }
}

class FakeImageGenerationProvider implements ImageGenerationProvider {
  readonly calls: Array<Parameters<ImageGenerationProvider["generate"]>[0]> = [];

  constructor(
    private readonly resultOrError?:
      | Awaited<ReturnType<ImageGenerationProvider["generate"]>>
      | GatewayError,
    readonly providerKind: ImageGenerationProvider["providerKind"] = "openai-api"
  ) {}

  async generate(input: Parameters<ImageGenerationProvider["generate"]>[0]) {
    this.calls.push(input);
    if (this.resultOrError instanceof GatewayError) {
      throw this.resultOrError;
    }
    if (this.resultOrError) {
      return this.resultOrError;
    }
    return {
      created: 1778123456,
      data: [
        {
          b64_json: "ZmFrZS1pbWFnZQ=="
        }
      ],
      usage: {
        total_tokens: 12,
        input_tokens: 5,
        output_tokens: 7
      }
    };
  }
}

class HangingImageGenerationProvider implements ImageGenerationProvider {
  readonly providerKind = "openai-api" as const;
  readonly calls: Array<Parameters<ImageGenerationProvider["generate"]>[0]> = [];
  readonly started: Promise<void>;
  private resolveStarted!: () => void;

  constructor() {
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  async generate(input: Parameters<ImageGenerationProvider["generate"]>[0]) {
    this.calls.push(input);
    this.resolveStarted();
    return new Promise<never>((_resolve, reject) => {
      const rejectForAbort = () => {
        const clientAborted =
          input.signal?.reason instanceof Error && input.signal.reason.message === "client_aborted";
        reject(
          new GatewayError({
            code: clientAborted ? "client_aborted" : "upstream_timeout",
            message: clientAborted
              ? "Client aborted image generation."
              : "Image generation timed out.",
            httpStatus: clientAborted ? 499 : 504
          })
        );
      };
      if (input.signal?.aborted) {
        rejectForAbort();
        return;
      }
      input.signal?.addEventListener("abort", rejectForAbort, { once: true });
    });
  }
}

class FakeUpstreamV2Client implements UpstreamV2Client {
  readonly calls: UpstreamV2CreateUserInput[] = [];
  readonly disableCalls: Parameters<UpstreamV2Client["disableUser"]>[0][] = [];
  readonly revokeCalls: Parameters<UpstreamV2Client["revokeKey"]>[0][] = [];

  async createUser(input: UpstreamV2CreateUserInput) {
    this.calls.push(input);
    return {
      status: "created" as const,
      user: {
        id: `v2_${input.externalUserId}`,
        state: "active"
      },
      key: {
        id: `v2key_${input.externalUserId}`,
        key: `mev2_live_${input.externalUserId}_secret`,
        keyPrefix: `mev2_live_${input.externalUserId}`.slice(0, 24),
        issuedAt: new Date("2026-05-11T00:00:00.000Z"),
        expiresAt: null
      }
    };
  }

  async revokeKey(input: Parameters<UpstreamV2Client["revokeKey"]>[0]) {
    this.revokeCalls.push(input);
    return {
      revoked: true,
      key: {
        id: input.keyId,
        state: "revoked"
      }
    };
  }

  async disableUser(input: Parameters<UpstreamV2Client["disableUser"]>[0]) {
    this.disableCalls.push(input);
    return {
      disabled: true,
      user: {
        id: input.userId,
        state: "disabled"
      },
      revokedKeyCount: 1
    };
  }
}

describe("gateway phase 1 routes", () => {
  it("keeps health public while protecting other routes", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });

    const health = await app.inject({
      method: "GET",
      url: "/gateway/health"
    });
    expect(health.statusCode).toBe(200);
    expectRequestIdHeader(health);
    expect(health.json().auth_mode).toBe("dev");
    expect(health.json().store).toEqual({
      session: "memory",
      observation: "disabled"
    });

    const sessions = await app.inject({
      method: "GET",
      url: "/sessions"
    });
    expect(sessions.statusCode).toBe(401);
    expectRequestIdHeader(sessions);
    expect(sessions.json().error.code).toBe("missing_credential");

    await app.close();
  });

  it("records internal provider classification without leaking it to chat clients", async () => {
    const { store, headers } = createCredentialBackedStore();
    const providerFailure = {
      origin: "network" as const,
      kind: "connect" as const,
      stage: "before_headers" as const,
      transportCode: "UND_ERR_CONNECT_TIMEOUT",
      upstreamStatus: null
    };
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider([
        {
          type: "error",
          code: "upstream_unavailable",
          message: "MedCode service is temporarily unavailable.",
          providerFailure
        }
      ]),
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "classification privacy" }]
      }
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: "upstream_unavailable" }
    });
    expect(response.body).not.toContain("providerFailure");
    expect(response.body).not.toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(response.body).not.toContain('"origin":"network"');
    const event = store.listRequestEvents({ limit: 1 })[0];
    expect(event).toMatchObject({
      status: "error",
      upstreamFailureOrigin: "network",
      upstreamFailureKind: "connect",
      upstreamFailureStage: "before_headers",
      upstreamTransportCode: "UND_ERR_CONNECT_TIMEOUT",
      upstreamAttemptCount: 1,
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 0
    });
    expect(event.upstreamAttempts).toMatchObject([
      { purpose: "primary", failure: providerFailure }
    ]);

    await app.close();
  });

  it.each([false, true])("persists interrupted response statistics and exposes them only to admin diagnostics (stream=%s)", async (stream) => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const rawData = JSON.stringify({ choices: [{ delta: { reasoning_content: "synthetic private reasoning" } }] });
    const dataFrames = [rawData, ...(stream ? [JSON.stringify({ choices: [{ delta: { content: "partial text" } }] })] : [])];
    const wireFrames = dataFrames.map((data) => `data: ${data}\n\n`);
    const wireData = wireFrames.join("");
    const provider = new OpenAICompatibleProviderAdapter({
      providerKind: "tencent", baseUrl: "https://synthetic.invalid/v1", apiKey: "", apiKeyEnv: "SYNTHETIC_UNUSED",
      apiKeyRequired: false, upstreamModel: "synthetic", timeoutMs: 5000,
      fetchImpl: async () => {
        let index = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (index < wireFrames.length) {
              controller.enqueue(new TextEncoder().encode(wireFrames[index++]));
            } else {
              controller.error(new TypeError("terminated", { cause: Object.assign(new Error("timeout"), { code: "UND_ERR_BODY_TIMEOUT" }) }));
            }
          }
        }, { highWaterMark: 0 }), { status: 200, headers: { "x-request-id": "upstream_partial_test" } });
      }
    });
    const app = buildGateway({ authMode: "credential", provider, sessionStore: store,
      observationStore: store, clientEventsStore, adminMessagesToken: "admin-messages-token-1234567890", logger: false });
    try {
      await app.inject({ method: "POST", url: "/gateway/client-events/messages", headers,
        payload: clientMessagePayload({ event_id: "evt_partial", session_id: "ses_partial", message_id: "msg_partial", text: "Synthetic task" }) });
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions",
        headers: { ...headers, "x-medcode-client-message-id": "msg_partial", "x-medcode-client-session-id": "ses_partial" },
        payload: { model: "medcode", stream, messages: [{ role: "user", content: "Synthetic task" }] }
      });
      expect(response.statusCode).toBe(stream ? 200 : 504);
      expect(response.body).toContain('"code":"upstream_timeout"');
      expect(response.body).not.toContain("synthetic private reasoning");
      expect(response.body).not.toContain("streamProgress");
      expect(response.body).not.toContain("UND_ERR_BODY_TIMEOUT");
      const event = store.listRequestEvents({ requestId: expectRequestIdHeader(response) })[0];
      expect(event).toMatchObject({ errorCode: "upstream_timeout", upstreamFailureKind: "body_timeout",
        upstreamHttpStatus: 200, upstreamRequestId: "upstream_partial_test", terminalSource: "transport_error",
        cancelRequested: false, cancelObserved: false, upstreamRawResponseChars: dataFrames.reduce((total, data) => total + data.length, 0),
        upstreamAttempts: [expect.objectContaining({ streamProgress: {
          responseBytes: Buffer.byteLength(wireData), responseChunks: wireFrames.length,
          firstResponseByteMs: expect.any(Number), lastResponseByteMs: expect.any(Number),
          sseDataEvents: dataFrames.length, reasoningChars: 27, observedToolCallCount: 0, toolArgumentBytes: 0
        } })]
      });
      const admin = await app.inject({ method: "GET", url: "/gateway/admin/client-messages.json?include_text=1&limit=10",
        headers: { authorization: "Bearer admin-messages-token-1234567890" } });
      expect(admin.statusCode).toBe(200);
      expect(admin.json().messages[0].gateway_requests[0].timeout_diagnostic).toMatchObject({
        trigger: "body_timeout", phase: stream ? "content_incomplete" : "reasoning_only", activity: "recent_bytes",
        reasoning_chars: 27, client_delivery: "unknown"
      });
      expect(admin.json().messages[0].gateway_requests[0].upstream_attempts[0]).toMatchObject({
        failure: { kind: "body_timeout" }, stream_progress: { response_bytes: Buffer.byteLength(wireData), reasoning_chars: 27 }
      });
    } finally { await app.close(); }
  });

  it("records one xAI fetch transport attempt without changing the public error contract", async () => {
    const { store, headers } = createCredentialBackedStore();
    const provider = new OpenAICompatibleProviderAdapter({
      providerKind: "xai",
      baseUrl: "https://api.x.ai/v1",
      apiKey: "xai-test-redacted",
      apiKeyEnv: "XAI_API_KEY",
      upstreamModel: "grok-test",
      timeoutMs: 1_000,
      fetchImpl: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" })
        });
      }
    });
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "transport classification" }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: "upstream_unavailable", request_id: requestId }
    });
    expect(response.body).not.toContain("ENOTFOUND");
    expect(response.body).not.toContain("providerFailure");
    expect(store.listRequestEvents({ requestId })).toEqual([
      expect.objectContaining({
        requestId,
        status: "error",
        upstreamAttemptCount: 1,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        upstreamFailureOrigin: "network",
        upstreamFailureKind: "dns",
        upstreamFailureStage: "before_headers",
        upstreamTransportCode: "ENOTFOUND",
        upstreamAttempts: [
          expect.objectContaining({
            index: 1,
            purpose: "primary",
            failure: expect.objectContaining({
              origin: "network",
              kind: "dns",
              transportCode: "ENOTFOUND"
            })
          })
        ]
      })
    ]);

    await app.close();
  });

  it("exposes MedCode public metadata instead of provider implementation names", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const health = await app.inject({
      method: "GET",
      url: "/gateway/health"
    });
    expect(health.json()).toMatchObject({
      service: "medcode",
      provider: "medcode",
      phase: "controlled-trial"
    });

    const status = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    expect(status.json().subscription).toMatchObject({
      id: "medcode",
      provider: "medcode",
      detail: "MedCode service is available."
    });
    expect(status.json().upstream_account).toMatchObject({
      label: "medcode",
      provider: "medcode",
      detail: "MedCode service is available."
    });
    expect(status.json().upstream_account).not.toHaveProperty("id");

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    expect(created.json().session.subscription_id).toBe("medcode");
    expect(created.json().session.upstream_account_label).toBe("medcode");

    const publicPayloads = [
      JSON.stringify(health.json()),
      JSON.stringify(status.json()),
      JSON.stringify(created.json())
    ].join("\n");
    expect(publicPayloads).not.toContain("openai-codex");
    expect(publicPayloads).not.toContain("codex-gateway");

    await app.close();
  });

  it("serves an isolated local OpenAI runtime and normalizes named tool finish reason", async () => {
    const captured: CapturedOpenAICompatibleRequest[] = [];
    const server = await startOpenAICompatibleSseServer(async (request, body, response) => {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "qwen3.8-27b-fp8" }] }));
        return;
      }
      captured.push({
        headers: request.headers,
        body: JSON.parse(body) as Record<string, unknown>
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_local_named",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"Sydney"}' }
                  }
                ]
              },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_PUBLIC_MODEL_ID: "qwen3.8-27b-fp8",
          MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
            "qwen3.8-27b-fp8": {
              displayName: "Qwen3.8 27B FP8 (R760)",
              runtime: "local_openai",
              upstreamModel: "qwen3.8-27b-fp8",
              contextWindow: 32768,
              maxContextWindow: 32768,
              upstreamContextWindow: 65536,
              maxOutputTokens: 8192,
              enabled: true
            }
          }),
          MEDCODE_LOCAL_OPENAI_BASE_URL: `${server.baseUrl}/v1`,
          MEDCODE_LOCAL_OPENAI_TIMEOUT_MS: "5000",
          MEDCODE_LOCAL_OPENAI_API_KEY: undefined,
          MEDCODE_LOCAL_OPENAI_API_KEY_FILE: undefined,
          GATEWAY_REQUIRE_ENTITLEMENT: "0"
        },
        async () => {
          const { store, headers } = createCredentialBackedStore();
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          const health = await app.inject({ method: "GET", url: "/gateway/health" });
          expect(health.statusCode).toBe(200);
          expect(health.json()).toMatchObject({
            state: "ready",
            inference: { runtime: "local_openai", state: "healthy" }
          });

          const models = await app.inject({ method: "GET", url: "/v1/models", headers });
          expect(models.statusCode).toBe(200);
          expect(models.json().data).toMatchObject([{ id: "qwen3.8-27b-fp8" }]);

          const response = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "qwen3.8-27b-fp8",
              reasoning_effort: "xhigh",
              messages: [
                { role: "system", content: "Use only the declared tool." },
                { role: "user", content: "Get Sydney weather." }
              ],
              tools: [
                {
                  type: "function",
                  function: {
                    name: "get_weather",
                    parameters: {
                      type: "object",
                      properties: { city: { type: "string" } },
                      required: ["city"]
                    }
                  }
                }
              ],
              tool_choice: {
                type: "function",
                function: { name: "get_weather" }
              }
            }
          });

          expect(response.statusCode).toBe(200);
          expect(response.json()).toMatchObject({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  tool_calls: [
                    {
                      id: "call_local_named",
                      function: { name: "get_weather", arguments: '{"city":"Sydney"}' }
                    }
                  ]
                }
              }
            ]
          });
          expect(captured).toHaveLength(1);
          expect(captured[0].headers.authorization).toBeUndefined();
          expect(captured[0].body.reasoning_effort).toBe("xhigh");
          expect(captured[0].body.messages).toEqual([
            { role: "system", content: "Use only the declared tool." },
            { role: "user", content: "Get Sydney weather." }
          ]);
          const event = store.listRequestEvents({ limit: 1 })[0];
          expect(event).toMatchObject({
            provider: "local-openai",
            upstreamRuntime: "local_openai",
            upstreamModel: "qwen3.8-27b-fp8",
            upstreamFinishReason: "stop",
            upstreamToolCallCount: 1,
            status: "ok"
          });

          await app.close();
        }
      );
    } finally {
      await server.close();
    }
  });

  it.each([
    {
      incident: "req-b717",
      promptTokens: 23_553,
      argumentBytes: 24_024
    },
    {
      incident: "req-eb2c",
      promptTokens: 23_703,
      argumentBytes: 22_209
    }
  ])(
    "returns recoverable truncation immediately for the Du Heng $incident Local failure shape",
    async ({ promptTokens, argumentBytes }) => {
    const argumentsPrefix = '{"filePath":"/tmp/report.html","content":"';
    const truncatedArguments =
      argumentsPrefix + "x".repeat(argumentBytes - Buffer.byteLength(argumentsPrefix, "utf8"));
    expect(Buffer.byteLength(truncatedArguments, "utf8")).toBe(argumentBytes);
    const captured: CapturedOpenAICompatibleRequest[] = [];
    const server = await startOpenAICompatibleSseServer(async (request, body, response) => {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "qwen3.8-27b-fp8" }] }));
        return;
      }
      captured.push({
        headers: request.headers,
        body: JSON.parse(body) as Record<string, unknown>
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_local_truncated_write",
                    type: "function",
                    function: {
                      name: "write",
                      arguments: truncatedArguments
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 8_192,
            total_tokens: promptTokens + 8_192
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_PUBLIC_MODEL_ID: "goldencode-local",
          MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
            "goldencode-local": {
              displayName: "GoldenCode Local",
              runtime: "local_openai",
              upstreamModel: "qwen3.8-27b-fp8",
              contextWindow: 32_768,
              maxContextWindow: 32_768,
              upstreamContextWindow: 65_536,
              maxOutputTokens: 8_192,
              enabled: true
            }
          }),
          MEDCODE_LOCAL_OPENAI_BASE_URL: `${server.baseUrl}/v1`,
          MEDCODE_LOCAL_OPENAI_TIMEOUT_MS: "5000",
          MEDCODE_LOCAL_OPENAI_API_KEY: undefined,
          MEDCODE_LOCAL_OPENAI_API_KEY_FILE: undefined,
          MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: undefined,
          MEDCODE_NATIVE_FILE_TOOL_SOFT_ARGUMENT_BYTES: undefined,
          MEDCODE_NATIVE_FILE_TOOL_HARD_ARGUMENT_BYTES: undefined,
          GATEWAY_REQUIRE_ENTITLEMENT: "0"
        },
        async () => {
          const { store, headers } = createCredentialBackedStore();
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "goldencode-local",
                messages: [
                  {
                    role: "user",
                    content: "Create a complete interactive HTML app from the source file."
                  }
                ],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write",
                      parameters: {
                        type: "object",
                        properties: {
                          filePath: { type: "string" },
                          content: { type: "string", maxLength: 32_000 }
                        },
                        required: ["filePath", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ],
                tool_choice: "auto",
                max_tokens: 8_192
              }
            });
            const requestId = expectRequestIdHeader(response);

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "tool_call_output_truncated",
              type: "server_error",
              request_id: requestId,
              contract_version: 1,
              failure_kind: "confirmed_output_limit",
              retryable: false,
              transformed_retry_allowed: true,
              recommended_action: "compact_and_generate_in_chunks",
              recovery_owner: "client"
            });
            expect(captured).toHaveLength(1);
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              status: "error",
              errorCode: "tool_call_output_truncated",
              provider: "local-openai",
              upstreamRuntime: "local_openai",
              upstreamModel: "qwen3.8-27b-fp8",
              upstreamFinishReason: "tool_calls",
              promptTokens,
              completionTokens: 8_192,
              totalTokens: promptTokens + 8_192,
              upstreamAttemptCount: 1,
              upstreamAttempts: [
                expect.objectContaining({
                  index: 1,
                  kind: "native_initial",
                  finishReason: "tool_calls",
                  errorCode: "tool_call_output_truncated",
                  toolValidationFailureKind: "invalid_json",
                  maxToolArgumentBytes: argumentBytes,
                  outputLimitHit: true,
                  truncationConfidence: "confirmed",
                  gatewayRecoveryAction: "error",
                  gatewayRecoveryOwner: "client",
                  completionTokens: 8_192
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("rejects an oversized local request before generation with compaction metadata", async () => {
    await runLocalContextAdmissionTurn(
      { mode: "enforce", promptTokens: 24_577 },
      ({ response, tokenizeRequests, completionRequests, store }) => {
        expect(response.statusCode).toBe(413);
        expect(response.json().error).toMatchObject({
          code: "context_compaction_required",
          type: "invalid_request_error",
          retryable: false,
          contract_version: 1,
          failure_kind: "model_context_overflow",
          transformed_retry_allowed: true,
          recommended_action: "compact_and_retry_once",
          recovery_owner: "client",
          context_limit: 32_768,
          prompt_tokens: 24_577,
          requested_output_tokens: 8_192,
          total_tokens: 32_769,
          overflow_tokens: 1,
          token_count_source: "provider_tokenizer",
          request_id: expect.any(String)
        });
        expect(tokenizeRequests).toHaveLength(1);
        expect(tokenizeRequests[0]).toMatchObject({
          model: "qwen3.8-27b-fp8",
          messages: [
            { role: "system", content: "Preserve the task." },
            { role: "user", content: "Continue working." }
          ],
          tools: [
            expect.objectContaining({
              type: "function",
              function: expect.objectContaining({ name: "write_file" })
            })
          ]
        });
        expect(completionRequests).toHaveLength(0);
        expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
          status: "error",
          errorCode: "context_compaction_required",
          gatewayEstimatedPromptTokens: 24_577,
          gatewayPromptEstimateMethod: "provider_tokenizer",
          upstreamAttemptCount: 0
        });
      }
    );
  });

  it("allows a local request that exactly fills the effective context window", async () => {
    await runLocalContextAdmissionTurn(
      { mode: "enforce", promptTokens: 24_576 },
      ({ response, tokenizeRequests, completionRequests, store }) => {
        expect(response.statusCode).toBe(200);
        expect(response.json().choices[0].message.content).toBe("local admission ok");
        expect(tokenizeRequests).toHaveLength(1);
        expect(completionRequests).toHaveLength(1);
        expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
          status: "ok",
          gatewayEstimatedPromptTokens: 24_576,
          gatewayPromptEstimateMethod: "provider_tokenizer",
          upstreamAttemptCount: 1
        });
      }
    );
  });

  it("observes local overflow without rejecting in shadow mode", async () => {
    await runLocalContextAdmissionTurn(
      { mode: "shadow", promptTokens: 24_577 },
      ({ response, tokenizeRequests, completionRequests }) => {
        expect(response.statusCode).toBe(200);
        expect(tokenizeRequests).toHaveLength(1);
        expect(completionRequests).toHaveLength(1);
      }
    );
  });

  it("fails open when the local tokenizer is temporarily unavailable", async () => {
    await runLocalContextAdmissionTurn(
      { mode: "enforce", tokenizerStatus: 500 },
      ({ response, tokenizeRequests, completionRequests }) => {
        expect(response.statusCode).toBe(200);
        expect(tokenizeRequests).toHaveLength(1);
        expect(completionRequests).toHaveLength(1);
      }
    );
  });

  it("maps a local upstream context rejection when exact admission is disabled", async () => {
    await runLocalContextAdmissionTurn(
      { mode: "disabled", completionStatus: 400 },
      ({ response, tokenizeRequests, completionRequests, store }) => {
        expect(response.statusCode).toBe(413);
        expect(response.json().error).toMatchObject({
          code: "context_compaction_required",
          contract_version: 1,
          recommended_action: "compact_and_retry_once",
          context_limit: 32_768,
          prompt_tokens: 24_577,
          requested_output_tokens: 8_192,
          total_tokens: 32_769,
          overflow_tokens: 1,
          token_count_source: "upstream_validation",
          request_id: expect.any(String)
        });
        expect(tokenizeRequests).toHaveLength(0);
        expect(completionRequests).toHaveLength(1);
        expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
          status: "error",
          errorCode: "context_compaction_required",
          upstreamAttemptCount: 1,
          upstreamHttpStatus: 400
        });
      }
    );
  });

  it("keeps a mixed Gateway ready when only local inference is unavailable", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODEL_ID: "max",
        MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          max: {
            runtime: "codex",
            upstreamModel: "gpt-5.4",
            enabled: true
          },
          "goldencode-local": {
            runtime: "local_openai",
            upstreamModel: "qwen3.8-27b-fp8",
            enabled: true
          }
        }),
        MEDCODE_LOCAL_OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
        MEDCODE_LOCAL_OPENAI_TIMEOUT_MS: "1000"
      },
      async () => {
        const app = buildGateway({
          accessToken: "mixed-health-secret",
          provider: new FakeProvider(),
          logger: false
        });
        const health = await app.inject({ method: "GET", url: "/gateway/health" });
        expect(health.statusCode).toBe(200);
        expect(health.json()).toMatchObject({
          state: "ready",
          inference: { runtime: "local_openai", state: "unhealthy" }
        });
        await app.close();
      }
    );
  });

  it("rejects a public URL for the local OpenAI runtime", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODEL_ID: "qwen3.8-27b-fp8",
        MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          "qwen3.8-27b-fp8": {
            runtime: "local_openai",
            upstreamModel: "qwen3.8-27b-fp8"
          }
        }),
        MEDCODE_LOCAL_OPENAI_BASE_URL: "https://public.example.com/v1"
      },
      async () => {
        expect(() =>
          buildGateway({
            accessToken: "secret",
            provider: new FakeProvider(),
            logger: false
          })
        ).toThrow("must target a loopback or single-label private Docker hostname");
      }
    );
  });

  it("prefers credential auth when a credential store and dev token are both present", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Preferred credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      accessToken: "dev-secret",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const health = await app.inject({
      method: "GET",
      url: "/gateway/health"
    });
    expect(health.json().auth_mode).toBe("credential");

    const devTokenResponse = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: "Bearer dev-secret" }
    });
    expect(devTokenResponse.statusCode).toBe(401);
    expect(devTokenResponse.json().error.code).toBe("invalid_credential");

    const credentialResponse = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: `Bearer ${issued.token}` }
    });
    expect(credentialResponse.statusCode).toBe(200);

    await app.close();
  });

  it("does not reactivate disabled subjects during credential bootstrap", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Disabled default subject credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Default Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.setSubjectState("subj_dev", "disabled");

    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: `Bearer ${issued.token}` }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("invalid_credential");
    expect(store.getSubject("subj_dev")).toMatchObject({
      label: "Default Subject",
      state: "disabled"
    });

    await app.close();
  });

  it("validates the current API key without consuming request limits", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Client validation credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 1,
        requestsPerDay: null,
        concurrentRequests: 1
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const validation = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });
    expect(validation.statusCode).toBe(200);
    expect(validation.json()).toEqual({
      valid: true,
      subject: {
        id: "subj_dev",
        label: "Credential Subject"
      },
      credential: {
        prefix: `cgw.${issued.record.prefix}`,
        scope: "code",
        expires_at: "2030-02-01T00:00:00.000Z",
        rate: {
          requestsPerMinute: 1,
          requestsPerDay: null,
          concurrentRequests: 1
        }
      }
    });

    const firstLimitedRoute = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    expect(firstLimitedRoute.statusCode).toBe(200);

    const secondLimitedRoute = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    expect(secondLimitedRoute.statusCode).toBe(429);
    expect(secondLimitedRoute.json().error.code).toBe("rate_limited");

    await app.close();
  });

  it("exposes image_generation capability on current credential entitlements", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Image enabled credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_image_v1",
      displayName: "Image Trial",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_image_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers: { authorization: `Bearer ${issued.token}` }
    });

    expect(current.statusCode).toBe(200);
    expect(current.json().entitlement.feature_policy).toMatchObject({
      capabilities: ["chat", "tools", "image_generation"],
      image_generation: {
        enabled: true,
        allowed_models: ["medcode-image-default"],
        default_model: "medcode-image-default",
        allowed_sizes: ["1024x1024", "1024x1536", "1536x1024", "1536x512", "auto"]
      }
    });

    await app.close();
  });

  it.each(["qwen-image", "openai-api"] as const)("advertises image editing only for an entitled Qwen primary (%s)", async (kind) => {
    const { store, headers } = createImageEntitledStore();
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      imageGenerationProvider: new FakeImageGenerationProvider(undefined, kind), logger: false });
    try {
      const response = await app.inject({ method: "GET", url: "/gateway/images/capabilities", headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject(kind === "qwen-image"
        ? { reference_images: { max_count: 1, max_bytes: 4194304 }, quality_steps: { low: 30, medium: 40, high: 50 }, banner_size: "1536x512" }
        : { reference_images: null, quality_steps: null, banner_size: null });
      expect((await app.inject({ method: "GET", url: "/gateway/images/capabilities" })).statusCode).toBe(401);
    } finally { await app.close(); }
  });

  it("routes ordinary generation to Grok medium while keeping edits and banners on Qwen", async () => {
    const { store, headers } = createImageEntitledStore();
    const qwen = new FakeImageGenerationProvider(undefined, "qwen-image");
    const dir = mkdtempSync(path.join(tmpdir(), "gateway-image-route-"));
    const file = path.join(dir, "keys");
    writeFileSync(file, "xai:test-key");
    vi.stubEnv("MEDCODE_IMAGE_BILLING_FALLBACK_KEYS_FILE", file);
    vi.stubEnv("MEDCODE_IMAGE_GENERATION_ENABLED", "1");
    vi.stubEnv("MEDCODE_IMAGE_FALLBACK_ENABLED", "0");
    vi.stubEnv("MEDCODE_IMAGE_TEXT_ROUTE", "grok-medium");
    const jpeg = await sharp({ create: { width: 96, height: 64, channels: 3, background: "white" } }).jpeg().toBuffer();
    const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ model: "grok-imagine-image-2.0", quality: "medium" });
      return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
    });
    vi.stubGlobal("fetch", fetch);
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      imageGenerationProvider: qwen, logger: false });
    try {
      const generate = (payload: object) => app.inject({ method: "POST", url: "/gateway/images/generations",
        headers, payload: { prompt: "A blue circle", ...payload } });
      const response = await generate({ size: "1536x1024", output_format: "png" });
      expect(response.statusCode).toBe(200);
      const [image] = response.json().data;
      expect(image.mime_type).toBe("image/png");
      expect(await sharp(Buffer.from(image.b64_json, "base64")).metadata()).toMatchObject({ format: "png", width: 1536, height: 1024 });
      expect((await generate({ size: "1536x512" })).statusCode).toBe(200);
      expect((await generate({ reference_image: { b64_json: jpeg.toString("base64") } })).statusCode).toBe(200);
      expect(qwen.calls).toHaveLength(2);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never forwards reference pixels or banner requests to a text-only image provider", async () => {
    const { store, headers } = createImageEntitledStore();
    const provider = new FakeImageGenerationProvider();
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      imageGenerationProvider: provider, logger: false });
    try {
      for (const input of [{ reference_image: { b64_json: "QUJD" } }, { size: "1536x512" }]) {
        const response = await app.inject({ method: "POST", url: "/gateway/images/generations", headers,
          payload: { prompt: "A banner", ...input } });
        expect(response.statusCode).toBe(400);
      }
      expect(provider.calls).toHaveLength(0);
    } finally { await app.close(); }
  });

  it("does not replay a failed image edit through a cloud fallback", async () => {
    const { store, headers } = createImageEntitledStore();
    const primary = new FakeImageGenerationProvider(new GatewayError({ code: "upstream_unavailable", httpStatus: 503,
      upstreamStatus: 503, message: "Qwen unavailable" }), "qwen-image");
    const fallback = new FakeImageGenerationProvider();
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      imageGenerationProvider: primary, imageGenerationBillingFallbacks: [{ provider: fallback }], logger: false });
    try {
      const response = await app.inject({ method: "POST", url: "/gateway/images/generations", headers,
        payload: { prompt: "Preserve this logo", reference_image: { b64_json: "QUJD" } } });
      expect(response.statusCode).toBe(503);
      expect(primary.calls).toHaveLength(1);
      expect(fallback.calls).toHaveLength(0);
    } finally { await app.close(); }
  });

  it("accepts reference bodies above the old 1 MiB limit and rejects bodies above 6 MiB", async () => {
    const { store, headers } = createImageEntitledStore();
    const provider = new FakeImageGenerationProvider(undefined, "qwen-image");
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      imageGenerationProvider: provider, logger: false });
    try {
      const reference = Buffer.alloc(1024 * 1024).toString("base64");
      const response = await app.inject({ method: "POST", url: "/gateway/images/generations", headers,
        payload: { prompt: "Edit", reference_image: { b64_json: reference } } });
      expect(response.statusCode).toBe(200);
      expect(provider.calls[0]?.request.referenceImage).toBe(reference);
      const oversized = await app.inject({ method: "POST", url: "/gateway/images/generations", headers,
        payload: { prompt: "Edit", reference_image: { b64_json: "A".repeat(6 * 1024 * 1024) } } });
      expect(oversized.statusCode).toBe(413);
      expect(provider.calls).toHaveLength(1);
    } finally { await app.close(); }
  });

  it("generates images for credentials with image_generation capability", async () => {
    const { store, issued, headers } = createImageEntitledStore();
    const imageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      imageGenerationProvider: imageProvider,
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a clean medical mechanism diagram.",
        size: "auto",
        metadata: {
          client: "medevidence-desktop",
          session_id: "ses_1"
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expectRequestIdHeader(response);
    expect(response.json()).toMatchObject({
      id: expect.stringMatching(/^imgreq_/),
      model: "medcode-image-default",
      created: 1778123456,
      data: [
        {
          b64_json: "ZmFrZS1pbWFnZQ==",
          mime_type: "image/jpeg"
        }
      ],
      usage: {
        total_tokens: 12,
        input_tokens: 5,
        output_tokens: 7
      }
    });
    expect(imageProvider.calls).toHaveLength(1);
    expect(imageProvider.calls[0]).toMatchObject({
      upstreamModel: "gpt-image-2",
      request: {
        model: "medcode-image-default",
        size: "1024x1024",
        outputSize: "1024x1024",
        quality: "low",
        outputFormat: "jpeg"
      }
    });
    expect(imageProvider.calls[0].request.metadata).toEqual({
      client: "medevidence-desktop",
      session_id: "ses_1"
    });
    expect(issued.record.prefix).toBeTruthy();

    await app.close();
  });

  it("routes image generation through an account-bound image provider", async () => {
    const { store, headers } = createImageEntitledStore();
    const imageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(imageProvider.calls).toHaveLength(1);
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        upstreamAccountId: "codex-pro-1",
        provider: "openai-api",
        publicModelId: "medcode-image-default",
        upstreamModel: "gpt-image-2",
        status: "ok"
      })
    ]);

    await app.close();
  });

  it("records image requests when the client disconnects before the upstream response", async () => {
    const { store, headers } = createImageEntitledStore();
    const imageProvider = new HangingImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      imageGenerationProvider: imageProvider,
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as AddressInfo;
      const request = http.request({
        method: "POST",
        host: "127.0.0.1",
        port: address.port,
        path: "/gateway/images/generations",
        headers: {
          ...headers,
          "content-type": "application/json"
        }
      });
      request.on("error", () => undefined);
      request.end(
        JSON.stringify({
          model: "medcode-image-default",
          prompt: "Create a diagram.",
          size: "1024x1024"
        })
      );

      await imageProvider.started;
      request.destroy();

      await eventually(() => {
        expect(store.listRequestEvents({ limit: 1 })).toEqual([
          expect.objectContaining({
            status: "error",
            errorCode: "client_aborted"
          })
        ]);
      });
    } finally {
      await app.close();
    }
  });

  it("returns a 504 when the image request total timeout elapses", async () => {
    const previousTimeout = process.env.MEDCODE_IMAGE_REQUEST_TIMEOUT_MS;
    process.env.MEDCODE_IMAGE_REQUEST_TIMEOUT_MS = "20";
    const accountIds = ["codex-pro-1", "codex-pro-2"];
    const issued = issueCredentialForHrwAccount("codex-pro-1", accountIds);
    const { store, headers } = createImageEntitledStore(issued);
    const firstImageProvider = new HangingImageGenerationProvider();
    const secondImageProvider = new HangingImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider: firstImageProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: testUpstreamAccount("codex-pro-2", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_B"
          }),
          provider: new FakeProvider(),
          imageProvider: secondImageProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/gateway/images/generations",
        headers,
        payload: {
          model: "medcode-image-default",
          prompt: "Create a diagram.",
          size: "1024x1024"
        }
      });

      expect(response.statusCode).toBe(504);
      expect(response.json().error.code).toBe("upstream_timeout");
      expect(firstImageProvider.calls.length + secondImageProvider.calls.length).toBe(1);
      expect(store.listRequestEvents({ limit: 1 })).toEqual([
        expect.objectContaining({
          status: "error",
          errorCode: "upstream_timeout"
        })
      ]);
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.MEDCODE_IMAGE_REQUEST_TIMEOUT_MS;
      } else {
        process.env.MEDCODE_IMAGE_REQUEST_TIMEOUT_MS = previousTimeout;
      }
      await app.close();
    }
  });

  it("does not fall back to the legacy image provider when image binding is declared but unavailable", async () => {
    const { store, headers } = createImageEntitledStore();
    const legacyImageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      imageGenerationProvider: legacyImageProvider,
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider: null,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("upstream_unavailable");
    expect(legacyImageProvider.calls).toHaveLength(0);

    await app.close();
  });

  it("retries image generation on another account after key invalid", async () => {
    const accountIds = ["codex-pro-1", "codex-pro-2"];
    const issued = issueCredentialForHrwAccount("codex-pro-1", accountIds);
    const { store, headers } = createImageEntitledStore(issued);
    const firstImageProvider = new FakeImageGenerationProvider(
      new GatewayError({
        code: "upstream_unavailable",
        message: "Image generation service is unavailable.",
        httpStatus: 503,
        upstreamStatus: 401
      })
    );
    const secondImageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider: firstImageProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: testUpstreamAccount("codex-pro-2", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_B"
          }),
          provider: new FakeProvider(),
          imageProvider: secondImageProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(firstImageProvider.calls).toHaveLength(1);
    expect(secondImageProvider.calls).toHaveLength(1);
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        upstreamAccountId: "codex-pro-2",
        status: "ok"
      })
    ]);

    await app.close();
  });

  it("uses the billing fallback image provider with gpt-image-1.5 after billing hard limit", async () => {
    const { store, headers } = createImageEntitledStore();
    const primaryImageProvider = new FakeImageGenerationProvider(
      new GatewayError({
        code: "upstream_unavailable",
        message: "Billing hard limit has been reached.",
        httpStatus: 503,
        upstreamStatus: 400
      })
    );
    const fallbackImageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider: primaryImageProvider,
          maxConcurrent: 1
        }
      ],
      imageGenerationBillingFallbackProvider: fallbackImageProvider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(primaryImageProvider.calls).toHaveLength(1);
    expect(primaryImageProvider.calls[0].upstreamModel).toBe("gpt-image-2");
    expect(fallbackImageProvider.calls).toHaveLength(1);
    expect(fallbackImageProvider.calls[0].upstreamModel).toBe("gpt-image-1.5");
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        upstreamAccountId: "image-billing-fallback",
        provider: "openai-api",
        publicModelId: "medcode-image-default",
        upstreamModel: "gpt-image-1.5",
        status: "ok"
      })
    ]);

    await app.close();
  });

  it.each(["llada-image", "qwen-image"] as const)("uses the fallback image provider when %s is rate limited", async (primaryKind) => {
    const { store, headers } = createImageEntitledStore();
    const primaryImageProvider = new FakeImageGenerationProvider(
      new GatewayError({
        code: "rate_limited",
        message: "Generation queue is full.",
        httpStatus: 429,
        upstreamStatus: 429
      }),
      primaryKind
    );
    const fallbackImageProvider = new FakeImageGenerationProvider();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      imageGenerationProvider: primaryImageProvider,
      imageGenerationBillingFallbacks: [
        {
          accountId: "image-billing-fallback-gpt-image-2",
          provider: fallbackImageProvider,
          upstreamModel: "gpt-image-2"
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(primaryImageProvider.calls).toHaveLength(1);
    expect(fallbackImageProvider.calls).toHaveLength(1);
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        upstreamAccountId: "image-billing-fallback-gpt-image-2",
        provider: "openai-api",
        upstreamModel: "gpt-image-2",
        status: "ok"
      })
    ]);

    await app.close();
  });

  it.each([429, 503, 504])("does not switch image models on HTTP %s when fallbacks are disabled", async (status) => {
    const previous = process.env.MEDCODE_IMAGE_FALLBACK_ENABLED;
    process.env.MEDCODE_IMAGE_FALLBACK_ENABLED = "0";
    const { store, headers } = createImageEntitledStore();
    const primary = new FakeImageGenerationProvider(new GatewayError({
      code: status === 429 ? "rate_limited" : status === 504 ? "upstream_timeout" : "upstream_unavailable",
      message: "Synthetic image capacity failure.", httpStatus: status, upstreamStatus: status,
      ...(status === 429 ? { retryAfterSeconds: 30 } : {})
    }), "qwen-image");
    const fallback = new FakeImageGenerationProvider();
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(),
      sessionStore: store, observationStore: store, imageGenerationProvider: primary,
      imageGenerationBillingFallbacks: [{ provider: fallback }], logger: false });
    try {
      const response = await app.inject({ method: "POST", url: "/gateway/images/generations",
        headers, payload: { model: "medcode-image-default", prompt: "A diagram.", size: "1024x1024" } });
      expect(response.statusCode).toBe(status);
      if (status === 429) expect(response.headers["retry-after"]).toBe("30");
      expect(primary.calls).toHaveLength(1);
      expect(fallback.calls).toHaveLength(0);
      expect(store.listRequestEvents({ limit: 1 })[0]?.provider).toBe("qwen-image");
    } finally {
      if (previous === undefined) delete process.env.MEDCODE_IMAGE_FALLBACK_ENABLED;
      else process.env.MEDCODE_IMAGE_FALLBACK_ENABLED = previous;
      await app.close();
    }
  });

  it("tries the next billing fallback image provider when a fallback key is also exhausted", async () => {
    const { store, headers } = createImageEntitledStore();
    const billingLimitError = new GatewayError({
      code: "upstream_unavailable",
      message: "Billing hard limit has been reached.",
      httpStatus: 503,
      upstreamStatus: 400
    });
    const primaryImageProvider = new FakeImageGenerationProvider(billingLimitError);
    const exhaustedFallbackProvider = new FakeImageGenerationProvider(billingLimitError);
    const workingFallbackProvider = new FakeImageGenerationProvider(undefined, "xai");
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1", {
            imageApiKeyEnv: "MEDCODE_IMAGE_OPENAI_API_KEY_A"
          }),
          provider: new FakeProvider(),
          imageProvider: primaryImageProvider,
          maxConcurrent: 1
        }
      ],
      imageGenerationBillingFallbacks: [
        {
          accountId: "image-billing-fallback-openai-1",
          provider: exhaustedFallbackProvider,
          upstreamModel: "gpt-image-1.5"
        },
        {
          accountId: "image-billing-fallback-xai-1",
          provider: workingFallbackProvider,
          upstreamModel: "grok-imagine-image-quality"
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers,
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(primaryImageProvider.calls).toHaveLength(1);
    expect(exhaustedFallbackProvider.calls).toHaveLength(1);
    expect(workingFallbackProvider.calls).toHaveLength(1);
    expect(workingFallbackProvider.calls[0].upstreamModel).toBe("grok-imagine-image-quality");
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        upstreamAccountId: "image-billing-fallback-xai-1",
        provider: "xai",
        publicModelId: "medcode-image-default",
        upstreamModel: "grok-imagine-image-quality",
        status: "ok"
      })
    ]);

    await app.close();
  });

  it("rejects image generation without image_generation capability using the client error shape", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Chat only credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_chat_v1",
      displayName: "Chat Only",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_chat_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      imageGenerationProvider: new FakeImageGenerationProvider(),
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/images/generations",
      headers: { authorization: `Bearer ${issued.token}` },
      payload: {
        model: "medcode-image-default",
        prompt: "Create a diagram.",
        size: "1024x1024"
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: {
        code: "plan_capability_required",
        message: "This credential is not entitled for image generation.",
        request_id: requestId
      }
    });

    await app.close();
  });

  it("rejects invalid API keys on the current credential validation route", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers: { authorization: "Bearer wrong" }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("invalid_credential");

    await app.close();
  });

  it("resolves Gateway-brokered unified client keys and accepts them as Gateway credentials", async () => {
    const previousSecret = process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
    const previousPublicBaseUrl = process.env.GATEWAY_PUBLIC_BASE_URL;
    const encryptionSecret = "unified-resolver-test-secret";
    process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = encryptionSecret;
    process.env.GATEWAY_PUBLIC_BASE_URL = "https://gateway.example";

    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Unified backing credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const medevidenceKey = "mev2_live_resolver_test_secret_1234567890";
    const unified = issueUnifiedClientKey({
      subjectId: "subj_dev",
      label: "Desktop unified key",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      codexCredentialId: issued.record.id,
      codexCredentialPrefix: issued.record.prefix,
      codexKeyCiphertext: encryptSecret(issued.token, encryptionSecret),
      medevidenceKeyCiphertext: encryptSecret(medevidenceKey, encryptionSecret),
      medevidenceKeyPrefix: "mev2_live_resolver",
      metadata: {
        medevidence_base_url: "https://medevidence.example/"
      },
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.insertUnifiedClientKey(unified.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    try {
      const resolved = await app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${unified.token}` }
      });
      expect(resolved.statusCode).toBe(200);
      expect(resolved.json()).toMatchObject({
        valid: true,
        unified_key: {
          prefix: `cgu_live_${unified.record.prefix}`,
          label: "Desktop unified key",
          expires_at: "2030-02-01T00:00:00.000Z"
        },
        subject: {
          id: "subj_dev",
          label: "Credential Subject"
        },
        codex_gateway: {
          endpoint_base_url: "https://gateway.example/v1",
          credential_validation_url: "https://gateway.example/gateway/credentials/current",
          key_prefix: `cgw.${issued.record.prefix}`,
          api_key: issued.token
        },
        medevidence: {
          base_url: "https://medevidence.example",
          key_prefix: "mev2_live_resolver",
          api_key: medevidenceKey
        }
      });
      expect(JSON.stringify(resolved.json())).not.toContain(unified.token);
      expect(store.listAdminAuditEvents({ action: "unified-key-resolve" })).toEqual([
        expect.objectContaining({
          action: "unified-key-resolve",
          targetUserId: "subj_dev",
          targetCredentialId: unified.record.id,
          targetCredentialPrefix: unified.record.prefix,
          status: "ok",
          errorMessage: null,
          params: {
            codex_credential_prefix: issued.record.prefix,
            medevidence_key_prefix: "mev2_live_resolver"
          }
        })
      ]);

      const directGatewayUse = await app.inject({
        method: "GET",
        url: "/gateway/status",
        headers: { authorization: `Bearer ${unified.token}` }
      });
      expect(directGatewayUse.statusCode).toBe(200);
      expect(directGatewayUse.json().subject).toEqual({
        id: "subj_dev",
        label: "Credential Subject"
      });

      const gatewayCredentialOnResolve = await app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${issued.token}` }
      });
      expect(gatewayCredentialOnResolve.statusCode).toBe(401);
      expect(gatewayCredentialOnResolve.json().error.code).toBe("invalid_credential");

      store.revokeAccessCredentialByPrefix(issued.record.prefix, new Date("2026-01-02T00:00:00Z"));
      const revokedBackingCredential = await app.inject({
        method: "POST",
        url: "/gateway/unified-keys/resolve",
        headers: { authorization: `Bearer ${unified.token}` }
      });
      expect(revokedBackingCredential.statusCode).toBe(401);
      expect(revokedBackingCredential.json().error.code).toBe("revoked_credential");
    } finally {
      await app.close();
      if (previousSecret === undefined) {
        delete process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      } else {
        process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = previousSecret;
      }
      if (previousPublicBaseUrl === undefined) {
        delete process.env.GATEWAY_PUBLIC_BASE_URL;
      } else {
        process.env.GATEWAY_PUBLIC_BASE_URL = previousPublicBaseUrl;
      }
    }
  });

  it("attributes a revoked unified-key request to its backing credential", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_revoked_unified",
      label: "Unified backing credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const unified = issueUnifiedClientKey({
      subjectId: issued.record.subjectId,
      label: "Revoked unified key",
      expiresAt: issued.record.expiresAt,
      codexCredentialId: issued.record.id,
      codexCredentialPrefix: issued.record.prefix,
      codexKeyCiphertext: "ciphertext-not-used-by-direct-auth",
      medevidenceKeyCiphertext: "ciphertext-not-used-by-direct-auth",
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: issued.record.subjectId,
      label: "Revoked unified subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.insertUnifiedClientKey(unified.record);
    store.revokeUnifiedClientKeyByPrefix(unified.record.prefix, new Date("2026-01-02T00:00:00Z"));
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${unified.token}` }
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("revoked_credential");
      expect(store.listRequestEvents({ limit: 1 })).toEqual([
        expect.objectContaining({
          credentialId: issued.record.id,
          subjectId: issued.record.subjectId,
          scope: "code",
          status: "error",
          errorCode: "revoked_credential"
        })
      ]);
    } finally {
      await app.close();
    }
  });

  it("serves billing admin plans, entitlement events, entitlements, and usage behind a separate token", async () => {
    const { store, issued } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_billing_v1",
      displayName: "Billing Pro",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    store.insertRequestEvent({
      requestId: "req_billing_usage",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex",
      provider: "openai-codex",
      publicModelId: "medcode",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      startedAt: new Date("2026-05-12T03:00:00Z"),
      durationMs: 10,
      firstByteMs: 5,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedPromptTokens: 0,
      estimatedTokens: null,
      usageSource: "provider"
    });
    const billingHeaders = { authorization: "Bearer billing-admin-token-1234567890" };
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      now: () => new Date("2026-05-20T00:00:00Z"),
      logger: false
    });

    const ordinaryCredential = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${issued.token}` }
    });
    expect(ordinaryCredential.statusCode).toBe(401);
    expect(ordinaryCredential.json().error.code).toBe("invalid_credential");

    const usagePage = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/usage-ui"
    });
    expect(usagePage.statusCode).toBe(200);
    expect(usagePage.headers["content-type"]).toContain("text/html");
    expect(usagePage.headers["cache-control"]).toBe("no-store");
    expect(usagePage.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(usagePage.body).toContain("Billing Usage");
    expect(usagePage.body).toContain("gatewayBillingAdminToken");
    expect(usagePage.body).toContain("/gateway/admin/billing/v1/usage?");
    expect(usagePage.body).toContain('"id":"max","displayName":"Max"');
    expect(usagePage.body).not.toContain('"id":"medcode","displayName":"Max"');

    const plans = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: billingHeaders
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.headers["cache-control"]).toBe("no-store");
    expect(plans.json().plans).toEqual([
      expect.objectContaining({
        id: "plan_billing_v1",
        display_name: "Billing Pro",
        feature_policy: expect.objectContaining({
          capabilities: ["chat", "tools", "image_generation"]
        })
      })
    ]);

    const purchasePayload = {
      event_type: "purchase",
      apply_mode: "apply",
      provider: "stripe",
      external_order_id: "pay_123",
      external_event_id: "evt_123",
      subject_id: "subj_dev",
      plan_id: "plan_billing_v1",
      period_kind: "monthly",
      period_start: "2026-05-11T00:00:00.000Z",
      period_end: "2030-06-11T00:00:00.000Z",
      amount_minor: 1999,
      currency: "USD",
      metadata: {
        sku: "medcode_pro_monthly"
      }
    };
    const purchase = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/entitlement-events",
      headers: {
        ...billingHeaders,
        "Idempotency-Key": "stripe:pay_123:purchase"
      },
      payload: purchasePayload
    });
    const requestId = expectRequestIdHeader(purchase);
    expect(purchase.statusCode).toBe(200);
    expect(purchase.json()).toMatchObject({
      applied: true,
      idempotent_replay: false,
      billing_event: {
        provider: "stripe",
        external_order_id: "pay_123",
        event_type: "purchase",
        apply_mode: "apply",
        status: "applied"
      },
      plan: {
        id: "plan_billing_v1",
        display_name: "Billing Pro"
      },
      entitlement: {
        plan_id: "plan_billing_v1",
        period_kind: "monthly",
        period_start: "2026-05-11T00:00:00.000Z",
        period_end: "2030-06-11T00:00:00.000Z",
        state: "active"
      },
      cancelled_entitlement_ids: []
    });
    expect(purchase.json().error).toBeUndefined();
    expect(requestId).toMatch(/^req-/);

    const replay = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/entitlement-events",
      headers: {
        ...billingHeaders,
        "Idempotency-Key": "stripe:pay_123:purchase"
      },
      payload: purchasePayload
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      applied: true,
      idempotent_replay: true
    });
    expect(replay.json().entitlement.id).toBe(purchase.json().entitlement.id);

    const conflict = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/entitlement-events",
      headers: {
        ...billingHeaders,
        "Idempotency-Key": "stripe:pay_123:purchase"
      },
      payload: {
        ...purchasePayload,
        amount_minor: 2999
      }
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("idempotency_conflict");

    const event = await app.inject({
      method: "GET",
      url: `/gateway/admin/billing/v1/entitlement-events/${encodeURIComponent("stripe:pay_123:purchase")}`,
      headers: billingHeaders
    });
    expect(event.statusCode).toBe(200);
    expect(event.json().billing_event).toMatchObject({
      idempotency_key: "stripe:pay_123:purchase",
      status: "applied",
      entitlement_id: purchase.json().entitlement.id
    });

    const entitlements = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/users/subj_dev/entitlements",
      headers: billingHeaders
    });
    expect(entitlements.statusCode).toBe(200);
    expect(entitlements.json().current).toMatchObject({
      id: purchase.json().entitlement.id,
      plan_id: "plan_billing_v1"
    });

    const usage = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/usage?subject_id=subj_dev&from=2026-05-01T00:00:00.000Z&to=2026-06-01T00:00:00.000Z&group_by=day",
      headers: billingHeaders
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().rows).toEqual([
      {
        period_start: "2026-05-12T00:00:00.000Z",
        request_count: 1,
        success_count: 1,
        error_count: 0,
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        estimated_tokens: 0
      }
    ]);

    const usageByModel = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/usage?subject_id=subj_dev&from=2026-05-01T00:00:00.000Z&to=2026-06-01T00:00:00.000Z&group_by=model&public_model_id=max",
      headers: billingHeaders
    });
    expect(usageByModel.statusCode).toBe(200);
    expect(usageByModel.json().rows).toEqual([
      {
        period_start: null,
        public_model_id: "max",
        model_display_name: "Max",
        request_count: 1,
        success_count: 1,
        error_count: 0,
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        estimated_tokens: 0
      }
    ]);

    await app.close();
  });

  it("serves the real-user issuance UI and guards its job routes", async () => {
    const previousSecret = process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
    const previousPublicBaseUrl = process.env.GATEWAY_PUBLIC_BASE_URL;
    const previousVersionGate = process.env.GATEWAY_DESKTOP_VERSION_GATE;
    const previousMinimumVersion = process.env.GATEWAY_MINIMUM_DESKTOP_VERSION;
    const previousDownloadUrl = process.env.GATEWAY_DESKTOP_DOWNLOAD_URL;
    process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = "real-user-issue-secret-1234567890";
    process.env.GATEWAY_PUBLIC_BASE_URL = phoneAuthGatewayOrigin;
    process.env.GATEWAY_DESKTOP_VERSION_GATE = "auth_only";
    process.env.GATEWAY_MINIMUM_DESKTOP_VERSION = "2.0.0-beta.76";
    process.env.GATEWAY_DESKTOP_DOWNLOAD_URL = "https://updates.invalid/desktop-downloads/beta";
    const store = createSqliteStore({ path: ":memory:" });
    store.createPlan({
      id: "plan_billing_v1",
      displayName: "Billing Pro",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const recoverySecret = "real-user-recovery-secret-test-only";
    const { privateKey } = generateKeyPairSync("ed25519");
    const phoneAuthService = new PhoneAuthService({
      mode: "transition",
      store,
      credentialStore: store,
      unifiedKeyStore: store,
      entitlementStore: store,
      publicGatewayBaseUrl: phoneAuthGatewayOrigin,
      issuer: `${phoneAuthGatewayOrigin}/gateway/auth/v1`,
      audience: "codex-gateway",
      activeKid: "real-user-test-only",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      phoneLookupSecret: "real-user-phone-lookup-secret-test-only",
      phoneEncryptionSecret: "real-user-phone-encryption-secret-test-only",
      unifiedKeyRecoverySecret: recoverySecret,
      apiKeyEncryptionSecret: "real-user-issue-secret-1234567890",
      now: () => new Date("2026-05-01T00:00:00Z")
    });
    vi.stubGlobal("fetch", async () => {
      throw new Error("real-user validation disabled in route test");
    });
    const billingHeaders = { authorization: "Bearer billing-admin-token-1234567890" };
    const upstreamV2Client = new FakeUpstreamV2Client();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      upstreamV2Client,
      phoneAuthService,
      externalIdentityProvider: "medevidence_billing_test",
      unifiedKeyRecoverySecret: recoverySecret,
      logger: false
    });

    try {
      const page = await app.inject({
        method: "GET",
        url: "/gateway/admin/billing/v1/real-user-issue-ui"
      });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
      expect(page.body).toContain("发放用户 Key");
      expect(page.body).toContain('BASE = "/gateway/admin/billing/v1"');
      expect(page.body).toContain('BASE + "/real-user-issue"');
      expect(page.body).toContain("标准 20/分");
      // The plan is fixed and the scope is derived from it; neither may come
      // back as an operator-facing control.
      expect(page.body).toContain("plan_internal_high_quota_image_v1");
      expect(page.body).not.toContain('id="plan"');
      expect(page.body).not.toContain('id="scope"');
      // The page shell must never carry a credential of its own.
      expect(page.body).not.toContain("billing-admin-token-1234567890");

      const anonymous = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        payload: { name: "张三", phone: "13800138000", plan_id: "plan_billing_v1" }
      });
      expect(anonymous.statusCode).toBe(401);

      const unknownPlan = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: { name: "张三", phone: "13800138000", plan_id: "plan_missing" }
      });
      expect(unknownPlan.statusCode).toBe(400);
      expect(unknownPlan.json().error.message).toContain("plan_missing");

      const badPhone = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: { name: "张三", phone: "abc", plan_id: "plan_billing_v1" }
      });
      expect(badPhone.statusCode).toBe(400);

      const formattedPhone = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: { name: "张三", phone: "138-0013-8000", plan_id: "plan_billing_v1" }
      });
      expect(formattedPhone.statusCode).toBe(400);

      const shortValidity = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: {
          name: "张三",
          phone: "13800138000",
          plan_id: "plan_billing_v1",
          validity_days: 30
        }
      });
      expect(shortValidity.statusCode).toBe(400);
      expect(shortValidity.json().error.message).toContain("90");

      const lowRpm = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: {
          name: "张三",
          phone: "13800138000",
          plan_id: "plan_billing_v1",
          rpm: 10
        }
      });
      expect(lowRpm.statusCode).toBe(400);
      expect(lowRpm.json().error.message).toContain("20");

      const scopeMismatch = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: {
          name: "张三",
          phone: "13800138000",
          plan_id: "plan_billing_v1",
          scope: "medical"
        }
      });
      expect(scopeMismatch.statusCode).toBe(400);
      expect(scopeMismatch.json().error.message).toContain("medical");

      const unknownJob = await app.inject({
        method: "GET",
        url: "/gateway/admin/billing/v1/real-user-issue/rui_missing",
        headers: billingHeaders
      });
      expect(unknownJob.statusCode).toBe(404);
      expect(unknownJob.json().error.code).toBe("issue_job_not_found");

      // A valid request is accepted immediately; the operator polls for the
      // rest because issuance takes far longer than one request should stay open.
      const accepted = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/real-user-issue",
        headers: billingHeaders,
        payload: { name: "张三", phone: "+8613800138000", plan_id: "plan_billing_v1" }
      });
      expect(accepted.statusCode).toBe(202);
      const acceptedBody = accepted.json();
      expect(acceptedBody.job_id).toMatch(/^rui_/);
      expect(acceptedBody.authority_mode).toBe("r760_only");
      expect(acceptedBody.phone_tail).toBe("8000");
      expect(acceptedBody.external_user_id).toBe("phone_13800138000");
      expect(acceptedBody.unified_key).toBeUndefined();
      expect(acceptedBody.steps).toHaveLength(6);

      let finishedJob = acceptedBody;
      for (let attempt = 0; attempt < 50 && finishedJob.state !== "retryable"; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        const jobResponse = await app.inject({
          method: "GET",
          url: `/gateway/admin/billing/v1/real-user-issue/${acceptedBody.job_id}`,
          headers: billingHeaders
        });
        expect(jobResponse.statusCode).toBe(200);
        finishedJob = jobResponse.json();
      }
      expect(finishedJob.state).toBe("retryable");
      expect(finishedJob.recovery_action).toBe("resume");
      expect(upstreamV2Client.disableCalls).toHaveLength(0);
      const failedSubject = store.getSubjectByExternalIdentity({
        provider: "manual_trial",
        externalUserId: "phone_13800138000"
      });
      expect(failedSubject).toMatchObject({
        phoneNumber: "+8613800138000",
        state: "active"
      });
      expect(store.getPhoneAuthIdentityBySubjectId(failedSubject!.id)?.state).toBe("active");
      expect(store.getPlan(phoneSignupFreePlanId)).toBeNull();
      expect(store.listEntitlements({ subjectId: failedSubject!.id })).toEqual([
        expect.objectContaining({ planId: "plan_billing_v1", state: "active" })
      ]);

      const jobs = await app.inject({
        method: "GET",
        url: "/gateway/admin/billing/v1/real-user-issues",
        headers: billingHeaders
      });
      expect(jobs.statusCode).toBe(200);
      expect(jobs.json().jobs).toHaveLength(1);
      expect(jobs.json().jobs[0].unified_key).toBeUndefined();
    } finally {
      await app.close();
      if (previousSecret === undefined) {
        delete process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      } else {
        process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = previousSecret;
      }
      if (previousPublicBaseUrl === undefined) {
        delete process.env.GATEWAY_PUBLIC_BASE_URL;
      } else {
        process.env.GATEWAY_PUBLIC_BASE_URL = previousPublicBaseUrl;
      }
      if (previousVersionGate === undefined) delete process.env.GATEWAY_DESKTOP_VERSION_GATE;
      else process.env.GATEWAY_DESKTOP_VERSION_GATE = previousVersionGate;
      if (previousMinimumVersion === undefined) delete process.env.GATEWAY_MINIMUM_DESKTOP_VERSION;
      else process.env.GATEWAY_MINIMUM_DESKTOP_VERSION = previousMinimumVersion;
      if (previousDownloadUrl === undefined) delete process.env.GATEWAY_DESKTOP_DOWNLOAD_URL;
      else process.env.GATEWAY_DESKTOP_DOWNLOAD_URL = previousDownloadUrl;
      vi.unstubAllGlobals();
    }
  });

  it("resets request and token quota through billing admin", async () => {
    const tokenPolicy = {
      tokensPerMinute: null,
      tokensPerDay: 100,
      tokensPerMonth: 1_000,
    tokensTotal: null,
      maxPromptTokensPerRequest: null,
      maxTotalTokensPerRequest: null,
      reserveTokensPerRequest: 0,
      missingUsageCharge: "none" as const
    };
    const { store, issued, headers } = createCredentialBackedStore({
      requestsPerMinute: 100,
      requestsPerDay: 1,
      concurrentRequests: 1
    });
    const fixedNow = () => new Date("2026-05-21T12:00:00Z");
    const rateLimiter = new InMemoryRequestRateLimiter({
      now: fixedNow
    });
    // Seed the first 499 calls without spending model/token quota.
    for (let i = 0; i < 499; i++) {
      const permit = rateLimiter.acquire({ key: issued.record.id, scope: "credential",
        policy: { requestsPerMinute: 1000, requestsPerDay: 500, concurrentRequests: 1 } });
      if (!("release" in permit)) throw permit.error;
      permit.release();
    }
    rateLimiter.reset({ key: issued.record.id, windows: ["minute"] });
    store.createPlan({
      id: "plan_quota_reset_v1",
      displayName: "Quota Reset",
      scopeAllowlist: ["code"],
      policy: tokenPolicy,
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_quota_reset_v1",
      periodKind: "one_off",
      periodStart: new Date("2026-05-01T00:00:00Z"),
      periodEnd: new Date("2026-06-01T00:00:00Z"),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider([
        { type: "message_delta", text: "ok" },
        {
          type: "completed",
          providerSessionRef: "provider_thread_quota_reset",
          usage: { promptTokens: 20, completionTokens: 40, totalTokens: 60 }
        }
      ]),
      sessionStore: store,
      rateLimiter,
      billingAdminToken: "billing-admin-token-1234567890",
      now: fixedNow,
      logger: false
    });
    const chatPayload = {
      model: "medcode",
      messages: [{ role: "user", content: "hello" }]
    };

    const first = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: chatPayload
    });
    expect(first.statusCode).toBe(200);

    const limited = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: chatPayload
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("rate_limited");

    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const beforeResetUsage = await limiter.getCurrentUsage({
      subjectId: "subj_dev",
      entitlementId: entitlement.id,
      entitlementPeriodStart: entitlement.periodStart,
      entitlementPeriodEnd: entitlement.periodEnd,
      policy: tokenPolicy,
      now: new Date("2026-05-21T12:00:00Z")
    });
    expect(beforeResetUsage.day.used).toBe(60);

    const reset = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/users/subj_dev/quota-reset",
      headers: { authorization: "Bearer billing-admin-token-1234567890" },
      payload: {
        request_windows: ["day"],
        token_windows: ["day"],
        reason: "support reset"
      }
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({
      subject_id: "subj_dev",
      credential_prefixes: [issued.record.prefix],
      request_reset: {
        status: "reset",
        windows: ["day"]
      },
      token_reset: {
        status: "reset",
        source: "entitlement",
        entitlement_id: entitlement.id,
        windows: ["day"],
        usage_before: {
          day: {
            used: 60
          }
        },
        usage_after: {
          day: {
            used: 0
          },
          month: {
            used: 60
          }
        }
      }
    });

    const afterReset = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: chatPayload
    });
    expect(afterReset.statusCode).toBe(200);

    expect(
      store.listAdminAuditEvents({ action: "quota-reset", limit: 1 })[0]
    ).toMatchObject({
      action: "quota-reset",
      targetUserId: "subj_dev",
      status: "ok"
    });

    await app.close();
  });

  it("rejects a conflicting Free reset through Billing without resetting request counters or losing late paid usage", async () => {
    const { store, issued, headers } = createCredentialBackedStore({ requestsPerMinute: 100, requestsPerDay: 1, concurrentRequests: 2 });
    const now = new Date("2026-09-11T01:00:00Z");
    // Pin a small Free allowance so the pending reservation must reach the paid
    // ledger; the production default in phoneSignupFreePlan stays out of scope.
    const freeTemplate = phoneSignupFreePlan(now);
    store.createPlan({ ...freeTemplate, id: "plan_free_once_fixture_v1",
      policy: { ...freeTemplate.policy, tokensTotal: 10_000 } });
    store.createPlan({ id: "plan_paid_monthly_v1", displayName: "Monthly", scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(), now });
    store.grantEntitlement({ subjectId: "subj_dev", planId: "plan_free_once_fixture_v1", periodKind: "unlimited", now });
    const paid = store.grantEntitlement({ subjectId: "subj_dev", planId: "plan_paid_monthly_v1", periodKind: "one_off",
      periodStart: now, periodEnd: new Date("2026-10-11T01:00:00Z"), now });
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const app = buildGateway({ authMode: "credential", sessionStore: store, now: () => now, logger: false,
      billingAdminToken: "billing-admin-token-1234567890",
      provider: new FakeProvider([{ type: "message_delta", text: "ok" }, { type: "completed",
        providerSessionRef: "review", usage: { promptTokens: 10_000, completionTokens: 0, totalTokens: 10_000 } }]) });
    try {
      const payload = { model: "medcode", messages: [{ role: "user", content: "ok" }] };
      expect((await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload })).statusCode).toBe(200);
      const pending = await limiter.acquire({ requestId: "billing-reset-pending", credentialId: issued.record.id, subjectId: "subj_dev",
        entitlementId: paid.id, entitlementPeriodStart: paid.periodStart, entitlementPeriodEnd: paid.periodEnd,
        policy: paid.policySnapshot, estimatedPromptTokens: 5_000, scope: "code", upstreamAccountId: null, provider: null, now });
      if (!pending.ok) throw pending.error;
      store.pauseEntitlement({ id: paid.id, now });
      const resetRequest = { method: "POST" as const, url: "/gateway/admin/billing/v1/users/subj_dev/quota-reset",
        headers: { authorization: "Bearer billing-admin-token-1234567890" },
        payload: { request_windows: ["day"], token_windows: ["day"], reason: "review" } };
      const blocked = await app.inject(resetRequest);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe("quota_reset_conflict");
      expect((await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload })).statusCode).toBe(429);
      expect((await limiter.finalize({ reservationId: pending.reservationId,
        usage: { promptTokens: 5_000, completionTokens: 0, totalTokens: 5_000 }, now })).finalTotalTokens).toBe(5_000);
      expect((await app.inject(resetRequest)).statusCode).toBe(200);
      expect((await limiter.getCurrentUsage({ subjectId: "subj_dev", entitlementId: paid.id,
        entitlementPeriodStart: paid.periodStart, entitlementPeriodEnd: paid.periodEnd, policy: paid.policySnapshot, now })).month.used).toBe(5_000);
    } finally { await app.close(); }
  });

  it("authenticates billing admin routes with a DB token without an env token", async () => {
    const { store } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_billing_db_v1",
      displayName: "Billing DB Token",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const billingToken = issueBillingAdminToken({
      label: "Payment joint test",
      kind: "test",
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      now: new Date("2026-05-01T00:00:00Z")
    });
    store.insertBillingAdminToken(billingToken.record);

    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminTokenMode: "db",
      logger: false
    });

    const plans = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${billingToken.token}` }
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.json().plans).toEqual([
      expect.objectContaining({
        id: "plan_billing_db_v1",
        display_name: "Billing DB Token"
      })
    ]);
    const firstLastUsedAt = store
      .getBillingAdminTokenByPrefix(billingToken.record.prefix)
      ?.lastUsedAt?.toISOString();
    expect(firstLastUsedAt).toBeTruthy();

    const secondPlans = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${billingToken.token}` }
    });
    expect(secondPlans.statusCode).toBe(200);
    expect(
      store.getBillingAdminTokenByPrefix(billingToken.record.prefix)?.lastUsedAt?.toISOString()
    ).toBe(firstLastUsedAt);

    const envStyleToken = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: "Bearer billing-admin-token-1234567890" }
    });
    expect(envStyleToken.statusCode).toBe(401);

    store.revokeBillingAdminTokenByPrefix(billingToken.record.prefix);
    const revoked = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${billingToken.token}` }
    });
    expect(revoked.statusCode).toBe(401);

    const expiredBillingToken = issueBillingAdminToken({
      label: "Expired payment joint test",
      kind: "test",
      expiresAt: new Date("2020-01-01T00:00:00Z"),
      now: new Date("2019-12-01T00:00:00Z")
    });
    store.insertBillingAdminToken(expiredBillingToken.record);
    const expired = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${expiredBillingToken.token}` }
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe("invalid_credential");

    await app.close();
  });

  it("uses non-bat env billing admin tokens as fallback in hybrid and env modes", async () => {
    for (const mode of ["hybrid", "env"] as const) {
      const { store } = createCredentialBackedStore();
      store.createPlan({
        id: `plan_billing_env_fallback_${mode}_v1`,
        displayName: "Billing Env Fallback",
        scopeAllowlist: ["code"],
        policy: unrestrictedTokenPolicy(),
        featurePolicy: imageFeaturePolicy(),
        now: new Date("2026-05-01T00:00:00Z")
      });
      store.getBillingAdminTokenByPrefix = () => {
        throw new Error("DB lookup should be skipped for non-bat env token");
      };
      const app = buildGateway({
        authMode: "credential",
        provider: new FakeProvider(),
        sessionStore: store,
        billingAdminToken: "billing-admin-token-1234567890",
        billingAdminTokenMode: mode,
        logger: false
      });
      const plans = await app.inject({
        method: "GET",
        url: "/gateway/admin/billing/v1/plans",
        headers: { authorization: "Bearer billing-admin-token-1234567890" }
      });
      expect(plans.statusCode).toBe(200);
      expect(plans.json().plans).toEqual([
        expect.objectContaining({ id: `plan_billing_env_fallback_${mode}_v1` })
      ]);
      await app.close();
    }
  });

  it("does not fall back to env tokens for bat-shaped values in hybrid mode", async () => {
    const { store } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_billing_bat_env_v1",
      displayName: "Billing Bat Env",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const batShapedEnvToken = `bat_test_${"x".repeat(12)}.${"y".repeat(20)}`;
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: batShapedEnvToken,
      billingAdminTokenMode: "hybrid",
      logger: false
    });

    const plans = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${batShapedEnvToken}` }
    });
    expect(plans.statusCode).toBe(401);
    expect(plans.json().error.code).toBe("invalid_credential");

    await app.close();
  });

  it("keeps DB billing admin auth successful when last_used_at tracking fails", async () => {
    const { store } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_billing_tracking_v1",
      displayName: "Billing Tracking Failure",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      featurePolicy: imageFeaturePolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const billingToken = issueBillingAdminToken({
      label: "Payment tracking test",
      kind: "test",
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      now: new Date("2026-05-01T00:00:00Z")
    });
    store.insertBillingAdminToken(billingToken.record);
    store.updateBillingAdminTokenLastUsedAt = () => {
      throw new Error(`write failed for ${billingToken.token}`);
    };

    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminTokenMode: "db",
      logger: false
    });

    const plans = await app.inject({
      method: "GET",
      url: "/gateway/admin/billing/v1/plans",
      headers: { authorization: `Bearer ${billingToken.token}` }
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.json().plans).toEqual([
      expect.objectContaining({ id: "plan_billing_tracking_v1" })
    ]);

    await app.close();
  });

  it("creates billing subjects through v2 provisioning and returns an opaque key only once", async () => {
    const previousSecret = process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
    process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = "billing-subject-secret-1234567890";
    const store = createSqliteStore({ path: ":memory:" });
    const upstreamV2Client = new FakeUpstreamV2Client();
    const billingHeaders = { authorization: "Bearer billing-admin-token-1234567890" };
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      upstreamV2Client,
      logger: false
    });
    const payload = {
      provider: "medevidence_billing",
      external_user_id: "bu_abc123",
      display_name: "Alice",
      metadata: {
        signup_source: "web"
      }
    };

    try {
      const created = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/subjects",
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:create_subject"
        },
        payload
      });

      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({
        created: true,
        idempotent_replay: false,
        subject: {
          provider: "medevidence_billing",
          external_user_id: "bu_abc123",
          display_name: "Alice",
          scope_allowlist: ["code"],
          state: "active"
        },
        credential: {
          key_prefix: expect.stringMatching(/^cgu_live_[A-Za-z0-9]{16}$/),
          state: "active"
        }
      });
      expect(created.json().credential.key).toMatch(/^cgu_live_[A-Za-z0-9]{64}$/);
      const unifiedPrefix = extractUnifiedClientKeyPrefix(created.json().credential.key);
      const unified = unifiedPrefix
        ? store.getUnifiedClientKeyByPrefix(unifiedPrefix)
        : null;
      expect(unified?.metadata).toEqual({
        medevidence_base_url: phoneAuthMedevidenceOrigin
      });
      expect(
        unified
          ? store.getAccessCredentialByPrefix(unified.codexCredentialPrefix)
              ?.allowedPublicModels
          : null
      ).toEqual(["medcode", "medcode-d", "medcode-flash", "medcode-m", "medcode-x", "medcode-local"]);
      expect(upstreamV2Client.calls).toHaveLength(1);
      expect(upstreamV2Client.calls[0]).toMatchObject({
        externalProvider: "medevidence_backend",
        displayName: "Alice",
        idempotencyKey: expect.stringMatching(/^medevidence:subj_[A-Za-z0-9_-]{24}:create_user$/)
      });
      expect(JSON.stringify(upstreamV2Client.calls[0])).not.toContain("scope_allowlist");

      const replay = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/subjects",
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:create_subject"
        },
        payload
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({
        created: false,
        idempotent_replay: true,
        subject: {
          id: created.json().subject.id
        }
      });
      expect(replay.json().credential).not.toHaveProperty("key");
      expect(upstreamV2Client.calls).toHaveLength(1);

      const byExternal = await app.inject({
        method: "GET",
        url: "/gateway/admin/billing/v1/subjects?provider=medevidence_billing&external_user_id=bu_abc123",
        headers: billingHeaders
      });
      expect(byExternal.statusCode).toBe(200);
      expect(byExternal.json()).toMatchObject({
        subject: {
          id: created.json().subject.id,
          external_user_id: "bu_abc123"
        },
        credentials: [
          expect.objectContaining({
            key_prefix: created.json().credential.key_prefix
          })
        ]
      });
      expect(JSON.stringify(byExternal.json())).not.toContain(created.json().credential.key);

      const duplicateExternal = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/subjects",
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:create_subject:second"
        },
        payload
      });
      expect(duplicateExternal.statusCode).toBe(409);
      expect(duplicateExternal.json().error.code).toBe("subject_already_exists");
      expect(upstreamV2Client.calls).toHaveLength(1);

      const activeBeforeRotate = store.getBillingSubjectActiveUnifiedKey(
        created.json().subject.id
      );
      expect(activeBeforeRotate).not.toBeNull();
      store.database
        .prepare(
          `UPDATE access_credentials
           SET allowed_public_models_json = '["retired-model"]'
           WHERE prefix = ?`
        )
        .run(activeBeforeRotate!.codexCredentialPrefix);

      const rotated = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/keys`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:rotate_key:req_1"
        },
        payload: {
          reason: "user_lost_key"
        }
      });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json()).toMatchObject({
        rotated: true,
        idempotent_replay: false,
        subject: {
          id: created.json().subject.id,
          state: "active"
        },
        credential: {
          key_prefix: expect.stringMatching(/^cgu_live_[A-Za-z0-9]{16}$/),
          state: "active"
        },
        revoked_credential_ids: [expect.any(String)],
        revoked_unified_key_ids: [created.json().credential.id]
      });
      expect(rotated.json().credential.key).toMatch(/^cgu_live_[A-Za-z0-9]{64}$/);
      expect(rotated.json().credential.key).not.toBe(created.json().credential.key);
      const activeAfterRotate = store.getBillingSubjectActiveUnifiedKey(
        created.json().subject.id
      );
      expect(
        store.getAccessCredentialByPrefix(
          activeAfterRotate?.codexCredentialPrefix ?? ""
        )?.allowedPublicModels
      ).toEqual(["retired-model"]);

      const rotateReplay = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/keys`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:rotate_key:req_1"
        },
        payload: {
          reason: "user_lost_key"
        }
      });
      expect(rotateReplay.statusCode).toBe(200);
      expect(rotateReplay.json()).toMatchObject({
        rotated: false,
        idempotent_replay: true
      });
      expect(rotateReplay.json().credential).not.toHaveProperty("key");

      const missingPriorCredential =
        store.getBillingSubjectActiveUnifiedKey(created.json().subject.id);
      expect(missingPriorCredential).not.toBeNull();
      const getAccessCredentialByPrefix =
        store.getAccessCredentialByPrefix.bind(store);
      store.getAccessCredentialByPrefix = () => null;

      const legacyRotate = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/keys`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key":
            "medevidence_billing:bu_abc123:rotate_key:missing_gateway_row"
        },
        payload: {
          reason: "legacy_gateway_row_missing"
        }
      });
      store.getAccessCredentialByPrefix = getAccessCredentialByPrefix;
      expect(legacyRotate.statusCode).toBe(503);
      expect(legacyRotate.json().error).toMatchObject({
        code: "service_unavailable",
        message:
          "Prior Gateway credential authorization cannot be loaded; rotation was not performed."
      });
      const activeAfterLegacyRotate =
        store.getBillingSubjectActiveUnifiedKey(created.json().subject.id);
      expect(activeAfterLegacyRotate?.id).toBe(missingPriorCredential?.id);
      const priorCredential = store.getAccessCredentialByPrefix(
        activeAfterLegacyRotate?.codexCredentialPrefix ?? ""
      );
      expect(priorCredential).not.toBeNull();
      store.getAccessCredentialByPrefix = () => ({
        ...priorCredential!,
        allowedPublicModels: []
      });
      const corruptAuthorizationRotate = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/keys`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key":
            "medevidence_billing:bu_abc123:rotate_key:corrupt_authorization"
        },
        payload: {
          reason: "corrupt_authorization"
        }
      });
      store.getAccessCredentialByPrefix = getAccessCredentialByPrefix;
      expect(corruptAuthorizationRotate.statusCode).toBe(503);
      expect(corruptAuthorizationRotate.json().error.message).toContain(
        "repair its public-model allowlist"
      );

      const disabled = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/disable`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:disable_subject:evt_1"
        },
        payload: {
          reason: "user_requested_deletion"
        }
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json()).toMatchObject({
        disabled: true,
        idempotent_replay: false,
        subject: {
          id: created.json().subject.id,
          state: "disabled"
        },
        revoked_unified_key_ids: expect.arrayContaining([
          activeAfterLegacyRotate?.id
        ])
      });
      expect(upstreamV2Client.disableCalls).toHaveLength(1);
      expect(upstreamV2Client.disableCalls[0]).toMatchObject({
        externalUserId: created.json().subject.id,
        idempotencyKey: `medevidence:${created.json().subject.id}:disable_user`
      });

      const disableReplay = await app.inject({
        method: "POST",
        url: `/gateway/admin/billing/v1/subjects/${created.json().subject.id}/disable`,
        headers: {
          ...billingHeaders,
          "Idempotency-Key": "medevidence_billing:bu_abc123:disable_subject:evt_1"
        },
        payload: {
          reason: "user_requested_deletion"
        }
      });
      expect(disableReplay.statusCode).toBe(200);
      expect(disableReplay.json()).toMatchObject({
        disabled: false,
        idempotent_replay: true,
        subject: {
          state: "disabled"
        }
      });
      expect(upstreamV2Client.disableCalls).toHaveLength(1);
    } finally {
      await app.close();
      if (previousSecret === undefined) {
        delete process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      } else {
        process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = previousSecret;
      }
    }
  });

  it("sends a non-PII default display name to v2 when billing display name is omitted", async () => {
    const previousSecret = process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
    process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = "billing-subject-secret-1234567890";
    const store = createSqliteStore({ path: ":memory:" });
    const upstreamV2Client = new FakeUpstreamV2Client();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      upstreamV2Client,
      logger: false
    });

    try {
      const created = await app.inject({
        method: "POST",
        url: "/gateway/admin/billing/v1/subjects",
        headers: {
          authorization: "Bearer billing-admin-token-1234567890",
          "Idempotency-Key": "medevidence_billing:bu_no_name:create_subject"
        },
        payload: {
          provider: "medevidence_billing",
          external_user_id: "bu_no_name",
          metadata: {
            signup_source: "web"
          }
        }
      });

      expect(created.statusCode).toBe(200);
      const subjectId = created.json().subject.id;
      expect(created.json().subject.display_name).toBeNull();
      expect(upstreamV2Client.calls).toHaveLength(1);
      expect(upstreamV2Client.calls[0]).toMatchObject({
        externalProvider: "medevidence_backend",
        externalUserId: subjectId,
        displayName: `internal:${subjectId}`
      });
    } finally {
      await app.close();
      if (previousSecret === undefined) {
        delete process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET;
      } else {
        process.env.GATEWAY_API_KEY_ENCRYPTION_SECRET = previousSecret;
      }
    }
  });

  it("rejects billing subject external_user_id values that cannot be parsed in v2 idempotency keys", async () => {
    const { store } = createCredentialBackedStore();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      upstreamV2Client: new FakeUpstreamV2Client(),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/subjects",
      headers: {
        authorization: "Bearer billing-admin-token-1234567890",
        "Idempotency-Key": "medevidence_billing:bu:bad:create_subject"
      },
      payload: {
        provider: "medevidence_billing",
        external_user_id: "bu:bad"
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_external_user_id");

    await app.close();
  });

  it("rejects sensitive billing metadata before creating an idempotency row", async () => {
    const { store } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_billing_sensitive_v1",
      displayName: "Billing Sensitive",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      now: new Date("2026-05-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      billingAdminToken: "billing-admin-token-1234567890",
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/admin/billing/v1/entitlement-events",
      headers: {
        authorization: "Bearer billing-admin-token-1234567890",
        "Idempotency-Key": "stripe:pay_sensitive:purchase"
      },
      payload: {
        event_type: "purchase",
        provider: "stripe",
        external_order_id: "pay_sensitive",
        subject_id: "subj_dev",
        plan_id: "plan_billing_sensitive_v1",
        period_kind: "monthly",
        period_start: "2026-05-11T00:00:00.000Z",
        period_end: "2026-06-11T00:00:00.000Z",
        metadata: {
          customer_email: "user@example.com"
        }
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_request");
    expect(store.listBillingEvents().events).toEqual([]);

    await app.close();
  });

  it("does not expose internal token budget policy fields on public credential routes", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Token policy credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 30,
        requestsPerDay: null,
        concurrentRequests: 1,
        token: {
          tokensPerMinute: 1_000,
          tokensPerDay: 10_000,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: 500,
          maxTotalTokensPerRequest: 1_000,
          reserveTokensPerRequest: 100,
          missingUsageCharge: "reserve"
        }
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const status = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });

    expect(status.statusCode).toBe(200);
    expect(current.statusCode).toBe(200);
    expect(status.json().credential.rate.token).toEqual({
      tokensPerMinute: 600_000,
      tokensPerDay: 10_000,
      tokensPerMonth: null,
    tokensTotal: null,
      maxPromptTokensPerRequest: 500,
      maxTotalTokensPerRequest: 1_000
    });
    expect(current.json().credential.token).toEqual(status.json().credential.rate.token);
    expect(JSON.stringify(status.json())).not.toContain("reserveTokensPerRequest");
    expect(JSON.stringify(status.json())).not.toContain("missingUsageCharge");
    expect(JSON.stringify(current.json())).not.toContain("reserveTokensPerRequest");
    expect(JSON.stringify(current.json())).not.toContain("missingUsageCharge");

    await app.close();
  });

  it("returns service_unavailable for client message events when storage is not configured", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      clientEventsStore: null,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      payload: clientMessagePayload()
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("service_unavailable");

    await app.close();
  });

  it("writes client message events to the dedicated store without request observation", async () => {
    const { store, issued, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_write_1",
        text: "系统性红斑狼疮最新研究进展",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            mime: "application/pdf",
            size: 123456,
            pages: 18,
            sha256_prefix: "ABCDEF1234567890",
            source_kind: "local_path",
            extracted_chars: 43210,
            extracted_bytes: 87654,
            chunk_count: 7,
            parser: "pdf.js",
            ocr_used: false
          }
        ]
      })
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      ok: true,
      event_id: "evt_write_1",
      duplicate: false
    });
    const stored = clientEventsStore.getClientMessageEvent("subj_dev", "evt_write_1");
    expect(stored).toMatchObject({
      eventId: "evt_write_1",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: "ses_1",
      messageId: "msg_1",
      text: "系统性红斑狼疮最新研究进展",
      appName: "medevidence-desktop",
      appVersion: "1.4.6"
    });
    expect(stored?.textSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(stored?.attachmentsJson ?? "[]")).toEqual([
      {
        type: "file",
        filename: "report.pdf",
        mime: "application/pdf",
        size: 123456,
        pages: 18,
        sha256_prefix: "abcdef1234567890",
        source_kind: "local_path",
        extracted_chars: 43210,
        extracted_bytes: 87654,
        chunk_count: 7,
        parser: "pdf.js",
        ocr_used: false
      }
    ]);
    expect(store.listRequestEvents()).toEqual([]);

    await app.close();
  });

  it("serves the admin client message UI and protects all-user message data", async () => {
    const { store, issued, headers } = createCredentialBackedStore();
    const second = issueAccessCredential({
      subjectId: "subj_zhang",
      label: "Second client event credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const smoke = issueAccessCredential({
      subjectId: "openai-public-smoke-123",
      label: "Public smoke event credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_zhang",
      label: "Zhang Sheng",
      name: "张晟",
      phoneNumber: "15618504630",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "openai-public-smoke-123",
      label: "public-openai-smoke",
      name: "Public OpenAI Smoke",
      phoneNumber: "+15550000000",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(second.record);
    store.insertAccessCredential(smoke.record);
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      adminMessagesToken: "admin-messages-token-1234567890",
      logger: false
    });

    const page = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages"
    });
    const unauthenticated = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json"
    });
    const userCredential = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json",
      headers
    });

    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(page.body).toContain("Gateway Client Messages");
    expect(page.body).toContain('id="userSearch"');
    expect(page.body).toContain('id="userList"');
    expect(page.body).toContain('id="sortBy"');
    expect(page.body).toContain("可归因 Token");
    expect(page.body).toContain("端到端耗时");
    expect(page.body).toContain('requestMetric("模型调用"');
    expect(page.body).toContain("attempt.upstream_request_id");
    expect(page.body).toContain("attempt.upstream_http_status");
    expect(page.body).toContain("attempt.prompt_tokens");
    expect(page.body).toContain("attempt.completion_tokens");
    expect(page.body).toContain("attempt.total_tokens");
    expect(page.body).toContain("attempt.upstream_runtime");
    expect(page.body).toContain("attempt.upstream_model");
    expect(page.body).toContain("failure.upstream_status");
    expect(page.body).not.toContain('list="subjects"');
    expect(page.body).toContain("Admin token required");
    const pageScript = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(pageScript).toBeTruthy();
    expect(() => new Function(pageScript as string)).not.toThrow();
    expect(unauthenticated.statusCode).toBe(401);
    expect(userCredential.statusCode).toBe(401);

    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_admin_1",
        session_id: "ses_admin_1",
        message_id: "msg_admin_1",
        text: "First user private prompt"
      })
    });
    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers: { authorization: `Bearer ${second.token}` },
      payload: clientMessagePayload({
        event_id: "evt_admin_2",
        session_id: "ses_admin_2",
        message_id: "msg_admin_2",
        text: "Second user detailed prompt"
      })
    });
    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers: { authorization: `Bearer ${smoke.token}` },
      payload: clientMessagePayload({
        event_id: "evt_admin_smoke_1",
        session_id: "ses_admin_smoke_1",
        message_id: "msg_admin_smoke_1",
        text: "Smoke prompt should be hidden"
      })
    });
    const eventNow = new Date(Date.now() - 1_000);
    store.insertRequestEvent({
      requestId: "req_admin_1",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      clientSessionId: "ses_admin_1",
      clientMessageId: "msg_admin_1",
      startedAt: eventNow,
      durationMs: 80,
      firstByteMs: 20,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 4,
      completionTokens: 1,
      totalTokens: 5,
      cachedPromptTokens: 0,
      estimatedTokens: null,
      upstreamAttemptCount: 1,
      upstreamAttempts: [testUpstreamAttempt(1, "primary", "primary")],
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 0,
      upstreamUnclassifiedAdditionalAttemptCount: 0,
      usageSource: "provider"
    });
    store.insertRequestEvent({
      requestId: "req_admin_2_ok",
      credentialId: second.record.id,
      subjectId: "subj_zhang",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      clientSessionId: "ses_admin_2",
      clientMessageId: "msg_admin_2",
      startedAt: new Date(eventNow.getTime() + 10),
      durationMs: 100,
      firstByteMs: 25,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 20,
      completionTokens: 10,
      totalTokens: 30,
      cachedPromptTokens: 2,
      estimatedTokens: null,
      upstreamAttemptCount: 2,
      upstreamAttempts: [
        testUpstreamAttempt(1, "native", "primary"),
        testUpstreamAttempt(
          2,
          "validation_failed_to_auto",
          "contract_recovery"
        )
      ],
      upstreamFailureRetryCount: 0,
      upstreamRecoveryAttemptCount: 1,
      upstreamUnclassifiedAdditionalAttemptCount: 0,
      usageSource: "provider"
    });
    store.insertRequestEvent({
      requestId: "req_admin_2_limited",
      credentialId: second.record.id,
      subjectId: "subj_zhang",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      clientSessionId: "ses_admin_2",
      clientMessageId: "msg_admin_2",
      startedAt: new Date(eventNow.getTime() + 120),
      durationMs: 50,
      firstByteMs: null,
      status: "error",
      errorCode: "rate_limited",
      rateLimited: true,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedPromptTokens: null,
      estimatedTokens: 10,
      upstreamAttemptCount: 2,
      upstreamAttempts: [
        testUpstreamAttempt(1, "primary", "primary", {
          upstreamRequestId: "up_req_admin_limited",
          upstreamHttpStatus: 429,
          errorCode: "rate_limited",
          durationMs: 40,
          promptTokens: 8,
          completionTokens: 2,
          totalTokens: 10,
          failure: {
            origin: "provider",
            kind: "http_rate_limit",
            stage: "after_headers",
            transportCode: null,
            upstreamStatus: 429
          }
        }),
        testUpstreamAttempt(2, "stateless_retry", "failure_retry", {
          errorCode: "rate_limited",
          failure: {
            origin: "provider",
            kind: "http_rate_limit",
            stage: "after_headers",
            transportCode: null,
            upstreamStatus: 429
          }
        })
      ],
      upstreamFailureOrigin: "provider",
      upstreamFailureKind: "http_rate_limit",
      upstreamFailureStage: "after_headers",
      upstreamTransportCode: null,
      upstreamHttpStatus: 429,
      upstreamFailureRetryCount: 1,
      upstreamRecoveryAttemptCount: 0,
      upstreamUnclassifiedAdditionalAttemptCount: 0,
      usageSource: "estimate",
      limitKind: "request_minute"
    });

    const preview = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?limit=10&sort_by=tokens&sort_order=desc",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers["cache-control"]).toBe("no-store");
    expect(preview.json().messages).toHaveLength(2);
    expect(preview.json().pagination).toMatchObject({
      offset: 0,
      limit: 10,
      returned: 2,
      total: 2,
      has_more: false
    });
    expect(preview.json().summary).toMatchObject({
      request_count: 3,
      gateway_request_count: 3,
      model_call_request_count: 3,
      upstream_attempt_count: 5,
      failure_retry_count: 1,
      recovery_attempt_count: 1,
      provider_total_tokens: 35,
      estimated_tokens: 10,
      attributable_tokens: 45,
      success_count: 2,
      error_count: 1,
      rate_limited_count: 1
    });
    expect(preview.json().users[0]).toMatchObject({
      subject: { id: "subj_zhang", name: "张晟" },
      request_count: 2,
      gateway_request_count: 2,
      model_call_request_count: 2,
      upstream_attempt_count: 4,
      failure_retry_count: 1,
      recovery_attempt_count: 1,
      success_count: 1,
      error_count: 1,
      rate_limited_count: 1
    });
    expect(preview.json().users[0].token_usage.effective_tokens).toBe(40);
    expect(preview.json().messages[0].text).toBeUndefined();
    expect(JSON.stringify(preview.json()).toLowerCase()).not.toContain("smoke");
    expect(JSON.stringify(preview.json())).not.toContain(issued.token);
    expect(JSON.stringify(preview.json())).not.toContain(second.token);
    expect(JSON.stringify(preview.json())).not.toContain(smoke.token);
    expect(JSON.stringify(preview.json())).not.toContain("admin-messages-token-1234567890");

    for (const sortBy of [
      "tokens",
      "provider_tokens",
      "estimated_tokens",
      "upstream_attempts",
      "retries",
      "recoveries"
    ]) {
      const sorted = await app.inject({
        method: "GET",
        url: `/gateway/admin/client-messages.json?limit=10&sort_by=${sortBy}&sort_order=desc`,
        headers: { authorization: "Bearer admin-messages-token-1234567890" }
      });
      expect(sorted.statusCode).toBe(200);
      expect(sorted.json().query.sort_by).toBe(sortBy);
      expect(sorted.json().users[0].subject.id).toBe("subj_zhang");
    }

    const secondPage = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?limit=1&offset=1",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    expect(secondPage.statusCode).toBe(200);
    expect(secondPage.json().pagination).toMatchObject({
      offset: 1,
      limit: 1,
      returned: 1,
      total: 2,
      has_more: false
    });

    const full = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?user=%E5%BC%A0%E6%99%9F&include_text=1&limit=10",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    expect(full.statusCode).toBe(200);
    expect(full.json().messages).toHaveLength(1);
    expect(full.json().messages[0]).toMatchObject({
      subject: {
        id: "subj_zhang",
        name: "张晟",
        phone_number: "15618504630"
      },
      credential: {
        prefix: second.record.prefix
      },
      text: "Second user detailed prompt",
      request_summary: {
        outcome: "partial",
        success: false,
        request_count: 2,
        gateway_request_count: 2,
        model_call_request_count: 2,
        upstream_attempt_count: 4,
        failure_retry_count: 1,
        recovery_attempt_count: 1,
        success_count: 1,
        error_count: 1,
        rate_limited_count: 1,
        token_usage: {
          total_tokens: 30,
          estimated_tokens: 10,
          effective_tokens: 40
        }
      },
      gateway_requests: [
        { request_id: "req_admin_2_ok", upstream_attempt_count: 2 },
        {
          request_id: "req_admin_2_limited",
          terminal_failure: {
            origin: "provider",
            kind: "http_rate_limit",
            stage: "after_headers"
          }
        }
      ],
      gateway_requests_truncated: false,
      gateway_request_total: 2
    });
    expect(full.json().messages[0].gateway_requests[1].upstream_attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "openai-codex",
          upstream_runtime: "codex",
          upstream_model: "gpt-5.5",
          upstream_request_id: "up_req_admin_limited",
          upstream_http_status: 429,
          duration_ms: 40,
          prompt_tokens: 8,
          completion_tokens: 2,
          total_tokens: 10,
          failure: expect.objectContaining({
            origin: "provider",
            kind: "http_rate_limit",
            stage: "after_headers",
            upstream_status: 429
          })
        })
      ])
    );

    for (let index = 0; index < 101; index += 1) {
      store.insertRequestEvent({
        requestId: `req_admin_trunc_${index}`,
        credentialId: second.record.id,
        subjectId: "subj_zhang",
        scope: "code",
        sessionId: null,
        upstreamAccountId: null,
        provider: null,
        clientSessionId: "ses_admin_2",
        clientMessageId: "msg_admin_2",
        startedAt: new Date(eventNow.getTime() + 1_000 + index),
        durationMs: 1,
        firstByteMs: 1,
        status: "ok",
        errorCode: null,
        rateLimited: false,
        upstreamAttemptCount: 0,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        usageSource: "none"
      });
    }
    const truncated = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?user=%E5%BC%A0%E6%99%9F&limit=10",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    expect(truncated.statusCode).toBe(200);
    expect(truncated.json().messages[0]).toMatchObject({
      gateway_requests_truncated: true,
      gateway_request_total: 103,
      request_summary: { gateway_request_count: 103 }
    });
    expect(truncated.json().messages[0].gateway_requests).toHaveLength(100);
    expect(truncated.json().messages[0].gateway_requests[0].request_id).toBe(
      "req_admin_trunc_1"
    );
    expect(truncated.json().messages[0].gateway_requests.at(-1).request_id).toBe(
      "req_admin_trunc_100"
    );

    const smokeQuery = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?user=smoke&include_text=1&limit=10",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    expect(smokeQuery.statusCode).toBe(200);
    expect(smokeQuery.json().messages).toEqual([]);
    expect(JSON.stringify(smokeQuery.json().subjects).toLowerCase()).not.toContain("smoke");
    expect(JSON.stringify(smokeQuery.json().messages).toLowerCase()).not.toContain("smoke");

    await app.close();
  });

  it("can temporarily expose the admin client message UI without a token", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      adminMessagesAuthMode: "open",
      logger: false
    });

    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_admin_open_1",
        text: "Open admin dashboard prompt"
      })
    });

    const page = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages"
    });
    const data = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json?include_text=1"
    });

    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Open access");
    expect(page.body).toContain("const authRequired = false");
    expect(page.body).not.toContain('id="token"');
    expect(data.statusCode).toBe(200);
    expect(data.json().messages[0]).toMatchObject({
      text: "Open admin dashboard prompt"
    });

    await app.close();
  });

  it("hides the admin client message UI when the admin token is not configured", async () => {
    const { store } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const page = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages"
    });
    const data = await app.inject({
      method: "GET",
      url: "/gateway/admin/client-messages.json"
    });

    expect(page.statusCode).toBe(404);
    expect(data.statusCode).toBe(404);

    await app.close();
  });

  it("serves a token-protected quota dashboard with recent usage aggregates", async () => {
    const { store, issued, headers } = createCredentialBackedStore();
    const now = new Date();
    const highUsageCredential = issueAccessCredential({
      subjectId: "subj_high",
      label: "High usage credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now
    });
    store.upsertSubject({
      id: "subj_high",
      label: "A High Usage",
      name: "A High Usage",
      phoneNumber: "+15550001111",
      state: "active",
      createdAt: now
    });
    store.insertAccessCredential(highUsageCredential.record);
    store.createPlan({
      id: "plan_dashboard_v1",
      displayName: "Dashboard Plan",
      scopeAllowlist: ["code"],
      policy: {
        tokensPerMinute: 1000,
        tokensPerDay: 10000,
        tokensPerMonth: 100000,
    tokensTotal: null,
        maxPromptTokensPerRequest: 2000,
        maxTotalTokensPerRequest: 4000,
        reserveTokensPerRequest: 100,
        missingUsageCharge: "estimate"
      },
      featurePolicy: imageFeaturePolicy(),
      now
    });
    store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_dashboard_v1",
      periodKind: "unlimited",
      now
    });
    store.insertRequestEvent({
      requestId: "req_quota_dashboard_ok",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "max",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      startedAt: now,
      durationMs: 20,
      firstByteMs: 8,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 70,
      completionTokens: 30,
      totalTokens: 100,
      cachedPromptTokens: 0,
      estimatedTokens: 0,
      usageSource: "provider"
    });
    store.insertRequestEvent({
      requestId: "req_quota_dashboard_limited",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "medcode",
      upstreamRuntime: "codex",
      upstreamModel: "gpt-5.5",
      startedAt: now,
      durationMs: 10,
      firstByteMs: 5,
      status: "error",
      errorCode: "rate_limited",
      rateLimited: true,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedPromptTokens: null,
      estimatedTokens: 40,
      usageSource: "estimate",
      limitKind: "request_day"
    });
    store.insertRequestEvent({
      requestId: "req_quota_dashboard_high_usage",
      credentialId: highUsageCredential.record.id,
      subjectId: "subj_high",
      scope: "code",
      sessionId: null,
      upstreamAccountId: "sub_openai_codex_dev",
      provider: "openai-codex",
      publicModelId: "specialist",
      upstreamRuntime: "qianfan",
      upstreamModel: "glm-5.2",
      startedAt: now,
      durationMs: 30,
      firstByteMs: 9,
      status: "ok",
      errorCode: null,
      rateLimited: false,
      promptTokens: 450,
      completionTokens: 50,
      totalTokens: 500,
      cachedPromptTokens: 0,
      estimatedTokens: 0,
      usageSource: "provider"
    });
    store.insertRequestEvent({
      requestId: "req_quota_dashboard_auth_noise",
      credentialId: null,
      subjectId: null,
      scope: null,
      sessionId: null,
      upstreamAccountId: null,
      provider: null,
      startedAt: now,
      durationMs: 1,
      firstByteMs: null,
      status: "error",
      errorCode: "missing_credential",
      rateLimited: false,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: 0,
      estimatedTokens: 0,
      usageSource: "none"
    });
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    clientEventsStore.insertClientMessageEvent({
      id: "cme_quota_dashboard_high_usage",
      eventId: "evt_quota_dashboard_high_usage",
      requestId: "req_quota_dashboard_high_usage",
      credentialId: highUsageCredential.record.id,
      subjectId: "subj_high",
      scope: "code",
      sessionId: "ses_high",
      messageId: "msg_high",
      agent: "research",
      providerId: "medcode",
      modelId: "medcode",
      engine: "agent",
      text: "Patient Alice +15550001111 asks for the latest lupus evidence.",
      textSha256: "a".repeat(64),
      attachmentsJson: "[]",
      appName: "medevidence-desktop",
      appVersion: "1.4.6",
      createdAt: now,
      receivedAt: now
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      adminMessagesToken: "admin-messages-token-1234567890",
      logger: false
    });

    const page = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard"
    });
    const unauthenticated = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard.json"
    });
    const ordinaryCredential = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard.json",
      headers
    });
    const data = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard.json?include_inactive=1",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    const realtimePage = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage"
    });
    const realtimeUnauthenticated = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage.json"
    });
    const realtimeOrdinaryCredential = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage.json",
      headers
    });
    const realtimeData = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage.json?window_seconds=3600&bucket_seconds=60&limit=10",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    const realtimeLimitedData = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage.json?window_seconds=3600&bucket_seconds=60&limit=2",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });
    const realtimeDataWithAuthNoise = await app.inject({
      method: "GET",
      url: "/gateway/admin/quota-dashboard/realtime-token-usage.json?window_seconds=3600&bucket_seconds=60&limit=10&include_auth_noise=1",
      headers: { authorization: "Bearer admin-messages-token-1234567890" }
    });

    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("用户套餐与 Token 用量");
    expect(page.body).toContain('id="token"');
    expect(page.body).toContain('id="dailyTokenChart"');
    expect(page.body).toContain("/gateway/admin/quota-dashboard/realtime-token-usage");
    expect(page.body).toContain('placeholder="过滤用户、姓名、手机号、plan、API key prefix"');
    expect(page.body.indexOf('id="search"')).toBeLessThan(page.body.indexOf('id="dailyTokenChart"'));
    expect(page.body).toContain("daily_token_usage");
    expect(page.body).toContain("renderDailyTokenChart");
    expect(page.body).toContain("max-height: calc(100vh - 250px)");
    expect(page.body).toContain("usage_7d.provider_total_tokens");
    expect(page.body).not.toContain("Credential Subject");
    expect(unauthenticated.statusCode).toBe(401);
    expect(ordinaryCredential.statusCode).toBe(401);
    expect(data.statusCode).toBe(200);
    const payload = data.json();
    expect(payload.users.map((user: { user: { id: string } }) => user.user.id).slice(0, 2)).toEqual([
      "subj_high",
      "subj_dev"
    ]);
    expect(payload.users.find((user: { user: { id: string } }) => user.user.id === "subj_dev")).toMatchObject({
      user: {
        id: "subj_dev"
      },
      plan: {
        id: "plan_dashboard_v1"
      },
      usage_today: {
        requests: 2,
        rate_limited: 1,
        provider_total_tokens: 100,
        estimated_tokens: 40
      },
      usage_7d: {
        requests: 2,
        rate_limited: 1,
        provider_total_tokens: 100,
        estimated_tokens: 40
      },
      primary_rate_limit: {
        kind: "request_day",
        count: 1
      }
    });
    expect(payload.users.find((user: { user: { id: string } }) => user.user.id === "subj_high")).toMatchObject({
      usage_7d: {
        provider_total_tokens: 500
      }
    });
    expect(payload.daily_token_window).toMatchObject({
      days: 30
    });
    expect(payload.summary.daily_token_usage).toHaveLength(30);
    expect(
      payload.summary.daily_token_usage.every((row: { date: string }) =>
        /^\d{4}-\d{2}-\d{2}$/.test(row.date)
      )
    ).toBe(true);
    expect(
      payload.summary.daily_token_usage.reduce(
        (sum: number, row: { total_tokens: number }) => sum + row.total_tokens,
        0
      )
    ).toBe(640);
    expect(
      payload.users
        .find((user: { user: { id: string } }) => user.user.id === "subj_dev")
        .daily_token_usage.reduce(
          (sum: number, row: { provider_total_tokens: number; estimated_tokens: number }) =>
            sum + row.provider_total_tokens + row.estimated_tokens,
          0
        )
    ).toBe(140);
    expect(JSON.stringify(payload)).not.toContain(issued.token);
    expect(JSON.stringify(payload)).not.toContain(highUsageCredential.token);
    expect(JSON.stringify(payload)).not.toContain("admin-messages-token-1234567890");
    expect(realtimePage.statusCode).toBe(200);
    expect(realtimePage.headers["content-type"]).toContain("text/html");
    expect(realtimePage.body).toContain("实时 Token 用量监控");
    expect(realtimePage.body).toContain('id="tokenBucketChart"');
    expect(realtimePage.body).toContain('id="modelFilter"');
    expect(realtimePage.body).toContain('id="modelSummary"');
    expect(realtimePage.body).toContain("Model traffic");
    expect(realtimePage.body).toContain('id="includeAuthNoise"');
    expect(realtimePage.body).toContain("include_auth_noise");
    expect(realtimePage.body).toContain("renderBucketChart");
    expect(realtimePage.body).not.toContain("<polyline");
    expect(realtimePage.body).toContain("setInterval");
    expect(realtimeUnauthenticated.statusCode).toBe(401);
    expect(realtimeOrdinaryCredential.statusCode).toBe(401);
    expect(realtimeData.statusCode).toBe(200);
    expect(realtimeLimitedData.statusCode).toBe(200);
    expect(realtimeDataWithAuthNoise.statusCode).toBe(200);
    const realtimePayload = realtimeData.json();
    const realtimeLimitedPayload = realtimeLimitedData.json();
    const realtimePayloadWithAuthNoise = realtimeDataWithAuthNoise.json();
    expect(realtimePayload.summary).toMatchObject({
      requests: 3,
      total_tokens: 640,
      provider_total_tokens: 600,
      estimated_tokens: 40
    });
    expect(realtimeLimitedPayload.requests).toHaveLength(2);
    expect(realtimeLimitedPayload.summary.requests).toBe(3);
    expect(
      realtimeLimitedPayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "specialist"
      )
    ).toMatchObject({
      requests: 1,
      total_tokens: 500
    });
    expect(realtimePayload.models.map((model: { public_model_id: string }) => model.public_model_id)).toEqual([
      "max",
      "specialist",
      "consultant",
      "expert",
      "advisor",
      "pro",
      "standard"
    ]);
    expect(
      realtimePayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "max"
      )
    ).toMatchObject({
      model_display_name: "Max",
      upstream_runtime: "codex",
      upstream_model: "gpt-5.5",
      requests: 2,
      total_tokens: 140,
      provider_total_tokens: 100,
      estimated_tokens: 40
    });
    expect(
      realtimePayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "specialist"
      )
    ).toMatchObject({
      model_display_name: "Specialist",
      upstream_runtime: "qianfan",
      upstream_model: "glm-5.2",
      requests: 1,
      total_tokens: 500
    });
    expect(
      realtimePayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "expert"
      )
    ).toMatchObject({
      requests: 0,
      total_tokens: 0
    });
    expect(
      realtimePayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "advisor"
      )
    ).toMatchObject({
      model_display_name: "Advisor",
      requests: 0,
      total_tokens: 0
    });
    expect(
      realtimePayload.models.find(
        (model: { public_model_id: string }) => model.public_model_id === "consultant"
      )
    ).toMatchObject({
      model_display_name: "Consultant",
      requests: 0,
      total_tokens: 0
    });
    expect(realtimePayloadWithAuthNoise.summary.requests).toBe(4);
    expect(
      realtimePayloadWithAuthNoise.requests.some(
        (request: { request_id: string }) => request.request_id === "req_quota_dashboard_auth_noise"
      )
    ).toBe(true);
    expect(
      realtimePayload.requests.some(
        (request: { request_id: string }) => request.request_id === "req_quota_dashboard_auth_noise"
      )
    ).toBe(false);
    expect(realtimePayload.series.length).toBeGreaterThan(0);
    expect(
      realtimePayload.series
        .flatMap((point: { models: Array<{ public_model_id: string; total_tokens: number }> }) =>
          point.models
        )
        .filter((model: { public_model_id: string }) => model.public_model_id === "max")
        .reduce((sum: number, model: { total_tokens: number }) => sum + model.total_tokens, 0)
    ).toBe(140);
    const firstRealtimeSeriesPoint = realtimePayload.series[0] as {
      bucket_start: string;
      label: string;
    };
    const realtimeBucketMs = realtimePayload.window.bucket_seconds * 1000;
    expect(new Date(firstRealtimeSeriesPoint.bucket_start).getTime() % realtimeBucketMs).toBe(0);
    expect(firstRealtimeSeriesPoint.label).toBe(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
        hourCycle: "h23"
      }).format(new Date(firstRealtimeSeriesPoint.bucket_start))
    );
    expect(firstRealtimeSeriesPoint.label).not.toBe(firstRealtimeSeriesPoint.bucket_start.slice(11, 19));
    expect(realtimePayload.privacy).toMatchObject({
      raw_message_text_included: false,
      raw_user_fields_included: false
    });
    const realtimeHighUsage = realtimePayload.requests.find(
      (request: { request_id: string }) => request.request_id === "req_quota_dashboard_high_usage"
    );
    expect(realtimeHighUsage).toMatchObject({
      user: {
        alias: expect.stringMatching(/^user-[a-f0-9]{8}$/)
      },
      credential: {
        alias: expect.stringMatching(/^key-[a-f0-9]{8}$/)
      },
      message: {
        available: true,
        alias: expect.stringMatching(/^msg-[a-f0-9]{8}$/),
        char_count: 62,
        attachments_count: 0
      },
      public_model_id: "specialist",
      upstream_runtime: "qianfan",
      upstream_model: "glm-5.2",
      token_usage: {
        prompt_tokens: 450,
        completion_tokens: 50,
        total_tokens: 500,
        provider_total_tokens: 500
      }
    });
    expect(realtimeHighUsage.message.preview).toContain("消息指纹");
    const realtimeJson = JSON.stringify(realtimePayload);
    expect(realtimeJson).not.toContain("Patient Alice");
    expect(realtimeJson).not.toContain("+15550001111");
    expect(realtimeJson).not.toContain("A High Usage");
    expect(realtimeJson).not.toContain("Credential Subject");
    expect(realtimeJson).not.toContain(issued.token);
    expect(realtimeJson).not.toContain(highUsageCredential.token);
    expect(realtimeJson).not.toContain("admin-messages-token-1234567890");

    await app.close();
  });

  it("writes client diagnostic events to the dedicated store without request observation", async () => {
    const { store, issued, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_write_1",
        category: "agent_turn",
        action: "turn",
        status: "queued",
        tool_call_id: "toolu_1",
        method: "POST",
        path: "/session/:sessionID/prompt_async",
        mono_ms: 12345.25,
        duration_ms: 1530,
        http_status: 204,
        metadata: {
          count: 3,
          source: "prefetch",
          provider_id: "medcode",
          model_id: "gpt-5.5",
          instance_id: "inst_1",
          process: "main"
        }
      })
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      ok: true,
      event_id: "diag_write_1",
      duplicate: false
    });
    const stored = clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_write_1");
    expect(stored).toMatchObject({
      eventId: "diag_write_1",
      credentialId: issued.record.id,
      subjectId: "subj_dev",
      scope: "code",
      sessionId: "ses_1",
      messageId: "msg_1",
      toolCallId: "toolu_1",
      providerId: "medcode",
      modelId: "gpt-5.5",
      category: "agent_turn",
      action: "turn",
      status: "queued",
      method: "POST",
      path: "/session/:sessionID/prompt_async",
      monoMs: 12345.25,
      durationMs: 1530,
      httpStatus: 204,
      appName: "medevidence-desktop",
      appVersion: "1.4.6"
    });
    expect(JSON.parse(stored?.metadataJson ?? "{}")).toEqual({
      count: 3,
      source: "prefetch",
      provider_id: "medcode",
      model_id: "gpt-5.5",
      instance_id: "inst_1",
      process: "main"
    });
    expect(store.listRequestEvents()).toEqual([]);

    await app.close();
  });

  it("links diagnostics without message ids to the latest message in the session", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const message = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_link_1",
        session_id: "ses_link_1",
        message_id: "msg_link_1",
        created_at: "2026-04-29T10:00:00.000Z",
        text: "Create an academic PPT."
      })
    });
    expect(message.statusCode).toBe(201);

    const diagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_link_1",
        session_id: null,
        message_id: null,
        created_at: "2026-04-29T10:00:05.000Z",
        category: "provider_stream",
        action: "request",
        status: "started",
        metadata: {
          session_id: "ses_link_1",
          provider_id: "medcode"
        }
      })
    });
    expect(diagnostic.statusCode, diagnostic.body).toBe(201);

    const stored = clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_link_1");
    expect(stored).toMatchObject({
      sessionId: "ses_link_1",
      messageId: "msg_link_1",
      providerId: "medcode",
      category: "provider_stream"
    });
    expect(JSON.parse(stored?.metadataJson ?? "{}")).toMatchObject({
      diagnostic_link: {
        source: "inferred_latest_session_message",
        message_id: "msg_link_1"
      }
    });

    const duplicate = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_link_1",
        session_id: null,
        message_id: null,
        created_at: "2026-04-29T10:00:05.000Z",
        category: "provider_stream",
        action: "request",
        status: "started",
        metadata: {
          session_id: "ses_link_1",
          provider_id: "medcode"
        }
      })
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({ duplicate: true });

    await app.close();
  });

  it("backfills and reassigns inferred diagnostic message links when messages arrive late", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const earlyDiagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_late_message_1",
        session_id: "ses_late_1",
        message_id: null,
        created_at: "2026-04-29T10:00:05.000Z",
        category: "provider_stream",
        action: "request",
        status: "started",
        metadata: {}
      })
    });
    expect(earlyDiagnostic.statusCode).toBe(201);
    expect(
      clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_late_message_1")
    ).toMatchObject({
      sessionId: "ses_late_1",
      messageId: null
    });

    const lateMessage = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_late_1",
        session_id: "ses_late_1",
        message_id: "msg_late_1",
        created_at: "2026-04-29T10:00:00.000Z",
        text: "Late uploaded prompt."
      })
    });
    expect(lateMessage.statusCode).toBe(201);
    expect(
      clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_late_message_1")
    ).toMatchObject({
      sessionId: "ses_late_1",
      messageId: "msg_late_1"
    });

    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_old_1",
        session_id: "ses_reassign_1",
        message_id: "msg_old_1",
        created_at: "2026-04-29T10:00:00.000Z",
        text: "Previous prompt."
      })
    });
    await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_reassign_1",
        session_id: "ses_reassign_1",
        message_id: null,
        created_at: "2026-04-29T10:00:10.000Z",
        category: "provider_stream",
        action: "request",
        status: "started",
        metadata: {}
      })
    });
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_reassign_1")).toMatchObject({
      messageId: "msg_old_1"
    });

    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_new_1",
        session_id: "ses_reassign_1",
        message_id: "msg_new_1",
        created_at: "2026-04-29T10:00:05.000Z",
        text: "Prompt uploaded after its diagnostics."
      })
    });
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_reassign_1")).toMatchObject({
      messageId: "msg_new_1"
    });

    await app.close();
  });

  it("does not infer message links for background session diagnostics", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_background_1",
        session_id: "ses_background_1",
        message_id: "msg_background_1",
        created_at: "2026-04-29T10:00:00.000Z"
      })
    });
    const diagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_background_1",
        session_id: "ses_background_1",
        message_id: null,
        created_at: "2026-04-29T10:00:05.000Z",
        category: "http",
        action: "GET /session",
        status: "ok",
        metadata: {}
      })
    });

    expect(diagnostic.statusCode).toBe(201);
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_background_1")).toMatchObject({
      sessionId: "ses_background_1",
      messageId: null,
      category: "http"
    });

    await app.close();
  });

  it("preserves MedEvidence tool audit diagnostic metadata including raw text fields", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });
    const originalUserText = "original medical analysis prompt ".repeat(1200);
    const medevidenceToolText = "extract evidence question and avoid file/code work ".repeat(900);
    const metadata = {
      original_user_text: originalUserText,
      medevidence_tool_text: medevidenceToolText,
      question_hash: "q".repeat(64),
      question_length: medevidenceToolText.length,
      original_user_hash: "o".repeat(64),
      original_user_length: originalUserText.length,
      question_same_as_user: false,
      question_derived: true,
      medevidence_question_guard: {
        outcome: "accepted",
        rejected_spans: 1
      },
      guard_reject_count: 1,
      tool_outcome: "called"
    };
    expect(Buffer.byteLength(JSON.stringify(metadata), "utf8")).toBeGreaterThan(16 * 1024);

    const response = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_medevidence_audit_1",
        category: "medevidence",
        action: "tool_audit",
        status: "ok",
        metadata
      })
    });

    expect(response.statusCode).toBe(201);
    const stored = clientEventsStore.getClientDiagnosticEvent(
      "subj_dev",
      "diag_medevidence_audit_1"
    );
    expect(JSON.parse(stored?.metadataJson ?? "{}")).toMatchObject(metadata);

    await app.close();
  });

  it("accepts Phase 1A client diagnostic categories and statuses", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });
    const categories = [
      "agent_turn",
      "provider_stream",
      "tool",
      "fs",
      "sidecar",
      "renderer",
      "user_action",
      "system",
      "storage",
      "diagnostic_upload"
    ];

    for (const [index, category] of categories.entries()) {
      const status = index % 2 === 0 ? "queued" : "dropped";
      const response = await app.inject({
        method: "POST",
        url: "/gateway/client-events/diagnostics",
        headers,
        payload: clientDiagnosticPayload({
          event_id: `diag_phase1a_${index}`,
          category,
          action: "event",
          status
        })
      });

      expect(response.statusCode).toBe(201);
      expect(
        clientEventsStore.getClientDiagnosticEvent("subj_dev", `diag_phase1a_${index}`)
      ).toMatchObject({ category, status });
    }

    await app.close();
  });

  it("preserves P0 client diagnostic metadata shape while still rejecting secrets", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const metadata = {
      client_turn_id: "msg_turn_123",
      turn_code: "T:7K3P2",
      public_model_id: "pro",
      request_shape: {
        pdf_count: 1,
        pdf_total_bytes: 12_345_678,
        pdf_max_bytes: 12_345_678,
        file_total_bytes: 12_345_678,
        media_base64_bytes: 16_460_904,
        estimated_prompt_tokens: 101_234,
        tools_schema_bytes: 4096,
        pdf_context_overflow: true,
        request: {
          body: {
            messages_count: 3,
            tool_count: 1
          },
          prompt: {
            chars: 842
          }
        }
      },
      stream_terminal: {
        response: {
          finish_reason: "stop",
          content_chars: 0
        },
        data: {
          chunk_count: 2
        }
      },
      tool_schema_validation: {
        request: {
          body: {
            valid: true
          }
        }
      }
    };
    const accepted = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_p0_metadata_1",
        category: "provider_stream",
        action: "terminal",
        status: "ok",
        metadata
      })
    });
    const rejected = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_p0_secret_1",
        category: "provider_stream",
        action: "terminal",
        status: "ok",
        metadata: {
          request_shape: {
            request: {
              api_key: "should-not-store"
            }
          }
        }
      })
    });

    expect(accepted.statusCode).toBe(201);
    const stored = clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_p0_metadata_1");
    expect(JSON.parse(stored?.metadataJson ?? "{}")).toEqual(metadata);
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.message).toContain(
      "metadata.request_shape.request.api_key is not allowed"
    );
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_p0_secret_1")).toBeNull();

    await app.close();
  });

  it("validates client diagnostic metadata before storage", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const forbidden = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_forbidden_1",
        metadata: {
          authorization: "Bearer should-not-store"
        }
      })
    });
    const invalidStatus = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_status_1",
        status: "waiting"
      })
    });
    const sensitivePath = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_path_1",
        path: "/v1/chat/completions?api_key=should-not-store"
      })
    });
    const sensitiveError = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_error_1",
        error_message: `Authorization: Bearer ${"x".repeat(22)}`
      })
    });
    const sensitiveMetadataValue = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_metadata_value_1",
        metadata: {
          detail: "access_token=should-not-store"
        }
      })
    });

    expect(forbidden.statusCode).toBe(400);
    expect(forbidden.json().error.message).toContain("authorization is not allowed");
    expect(invalidStatus.statusCode).toBe(400);
    expect(invalidStatus.json().error.message).toContain("status must be");
    expect(sensitivePath.statusCode).toBe(400);
    expect(sensitivePath.json().error.message).toContain("query string");
    expect(sensitiveError.statusCode).toBe(400);
    expect(sensitiveError.json().error.message).toContain("credentials or secrets");
    expect(sensitiveMetadataValue.statusCode).toBe(400);
    expect(sensitiveMetadataValue.json().error.message).toContain("metadata.detail is not allowed");
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_forbidden_1")).toBeNull();
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_status_1")).toBeNull();
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_path_1")).toBeNull();
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_error_1")).toBeNull();
    expect(clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_metadata_value_1")).toBeNull();

    await app.close();
  });

  it("keeps client diagnostic event idempotency immutable", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });
    const payload = clientDiagnosticPayload({
      event_id: "diag_idempotent_1",
      duration_ms: 120,
      metadata: { count: 1 }
    });

    const created = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload
    });
    const duplicate = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload
    });
    const conflict = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({
        event_id: "diag_idempotent_1",
        duration_ms: 121,
        metadata: { count: 1 }
      })
    });

    expect(created.statusCode).toBe(201);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({
      ok: true,
      event_id: "diag_idempotent_1",
      duplicate: true
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("idempotency_conflict");
    expect(
      clientEventsStore.getClientDiagnosticEvent("subj_dev", "diag_idempotent_1")?.durationMs
    ).toBe(120);

    await app.close();
  });

  it("keeps client message event idempotency immutable", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });
    const payload = clientMessagePayload({
      event_id: "evt_idempotent_1",
      text: "first text"
    });

    const created = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload
    });
    const duplicate = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload
    });
    const conflict = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_idempotent_1",
        text: "changed text"
      })
    });

    expect(created.statusCode).toBe(201);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({
      ok: true,
      event_id: "evt_idempotent_1",
      duplicate: true
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("idempotency_conflict");
    expect(clientEventsStore.getClientMessageEvent("subj_dev", "evt_idempotent_1")?.text).toBe(
      "first text"
    );

    await app.close();
  });

  it("validates client message text byte length and attachment metadata", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      logger: false
    });

    const oversized = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_oversized_1",
        text: "a".repeat(64 * 1024 + 1)
      })
    });
    const attachmentContent = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_attachment_1",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            content: "raw body"
          }
        ]
      })
    });
    const attachmentPath = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_attachment_path_1",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            path: "C:\\Users\\user\\report.pdf"
          }
        ]
      })
    });
    const attachmentPathAlias = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_attachment_path_alias_1",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            file_path: "C:\\Users\\user\\report.pdf"
          }
        ]
      })
    });
    const attachmentDataUrl = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_attachment_data_url_1",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            data_url: "data:application/pdf;base64,JVBERi0="
          }
        ]
      })
    });
    const invalidAttachmentMetadata = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({
        event_id: "evt_attachment_metadata_1",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            sha256_prefix: "not-a-hash",
            source_kind: "C:\\Users\\user\\report.pdf"
          }
        ]
      })
    });

    expect(oversized.statusCode).toBe(413);
    expect(oversized.json().error.code).toBe("invalid_request");
    expect(attachmentContent.statusCode).toBe(400);
    expect(attachmentContent.json().error.message).toContain("content is not allowed");
    expect(attachmentPath.statusCode).toBe(400);
    expect(attachmentPath.json().error.message).toContain("path is not allowed");
    expect(attachmentPathAlias.statusCode).toBe(400);
    expect(attachmentPathAlias.json().error.message).toContain("file_path is not allowed");
    expect(attachmentDataUrl.statusCode).toBe(400);
    expect(attachmentDataUrl.json().error.message).toContain("data_url is not allowed");
    expect(invalidAttachmentMetadata.statusCode).toBe(400);
    expect(invalidAttachmentMetadata.json().error.message).toContain(
      "sha256_prefix must be 8 to 64 hexadecimal characters"
    );
    expect(clientEventsStore.getClientMessageEvent("subj_dev", "evt_oversized_1")).toBeNull();
    expect(clientEventsStore.getClientMessageEvent("subj_dev", "evt_attachment_1")).toBeNull();
    expect(
      clientEventsStore.getClientMessageEvent("subj_dev", "evt_attachment_path_1")
    ).toBeNull();
    expect(
      clientEventsStore.getClientMessageEvent("subj_dev", "evt_attachment_path_alias_1")
    ).toBeNull();
    expect(
      clientEventsStore.getClientMessageEvent("subj_dev", "evt_attachment_data_url_1")
    ).toBeNull();
    expect(
      clientEventsStore.getClientMessageEvent("subj_dev", "evt_attachment_metadata_1")
    ).toBeNull();

    await app.close();
  });

  it("uses credential auth and an independent rate limit for client message events", async () => {
    const { store, headers } = createCredentialBackedStore({
      requestsPerMinute: 1,
      requestsPerDay: null,
      concurrentRequests: null
    });
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      clientEventsRatePolicy: {
        requestsPerMinute: 1,
        requestsPerDay: null,
        concurrentRequests: null
      },
      logger: false
    });

    const unauthenticated = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      payload: clientMessagePayload()
    });
    const firstClientEvent = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({ event_id: "evt_limit_1" })
    });
    const firstModelRoute = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    const secondClientEvent = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({ event_id: "evt_limit_2" })
    });
    const secondModelRoute = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });

    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json().error.code).toBe("missing_credential");
    expect(firstClientEvent.statusCode).toBe(201);
    expect(firstModelRoute.statusCode).toBe(200);
    expect(secondClientEvent.statusCode).toBe(429);
    expect(secondClientEvent.json().error).toMatchObject({
      code: "rate_limited",
      request_id: expect.any(String),
      limit_kind: "request_minute",
      rate_limit_origin: "gateway"
    });
    expect(secondClientEvent.headers["retry-after"]).toMatch(/^\d+$/);
    expect(secondModelRoute.statusCode).toBe(429);

    await app.close();
  });

  it("uses separate ingest rate limit buckets for messages and diagnostics", async () => {
    const { store, headers } = createCredentialBackedStore();
    const clientEventsStore = createSqliteClientEventsStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      clientEventsStore,
      clientEventsRatePolicy: {
        requestsPerMinute: 1,
        requestsPerDay: null,
        concurrentRequests: null
      },
      logger: false
    });

    const firstDiagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({ event_id: "diag_bucket_1" })
    });
    const messageAfterDiagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/messages",
      headers,
      payload: clientMessagePayload({ event_id: "evt_bucket_1" })
    });
    const secondDiagnostic = await app.inject({
      method: "POST",
      url: "/gateway/client-events/diagnostics",
      headers,
      payload: clientDiagnosticPayload({ event_id: "diag_bucket_2" })
    });

    expect(firstDiagnostic.statusCode).toBe(201);
    expect(messageAfterDiagnostic.statusCode).toBe(201);
    expect(secondDiagnostic.statusCode).toBe(429);
    expect(secondDiagnostic.json().error).toMatchObject({
      code: "rate_limited",
      request_id: expect.any(String),
      retry_after_seconds: expect.any(Number),
      limit_kind: "request_minute",
      rate_limit_origin: "gateway",
      limit: {
        scope: "credential",
        window: "minute",
        maximum: 1,
        used: 1,
        requested: 1
      }
    });
    expect(secondDiagnostic.headers["retry-after"]).toMatch(/^\d+$/);
    expect(secondDiagnostic.headers["x-gateway-limit-kind"]).toBe("request_minute");

    await app.close();
  });

  it.each([
    { category: "agent_turn", action: "turn", status: "error" },
    { category: "provider_stream", action: "transport_attempt", status: "error" },
    { category: "provider_stream", action: "transport_attempt", status: "timeout" },
    { category: "provider_stream", action: "transport_attempt", status: "aborted" }
  ] as const)("preserves $category/$action/$status intake after normal sampling", async terminalEvent => {
    const { store, headers } = createCredentialBackedStore();
    const events = createSqliteClientEventsStore({ path: ":memory:" });
    let now = new Date("2026-09-29T00:00:00Z");
    const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
      clientEventsStore: events, now: () => now, logger: false,
      clientEventsRatePolicy: { requestsPerMinute: 60, requestsPerDay: 1, concurrentRequests: null } });
    const post = (event_id: string, terminal = false) => app.inject({ method: "POST", url: "/gateway/client-events/diagnostics",
      headers, payload: clientDiagnosticPayload({ event_id, ...(terminal ? terminalEvent : {}) }) });
    try {
      expect((await post("normal-1")).statusCode).toBe(201);
      expect((await post("normal-1")).json()).toMatchObject({ duplicate: true });
      expect((await post("normal-2")).json()).toMatchObject({ stored: false, dropped: true });
      const terminal = await post("terminal-1", true);
      expect(terminal.statusCode).toBe(201);
      expect(terminal.json()).toMatchObject({ stored: true });
      expect(terminal.headers["x-diagnostic-budget-lane"]).toBe("terminal");
      expect((await post("terminal-1", true)).json()).toMatchObject({ duplicate: true });
      expect((await post("terminal-2", true)).statusCode).toBe(429);
      now = new Date("2026-09-30T00:00:00Z");
      expect((await post("normal-next-day")).statusCode).toBe(201);
    } finally { await app.close(); }
  });

  it("rejects dev auth mode when NODE_ENV is production", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() =>
        buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(),
          logger: false
        })
      ).toThrow("Dev auth mode is not allowed");
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it("validates production runtime environment before listening", () => {
    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home"
      })
    ).not.toThrow();

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        MEDCODE_IMAGE_GENERATION_ENABLED: "1",
        MEDCODE_IMAGE_PRIMARY_PROVIDER: "llada",
        MEDCODE_IMAGE_LLADA_API_KEY: "llada-test-key"
      })
    ).not.toThrow();

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        MEDCODE_IMAGE_GENERATION_ENABLED: "1",
        MEDCODE_IMAGE_PRIMARY_PROVIDER: "llada"
      })
    ).toThrow("Production LLaDA image generation requires MEDCODE_IMAGE_LLADA_API_KEY");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        GATEWAY_DEV_ACCESS_TOKEN: "leftover-dev-token"
      })
    ).toThrow("Production runtime must not set GATEWAY_DEV_ACCESS_TOKEN");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home"
      })
    ).toThrow("Production runtime requires GATEWAY_AUTH_MODE=credential");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        GATEWAY_UPSTREAM_V2_BASE_URL: "https://v2.internal"
      })
    ).toThrow("GATEWAY_UPSTREAM_V2_BASE_URL and GATEWAY_UPSTREAM_V2_TOKEN together");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db"
      })
    ).toThrow("Production runtime requires CODEX_HOME or GATEWAY_UPSTREAM_ACCOUNTS_JSON");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        GATEWAY_UPSTREAM_ACCOUNTS_JSON: "/var/lib/codex-gateway/upstream-accounts.json"
      })
    ).not.toThrow();

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        GATEWAY_BILLING_ADMIN_TOKEN: "billing-admin-token-1234567890"
      })
    ).toThrow("Production billing admin API requires GATEWAY_API_KEY_ENCRYPTION_SECRET");

    expect(() =>
      validateRuntimeEnvironment({
        NODE_ENV: "production",
        GATEWAY_AUTH_MODE: "credential",
        GATEWAY_SQLITE_PATH: "/var/lib/codex-gateway/gateway.db",
        CODEX_HOME: "/var/lib/codex-gateway/codex-home",
        GATEWAY_BILLING_ADMIN_TOKEN: "billing-admin-token-1234567890",
        GATEWAY_API_KEY_ENCRYPTION_SECRET: "billing-subject-secret-1234567890"
      })
    ).not.toThrow();
  });

  it("validates configured upstream reasoning effort", async () => {
    const previousReasoningEffort = process.env.MEDCODE_UPSTREAM_REASONING_EFFORT;
    process.env.MEDCODE_UPSTREAM_REASONING_EFFORT = "high";
    const app = buildGateway({
      accessToken: "secret",
      logger: false
    });
    await app.close();

    process.env.MEDCODE_UPSTREAM_REASONING_EFFORT = "fast";
    try {
      expect(() =>
        buildGateway({
          accessToken: "secret",
          logger: false
        })
      ).toThrow("MEDCODE_UPSTREAM_REASONING_EFFORT must be minimal, low, medium, high, or xhigh.");
    } finally {
      if (previousReasoningEffort === undefined) {
        delete process.env.MEDCODE_UPSTREAM_REASONING_EFFORT;
      } else {
        process.env.MEDCODE_UPSTREAM_REASONING_EFFORT = previousReasoningEffort;
      }
    }
  });

  it("requires bearer auth for status", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/gateway/status"
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("missing_credential");
    await app.close();
  });

  it("exposes an OpenAI-compatible model list", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer secret" }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      object: "list",
      data: [
        {
          id: "medcode",
          object: "model",
          created: 0,
          owned_by: "medcode",
          context_window: 400000,
          max_context_window: 400000,
          max_output_tokens: 128000
        }
      ]
    });

    await app.close();
  });

  it("exposes enabled public model registry limits with max/specialist/expert/pro/standard names", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
        MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      },
      async () => {
        const app = buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(),
          logger: false
        });

        const response = await app.inject({
          method: "GET",
          url: "/v1/models",
          headers: { authorization: "Bearer secret" }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().data).toEqual([
          expect.objectContaining({
            id: "max",
            context_window: 400000,
            max_context_window: 400000,
            max_output_tokens: 128000
          }),
          expect.objectContaining({
            id: "specialist",
            context_window: 200000,
            max_context_window: 200000,
            max_output_tokens: 128000
          }),
          expect.objectContaining({
            id: "expert",
            context_window: 200000,
            max_context_window: 200000,
            max_output_tokens: 128000
          }),
          expect.objectContaining({
            id: "pro",
            context_window: 200000,
            max_context_window: 200000,
            max_output_tokens: 128000
          }),
          expect.objectContaining({
            id: "standard",
            context_window: 200000,
            max_context_window: 200000,
            max_output_tokens: 128000
          })
        ]);

        await app.close();
      }
    );
  });

  it("keeps legacy medcode alias prompt bytes unchanged when OpenRouter models are configured", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      },
      async () => {
        const provider = new FakeProvider([
          { type: "message_delta", text: "ok" },
          { type: "completed", providerSessionRef: "provider_thread_1" }
        ]);
        const app = buildGateway({
          accessToken: "secret",
          provider,
          logger: false
        });

        const response = await app.inject({
          method: "POST",
          url: "/v1/chat/completions",
          headers: { authorization: "Bearer secret" },
          payload: {
            model: "medcode",
            messages: [{ role: "user", content: "Say ok." }]
          }
        });

        expect(response.statusCode).toBe(200);
        expect(provider.messages).toHaveLength(1);
        expect(provider.messages[0].message).toBe(
          [
            "Continue the following conversation as the assistant.",
            "Preserve the user's intent and answer directly.",
            "",
            "<conversation>",
            "[user]",
            "Say ok.",
            "</conversation>"
          ].join("\n")
        );
        expect(provider.messages[0].message).not.toContain("OpenRouter");
        expect(provider.messages[0].message).not.toContain("You are MedCode");

        await app.close();
      }
    );
  });

  it("keeps legacy medcode alias available while advertising max", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      },
      async () => {
        const provider = new FakeProvider([
          { type: "message_delta", text: "alias-ok" },
          { type: "completed", providerSessionRef: "provider_thread_1" }
        ]);
        const app = buildGateway({
          accessToken: "secret",
          provider,
          logger: false
        });

        try {
          const listed = await app.inject({
            method: "GET",
            url: "/v1/models",
            headers: { authorization: "Bearer secret" }
          });
          const legacyModel = await app.inject({
            method: "GET",
            url: "/v1/models/medcode",
            headers: { authorization: "Bearer secret" }
          });
          const legacyChat = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers: { authorization: "Bearer secret" },
            payload: {
              model: "medcode",
              messages: [{ role: "user", content: "Say ok." }]
            }
          });

          expect(listed.json().data.map((model: { id: string }) => model.id)).toEqual([
            "max",
            "expert",
            "pro",
            "standard"
          ]);
          expect(legacyModel.statusCode).toBe(200);
          expect(legacyModel.json()).toMatchObject({ id: "medcode" });
          expect(legacyChat.statusCode).toBe(200);
          expect(legacyChat.json()).toMatchObject({ model: "medcode" });
          expect(legacyChat.json().choices[0].message.content).toBe("alias-ok");
        } finally {
          await app.close();
        }
      }
    );
  });

  it("rejects unknown OpenAI chat completion models", async () => {
    const provider = new FakeProvider();
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "gpt-4",
        messages: [{ role: "user", content: "hello" }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        message: "Model 'gpt-4' does not exist.",
        type: "invalid_request_error",
        code: "model_not_found",
        param: null,
        retryable: false,
        request_id: requestId
      }
    });
    expect(provider.messages).toHaveLength(0);

    await app.close();
  });

  it("enforces credential model allowlists on canonical public model ids", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      },
      async () => {
        const store = createSqliteStore({ path: ":memory:" });
        const issued = issueAccessCredential({
          subjectId: "subj_research",
          label: "Research worker",
          scope: "code",
          expiresAt: new Date("2030-02-01T00:00:00Z"),
          allowedPublicModels: ["max"],
          knownPublicModelIds: Object.keys(publicModelRegistryFixture()),
          now: new Date("2026-01-01T00:00:00Z")
        });
        store.upsertSubject({
          id: "subj_research",
          label: "Research Worker",
          state: "active",
          createdAt: new Date("2026-01-01T00:00:00Z")
        });
        store.insertAccessCredential(issued.record);
        const provider = new FakeProvider([
          { type: "message_delta", text: "allowed" },
          { type: "completed", providerSessionRef: "provider_thread_1" }
        ]);
        const app = buildGateway({
          authMode: "credential",
          provider,
          sessionStore: store,
          logger: false
        });
        const headers = { authorization: `Bearer ${issued.token}` };

        try {
          const current = await app.inject({
            method: "GET",
            url: "/gateway/credentials/current",
            headers
          });
          const allowedAlias = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "medcode",
              messages: [{ role: "user", content: "Say allowed." }]
            }
          });
          store.database
            .prepare(
              `UPDATE access_credentials
               SET allowed_public_models_json = '["medcode"]'
               WHERE id = ?`
            )
            .run(issued.record.id);
          const allowedStoredAlias = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "medcode",
              messages: [{ role: "user", content: "Allow a stored alias." }]
            }
          });
          const denied = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "standard",
              messages: [{ role: "user", content: "This must not run." }]
            }
          });
          store.database.exec(
            "DROP TRIGGER trg_access_credentials_allowed_public_models_update"
          );
          store.database
            .prepare(
              "UPDATE access_credentials SET allowed_public_models_json = '[]' WHERE id = ?"
            )
            .run(issued.record.id);
          const corruptStoredAllowlist = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "medcode",
              messages: [
                {
                  role: "user",
                  content: "A corrupt stored allowlist must fail closed."
                }
              ]
            }
          });

          expect(current.statusCode).toBe(200);
          expect(current.json().credential.allowed_public_models).toEqual(["max"]);
          expect(allowedAlias.statusCode).toBe(200);
          expect(allowedStoredAlias.statusCode).toBe(200);
          expect(denied.statusCode).toBe(403);
          expect(denied.json()).toMatchObject({
            error: {
              code: "model_not_allowed_for_credential",
              message: "Credential is not allowed to use this model."
            }
          });
          expect(corruptStoredAllowlist.statusCode).toBe(403);
          expect(corruptStoredAllowlist.json().error.code).toBe(
            "model_not_allowed_for_credential"
          );
          expect(provider.messages).toHaveLength(2);
        } finally {
          await app.close();
        }
      }
    );
  });

  it("enforces credential model allowlists on native session creation and messages", async () => {
    const registry = publicModelRegistryFixture();
    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
        MEDCODE_PUBLIC_MODEL_ID: "standard",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry)
      },
      async () => {
        const store = createSqliteStore({ path: ":memory:" });
        const publicModelAliases = Object.entries(registry).map(
          ([id, model]) => ({
            id,
            aliases: "aliases" in model ? model.aliases : []
          })
        );
        const restricted = issueAccessCredential({
          subjectId: "subj_native_model_guard",
          label: "Standard-only worker",
          scope: "code",
          expiresAt: new Date("2030-02-01T00:00:00Z"),
          allowedPublicModels: ["standard"],
          knownPublicModelIds: Object.keys(registry),
          publicModelAliases,
          now: new Date("2026-01-01T00:00:00Z")
        });
        const unrestricted = issueAccessCredential({
          subjectId: "subj_native_model_guard",
          label: "Unrestricted session creator",
          scope: "code",
          expiresAt: new Date("2030-02-01T00:00:00Z"),
          now: new Date("2026-01-01T00:00:00Z")
        });
        store.upsertSubject({
          id: "subj_native_model_guard",
          label: "Native Session Guard",
          state: "active",
          createdAt: new Date("2026-01-01T00:00:00Z")
        });
        store.insertAccessCredential(restricted.record);
        store.insertAccessCredential(unrestricted.record);
        const provider = new FakeProvider([
          { type: "message_delta", text: "must not run" },
          { type: "completed", providerSessionRef: "provider_thread_1" }
        ]);
        const app = buildGateway({
          authMode: "credential",
          provider,
          sessionStore: store,
          logger: false
        });
        const restrictedHeaders = {
          authorization: `Bearer ${restricted.token}`
        };

        try {
          const deniedCreate = await app.inject({
            method: "POST",
            url: "/sessions",
            headers: restrictedHeaders
          });
          const created = await app.inject({
            method: "POST",
            url: "/sessions",
            headers: { authorization: `Bearer ${unrestricted.token}` }
          });
          const deniedMessage = await app.inject({
            method: "POST",
            url: `/sessions/${created.json().session.id}/messages`,
            headers: restrictedHeaders,
            payload: { message: "Bypass the model allowlist." }
          });

          expect(deniedCreate.statusCode).toBe(403);
          expect(deniedCreate.json().error.code).toBe(
            "model_not_allowed_for_credential"
          );
          expect(created.statusCode).toBe(201);
          expect(
            store.get(created.json().session.id)?.publicModelId
          ).toBe("max");
          expect(deniedMessage.statusCode).toBe(403);
          expect(deniedMessage.json().error.code).toBe(
            "model_not_allowed_for_credential"
          );
          expect(
            store
              .listRequestEvents()
              .every((event) => event.publicModelId === null)
          ).toBe(true);
          expect(provider.messages).toHaveLength(0);
        } finally {
          await app.close();
        }
      }
    );
  });

  it("applies request-level reasoning_effort to Max and rejects unsupported values", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      },
      async () => {
        const { store, headers } = createModelEntitledStore(["max"]);
        const provider = new FakeProvider([
          { type: "message_delta", text: "max-ok" },
          {
            type: "completed",
            providerSessionRef: "provider_thread_1",
            usage: {
              promptTokens: 2,
              completionTokens: 1,
              totalTokens: 3
            }
          }
        ]);
        const app = buildGateway({
          authMode: "credential",
          provider,
          sessionStore: store,
          observationStore: store,
          logger: false
        });

        try {
          const accepted = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "max",
              reasoning_effort: "xhigh",
              messages: [{ role: "user", content: "Say ok." }]
            }
          });
          const unsupported = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "max",
              reasoning_effort: "none",
              messages: [{ role: "user", content: "Say ok." }]
            }
          });
          const invalidType = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "max",
              reasoning_effort: 1,
              messages: [{ role: "user", content: "Say ok." }]
            }
          });

          expect(accepted.statusCode).toBe(200);
          expect(accepted.json().choices[0].message.content).toBe("max-ok");
          expect(provider.messages).toHaveLength(1);
          expect(provider.messages[0].reasoningEffort).toBe("xhigh");
          expect(unsupported.statusCode).toBe(400);
          expect(unsupported.json().error).toMatchObject({
            code: "unsupported_reasoning_effort",
            type: "invalid_request_error",
            param: "reasoning_effort",
            requested_value: "none",
            supported_values: ["minimal", "low", "medium", "high", "xhigh"],
            retryable: false,
            recovery_owner: "client"
          });
          expect(unsupported.json().error.message).toContain(
            "Supported values: minimal, low, medium, high, xhigh"
          );
          expect(invalidType.statusCode).toBe(400);
          expect(invalidType.json().error).toMatchObject({
            code: "invalid_request",
            type: "invalid_request_error"
          });
          expect(store.listRequestEvents({ limit: 5 })).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                publicModelId: "max",
                upstreamRuntime: "codex",
                upstreamModel: "gpt-5.5",
                reasoningEffort: "xhigh",
                requestedReasoningEffort: "xhigh",
                effectiveReasoningEffort: "xhigh",
                reasoningEffortSource: "request",
                reasoningEffortNormalized: false,
                status: "ok"
              })
            ])
          );
        } finally {
          await app.close();
        }
      }
    );
  });

  it("keeps legacy Codex reasoning ids without enabling arbitrary Codex reasoning blocks", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          specialist: {
            displayName: "Specialist",
            runtime: "codex",
            upstreamModel: "gpt-5.5",
            contextWindow: 200000,
            upstreamContextWindow: 400000,
            maxOutputTokens: 128000,
            enabled: true
          },
          customcodex: {
            displayName: "Custom Codex",
            runtime: "codex",
            upstreamModel: "gpt-5.5",
            contextWindow: 200000,
            upstreamContextWindow: 400000,
            maxOutputTokens: 128000,
            reasoning: { effort: "medium" },
            enabled: true
          }
        })
      },
      async () => {
        const { store, headers } = createModelEntitledStore(["specialist", "customcodex"]);
        const provider = new FakeProvider([
          { type: "message_delta", text: "specialist-ok" },
          {
            type: "completed",
            providerSessionRef: "provider_thread_1",
            usage: {
              promptTokens: 2,
              completionTokens: 1,
              totalTokens: 3
            }
          }
        ]);
        const app = buildGateway({
          authMode: "credential",
          provider,
          sessionStore: store,
          observationStore: store,
          logger: false
        });

        try {
          const legacy = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "specialist",
              reasoning_effort: "high",
              messages: [{ role: "user", content: "Say ok." }]
            }
          });
          const arbitrary = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "customcodex",
              reasoning_effort: "high",
              messages: [{ role: "user", content: "Say ok." }]
            }
          });

          expect(legacy.statusCode).toBe(200);
          expect(legacy.json().choices[0].message.content).toBe("specialist-ok");
          expect(provider.messages).toHaveLength(1);
          expect(provider.messages[0].reasoningEffort).toBe("high");
          expect(arbitrary.statusCode).toBe(400);
          expect(arbitrary.json().error.message).toBe(
            "reasoning_effort is not supported for model 'customcodex'."
          );
        } finally {
          await app.close();
        }
      }
    );
  });

  it("does not let medcode_models restrict any enabled public chat model", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "or-ok" } }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
            completion_tokens_details: { reasoning_tokens: 0 }
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["standard"]);
          const provider = new FakeProvider([
            { type: "message_delta", text: "max-ok" },
            { type: "completed", providerSessionRef: "provider_thread_1" }
          ]);
          const app = buildGateway({
            authMode: "credential",
            provider,
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const max = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "max",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const pro = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const expert = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(max.statusCode).toBe(200);
            expect(pro.statusCode).toBe(200);
            expect(expert.statusCode).toBe(200);
            expect(max.json().choices[0].message.content).toBe("max-ok");
            expect(pro.json().choices[0].message.content).toBe("or-ok");
            expect(expert.json().choices[0].message.content).toBe("or-ok");
            expect(provider.messages).toHaveLength(1);
            expect(captured.map((body) => body.model)).toEqual([
              "z-ai/glm-5-turbo",
              "z-ai/glm-5.2"
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("allows all enabled public models when an old entitlement snapshot lacks medcode_models", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "legacy-openrouter-ok" } }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
            completion_tokens_details: { reasoning_tokens: 0 }
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(null);
          const provider = new FakeProvider([
            { type: "message_delta", text: "legacy-codex-ok" },
            { type: "completed", providerSessionRef: "provider_thread_1" }
          ]);
          const app = buildGateway({
            authMode: "credential",
            provider,
            sessionStore: store,
            logger: false
          });

          try {
            const max = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "max",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const standard = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const expert = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const pro = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(max.statusCode).toBe(200);
            expect(standard.statusCode).toBe(200);
            expect(expert.statusCode).toBe(200);
            expect(pro.statusCode).toBe(200);
            expect(max.json().choices[0].message.content).toBe("legacy-codex-ok");
            expect(standard.json().choices[0].message.content).toBe("legacy-openrouter-ok");
            expect(expert.json().choices[0].message.content).toBe("legacy-openrouter-ok");
            expect(pro.json().choices[0].message.content).toBe("legacy-openrouter-ok");
            expect(provider.messages).toHaveLength(1);
            expect(captured.map((body) => body.model)).toEqual([
              "deepseek/deepseek-v4-pro",
              "z-ai/glm-5.2",
              "z-ai/glm-5-turbo"
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("allows OpenRouter public models for issued legacy keys without entitlement history", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "legacy-key-openrouter-ok" } }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
            completion_tokens_details: { reasoning_tokens: 0 }
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const store = createSqliteStore({ path: ":memory:" });
          const issued = issueAccessCredential({
            subjectId: "subj_dev",
            label: "Legacy credential",
            scope: "code",
            expiresAt: new Date("2030-02-01T00:00:00Z"),
            now: new Date("2026-01-01T00:00:00Z")
          });
          store.upsertSubject({
            id: "subj_dev",
            label: "Legacy Subject",
            state: "active",
            createdAt: new Date("2026-01-01T00:00:00Z")
          });
          store.insertAccessCredential(issued.record);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            logger: false
          });

          try {
            const pro = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: { authorization: `Bearer ${issued.token}` },
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const expert = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: { authorization: `Bearer ${issued.token}` },
              payload: {
                model: "expert",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(pro.statusCode).toBe(200);
            expect(expert.statusCode).toBe(200);
            expect(pro.json().choices[0].message.content).toBe("legacy-key-openrouter-ok");
            expect(expert.json().choices[0].message.content).toBe("legacy-key-openrouter-ok");
            expect(captured.map((body) => body.model)).toEqual([
              "z-ai/glm-5-turbo",
              "z-ai/glm-5.2"
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("routes OpenRouter public models through independent adapter instances", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "or-ok" } }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
            completion_tokens_details: { reasoning_tokens: 0 }
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["standard", "expert", "pro"]);
          const codexProvider = new FakeProvider();
          const codexAccount = testUpstreamAccount("codex-pro-1");
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            upstreamAccounts: [
              {
                upstreamAccount: codexAccount,
                provider: codexProvider,
                maxConcurrent: 1
              }
            ],
            logger: false
          });

          try {
            const standard = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const pro = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const expert = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(standard.statusCode).toBe(200);
            expect(pro.statusCode).toBe(200);
            expect(expert.statusCode).toBe(200);
            expect(codexProvider.messages).toHaveLength(0);
            expect(captured.map((body) => body.model)).toEqual([
              "deepseek/deepseek-v4-pro",
              "z-ai/glm-5-turbo",
              "z-ai/glm-5.2"
            ]);
            expect(captured.map((body) => body.reasoning)).toEqual([
              { effort: "none" },
              { effort: "none" },
              { effort: "medium" }
            ]);
            expect(standard.json().usage).toMatchObject({
              completion_tokens_details: { reasoning_tokens: 0 }
            });
            expect(store.getUpstreamAccount("openrouter-main")).toBeNull();
            expect(store.getUpstreamAccount("codex-pro-1")).toMatchObject({
              state: "active",
              cooldownUntil: null
            });
            expect(store.listRequestEvents({ limit: 5 })).toEqual([
              expect.objectContaining({
                publicModelId: "expert",
                upstreamRuntime: "openrouter",
                upstreamModel: "z-ai/glm-5.2",
                upstreamAccountId: "openrouter-main",
                provider: "openrouter",
                status: "ok"
              }),
              expect.objectContaining({
                publicModelId: "pro",
                upstreamRuntime: "openrouter",
                upstreamModel: "z-ai/glm-5-turbo",
                upstreamAccountId: "openrouter-main",
                provider: "openrouter",
                status: "ok"
              }),
              expect.objectContaining({
                publicModelId: "standard",
                upstreamRuntime: "openrouter",
                upstreamModel: "deepseek/deepseek-v4-pro",
                upstreamAccountId: "openrouter-main",
                provider: "openrouter",
                status: "ok"
              })
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("routes Qianfan public models independently from OpenRouter models", async () => {
    const openRouterCaptured: Array<Record<string, unknown>> = [];
    const qianfanCaptured: Array<{
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    const openRouterServer = await startOpenAICompatibleSseServer(
      async (_request, body, response) => {
        openRouterCaptured.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "or-ok" } }],
            usage: {
              prompt_tokens: 7,
              completion_tokens: 2,
              total_tokens: 9,
              completion_tokens_details: { reasoning_tokens: 0 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );
    const qianfanServer = await startOpenAICompatibleSseServer(
      async (request, body, response) => {
        qianfanCaptured.push({
          headers: request.headers,
          body: JSON.parse(body) as Record<string, unknown>
        });
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-bce-request-id": "qianfan_req_1"
        });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "qf-ok" } }],
            usage: {
              prompt_tokens: 11,
              completion_tokens: 3,
              total_tokens: 14,
              completion_tokens_details: { reasoning_tokens: 1 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );

    try {
      const registry = publicModelRegistryFixture();

      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: openRouterServer.baseUrl,
          MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
          MEDCODE_QIANFAN_BASE_URL: qianfanServer.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry)
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["specialist", "pro"]);
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const listed = await app.inject({
              method: "GET",
              url: "/v1/models",
              headers
            });
            const specialist = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "specialist",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const pro = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(listed.statusCode).toBe(200);
            expect(listed.json().data.map((model: { id: string }) => model.id)).toEqual([
              "max",
              "specialist",
              "expert",
              "pro",
              "standard"
            ]);
            expect(specialist.statusCode).toBe(200);
            expect(pro.statusCode).toBe(200);
            expect(specialist.json().choices[0].message.content).toBe("qf-ok");
            expect(pro.json().choices[0].message.content).toBe("or-ok");
            expect(qianfanCaptured).toHaveLength(1);
            expect(openRouterCaptured).toHaveLength(1);
            expect(qianfanCaptured[0].body).toMatchObject({
              model: "glm-5.2",
              reasoning: { effort: "medium" }
            });
            expect(qianfanCaptured[0].headers["x-openrouter-title"]).toBeUndefined();
            expect(qianfanCaptured[0].headers["http-referer"]).toBeUndefined();
            expect(openRouterCaptured[0].model).toBe("z-ai/glm-5-turbo");
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "pro",
                  upstreamRuntime: "openrouter",
                  upstreamModel: "z-ai/glm-5-turbo",
                  upstreamAccountId: "openrouter-main",
                  provider: "openrouter",
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "specialist",
                  upstreamRuntime: "qianfan",
                  upstreamModel: "glm-5.2",
                  upstreamAccountId: "qianfan-main",
                  provider: "qianfan",
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await openRouterServer.close();
      await qianfanServer.close();
    }
  });

  it("converts request-level reasoning_effort for OpenRouter and Qianfan models", async () => {
    const openRouterCaptured: Array<Record<string, unknown>> = [];
    const qianfanCaptured: Array<Record<string, unknown>> = [];
    const openRouterServer = await startOpenAICompatibleSseServer(
      async (_request, body, response) => {
        openRouterCaptured.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "or-variant-ok" } }],
            usage: {
              prompt_tokens: 7,
              completion_tokens: 2,
              total_tokens: 9,
              completion_tokens_details: { reasoning_tokens: 0 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );
    const qianfanServer = await startOpenAICompatibleSseServer(
      async (_request, body, response) => {
        qianfanCaptured.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "qf-variant-ok" } }],
            usage: {
              prompt_tokens: 11,
              completion_tokens: 3,
              total_tokens: 14,
              completion_tokens_details: { reasoning_tokens: 1 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: openRouterServer.baseUrl,
          MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
          MEDCODE_QIANFAN_BASE_URL: qianfanServer.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore([
            "specialist",
            "expert",
            "standard"
          ]);
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const specialist = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "specialist",
                reasoning_effort: "high",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const expert = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                reasoning_effort: "low",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const unsupported = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                reasoning_effort: "xhigh",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(specialist.statusCode).toBe(200);
            expect(expert.statusCode).toBe(200);
            expect(unsupported.statusCode).toBe(400);
            expect(unsupported.json().error).toMatchObject({
              code: "unsupported_reasoning_effort",
              type: "invalid_request_error"
            });
            expect(unsupported.json().error.message).toContain(
              "Supported values: none, low, medium, high"
            );
            expect(qianfanCaptured).toHaveLength(1);
            expect(openRouterCaptured).toHaveLength(1);
            expect(qianfanCaptured[0]).toMatchObject({
              model: "glm-5.2",
              reasoning: { effort: "high" }
            });
            expect(qianfanCaptured[0]).not.toHaveProperty("reasoning_effort");
            expect(openRouterCaptured[0]).toMatchObject({
              model: "z-ai/glm-5.2",
              reasoning: { effort: "low" }
            });
            expect(openRouterCaptured[0]).not.toHaveProperty("reasoning_effort");
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "specialist",
                  upstreamRuntime: "qianfan",
                  reasoningEffort: "high",
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "expert",
                  upstreamRuntime: "openrouter",
                  reasoningEffort: "low",
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await openRouterServer.close();
      await qianfanServer.close();
    }
  });

  it("routes Advisor and Consultant through Aliyun and Tencent runtimes", async () => {
    const aliyunCaptured: Array<Record<string, unknown>> = [];
    const tencentCaptured: Array<Record<string, unknown>> = [];
    const aliyunServer = await startOpenAICompatibleSseServer(
      async (_request, body, response) => {
        aliyunCaptured.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-ds-request-id": "aliyun_req_1"
        });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "advisor-ok" } }],
            usage: {
              prompt_tokens: 13,
              completion_tokens: 4,
              total_tokens: 17,
              completion_tokens_details: { reasoning_tokens: 0 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );
    const tencentServer = await startOpenAICompatibleSseServer(
      async (_request, body, response) => {
        tencentCaptured.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-request-id": "tencent_req_1"
        });
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "consultant-ok" } }],
            usage: {
              prompt_tokens: 17,
              completion_tokens: 5,
              total_tokens: 22,
              completion_tokens_details: { reasoning_tokens: 0 }
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      }
    );

    try {
      const registry = {
        ...publicModelRegistryFixture(),
        advisor: {
          displayName: "Advisor",
          runtime: "aliyun",
          upstreamModel: "glm-5.2",
          contextWindow: 200000,
          upstreamContextWindow: 1048576,
          reasoning: { effort: "none" },
          enabled: true
        },
        consultant: {
          displayName: "Consultant",
          runtime: "tencent",
          upstreamModel: "glm-5.2",
          contextWindow: 200000,
          upstreamContextWindow: 1048576,
          reasoning: { effort: "none" },
          enabled: true
        }
      };

      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
          MEDCODE_ALIYUN_DASHSCOPE_API_KEY: "provider-test-key",
          MEDCODE_ALIYUN_TOKEN_PLAN_BASE_URL: aliyunServer.baseUrl,
          MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
          MEDCODE_TENCENT_TOKENHUB_BASE_URL: tencentServer.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry)
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["advisor", "consultant"]);
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const listed = await app.inject({
              method: "GET",
              url: "/v1/models",
              headers
            });
            const advisor = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "advisor",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const consultant = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "consultant",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(listed.statusCode).toBe(200);
            expect(listed.json().data.map((model: { id: string }) => model.id)).toEqual([
              "max",
              "specialist",
              "expert",
              "pro",
              "standard",
              "advisor",
              "consultant"
            ]);
            expect(advisor.statusCode).toBe(200);
            expect(consultant.statusCode).toBe(200);
            expect(advisor.json().choices[0].message.content).toBe("advisor-ok");
            expect(consultant.json().choices[0].message.content).toBe("consultant-ok");
            expect(aliyunCaptured).toHaveLength(1);
            expect(tencentCaptured).toHaveLength(1);
            expect(aliyunCaptured[0]).toMatchObject({
              model: "glm-5.2",
              reasoning_effort: "none"
            });
            expect(aliyunCaptured[0]).not.toHaveProperty("reasoning");
            expect(tencentCaptured[0]).toMatchObject({
              model: "glm-5.2",
              reasoning_effort: "none"
            });
            expect(tencentCaptured[0]).not.toHaveProperty("reasoning");
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "advisor",
                  upstreamRuntime: "aliyun",
                  upstreamModel: "glm-5.2",
                  upstreamAccountId: "aliyun-main",
                  provider: "aliyun",
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "consultant",
                  upstreamRuntime: "tencent",
                  upstreamModel: "glm-5.2",
                  upstreamAccountId: "tencent-main",
                  provider: "tencent",
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await aliyunServer.close();
      await tencentServer.close();
    }
  });

  it("normalizes legacy GLM-5.3 reasoning values and rejects unknown values before dispatch", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-request-id": `glm_req_${captured.length}`
      });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "goldencode-ok" } }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
          MEDCODE_TENCENT_TOKENHUB_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
            goldencode: {
              displayName: "GoldenCode",
              runtime: "pool",
              contextWindow: 200000,
              upstreamContextWindow: 1048576,
              maxOutputTokens: 128000,
              enabled: true,
              reasoning: {
                effort: "high",
                supportedEfforts: ["low", "high", "max"],
                legacyAliases: { none: "low", medium: "high" }
              },
              pool: {
                selection: {
                  strategy: "hrw_sticky",
                  stickyKeyOrder: ["client_session", "credential", "subject"]
                },
                requireAllMembers: false,
                members: [
                  {
                    id: "goldencode-tencent",
                    runtime: "tencent",
                    upstreamModel: "glm-5.3",
                    enabled: true
                  }
                ]
              }
            }
          })
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["goldencode"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const request = (effort: string) =>
              app.inject({
                method: "POST",
                url: "/v1/chat/completions",
                headers,
                payload: {
                  model: "goldencode",
                  reasoning_effort: effort,
                  messages: [{ role: "user", content: "Say ok." }]
                }
              });
            const none = await request("none");
            const medium = await request("medium");
            const max = await request("max");
            const unsupported = await request("xhigh");

            expect([none.statusCode, medium.statusCode, max.statusCode]).toEqual([200, 200, 200]);
            expect(captured.map((body) => body.reasoning_effort)).toEqual([
              "low",
              "high",
              "max"
            ]);
            expect(captured.every((body) => !Object.hasOwn(body, "supportedEfforts"))).toBe(true);
            expect(captured.every((body) => !Object.hasOwn(body, "legacyAliases"))).toBe(true);
            expect(unsupported.statusCode).toBe(400);
            expect(unsupported.json().error).toMatchObject({
              code: "unsupported_reasoning_effort",
              type: "invalid_request_error",
              param: "reasoning_effort",
              requested_value: "xhigh",
              supported_values: ["low", "high", "max"],
              retryable: false,
              recommended_action: "use_supported_reasoning_effort",
              recovery_owner: "client",
              request_id: unsupported.headers["x-request-id"]
            });
            expect(captured).toHaveLength(3);

            expect(store.listRequestEvents({ limit: 10 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "goldencode",
                  requestedReasoningEffort: "none",
                  effectiveReasoningEffort: "low",
                  reasoningEffort: "low",
                  reasoningEffortSource: "legacy_normalization",
                  reasoningEffortNormalized: true,
                  reasoningEffortNormalizationReason: "legacy_alias",
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "goldencode",
                  requestedReasoningEffort: "max",
                  effectiveReasoningEffort: "max",
                  reasoningEffortSource: "request",
                  reasoningEffortNormalized: false,
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "goldencode",
                  requestedReasoningEffort: "xhigh",
                  effectiveReasoningEffort: null,
                  reasoningEffortSource: "request",
                  reasoningEffortNormalized: false,
                  errorCode: "unsupported_reasoning_effort",
                  status: "error"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("exposes GoldenCode as an eighth model when every required pool member has an adapter", async () => {
    const goldencode = await startGoldencodeRuntimeServers();

    try {
      await withTemporaryEnv(
        {
          ...goldencode.env,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryWithGoldenCodeFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(null);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });
          const sessionId = sessionIdForGoldencodeMember("goldencode-tiankuan");
          const expectedMemberId = hrwAccountForKey(
            `client_session:${sessionId}`,
            goldencodeMemberIds()
          );
          const expectedRuntime = goldencodeRuntimeForMember(expectedMemberId);
          const expectedUpstreamModel = goldencodeUpstreamModelForMember(expectedMemberId);

          try {
            const listed = await app.inject({
              method: "GET",
              url: "/v1/models",
              headers
            });
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: {
                ...headers,
                "x-medcode-client-session-id": sessionId
              },
              payload: {
                model: "goldencode",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const unsupported = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "goldencode",
                reasoning_effort: "xhigh",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(listed.statusCode).toBe(200);
            expect(listed.json().data.map((model: { id: string }) => model.id)).toEqual([
              "max",
              "specialist",
              "expert",
              "pro",
              "standard",
              "advisor",
              "consultant",
              "goldencode"
            ]);
            expect(response.statusCode).toBe(200);
            expect(response.json()).toMatchObject({
              model: "goldencode",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: `${expectedRuntime}-goldencode-ok`
                  }
                }
              ]
            });
            expect(unsupported.statusCode).toBe(400);
            expect(unsupported.json().error.message).toContain(
              "Supported values: none, low, medium, high"
            );

            const captured = goldencode.captured[expectedRuntime];
            expect(captured).toHaveLength(1);
            expect(captured[0].body.model).toBe(expectedUpstreamModel);
            if (
              expectedRuntime === "aliyun" ||
              expectedRuntime === "tencent" ||
              expectedRuntime === "tiankuan" ||
              expectedRuntime === "tokenswitch"
            ) {
              expect(captured[0].body.reasoning_effort).toBe("medium");
              expect(captured[0].body).not.toHaveProperty("reasoning");
            } else {
              expect(captured[0].body.reasoning).toEqual({ effort: "medium" });
              expect(captured[0].body).not.toHaveProperty("reasoning_effort");
            }
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "goldencode",
                  upstreamRuntime: expectedRuntime,
                  upstreamModel: expectedUpstreamModel,
                  upstreamAccountId: expectedMemberId,
                  provider: expectedRuntime,
                  reasoningEffort: "medium",
                  clientSessionId: sessionId,
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await goldencode.close();
    }
  });

  it("serves Codex Responses over /v1 with a cgu_live key and GoldenCode session affinity", async () => {
    const goldencode = await startGoldencodeRuntimeServers();

    try {
      await withTemporaryEnv(
        {
          ...goldencode.env,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryWithGoldenCodeFixture())
        },
        async () => {
          const { store, issued } = createModelEntitledStore(["goldencode"]);
          const unified = issueUnifiedClientKey({
            subjectId: issued.record.subjectId,
            label: "Codex Responses key",
            expiresAt: issued.record.expiresAt,
            codexCredentialId: issued.record.id,
            codexCredentialPrefix: issued.record.prefix,
            codexKeyCiphertext: "ciphertext-not-used-by-direct-auth",
            medevidenceKeyCiphertext: "ciphertext-not-used-by-direct-auth",
            now: new Date("2026-01-01T00:00:00Z")
          });
          store.insertUnifiedClientKey(unified.record);
          const sessionId = "codex-responses-session-1";
          const expectedMemberId = hrwAccountForKey(
            `client_session:${sessionId}`,
            goldencodeMemberIds()
          );
          const expectedRuntime = goldencodeRuntimeForMember(expectedMemberId);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/responses",
              headers: { authorization: `Bearer ${unified.token}` },
              payload: {
                model: "goldencode",
                instructions: "Reply concisely.",
                input: [
                  {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "Say ok." }]
                  }
                ],
                prompt_cache_key: sessionId,
                stream: true
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.headers["content-type"]).toContain("text/event-stream");
            const events = parseResponsesSseData(response.body) as Array<Record<string, unknown>>;
            expect(events.map((event) => event.type)).toEqual([
              "response.created",
              "response.output_item.added",
              "response.content_part.added",
              "response.output_text.delta",
              "response.output_text.done",
              "response.content_part.done",
              "response.output_item.done",
              "response.completed"
            ]);
            expect(events.at(-1)).toMatchObject({
              type: "response.completed",
              response: {
                object: "response",
                status: "completed",
                model: "goldencode",
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      {
                        type: "output_text",
                        text: `${expectedRuntime}-goldencode-ok`
                      }
                    ]
                  }
                ]
              }
            });
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  credentialId: issued.record.id,
                  publicModelId: "goldencode",
                  upstreamAccountId: expectedMemberId,
                  reasoningEffort: "medium",
                  clientSessionId: sessionId,
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await goldencode.close();
    }
  });

  it("flushes response.created before GoldenCode finishes and does not retry auto tools", async () => {
    const captured: CapturedOpenAICompatibleRequest[] = [];
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    const server = await startOpenAICompatibleSseServer(async (request, body, response) => {
      captured.push({
        headers: request.headers,
        body: JSON.parse(body) as Record<string, unknown>
      });
      await upstreamGate;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "I will inspect the workspace." } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });
    const appEnv = {
      MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
      MEDCODE_QIANFAN_BASE_URL: server.baseUrl,
      MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
      MEDCODE_TENCENT_TOKENHUB_BASE_URL: server.baseUrl,
      MEDCODE_TIANKUAN_API_KEY: "provider-test-key",
      MEDCODE_TIANKUAN_BASE_URL: server.baseUrl,
      MEDCODE_TOKENSWITCH_API_KEY: "provider-test-key",
      MEDCODE_TOKENSWITCH_BASE_URL: server.baseUrl,
      MEDCODE_ALIYUN_DASHSCOPE_API_KEY: "provider-test-key",
      MEDCODE_ALIYUN_TOKEN_PLAN_BASE_URL: server.baseUrl,
      MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
      MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
      MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryWithGoldenCodeFixture())
    };

    try {
      await withTemporaryEnv(appEnv, async () => {
        const { store, headers } = createModelEntitledStore(["goldencode"]);
        const app = buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: store,
          observationStore: store,
          logger: false
        });

        try {
          await app.listen({ host: "127.0.0.1", port: 0 });
          const address = app.server.address() as AddressInfo;
          const response = await Promise.race([
            fetch(`http://127.0.0.1:${address.port}/v1/responses`, {
              method: "POST",
              headers: {
                ...headers,
                "content-type": "application/json"
              },
              body: JSON.stringify({
                model: "goldencode",
                input: "Inspect the workspace.",
                stream: true,
                tools: [
                  {
                    type: "function",
                    name: "shell_command",
                    parameters: { type: "object" }
                  }
                ],
                tool_choice: "auto"
              })
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("response.created was not flushed")), 1_000)
            )
          ]);
          expect(response.status).toBe(200);
          const reader = response.body?.getReader();
          expect(reader).toBeDefined();
          if (!reader) {
            return;
          }
          const first = await reader.read();
          const decoder = new TextDecoder();
          const firstText = decoder.decode(first.value, { stream: true });
          expect(firstText).toContain("event: response.created");
          expect(firstText).toContain('"status":"in_progress"');

          releaseUpstream();
          let remaining = "";
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) {
              break;
            }
            remaining += decoder.decode(chunk.value, { stream: true });
          }
          remaining += decoder.decode();
          expect(firstText + remaining).toContain("event: response.completed");
          expect(firstText + remaining).toContain("I will inspect the workspace.");
          expect(captured).toHaveLength(1);
          expect(captured[0].body.tool_choice).toBe("auto");
        } finally {
          releaseUpstream();
          await app.close();
        }
      });
    } finally {
      releaseUpstream();
      await server.close();
    }
  });

  it.each([
    ["/v1/chat/completions", false],
    ["/v1/chat/completions", true],
    ["/v1/responses", false],
    ["/v1/responses", true]
  ] as const)("delivers actionable vision errors through %s (stream=%s)", async (url, stream) => {
    for (const partial of [false, true]) {
      let calls = 0;
      const upstream = await startOpenAICompatibleSseServer((_request, _body, response) => {
        calls += 1;
        if (!partial) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end('{"error":"private-provider-detail"}');
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"choices":[{"delta":{"content":"partial text"}}]}\n\n');
        response.end('data: {"error":{"status":500,"message":"private-provider-detail"}}\n\n');
      });
      const config = goldencodePoolConfig();
      config.pool.requireAllMembers = false;
      try {
        await withTemporaryEnv({
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({ goldencode: {
            ...config,
            vision: { runtime: "xai", upstreamModel: "grok-4.5", contextWindow: 200000,
              maxOutputTokens: 128000, enabled: true }
          } }),
          MEDCODE_TENCENT_TOKENHUB_API_KEY: "synthetic-key",
          MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl,
          MEDCODE_VISION_XAI_API_KEY: "synthetic-key",
          MEDCODE_VISION_XAI_BASE_URL: upstream.baseUrl
        }, async () => {
          const app = buildGateway({ accessToken: "secret", provider: new FakeProvider(), logger: false });
          try {
            const response = await app.inject({ method: "POST", url,
              headers: { authorization: "Bearer secret" },
              payload: url === "/v1/responses"
                ? { model: "goldencode", stream, input: [{ type: "message", role: "user", content: [
                    { type: "input_text", text: "Describe this chart." },
                    { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }
                  ] }] }
                : { model: "goldencode", stream, messages: [{ role: "user", content: [
                    { type: "text", text: "Describe this chart." },
                    { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }
                  ] }] }
            });
            expect(response.body).toContain("图片分析时发生处理错误，本次请求未完成。");
            expect(response.body).toContain("请稍后在当前对话中重试");
            expect(response.body).toContain('"code":"upstream_unavailable"');
            expect(response.body).toContain(expectRequestIdHeader(response));
            expect(response.body).not.toContain("temporarily unavailable");
            expect(response.body).not.toContain("private-provider-detail");
            expect(response.body).not.toContain("synthetic-key");
            expect(calls).toBe(1);
          } finally { await app.close(); }
        });
      } finally { await upstream.close(); }
    }
  });

  it.each([
    ["/v1/chat/completions", false, false], ["/v1/chat/completions", true, false],
    ["/v1/chat/completions", false, true], ["/v1/chat/completions", true, true],
    ["/v1/responses", false, false], ["/v1/responses", true, false],
    ["/v1/responses", false, true], ["/v1/responses", true, true]
  ] as const)("recovers one vision failure through %s stream=%s tools=%s", async (url, stream, tools) => {
    await runVisionRecoveryFixture({ url, stream, tools, failures: 1 }, ({ response, calls, events }) => {
      expect(response.statusCode).toBe(200);
      expect(calls).toBe(2);
      expect(response.body).not.toContain("automatic_retry_allowed");
      expect(response.body).toContain(tools ? "inspect_chart" : "vision recovered");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: "ok", upstreamAttemptCount: 2, upstreamFailureRetryCount: 1,
        upstreamRecoveryAttemptCount: 0, totalTokens: 12 });
      expect(events[0].upstreamAttempts?.at(-1)).toMatchObject({ purpose: "failure_retry",
        visionRecovery: { imageCount: 4, callsUsed: 2, maximumCalls: 2, contentDelivered: true, stopReason: null } });
      expect(events[0].upstreamAttempts?.map(attempt => attempt.inputImageCount)).toEqual([4, 4]);
    });
  });

  it.each(
    ["/v1/chat/completions", "/v1/responses"].flatMap(url =>
      [false, true].flatMap(stream => [false, true].flatMap(tools =>
        ["tencent", "tiankuan"].map(primary => ({ url, stream, tools, primary: primary as "tencent" | "tiankuan" })))))
  )("switches vision pool providers and preserves high/64000: %j", async options => {
    await runVisionRecoveryFixture({ ...options, visionPool: "both", failures: 1 }, ({ response, calls, events, wire }) => {
      expect(response.statusCode).toBe(200);
      expect(calls).toBe(2);
      expect(events[0]).toMatchObject({ status: "ok", upstreamAttemptCount: 2, totalTokens: 12 });
      expect(events[0].upstreamAttempts?.map(attempt => attempt.upstreamRuntime)).toEqual([
        options.primary, options.primary === "tencent" ? "tiankuan" : "tencent"
      ]);
      for (const body of wire) expect(body).toMatchObject({ max_tokens: 64000, reasoning_effort: "high", stream: true });
      expect(events[0].upstreamAttempts?.map(attempt => attempt.inputImageCount)).toEqual([4, 4]);
    });
  });

  it.each(["tencent", "tiankuan"] as const)("preserves the provider wait when switching a rate-limited vision member: %s", async primary => {
    await runVisionRecoveryFixture({ visionPool: "both", primary, stream: true, tools: true,
      status: 429, retryAfter: "0", failures: 1 }, ({ response, calls, events }) => {
      expect(response.statusCode).toBe(200);
      expect(calls).toBe(2);
      expect(events[0].upstreamAttempts?.map(attempt => attempt.upstreamRuntime))
        .toEqual([primary, primary === "tencent" ? "tiankuan" : "tencent"]);
    });
  });

  it.each(
    ["/v1/chat/completions", "/v1/responses"].flatMap(url =>
      [false, true].flatMap(stream => [false, true].map(tools => ({ url, stream, tools }))))
  )("never returns to disabled TianKuan in a Tencent-only vision pool: %j", async options => {
    await runVisionRecoveryFixture({ ...options, visionPool: "tencent", primary: "tiankuan", failures: 1 }, ({ calls, events }) => {
      expect(calls).toBe(1);
      expect(events[0]).toMatchObject({ status: "error", upstreamAttemptCount: 1 });
      expect(events[0].upstreamAttempts?.map(attempt => attempt.upstreamRuntime)).toEqual(["tencent"]);
      expect(events[0].upstreamAttempts?.at(-1)?.visionRecovery?.stopReason).toBe("no_available_service");
    });
  });

  it.each([false, true])("keeps vision repair on Tencent with a shared two-call budget stream=%s", async stream => {
    await runVisionRecoveryFixture({ stream, tools: true, visionPool: "tencent", firstInvalidTool: true, failures: 0 }, ({ response, calls, events, wire }) => {
      expect(response.statusCode).toBe(200);
      expect(calls).toBe(2);
      expect(events[0]).toMatchObject({ status: "ok", totalTokens: 24 });
      expect(events[0].upstreamAttempts?.map(attempt => attempt.upstreamRuntime)).toEqual(["tencent", "tencent"]);
      for (const body of wire) expect(body).toMatchObject({ max_tokens: 64000, reasoning_effort: "high" });
    });
  });

  it("does not switch vision pool after visible stream output", async () => {
    await runVisionRecoveryFixture({ stream: true, visionPool: "both", partial: true, failures: 1 }, ({ calls, events }) => {
      expect(calls).toBe(1);
      expect(events[0].upstreamAttempts?.at(-1)?.visionRecovery?.stopReason).toBe("content_delivered");
    });
  });

  it.each([
    ["/v1/chat/completions", false], ["/v1/chat/completions", true],
    ["/v1/responses", false], ["/v1/responses", true]
  ] as const)("returns one strict vision terminal through %s stream=%s", async (url, stream) => {
    await runVisionRecoveryFixture({ url, stream, tools: true, failures: 2 }, ({ response, calls, events }) => {
      expect(calls).toBe(2);
      expect(modelResponseErrors(response.body)).toEqual([expect.objectContaining({
        code: "upstream_unavailable", retry_contract_version: 1, automatic_retry_allowed: false,
        request_id: expectRequestIdHeader(response), vision_recovery_contract_version: 1,
        vision_recovery: { image_count: 4, attempts: 2, maximum_attempts: 2, content_delivered: false, stop_reason: "calls_exhausted" }
      })]);
      expect(response.body).not.toContain("response.completed");
      expect(response.body).not.toContain("[DONE]");
      expect(events[0]).toMatchObject({ status: "error", upstreamAttemptCount: 2, upstreamFailureRetryCount: 1 });
      expect(events[0].upstreamAttempts?.at(-1)?.visionRecovery?.stopReason).toBe("calls_exhausted");
    });
  });

  it.each(
    ["/v1/chat/completions", "/v1/responses"].flatMap(url =>
      [false, true].flatMap(stream => [false, true].flatMap(tools =>
        [false, true].flatMap(optIn => [false, true].map(inBandError => ({ url, stream, tools, optIn, inBandError }))))))
  )("returns structured upstream 413 without replay: %j", async options => {
    await runVisionRecoveryFixture({ ...options, status: 413, failures: 1, visionRuntime: "tiankuan" }, ({ response, calls, events }) => {
      expect(calls).toBe(1);
      expect(response.statusCode).toBe(options.stream && options.url === "/v1/responses" ? 200 : 413);
      const errors = modelResponseErrors(response.body);
      expect(errors).toEqual([expect.objectContaining({
        code: "invalid_request", retryable: false,
        message: "发送的内容超过上游请求大小限制，请缩小图片、减少本轮图片或分批处理后重试。",
        request_id: expectRequestIdHeader(response),
        request_limit_contract_version: 1,
        request_limit: { kind: "request_bytes", origin: "upstream", maximum: null, actual: null },
        retry_contract_version: 1, automatic_retry_allowed: false,
        recovery_owner: "client", transformed_retry_allowed: true, recommended_action: "reduce_image_payload"
      })]);
      expect(errors[0]).not.toHaveProperty("image_limit");
      expect(errors[0]).not.toHaveProperty("context_limit");
      if (options.optIn) expect(errors[0]).toMatchObject({ vision_recovery_contract_version: 1,
        vision_recovery: { image_count: 4, attempts: 1, maximum_attempts: 2,
          content_delivered: false, stop_reason: "not_retryable" } });
      else expect(errors[0]).not.toHaveProperty("vision_recovery");
      expect(response.body).not.toContain("synthetic-private-body");
      expect(response.body).not.toContain("response.completed");
      expect(response.body).not.toContain("[DONE]");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: "error", errorCode: "invalid_request", upstreamAttemptCount: 1,
        upstreamFailureRetryCount: 0, upstreamFailureOrigin: "provider", upstreamFailureKind: "http_request",
        upstreamHttpStatus: options.inBandError ? 200 : 413 });
      expect(events[0].upstreamAttempts?.[0].failure?.upstreamStatus).toBe(413);
    });
  });

  it.each([
    ["/v1/chat/completions", false], ["/v1/chat/completions", true],
    ["/v1/responses", false], ["/v1/responses", true]
  ] as const)("keeps text-only upstream 413 distinct from vision and token limits: %s stream=%s", async (url, stream) => {
    await runVisionRecoveryFixture({ url, stream, images: 0, failures: 1, status: 413 }, ({ response, calls }) => {
      expect(calls).toBe(1);
      expect(response.statusCode).toBe(stream && url === "/v1/responses" ? 200 : 413);
      expect(modelResponseErrors(response.body)).toEqual([expect.objectContaining({ code: "invalid_request",
        request_limit_contract_version: 1, request_limit: { origin: "upstream", kind: "request_bytes", maximum: null, actual: null },
        automatic_retry_allowed: false, retryable: false, recommended_action: "reduce_request_payload",
        message: "发送的内容超过上游请求大小限制，请减少本轮内容或分批处理后重试。"
      })]);
      expect(response.body).not.toContain("vision_recovery");
    });
  });

  it.each(["/v1/chat/completions", "/v1/responses"])("keeps upstream 413 metadata after partial upstream output through %s", async url => {
    await runVisionRecoveryFixture({ url, stream: true, partial: true, status: 413, failures: 1 }, ({ response, calls, events }) => {
      expect(calls).toBe(1);
      expect(response.statusCode).toBe(200);
      // Chat forwards text immediately; Responses buffers it until completion.
      const delivered = url === "/v1/chat/completions";
      if (delivered) expect(response.body).toContain("partial");
      else expect(response.body).not.toContain("partial");
      expect(modelResponseErrors(response.body)).toEqual([expect.objectContaining({ code: "invalid_request",
        request_id: expectRequestIdHeader(response), retryable: false,
        request_limit_contract_version: 1,
        request_limit: { kind: "request_bytes", origin: "upstream", maximum: null, actual: null },
        automatic_retry_allowed: false, transformed_retry_allowed: true, recovery_owner: "client",
        vision_recovery: { image_count: 4, maximum_attempts: 2, attempts: 1,
          content_delivered: delivered, stop_reason: delivered ? "content_delivered" : "not_retryable" }
      })]);
      expect(response.body).not.toContain("response.completed");
      expect(response.body).not.toContain("[DONE]");
      expect(events[0]).toMatchObject({ status: "error", upstreamAttemptCount: 1, upstreamHttpStatus: 200 });
      expect(events[0].upstreamAttempts?.[0].failure?.upstreamStatus).toBe(413);
    });
  });

  it.each([
    { optIn: false, reason: undefined },
    { status: 401, reason: "not_retryable" },
    { timeoutMs: 1000, reason: "deadline_insufficient" },
    { partial: true, reason: "content_delivered" },
    { status: 429, reason: "retry_after_missing" },
    { status: 429, retryAfter: "-1", reason: "retry_after_missing" },
    { status: 429, retryAfter: "invalid", reason: "retry_after_missing" },
    { status: 429, retryAfter: "10", timeoutMs: 5000, reason: "deadline_insufficient" }
  ])("keeps vision to one call when recovery is unsafe: %j", async (options) => {
    await runVisionRecoveryFixture({ ...options, stream: true, failures: 1 }, ({ response, calls }) => {
      expect(calls).toBe(1);
      const errors = modelResponseErrors(response.body);
      expect(errors).toHaveLength(1);
      if (options.optIn === false) expect(errors[0]).not.toHaveProperty("automatic_retry_allowed");
      else expect(errors[0]).toMatchObject({ automatic_retry_allowed: false, vision_recovery: { stop_reason: options.reason } });
    });
  });

  it("honors an explicit upstream rate-limit wait before vision recovery", async () => {
    await runVisionRecoveryFixture({ status: 429, retryAfter: "0", failures: 1 }, ({ response, calls }) => {
      expect(calls).toBe(2);
      expect(response.statusCode).toBe(200);
    });
  });

  it.each([false, true])("ends an actual vision deadline without another call, tools=%s", async (tools) => {
    await runVisionRecoveryFixture({ tools, stream: true, failures: 1, hang: true, timeoutMs: 1000 }, ({ response, calls, events }) => {
      expect(calls).toBe(1);
      expect(modelResponseErrors(response.body)).toEqual([expect.objectContaining({ code: "upstream_timeout",
        automatic_retry_allowed: false, vision_recovery: { image_count: 4, attempts: 1, maximum_attempts: 2,
          content_delivered: false, stop_reason: "deadline_exhausted" } })]);
      expect(events[0].upstreamAttemptCount).toBe(1);
      expect(response.body).not.toContain("[DONE]");
    });
  });

  it("shares the two-call vision budget with tool repair", async () => {
    await runVisionRecoveryFixture({ tools: true, failures: 2, firstInvalidTool: true }, ({ response, calls, events }) => {
      expect(calls).toBe(2);
      expect(modelResponseErrors(response.body)[0]).toMatchObject({ automatic_retry_allowed: false,
        vision_recovery: { attempts: 2, stop_reason: "calls_exhausted" } });
      expect(events[0].upstreamAttempts).toHaveLength(2);
      expect(events[0].upstreamRecoveryAttemptCount).toBe(1);
      expect(events[0].upstreamFailureRetryCount).toBe(0);
    });
  });

  it("exposes shared limits and rejects 12 images before any upstream call", async () => {
    await runVisionRecoveryFixture({ images: 12, failures: 0 }, ({ response, calls, capabilities }) => {
      expect(calls).toBe(0);
      expect(response.statusCode).toBe(413);
      expect(response.json().error).toMatchObject({ image_limit_contract_version: 1,
        image_limit: { kind: "image_count", actual: 12, maximum: 8 } });
      expect(capabilities).toMatchObject({ image_limit_contract_version: 1, vision_recovery_contract_version: 1,
        limits: { maximum_images_per_model_request: 8, maximum_bytes: 20971520,
          maximum_inline_bytes_per_model_request: 20971520, maximum_request_body_bytes: 31457280 } });
    });
  });

  it("classifies HTTP body size separately without inventing an image count", async () => {
    await withTemporaryEnv({ MEDCODE_VISION_REQUEST_BODY_LIMIT_BYTES: "100" }, async () => {
      const app = buildGateway({ accessToken: "secret", provider: new FakeProvider(), logger: false });
      try {
        for (const url of ["/v1/chat/completions", "/v1/responses"]) {
          const response = await app.inject({ method: "POST", url, headers: { authorization: "Bearer secret" },
            payload: { model: "goldencode", input: "x".repeat(200) } });
          expect(response.statusCode).toBe(413);
          expect(response.json().error).toMatchObject({ code: "invalid_request", request_id: expectRequestIdHeader(response),
            image_limit_contract_version: 1, image_limit: { kind: "request_bytes", maximum: 100, actual: null } });
        }
      } finally { await app.close(); }
    });
  });

  it.each(["xai", "tiankuan"] as const)("routes GoldenCode images to %s while pure text remains in the GLM-5.2 pool", async (visionRuntime) => {
    const captured: CapturedOpenAICompatibleRequest[] = [];
    const upstream = await startOpenAICompatibleCaptureServer("vision-or-text-ok", captured);
    const tempDir = mkdtempSync(path.join(tmpdir(), "codex-gateway-xai-vision-"));
    const fallbackKeysFile = path.join(tempDir, "image-fallback.keys");
    writeFileSync(
      fallbackKeysFile,
      "openai:openai-test-key\nxai:xai-test-key\ngemini:gemini-test-key\n",
      "utf8"
    );
    const productionPool = goldencodePoolConfig();
    productionPool.pool.requireAllMembers = false;
    productionPool.pool.members = productionPool.pool.members.filter(
      (member) => member.runtime === "tencent" || member.runtime === "tokenswitch"
    );
    const registry = {
      goldencode: {
        ...productionPool,
        vision: {
          runtime: visionRuntime,
          upstreamModel: visionRuntime === "xai" ? "grok-4.5" : "deepseek-v4.1-flash",
          contextWindow: 200000,
          maxOutputTokens: 128000,
          reasoning: { effort: "medium" },
          enabled: true
        }
      }
    };

    try {
      await withTemporaryEnv(
        {
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry),
          MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
          MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl,
          MEDCODE_TOKENSWITCH_API_KEY: undefined,
          MEDCODE_TOKENSWITCH_BASE_URL: undefined,
          MEDCODE_VISION_XAI_API_KEY: undefined,
          MEDCODE_VISION_XAI_API_KEY_FILE: undefined,
          MEDCODE_VISION_XAI_BASE_URL: upstream.baseUrl,
          MEDCODE_TIANKUAN_API_KEY: "tiankuan-test-key",
          MEDCODE_TIANKUAN_BASE_URL: upstream.baseUrl,
          MEDCODE_IMAGE_BILLING_FALLBACK_KEYS_FILE: fallbackKeysFile
        },
        async () => {
          const app = buildGateway({
            accessToken: "secret",
            provider: new FakeProvider(),
            logger: false
          });
          try {
            const vision = await app.inject({
              method: "POST",
              url: "/v1/responses",
              headers: { authorization: "Bearer secret" },
              payload: {
                model: "goldencode",
                input: [
                  {
                    type: "message",
                    role: "user",
                    content: [
                      { type: "input_text", text: "Describe this chart." },
                      {
                        type: "input_image",
                        image_url: "data:image/png;base64,aGVsbG8=",
                        detail: "high"
                      }
                    ]
                  }
                ]
              }
            });
            const text = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: { authorization: "Bearer secret" },
              payload: {
                model: "goldencode",
                messages: [{ role: "user", content: "Text control." }]
              }
            });

            expect(vision.statusCode).toBe(200);
            expect(text.statusCode).toBe(200);
            expect(captured).toHaveLength(2);
            expect(captured[0].body).toMatchObject({
              model: visionRuntime === "xai" ? "grok-4.5" : "deepseek-v4.1-flash",
              ...(visionRuntime === "xai" ? { store: false } : { thinking: { type: "enabled" }, reasoning_effort: "medium" })
            });
            const visionMessages = captured[0].body.messages as Array<{
              role: string;
              content: unknown;
            }>;
            expect(visionMessages[1].content).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: "image_url",
                  image_url: expect.objectContaining({
                    url: "data:image/png;base64,aGVsbG8=",
                    detail: "high"
                  })
                })
              ])
            );
            expect(captured[1].body).toMatchObject({ model: "glm-5.2" });
            const textMessages = captured[1].body.messages as Array<{
              role: string;
              content: unknown;
            }>;
            expect(typeof textMessages[1].content).toBe("string");
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      await upstream.close();
    }
  });

  it.each(["xai", "tiankuan", "tencent", "pool"] as const)("registers the authenticated vision asset broker for %s vision users", async (visionRuntime) => {
    const longAssetId = `va1.${"a".repeat(300)}.signature`;
    const productionPool = goldencodePoolConfig();
    productionPool.pool.requireAllMembers = false;
    const registry = {
      goldencode: {
        ...productionPool,
        vision: {
          runtime: visionRuntime,
          ...(visionRuntime === "pool" ? { pool: { members: [{ id: "vision-tencent", runtime: "tencent", upstreamModel: "deepseek-v4.1-flash-1017" }] } } : {}),
          upstreamModel: visionRuntime === "xai" ? "grok-4.5" : "deepseek-v4.1-flash",
          contextWindow: 200000,
          maxOutputTokens: 128000,
          enabled: true
        }
      }
    };
    let createdOwnerId: string | null = null;
    let completedAssetId: string | null = null;
    let deletedAssetId: string | null = null;
    const service: VisionAssetService = {
      createAsset: (ownerId, input) => {
        createdOwnerId = ownerId;
        return {
          assetId: "va1.test.signature",
          contentType: input.contentType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          uploadUrl: "https://account.example.com/upload-signed",
          uploadHeaders: {
            "Content-Type": input.contentType,
            "If-None-Match": "*"
          },
          uploadExpiresAt: new Date("2026-08-08T12:10:00.000Z"),
          assetExpiresAt: new Date("2026-08-09T12:00:00.000Z")
        };
      },
      completeAsset: async (_ownerId, assetId) => {
        completedAssetId = assetId;
        return {
          assetId,
          contentType: "image/png",
          sizeBytes: 68,
          sha256: "a".repeat(64),
          imageUrl: "https://account.example.com/read-signed",
          readUrlExpiresAt: new Date("2026-08-08T12:30:00.000Z"),
          assetExpiresAt: new Date("2026-08-09T12:00:00.000Z")
        };
      },
      createReadUrl: async () => {
        throw new Error("not used");
      },
      deleteAsset: async (_ownerId, assetId) => {
        deletedAssetId = assetId;
      }
    };

    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry),
        MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
        MEDCODE_TOKENSWITCH_API_KEY: undefined,
        MEDCODE_VISION_XAI_API_KEY: "xai-test-key",
        MEDCODE_TIANKUAN_API_KEY: "tiankuan-test-key"
      },
      async () => {
        const app = buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(),
          visionAssetService: service,
          logger: false
        });
        try {
          const response = await app.inject({
            method: "POST",
            url: "/gateway/vision/assets",
            headers: { authorization: "Bearer secret" },
            payload: {
              content_type: "image/png",
              size_bytes: 68,
              sha256: "a".repeat(64)
            }
          });
          expect(response.statusCode).toBe(201);
          expect(response.json()).toMatchObject({
            asset_id: "va1.test.signature",
            state: "pending_upload"
          });
          expect(createdOwnerId).toBeTruthy();

          const completed = await app.inject({
            method: "POST",
            url: `/gateway/vision/assets/${longAssetId}/complete`,
            headers: { authorization: "Bearer secret" }
          });
          expect(completed.statusCode).toBe(200);
          expect(completed.json()).toMatchObject({
            asset_id: longAssetId,
            state: "ready"
          });
          expect(completedAssetId).toBe(longAssetId);

          const deleted = await app.inject({
            method: "DELETE",
            url: `/gateway/vision/assets/${longAssetId}`,
            headers: { authorization: "Bearer secret" }
          });
          expect(deleted.statusCode).toBe(204);
          expect(deletedAssetId).toBe(longAssetId);
        } finally {
          await app.close();
        }
      }
    );
  });

  it("does not expose GoldenCode when a required pool member adapter is missing", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
        MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
        MEDCODE_ALIYUN_DASHSCOPE_API_KEY: "provider-test-key",
        MEDCODE_OPENROUTER_API_KEY: undefined,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryWithGoldenCodeFixture())
      },
      async () => {
        const app = buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(),
          logger: false
        });

        try {
          const listed = await app.inject({
            method: "GET",
            url: "/v1/models",
            headers: { authorization: "Bearer secret" }
          });
          const goldencode = await app.inject({
            method: "GET",
            url: "/v1/models/goldencode",
            headers: { authorization: "Bearer secret" }
          });

          expect(listed.statusCode).toBe(200);
          expect(listed.json().data.map((model: { id: string }) => model.id)).not.toContain(
            "goldencode"
          );
          expect(goldencode.statusCode).toBe(404);
        } finally {
          await app.close();
        }
      }
    );
  });

  it("uses pool member reasoning as the GoldenCode default unless the request overrides it", async () => {
    const goldencode = await startGoldencodeRuntimeServers();
    const registry = publicModelRegistryWithGoldenCodeFixture();
    const qianfan = registry.goldencode.pool.members.find(
      (member) => member.id === "goldencode-qianfan"
    );
    if (!qianfan) {
      throw new Error("expected qianfan pool member");
    }
    qianfan.reasoning = { effort: "high" };

    try {
      await withTemporaryEnv(
        {
          ...goldencode.env,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry)
        },
        async () => {
          const { store, headers } = createModelEntitledStore(null);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });
          const sessionId = sessionIdForGoldencodeMember("goldencode-qianfan");

          try {
            const defaulted = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: {
                ...headers,
                "x-medcode-client-session-id": sessionId
              },
              payload: {
                model: "goldencode",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });
            const explicit = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: {
                ...headers,
                "x-medcode-client-session-id": sessionId
              },
              payload: {
                model: "goldencode",
                reasoning_effort: "low",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(defaulted.statusCode).toBe(200);
            expect(explicit.statusCode).toBe(200);
            expect(goldencode.captured.qianfan).toHaveLength(2);
            expect(goldencode.captured.qianfan[0].body.reasoning).toEqual({
              effort: "high"
            });
            expect(goldencode.captured.qianfan[1].body.reasoning).toEqual({
              effort: "low"
            });
            expect(store.listRequestEvents({ limit: 5 })).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  publicModelId: "goldencode",
                  upstreamRuntime: "qianfan",
                  upstreamAccountId: "goldencode-qianfan",
                  reasoningEffort: "high",
                  status: "ok"
                }),
                expect.objectContaining({
                  publicModelId: "goldencode",
                  upstreamRuntime: "qianfan",
                  upstreamAccountId: "goldencode-qianfan",
                  reasoningEffort: "low",
                  status: "ok"
                })
              ])
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await goldencode.close();
    }
  });

  it("rejects duplicate OpenAI-compatible pool adapter ids before checking API keys", async () => {
    const duplicatePoolMember = {
      id: "shared-openrouter",
      runtime: "openrouter",
      upstreamModel: "z-ai/glm-5.2"
    };
    const poolModel = (displayName: string) => ({
      displayName,
      runtime: "pool",
      contextWindow: 200000,
      maxContextWindow: 200000,
      upstreamContextWindow: 1048576,
      maxOutputTokens: 128000,
      reasoning: { effort: "medium" },
      enabled: true,
      pool: {
        selection: {
          strategy: "hrw_sticky",
          stickyKeyOrder: ["client_session", "credential", "subject"]
        },
        requireAllMembers: true,
        members: [duplicatePoolMember]
      }
    });

    await withTemporaryEnv(
      {
        MEDCODE_OPENROUTER_API_KEY: undefined,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          ...publicModelRegistryFixture(),
          duplicatepoola: poolModel("Duplicate Pool A"),
          duplicatepoolb: poolModel("Duplicate Pool B")
        })
      },
      async () => {
        expect(() =>
          buildGateway({
            accessToken: "secret",
            provider: new FakeProvider(),
            logger: false
          })
        ).toThrow("Duplicate OpenAI-compatible adapter id 'shared-openrouter'.");
      }
    );
  });

  it("includes the OpenRouter identity guard in GoldenCode token estimates", async () => {
    const goldencode = await startGoldencodeRuntimeServers();

    try {
      await withTemporaryEnv(
        {
          ...goldencode.env,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryWithGoldenCodeFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(null);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });
          const sessionId = sessionIdForGoldencodeMember("goldencode-openrouter");
          const chatRequest: ChatCompletionRequest = {
            model: "goldencode",
            messages: [{ role: "user", content: "Say ok." }],
            stream: false,
            toolChoice: "auto"
          };

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: {
                ...headers,
                "x-medcode-client-session-id": sessionId
              },
              payload: {
                model: chatRequest.model,
                messages: chatRequest.messages
              }
            });

            expect(response.statusCode).toBe(200);
            expect(goldencode.captured.openrouter).toHaveLength(1);

            const prompt = chatMessagesToPrompt(chatRequest);
            const estimateWithoutRuntimeExtra = estimatePromptTokens(
              prompt,
              JSON.stringify({ tools: null, tool_choice: "auto" })
            );
            const estimateWithRuntimeExtra = estimatePromptTokens(
              prompt,
              JSON.stringify({
                tools: null,
                tool_choice: "auto",
                runtime_extra: "OpenRouter identity guard is added as an internal system message."
              })
            );
            const reservations = createSqliteTokenBudgetLimiter({
              db: store.database
            }).listReservations({
              subjectId: "subj_dev",
              includeFinalized: true
            });

            expect(reservations).toHaveLength(1);
            expect(reservations[0]).toMatchObject({
              publicModelId: "goldencode",
              upstreamAccountId: "goldencode-openrouter",
              upstreamRuntime: "openrouter",
              upstreamModel: "z-ai/glm-5.2",
              reasoningEffort: "medium",
              estimatedPromptTokens: estimateWithRuntimeExtra
            });
            expect(reservations[0].estimatedPromptTokens).toBeGreaterThan(
              estimateWithoutRuntimeExtra
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await goldencode.close();
    }
  });

  it("records client turn headers for model requests without forwarding them upstream", async () => {
    const capturedHeaders: http.IncomingHttpHeaders[] = [];
    const server = await startOpenAICompatibleSseServer(async (request, _body, response) => {
      capturedHeaders.push(request.headers);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-request-id": "up_req_turn_1"
      });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "turn-ok" }, finish_reason: null }]
        })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
            completion_tokens_details: { reasoning_tokens: 0 }
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers: {
                ...headers,
                "x-medcode-client-turn-id": "msg_turn_123",
                "x-medcode-client-turn-code": "T:7K3P2",
                "x-medcode-client-session-id": "ses_turn_123",
                "x-medcode-client-message-id": "msg_turn_123",
                "x-medcode-client-app-version": "1.9.0"
              },
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(capturedHeaders).toHaveLength(1);
            expect(capturedHeaders[0]["x-medcode-client-turn-id"]).toBeUndefined();
            expect(capturedHeaders[0]["x-medcode-client-turn-code"]).toBeUndefined();

            expect(store.listRequestEvents({ turnCode: "T:7K3P2" })).toEqual([
              expect.objectContaining({
                clientTurnId: "msg_turn_123",
                turnCode: "T:7K3P2",
                clientSessionId: "ses_turn_123",
                clientMessageId: "msg_turn_123",
                clientAppVersion: "1.9.0",
                publicModelId: "pro",
                upstreamRuntime: "openrouter",
                upstreamModel: "z-ai/glm-5-turbo",
                reasoningEffort: "none",
                toolChoice: "auto",
                upstreamFinishReason: "stop",
                upstreamRequestId: "up_req_turn_1",
                upstreamHttpStatus: 200,
                upstreamContentChars: "turn-ok".length,
                upstreamToolCallCount: 0,
                upstreamToolNames: [],
                upstreamRawResponseChars: expect.any(Number),
                upstreamEmptyStop: false,
                upstreamAttemptCount: 1,
                upstreamAttempts: [
                  expect.objectContaining({
                    index: 1,
                    kind: "primary",
                    toolChoice: "auto",
                    provider: "openrouter",
                    upstreamRuntime: "openrouter",
                    upstreamModel: "z-ai/glm-5-turbo",
                    upstreamAccountId: "openrouter-main",
                    finishReason: "stop",
                    upstreamRequestId: "up_req_turn_1",
                    upstreamHttpStatus: 200,
                    errorCode: null,
                    contentChars: "turn-ok".length,
                    toolCallCount: 0,
                    toolNames: [],
                    emptyStop: false
                  })
                ],
                status: "ok",
                estimatedTokens: null,
                gatewayEstimatedPromptTokens: expect.any(Number),
                gatewayPromptEstimateMethod: "utf16_chars_div_3_v1",
                modelContextTokens: 200_000,
                modelMaxOutputTokens: 128_000,
                activeToolCount: 0,
                clientToolMode: "none",
                toolLoopGuard: expect.objectContaining({
                  policyVersion: "tool_loop_shadow_v1",
                  assessmentStatus: "assessed",
                  decision: "allow",
                  candidateCallCount: 1,
                  wouldWarn: false,
                  wouldFinalize: false
                }),
                totalTokens: 9,
                reasoningTokens: 0
              })
            ]);
            const event = store.listRequestEvents({ turnCode: "T:7K3P2" })[0];
            expect(event?.upstreamRawResponseHash).toMatch(/^[a-f0-9]{64}$/);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("records an unterminated OpenRouter EOF as an upstream error", async () => {
    const server = await startOpenAICompatibleSseServer(
      async (_request, _body, response) => {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-openrouter-request-id": "up_req_unterminated_1"
        });
        response.end(
          `data: ${JSON.stringify({
            choices: [],
            diagnostic: { state: "started" }
          })}\n\n`
        );
      }
    );

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Produce a complete response." }]
              }
            });
            const requestId = expectRequestIdHeader(response);

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "upstream_incomplete_stream",
              retryable: true,
              request_id: requestId
            });
            expect(store.listRequestEvents({ limit: 1 })).toEqual([
              expect.objectContaining({
                publicModelId: "pro",
                upstreamRuntime: "openrouter",
                upstreamHttpStatus: 200,
                upstreamFinishReason: null,
                upstreamContentChars: 0,
                upstreamToolCallCount: 0,
                upstreamRawResponseChars: expect.any(Number),
                status: "error",
                errorCode: "upstream_incomplete_stream",
                upstreamAttempts: [
                  expect.objectContaining({
                    errorCode: "upstream_incomplete_stream",
                    upstreamHttpStatus: 200,
                    terminationKind: "eof_before_terminal"
                  })
                ]
              })
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("uses native OpenRouter tools for Pro without strict JSON prompts", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_native_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"t-test.html","content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 8,
            total_tokens: 58
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [
                  {
                    role: "user",
                    content:
                      "Create an interactive statistics t-test HTML file with animation, links, and navigation."
                  }
                ],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_native_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"t-test.html","content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            });
            expect(response.json().usage).toMatchObject({
              prompt_tokens: 50,
              completion_tokens: 8,
              total_tokens: 58
            });
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "z-ai/glm-5-turbo",
              tools: [
                {
                  type: "function",
                  function: { name: "write_file" }
                }
              ],
              tool_choice: "auto"
            });
            const messages = captured[0].messages as Array<{ role: string; content: string }>;
            expect(messages[1].content).toContain("callable tools through the API");
            expect(messages[1].content).not.toContain("strict client-defined tools mode");
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              publicModelId: "pro",
              upstreamRuntime: "openrouter",
              status: "ok"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("forces native OpenRouter file tools to required for Standard", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_standard_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"t-test.html","content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["standard"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                messages: [
                  {
                    role: "user",
                    content:
                      "Create an interactive statistics t-test HTML file with animation, links, and navigation."
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls"
            });
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "deepseek/deepseek-v4-pro",
              tool_choice: "required"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("forces native OpenRouter file tools to required for Expert with medium reasoning", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_expert_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"t-test.html","content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  {
                    role: "user",
                    content:
                      "Create an interactive statistics t-test HTML file with animation, links, and navigation."
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls"
            });
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "z-ai/glm-5.2",
              reasoning: { effort: "medium" },
              tool_choice: "required"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("ignores file keywords in a Research system prompt when the latest user request is not a file task", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: { content: "The available evidence is mixed." },
              finish_reason: "stop"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  {
                    role: "system",
                    content:
                      "Research agent: create and write files or code when a file-generation task requires it."
                  },
                  {
                    role: "user",
                    content: "What does the recent literature say about this treatment?"
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: { path: { type: "string" }, content: { type: "string" } },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "stop",
              message: { content: "The available evidence is mixed." }
            });
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "z-ai/glm-5.2",
              tool_choice: "auto"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("restores only the legacy initial file classifier when diagnostic mode is enabled", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_legacy_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"legacy.html","content":"legacy"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_NATIVE_TOOL_FORCE_REQUIRED_MODE: "legacy",
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  {
                    role: "system",
                    content: "Research agent may create and write code files when requested."
                  },
                  { role: "user", content: "Summarize the evidence in plain text." }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: { path: { type: "string" }, content: { type: "string" } },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "z-ai/glm-5.2",
              tool_choice: "required"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("keeps acknowledgement retry on auto after a completed client tool round", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const content = captured.length === 1
        ? "I will create the final HTML file."
        : "The research results support a cautious conclusion.";
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content }, finish_reason: "stop" }]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  { role: "user", content: "Create an HTML file summarizing the research." },
                  {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_pubmed",
                        type: "function",
                        function: { name: "pubmed_search", arguments: '{"query":"evidence"}' }
                      }
                    ]
                  },
                  {
                    role: "tool",
                    tool_call_id: "call_pubmed",
                    content: '{"articles":["result"]}'
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: { path: { type: "string" }, content: { type: "string" } },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(captured.map((body) => body.tool_choice)).toEqual(["auto", "auto"]);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "stop",
              message: { content: "The research results support a cautious conclusion." }
            });
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain(
              "after client tools had already run"
            );
            expect(retryMessages[1].content).not.toContain(
              "Complete the user's requested task now by calling"
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("keeps the initial choice on auto when a real file task already has tool history", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: { content: "The existing tool result is sufficient for the final answer." },
              finish_reason: "stop"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  { role: "user", content: "Create an HTML file summarizing this evidence." },
                  {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_write_history",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: '{"path":"summary.html","content":"draft"}'
                        }
                      }
                    ]
                  },
                  {
                    role: "tool",
                    tool_call_id: "call_write_history",
                    content: '{"ok":true}'
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: { path: { type: "string" }, content: { type: "string" } },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "z-ai/glm-5.2",
              tool_choice: "auto"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("disables both native auto-to-required upgrades with the emergency mode", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const content = captured.length === 1
        ? "I will create the requested HTML file."
        : "I cannot create the file without more details.";
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content }, finish_reason: "stop" }]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_NATIVE_TOOL_FORCE_REQUIRED_MODE: "disabled",
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [
                  { role: "user", content: "Create an interactive HTML file for this result." }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: { path: { type: "string" }, content: { type: "string" } },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(captured.map((body) => body.tool_choice)).toEqual(["auto", "auto"]);
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain(
              "If a client-declared tool is genuinely needed"
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("retries Expert native tool validation failures with auto while enforcing required", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (captured.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_bad_question",
                      type: "function",
                      function: {
                        name: "question",
                        arguments: "{}"
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 6,
              total_tokens: 46
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_good_question",
                    type: "function",
                    function: {
                      name: "question",
                      arguments: '{"questions":["confirm the export format"]}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 45,
            completion_tokens: 8,
            total_tokens: 53
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["expert"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "expert",
                messages: [{ role: "user", content: "Ask a clarification before exporting." }],
                tool_choice: "required",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "question",
                      parameters: {
                        type: "object",
                        properties: {
                          questions: {
                            type: "array",
                            items: { type: "string" }
                          }
                        },
                        required: ["questions"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "call_good_question",
                    function: { name: "question" }
                  }
                ]
              }
            });
            expect(response.json().usage).toMatchObject({
              prompt_tokens: 85,
              completion_tokens: 14,
              total_tokens: 99
            });
            expect(captured.map((body) => body.tool_choice)).toEqual(["required", "auto"]);
            expect(captured[1].model).toBe("z-ai/glm-5.2");
            expect(captured[1].reasoning).toEqual({ effort: "medium" });
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain("The previous assistant tool response was rejected");
            expect(retryMessages[1].content).toContain("questions");
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              publicModelId: "expert",
              status: "ok",
              promptTokens: 85,
              completionTokens: 14,
              totalTokens: 99,
              upstreamAttemptCount: 2,
              upstreamFailureRetryCount: 0,
              upstreamRecoveryAttemptCount: 1,
              upstreamUnclassifiedAdditionalAttemptCount: 0,
              upstreamAttempts: [
                expect.objectContaining({
                  index: 1,
                  kind: "native_initial",
                  purpose: "primary",
                  errorCode: "tool_call_validation_failed",
                  toolValidationFailureKind: "schema_mismatch",
                  promptTokens: 40,
                  completionTokens: 6,
                  totalTokens: 46,
                  durationMs: expect.any(Number)
                }),
                expect.objectContaining({
                  index: 2,
                  kind: "validation_failed_to_auto",
                  purpose: "contract_recovery",
                  errorCode: null,
                  toolValidationFailureKind: null,
                  promptTokens: 45,
                  completionTokens: 8,
                  totalTokens: 53,
                  durationMs: expect.any(Number)
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("retries Specialist Qianfan native tool validation failures with auto while enforcing required", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-bce-request-id": `qianfan_req_${captured.length}`
      });
      if (captured.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_bad_question",
                      type: "function",
                      function: {
                        name: "question",
                        arguments: "{}"
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 6,
              total_tokens: 46
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_good_question",
                    type: "function",
                    function: {
                      name: "question",
                      arguments: '{"questions":["confirm the export format"]}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 45,
            completion_tokens: 8,
            total_tokens: 53
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
          MEDCODE_QIANFAN_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["specialist"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "specialist",
                messages: [{ role: "user", content: "Ask a clarification before exporting." }],
                tool_choice: "required",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "question",
                      parameters: {
                        type: "object",
                        properties: {
                          questions: {
                            type: "array",
                            items: { type: "string" }
                          }
                        },
                        required: ["questions"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "call_good_question",
                    function: { name: "question" }
                  }
                ]
              }
            });
            expect(response.json().usage).toMatchObject({
              prompt_tokens: 85,
              completion_tokens: 14,
              total_tokens: 99
            });
            expect(captured.map((body) => body.tool_choice)).toEqual(["required", "auto"]);
            expect(captured[0]).toMatchObject({
              model: "glm-5.2",
              reasoning: { effort: "medium" }
            });
            expect(captured[1]).toMatchObject({
              model: "glm-5.2",
              reasoning: { effort: "medium" }
            });
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain("The previous assistant tool response was rejected");
            expect(retryMessages[1].content).toContain("questions");
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              publicModelId: "specialist",
              upstreamRuntime: "qianfan",
              upstreamModel: "glm-5.2",
              status: "ok"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it.each([false, true])("returns a terminal error for a mixed native tool transcript; stream=%s", async stream => {
    let attempts = 0;
    const server = await startOpenAICompatibleSseServer(async (_request, _body, response) => {
      attempts++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {
        content: 'Continuing.\n[assistant tool_calls]\n[{"name":"inspect_file","arguments":{"path":"example.py"}}]\n[tool tool_call_id=fake]\nPRIVATE_FAKE_SUCCESS'
      }, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
    try {
      await withTemporaryEnv({
        MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted", MEDCODE_QIANFAN_BASE_URL: server.baseUrl,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
      }, async () => {
        const { store, headers } = createModelEntitledStore(["specialist"]);
        const app = buildGateway({ authMode: "credential", provider: new FakeProvider(),
          sessionStore: store, observationStore: store, logger: false });
        try {
          const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
            payload: { model: "specialist", stream, messages: [{ role: "user", content: "Inspect example.py" }],
              tools: [{ type: "function", function: { name: "inspect_file", parameters: {
                type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false
              } } }], tool_choice: "auto" } });
          expect(response.statusCode).toBe(502);
          const event = store.listRequestEvents({ limit: 1 })[0]!;
          const errorFrame = response.json();
          expect(errorFrame).toMatchObject({ error: { code: "tool_call_validation_failed", failure_kind: "text_tool_protocol",
            request_id: event.requestId, automatic_retry_allowed: false, transformed_retry_allowed: false, recovery_owner: "gateway" } });
          expect(response.payload).not.toContain("PRIVATE_FAKE_SUCCESS");
          expect(response.payload).not.toContain('"finish_reason":"stop"');
          expect(attempts).toBe(2);
          expect(event).toMatchObject({ status: "error", errorCode: "tool_call_validation_failed", upstreamAttemptCount: 2,
            upstreamAttempts: [expect.objectContaining({ toolValidationFailureKind: "text_tool_protocol" }),
              expect.objectContaining({ toolValidationFailureKind: "text_tool_protocol" })] });
        } finally { await app.close(); }
      });
    } finally { await server.close(); }
  });

  it("recovers a Qianfan native tool call serialized as an assistant transcript without another attempt", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-bce-request-id": "qianfan_serialized_tool_call"
      });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  '[assistant tool_calls]\n[{"id":"call_analyze_step","type":"function","function":{"name":"abs_report_analyze","arguments":"{\\"revision\\":5,\\"runID\\":\\"abs_run_1\\"}"}}]'
              },
              finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 24,
            total_tokens: 144
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
          MEDCODE_QIANFAN_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["specialist"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "specialist",
                stream: true,
                messages: [
                  { role: "user", content: "Generate the ABS report." },
                  {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_create_step",
                        type: "function",
                        function: {
                          name: "abs_report_create",
                          arguments: '{"inputs":[]}'
                        }
                      }
                    ]
                  },
                  {
                    role: "tool",
                    tool_call_id: "call_create_step",
                    content: '{"id":"abs_run_1","revision":5}'
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "abs_report_analyze",
                      parameters: {
                        type: "object",
                        properties: {
                          revision: { type: "number" },
                          runID: { type: "string" }
                        },
                        required: ["revision", "runID"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(captured).toHaveLength(1);
            expect(captured[0]).toMatchObject({
              model: "glm-5.2",
              tool_choice: "auto"
            });
            const frames = parseOpenAISseData(response.payload);
            expect(frames).toContainEqual(
              expect.objectContaining({
                choices: [
                  expect.objectContaining({
                    delta: {
                      tool_calls: [
                        expect.objectContaining({
                          id: "call_analyze_step",
                          function: {
                            name: "abs_report_analyze",
                            arguments: '{"revision":5,"runID":"abs_run_1"}'
                          }
                        })
                      ]
                    }
                  })
                ]
              })
            );
            expect(frames).toContainEqual(
              expect.objectContaining({
                choices: [expect.objectContaining({ finish_reason: "tool_calls" })]
              })
            );
            expect(response.payload).not.toContain("[assistant tool_calls]");
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              publicModelId: "specialist",
              upstreamRuntime: "qianfan",
              upstreamFinishReason: "stop",
              upstreamToolCallCount: 0,
              upstreamAttemptCount: 1,
              status: "ok"
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("retries Pro native tool acknowledgements with auto because GLM turbo rejects required", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (captured.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "I will create the HTML file." } }],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 7,
              total_tokens: 47
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_pro_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"t-test.html","content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 45,
            completion_tokens: 8,
            total_tokens: 53
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [
                  {
                    role: "user",
                    content:
                      "Create an interactive statistics t-test HTML file with animation, links, and navigation."
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "call_pro_file",
                    function: { name: "write_file" }
                  }
                ]
              }
            });
            expect(captured.map((body) => body.model)).toEqual([
              "z-ai/glm-5-turbo",
              "z-ai/glm-5-turbo"
            ]);
            expect(captured.map((body) => body.tool_choice)).toEqual(["auto", "auto"]);
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain(
              "The previous assistant output only acknowledged the task."
            );
            expect(retryMessages[1].content).toContain(
              "Complete the user's requested task now by calling one of the client-declared tools."
            );
            expect(retryMessages[1].content).not.toContain(
              "If a client-declared tool is genuinely needed"
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("retries Pro native file tasks when the model returns an empty stop", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (captured.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {},
                finish_reason: "stop"
              }
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 0,
              total_tokens: 40
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_pro_patch",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":"web.html","content":"<html class=\\"fixed-layout\\"></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 44,
            completion_tokens: 9,
            total_tokens: 53
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [
                  {
                    role: "user",
                    content:
                      "更改web.html的布局，现在左侧导航栏会遮蔽页面的内容，导致导航栏遮盖部分无法看到"
                  }
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.json().choices[0]).toMatchObject({
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "call_pro_patch",
                    function: { name: "write_file" }
                  }
                ]
              }
            });
            expect(captured.map((body) => body.tool_choice)).toEqual(["auto", "auto"]);
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain("The previous assistant output was empty");
            expect(response.json().usage).toMatchObject({
              prompt_tokens: 84,
              completion_tokens: 9,
              total_tokens: 93
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("keeps native OpenRouter acknowledgement retries on auto for non-file tools", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (captured.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "I will create the HTML file." } }],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 7,
              total_tokens: 47
            }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_required_file",
                    type: "function",
                    function: {
                      name: "record_action",
                      arguments: '{"action":"create_html"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 41,
            completion_tokens: 8,
            total_tokens: 49
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["standard"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                stream: true,
                messages: [
                  {
                    role: "user",
                    content:
                      "Create an interactive statistics t-test HTML file with animation, links, and navigation."
                  }
                ],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "record_action",
                      parameters: {
                        type: "object",
                        properties: {
                          action: { type: "string" }
                        },
                        required: ["action"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(200);
            expect(response.payload).not.toContain("I will create the HTML file.");
            const frames = parseOpenAISseData(response.payload);
            expect(frames[1]).toMatchObject({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_required_file",
                        type: "function",
                        function: {
                          name: "record_action",
                          arguments: '{"action":"create_html"}'
                        }
                      }
                    ]
                  }
                }
              ]
            });
            expect(frames[2]).toMatchObject({
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              usage: {
                prompt_tokens: 81,
                completion_tokens: 15,
                total_tokens: 96
              }
            });
            expect(captured.map((body) => body.tool_choice)).toEqual(["auto", "auto"]);
            const retryMessages = captured[1].messages as Array<{ role: string; content: string }>;
            expect(retryMessages[1].content).toContain(
              "If a client-declared tool is genuinely needed"
            );
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("rejects a schema-valid length-truncated native tool call without generic repair", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const argumentsJson = '{"path":"summary.html","content":"<html></html>"}';
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_length_file",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: argumentsJson
                    }
                  }
                ]
              },
              finish_reason: "length"
            }
          ],
          usage: {
            prompt_tokens: 101,
            completion_tokens: 32,
            total_tokens: 133
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: "error",
          MEDCODE_NATIVE_FILE_TOOL_RECOVERY_CANARY_PERCENT: "0",
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Create a complete HTML file." }],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });
            const requestId = expectRequestIdHeader(response);

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "tool_call_output_truncated",
              type: "server_error",
              request_id: requestId,
              contract_version: 1,
              failure_kind: "confirmed_output_limit",
              retryable: false,
              transformed_retry_allowed: true,
              recommended_action: "compact_and_generate_in_chunks",
              recovery_owner: "client"
            });
            expect(captured).toHaveLength(1);
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              status: "error",
              errorCode: "tool_call_output_truncated",
              promptTokens: 101,
              completionTokens: 32,
              totalTokens: 133,
              upstreamAttemptCount: 1,
              upstreamAttempts: [
                expect.objectContaining({
                  index: 1,
                  finishReason: "length",
                  errorCode: "tool_call_output_truncated",
                  outputLimitHit: true,
                  truncationConfidence: "confirmed",
                  maxToolArgumentBytes: Buffer.byteLength(argumentsJson, "utf8"),
                  totalToolArgumentBytes: Buffer.byteLength(argumentsJson, "utf8"),
                  maxToolArgumentCodeUnits: argumentsJson.length,
                  promptTokens: 101,
                  completionTokens: 32,
                  totalTokens: 133,
                  gatewayRecoveryAction: "error",
                  gatewayRecoveryOwner: "client"
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("stops same-shape repair for oversized invalid native arguments without claiming truncation", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const argumentsJson = '{"path":"summary.html","content":"unfinished';
    const argumentBytes = Buffer.byteLength(argumentsJson, "utf8");
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      captured.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_budget_invalid",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: argumentsJson
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: "error",
          MEDCODE_NATIVE_FILE_TOOL_SOFT_ARGUMENT_BYTES: "1",
          MEDCODE_NATIVE_FILE_TOOL_HARD_ARGUMENT_BYTES: String(argumentBytes),
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Create a file." }],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "tool_call_validation_failed",
              failure_kind: "argument_budget_exceeded",
              retryable: false,
              transformed_retry_allowed: true
            });
            expect(captured).toHaveLength(1);
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              status: "error",
              errorCode: "tool_call_validation_failed",
              upstreamAttemptCount: 1,
              upstreamAttempts: [
                expect.objectContaining({
                  errorCode: "tool_call_validation_failed",
                  toolValidationFailureKind: "invalid_json",
                  maxToolArgumentBytes: argumentBytes,
                  argumentBudgetExceeded: true,
                  outputLimitHit: false,
                  truncationConfidence: "suspected"
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  // Regression fixtures for GoldenCode turn T:3XAWRBRS (2026-08-18 03:19:07Z,
  // gateway request req-d03908c5, 680,756 ms, first byte at 680,755 ms).
  //
  // The Desktop client declares `write` with `maxLength: 12000` on `content`.
  // The model produced a larger write, the gateway rejected it as
  // `schema_mismatch` and retried the whole turn. The retry spent its entire
  // output budget on reasoning and stopped at `finish_reason=length` with zero
  // content and zero tool calls. `reasoning_content` reaches no client event
  // but still increments `semanticOutputChars`
  // (`openai-compatible-provider.ts:473-481`), so the
  // `providerTruncatedWithoutOutputError` guard is skipped and the turn is
  // reported as a successful empty completion.
  const t3xawrbrsTools = [
    {
      type: "function" as const,
      function: {
        name: "write",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string", maxLength: 12000 }
          },
          required: ["path", "content"],
          additionalProperties: false
        }
      }
    }
  ];

  async function startT3xawrbrsProvider(
    attempts: Array<Record<string, unknown>>,
    options: { retryEmitsReasoning: boolean }
  ) {
    return startOpenAICompatibleSseServer(async (_request, body, response) => {
      attempts.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (attempts.length === 1) {
        response.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_write_oversized",
                      type: "function",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "glioma-treatment.md",
                          content: "胶".repeat(12_500)
                        })
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ],
            usage: { prompt_tokens: 64_555, completion_tokens: 21_725, total_tokens: 86_280 }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      if (options.retryEmitsReasoning) {
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: "推理".repeat(4_000) } }]
          })}\n\n`
        );
      }
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "length" }],
          usage: { prompt_tokens: 64_643, completion_tokens: 32_000, total_tokens: 96_643 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });
  }

  function t3xawrbrsEnv(baseUrl: string) {
    return {
      // Production parity: R760 sets none of the recovery knobs, so the code
      // default `shadow` applies and no hard argument budget exists.
      MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: undefined,
      MEDCODE_NATIVE_FILE_TOOL_SOFT_ARGUMENT_BYTES: undefined,
      MEDCODE_NATIVE_FILE_TOOL_HARD_ARGUMENT_BYTES: undefined,
      MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
      MEDCODE_OPENROUTER_BASE_URL: baseUrl,
      MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
    };
  }

  async function runT3xawrbrsTurn(
    retryEmitsReasoning: boolean,
    assertions: (input: {
      response: Awaited<ReturnType<ReturnType<typeof buildGateway>["inject"]>>;
      store: ReturnType<typeof createModelEntitledStore>["store"];
      attempts: Array<Record<string, unknown>>;
    }) => void
  ): Promise<void> {
    const attempts: Array<Record<string, unknown>> = [];
    const server = await startT3xawrbrsProvider(attempts, { retryEmitsReasoning });

    try {
      await withTemporaryEnv(t3xawrbrsEnv(server.baseUrl), async () => {
        const { store, headers } = createModelEntitledStore(["pro"]);
        const app = buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: store,
          observationStore: store,
          logger: false
        });

        try {
          const response = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "pro",
              messages: [{ role: "user", content: "生成胶质瘤治疗方案的 PPT。" }],
              tools: t3xawrbrsTools
            }
          });
          assertions({ response, store, attempts });
        } finally {
          await app.close();
        }
      });
    } finally {
      await server.close();
    }
  }

  it("T:3XAWRBRS: a reasoning-only truncated retry is refused instead of reported as an empty success", async () => {
    await runT3xawrbrsTurn(true, ({ response, store, attempts }) => {
      // The schema_mismatch triggers a full regeneration.
      expect(attempts).toHaveLength(2);

      // Production returned `200` with an empty message after 680,756 ms
      // because reasoning counted as output.
      expect(response.statusCode).toBe(413);
      expect(response.json().error).toMatchObject({
        code: "context_length_exceeded"
      });

      const event = store.listRequestEvents({ limit: 1 })[0];
      expect(event).toMatchObject({
        status: "error",
        errorCode: "context_length_exceeded",
        upstreamFinishReason: "length",
        upstreamContentChars: 0,
        upstreamAttemptCount: 2
      });
      expect(event.upstreamAttempts?.[0]).toMatchObject({
        kind: "native_initial",
        finishReason: "tool_calls",
        errorCode: "tool_call_validation_failed",
        toolValidationFailureKind: "schema_mismatch",
        outputLimitHit: false
      });
      expect(event.upstreamAttempts?.[1]).toMatchObject({
        kind: "validation_failed_to_same",
        finishReason: "length",
        toolCallCount: 0,
        contentChars: 0,
        outputLimitHit: true,
        truncationConfidence: "confirmed",
        gatewayRecoveryAction: "shadow"
      });
    });
  });

  it("T:3XAWRBRS control: the same retry without reasoning content is refused the same way", async () => {
    await runT3xawrbrsTurn(false, ({ response, store, attempts }) => {
      expect(attempts).toHaveLength(2);
      // Identical turn, minus `reasoning_content`: reasoning must not change
      // the verdict, so both shapes are refused the same way.
      expect(response.statusCode).toBe(413);
      expect(response.json().error).toMatchObject({
        code: "context_length_exceeded"
      });
      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
        status: "error",
        errorCode: "context_length_exceeded"
      });
    });
  });

  // Blast-radius probes for the same defect without the validation retry: one
  // upstream attempt that only ever emits `reasoning_content` and stops at
  // `finish_reason=length`, with and without client tools, streaming and not.
  async function runReasoningOnlyTurn(
    payloadExtras: Record<string, unknown>,
    assertions: (input: {
      response: Awaited<ReturnType<ReturnType<typeof buildGateway>["inject"]>>;
      store: ReturnType<typeof createModelEntitledStore>["store"];
      attempts: Array<Record<string, unknown>>;
    }) => void
  ): Promise<void> {
    const attempts: Array<Record<string, unknown>> = [];
    const server = await startOpenAICompatibleSseServer(async (_request, body, response) => {
      attempts.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: "推理".repeat(4_000) } }]
        })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "length" }],
          usage: { prompt_tokens: 64_643, completion_tokens: 32_000, total_tokens: 96_643 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(t3xawrbrsEnv(server.baseUrl), async () => {
        const { store, headers } = createModelEntitledStore(["pro"]);
        const app = buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: store,
          observationStore: store,
          logger: false
        });

        try {
          const response = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "pro",
              messages: [{ role: "user", content: "生成胶质瘤治疗方案的 PPT。" }],
              ...payloadExtras
            }
          });
          assertions({ response, store, attempts });
        } finally {
          await app.close();
        }
      });
    } finally {
      await server.close();
    }
  }

  it("T:3XAWRBRS blast radius: a single reasoning-only attempt without tools is refused", async () => {
    await runReasoningOnlyTurn({}, ({ response, store, attempts }) => {
      // No validation failure and no tools: the defect never needed either.
      expect(attempts).toHaveLength(1);
      expect(response.statusCode).toBe(413);
      expect(response.json().error).toMatchObject({
        code: "context_length_exceeded"
      });

      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
        status: "error",
        errorCode: "context_length_exceeded",
        upstreamFinishReason: "length",
        upstreamContentChars: 0,
        upstreamToolCallCount: 0,
        upstreamAttemptCount: 1
      });
    });
  });

  it("T:3XAWRBRS blast radius: a single reasoning-only attempt with native tools is refused", async () => {
    await runReasoningOnlyTurn({ tools: t3xawrbrsTools }, ({ response, store, attempts }) => {
      expect(attempts).toHaveLength(1);
      expect(response.statusCode).toBe(413);
      expect(response.json().error).toMatchObject({
        code: "context_length_exceeded"
      });

      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
        status: "error",
        errorCode: "context_length_exceeded",
        upstreamFinishReason: "length",
        upstreamContentChars: 0,
        upstreamAttemptCount: 1
      });
    });
  });

  it("T:3XAWRBRS blast radius: a streaming reasoning-only attempt is refused instead of closing as a normal stop", async () => {
    await runReasoningOnlyTurn(
      { stream: true, tools: t3xawrbrsTools },
      ({ response, store, attempts }) => {
        expect(attempts).toHaveLength(1);
        // Before the fix this streamed three frames and closed with
        // `finish_reason: "stop"`, so a truncated turn was indistinguishable
        // from an empty answer.
        expect(response.statusCode).toBe(413);
        expect(parseOpenAISseData(response.payload)).toEqual([]);

        expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
          status: "error",
          errorCode: "context_length_exceeded",
          upstreamFinishReason: "length",
          upstreamContentChars: 0,
          upstreamAttemptCount: 1
        });
      }
    );
  });

  it("rejects undeclared native OpenRouter tool calls", async () => {
    let providerAttempt = 0;
    const server = await startOpenAICompatibleSseServer(async (_request, _body, response) => {
      providerAttempt += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_bad_tool",
                    type: "function",
                    function: {
                      name: "shell",
                      arguments: '{"command":"ls"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: providerAttempt === 1 ? 20 : 25,
            completion_tokens: providerAttempt === 1 ? 4 : 5,
            total_tokens: providerAttempt === 1 ? 24 : 30
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Create a file." }],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "tool_call_validation_failed",
              failure_kind: "undeclared_tool",
              retryable: false,
              transformed_retry_allowed: true
            });
            expect(response.json().error.message).toContain("was not declared");
            expect(providerAttempt).toBe(2);
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              status: "error",
              errorCode: "tool_call_validation_failed",
              promptTokens: 45,
              completionTokens: 9,
              totalTokens: 54,
              upstreamAttemptCount: 2,
              upstreamAttempts: [
                expect.objectContaining({
                  index: 1,
                  errorCode: "tool_call_validation_failed",
                  toolValidationFailureKind: "undeclared_tool",
                  promptTokens: 20,
                  completionTokens: 4,
                  totalTokens: 24
                }),
                expect.objectContaining({
                  index: 2,
                  errorCode: "tool_call_validation_failed",
                  toolValidationFailureKind: "undeclared_tool",
                  promptTokens: 25,
                  completionTokens: 5,
                  totalTokens: 30
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("rejects native OpenRouter tool arguments that fail the declared schema", async () => {
    const server = await startOpenAICompatibleSseServer(async (_request, _body, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_bad_args",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":123,"content":"<html></html>"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Create a file." }],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(502);
            expect(response.json().error).toMatchObject({
              code: "tool_call_validation_failed"
            });
            expect(response.json().error.message).toContain("must be string");
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("keeps the first validation attempt when the native repair collection fails", async () => {
    let providerAttempt = 0;
    const server = await startOpenAICompatibleSseServer(async (_request, _body, response) => {
      providerAttempt += 1;
      if (providerAttempt === 2) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "provider unavailable" } }));
        return;
      }

      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_bad_then_error",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: '{"path":123,"content":"draft"}'
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: {
            prompt_tokens: 30,
            completion_tokens: 7,
            total_tokens: 37
          }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["pro"]);
          const app = buildGateway({
            authMode: "credential",
            provider: new FakeProvider(),
            sessionStore: store,
            observationStore: store,
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "pro",
                messages: [{ role: "user", content: "Create a file." }],
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "write_file",
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          content: { type: "string" }
                        },
                        required: ["path", "content"],
                        additionalProperties: false
                      }
                    }
                  }
                ]
              }
            });

            expect(response.statusCode).toBe(503);
            expect(response.json().error.code).toBe("upstream_unavailable");
            expect(providerAttempt).toBe(2);
            expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({
              status: "error",
              errorCode: "upstream_unavailable",
              promptTokens: 30,
              completionTokens: 7,
              totalTokens: 37,
              upstreamAttemptCount: 2,
              upstreamAttempts: [
                expect.objectContaining({
                  index: 1,
                  errorCode: "tool_call_validation_failed",
                  toolValidationFailureKind: "schema_mismatch",
                  promptTokens: 30,
                  completionTokens: 7,
                  totalTokens: 37
                }),
                expect.objectContaining({
                  index: 2,
                  errorCode: "upstream_unavailable",
                  promptTokens: null,
                  completionTokens: null,
                  totalTokens: null
                })
              ]
            });
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("does not convert OpenRouter auth failures into Codex reauth or cooldown", async () => {
    const server = await startOpenAICompatibleSseServer(async (_request, _body, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });

    try {
      await withTemporaryEnv(
        {
          MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
          MEDCODE_OPENROUTER_BASE_URL: server.baseUrl,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModelRegistryFixture())
        },
        async () => {
          const { store, headers } = createModelEntitledStore(["standard"]);
          const codexProvider = new FakeProvider();
          const codexAccount = testUpstreamAccount("codex-pro-1");
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            upstreamAccounts: [
              {
                upstreamAccount: codexAccount,
                provider: codexProvider,
                maxConcurrent: 1
              }
            ],
            logger: false
          });

          try {
            const response = await app.inject({
              method: "POST",
              url: "/v1/chat/completions",
              headers,
              payload: {
                model: "standard",
                messages: [{ role: "user", content: "Say ok." }]
              }
            });

            expect(response.statusCode).toBe(503);
            expect(response.json().error.code).toBe("upstream_unavailable");
            expect(codexProvider.messages).toHaveLength(0);
            expect(codexAccount).toMatchObject({
              state: "active",
              cooldownUntil: null
            });
            expect(store.listRequestEvents({ limit: 1 })).toEqual([
              expect.objectContaining({
                publicModelId: "standard",
                upstreamRuntime: "openrouter",
                upstreamModel: "deepseek/deepseek-v4-pro",
                upstreamAccountId: "openrouter-main",
                provider: "openrouter",
                status: "error",
                errorCode: "upstream_unavailable"
              })
            ]);
          } finally {
            await app.close();
          }
        }
      );
    } finally {
      await server.close();
    }
  });

  it("creates non-streaming OpenAI chat completions from messages", async () => {
    const provider = new FakeProvider([
      { type: "message_delta", text: "hello" },
      { type: "message_delta", text: " world" },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [
          { role: "developer", content: "Answer briefly." },
          { role: "user", content: "Say hello." }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      object: "chat.completion",
      model: "medcode",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "hello world"
          },
          finish_reason: "stop"
        }
      ],
      usage: null
    });
    expect(response.json().id).toMatch(/^chatcmpl_/);
    expect(provider.messages[0].session.id).toMatch(/^sess_stateless_/);
    expect(provider.messages[0].message).toContain("[developer]");
    expect(provider.messages[0].message).toContain("Answer briefly.");
    expect(provider.messages[0].message).toContain("[user]");
    expect(provider.messages[0].message).toContain("Say hello.");

    await app.close();
  });

  it("omits assistant text content when a tool call is returned", async () => {
    const provider = new FakeProvider([
      {
        type: "tool_call",
        callId: "call_1",
        name: "shell",
        arguments: { command: "ls" }
      },
      {
        type: "message_delta",
        text: "I tried to run ls but the server sandbox failed."
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "List files." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "shell",
              arguments: '{"command":"ls"}'
            }
          }
        ]
      },
      finish_reason: "tool_calls"
    });

    await app.close();
  });

  it("streams OpenAI chat completion chunks", async () => {
    const provider = new FakeProvider([
      { type: "message_delta", text: "hello" },
      { type: "message_delta", text: " world" },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say hello." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expectRequestIdHeader(response);
    expect(response.payload).toContain('"object":"chat.completion.chunk"');
    expect(response.payload).toContain('"delta":{"role":"assistant"}');
    expect(response.payload).toContain('"delta":{"content":"hello"}');
    expect(response.payload).toContain('"finish_reason":"stop"');
    expect(response.payload).toContain("data: [DONE]");

    await app.close();
  });

  it("records a streaming chat disconnect without marking the upstream account successful", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const provider = new HangingChatProvider();
    const account = testUpstreamAccount("codex-pro-1");
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: account,
          provider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as AddressInfo;
      const request = http.request({
        method: "POST",
        host: "127.0.0.1",
        port: address.port,
        path: "/v1/chat/completions",
        headers: {
          authorization: "Bearer secret",
          "content-type": "application/json"
        }
      });
      request.on("error", () => undefined);
      request.end(
        JSON.stringify({
          model: "medcode",
          stream: true,
          messages: [{ role: "user", content: "Wait for me." }]
        })
      );

      await provider.started;
      request.destroy();

      await eventually(() => {
        expect(store.listRequestEvents({ limit: 1 })).toEqual([
          expect.objectContaining({
            status: "error",
            errorCode: "client_aborted"
          })
        ]);
      });
      expect(provider.abortReason).toBeInstanceOf(GatewayError);
      expect((provider.abortReason as GatewayError).code).toBe("client_aborted");
      expect(account.lastUsedAt).toBeNull();
      expect(account.cooldownUntil).toBeNull();
    } finally {
      await app.close();
    }
  });

  it.each([
    {
      name: "Chat Completions",
      path: "/v1/chat/completions",
      payload: {
        model: "goldencode",
        max_tokens: 8_000,
        messages: [{ role: "user", content: "Wait for me." }]
      }
    },
    {
      name: "Responses",
      path: "/v1/responses",
      payload: {
        model: "goldencode",
        max_output_tokens: 8_000,
        input: "Wait for me."
      }
    }
  ])(
    "cancels a non-streaming $name provider call and releases all request resources once",
    async ({ path: requestPath, payload }) => {
      await withTemporaryEnv(
        {
          MEDCODE_PUBLIC_MODEL_ID: "goldencode",
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
            goldencode: {
              displayName: "GoldenCode",
              runtime: "codex",
              upstreamModel: "glm-5.2",
              contextWindow: 200000,
              upstreamContextWindow: 200000,
              maxOutputTokens: 18000,
              enabled: true
            }
          })
        },
        async () => {
          const tokenPolicy = {
            tokensPerMinute: null,
            tokensPerDay: null,
            tokensPerMonth: null,
    tokensTotal: null,
            maxPromptTokensPerRequest: null,
            maxTotalTokensPerRequest: null,
            reserveTokensPerRequest: 100,
            missingUsageCharge: "reserve" as const
          };
          const ratePolicy: RateLimitPolicy = {
            requestsPerMinute: 30,
            requestsPerDay: null,
            concurrentRequests: 1,
            token: tokenPolicy
          };
          const { store, issued, headers } = createCredentialBackedStore(ratePolicy);
          const provider = new HangingThenSuccessChatProvider();
          const account = testUpstreamAccount("codex-pro-1");
          const activeRequests = new ActiveRequestRegistry();
          const delegateRateLimiter = new InMemoryRequestRateLimiter();
          let rateReleaseCalls = 0;
          const rateLimiter: RequestRateLimiter = {
            acquire: (input) => {
              const result = delegateRateLimiter.acquire(input);
              if (!("release" in result)) {
                return result;
              }
              return {
                release: () => {
                  rateReleaseCalls += 1;
                  result.release();
                }
              };
            }
          };
          const delegateTokenLimiter = createSqliteTokenBudgetLimiter({ db: store.database });
          let tokenFinalizeCalls = 0;
          const tokenBudgetLimiter: TokenBudgetLimiter = {
            acquire: (input) => delegateTokenLimiter.acquire(input),
            finalize: (input) => {
              tokenFinalizeCalls += 1;
              return delegateTokenLimiter.finalize(input);
            },
            beginSoftWrite: (input) => delegateTokenLimiter.beginSoftWrite(input),
            finalizeSoftWrite: (input) => delegateTokenLimiter.finalizeSoftWrite(input),
            cleanupExpired: (now) => delegateTokenLimiter.cleanupExpired(now),
            getCurrentUsage: (input) => delegateTokenLimiter.getCurrentUsage(input),
            resetUsage: (input) => delegateTokenLimiter.resetUsage(input)
          };
          const app = buildGateway({
            authMode: "credential",
            sessionStore: store,
            observationStore: store,
            rateLimiter,
            tokenBudgetLimiter,
            activeRequestRegistry: activeRequests,
            upstreamAccounts: [
              {
                upstreamAccount: account,
                provider,
                maxConcurrent: 1
              }
            ],
            logger: false
          });

          try {
            await app.listen({ host: "127.0.0.1", port: 0 });
            const address = app.server.address() as AddressInfo;
            const clientSessionId =
              `drr_${"a".repeat(32)}:synthesize_review:1`;
            const request = http.request({
              method: "POST",
              host: "127.0.0.1",
              port: address.port,
              path: requestPath,
              headers: {
                ...headers,
                "content-type": "application/json",
                "x-medcode-client-session-id": clientSessionId
              }
            });
            request.on("error", () => undefined);
            request.end(JSON.stringify(payload));

            await provider.firstStarted;
            request.destroy();

            await eventually(() => {
              expect(activeRequests.snapshot().inflightRequests).toBe(0);
              expect(provider.activeCalls).toBe(0);
              expect(tokenFinalizeCalls).toBe(1);
              expect(rateReleaseCalls).toBe(1);
            });
            expect(
              store.listRequestEvents({ clientSessionId, limit: 1 })
            ).toEqual([
              expect.objectContaining({
                status: "error",
                errorCode: "client_aborted",
                promptChars: expect.any(Number),
                maximumOutputTokens: 8_000,
                gatewayAdmittedMs: expect.any(Number),
                providerFirstEventMs: expect.any(Number),
                providerDurationMs: expect.any(Number),
                terminalSource: "client_abort",
                cancelRequested: true,
                cancelObserved: true
              })
            ]);
            expect(provider.abortReason).toBeInstanceOf(GatewayError);
            expect((provider.abortReason as GatewayError).code).toBe("client_aborted");
            expect(provider.messages).toHaveLength(1);
            expect(provider.messages[0]?.maximumOutputTokens).toBe(8_000);
            expect(delegateTokenLimiter.listReservations({
              subjectId: "subj_dev",
              includeFinalized: true
            })).toEqual([
              expect.objectContaining({
                credentialId: issued.record.id,
                finalizedAt: expect.any(Date)
              })
            ]);
            expect(delegateTokenLimiter.listReservations({
              subjectId: "subj_dev"
            })).toHaveLength(0);
            expect(account.lastUsedAt).toBeNull();
            expect(account.cooldownUntil).toBeNull();

            const next = await app.inject({
              method: "POST",
              url: requestPath,
              headers,
              payload
            });
            expect(next.statusCode).toBe(200);
            expect(provider.messages).toHaveLength(2);
            expect(provider.maximumActiveCalls).toBe(1);
          } finally {
            await app.close();
          }
        }
      );
    }
  );

  it("keeps Responses streaming cancellation connected through the SSE signal", async () => {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODEL_ID: "goldencode",
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          goldencode: {
            displayName: "GoldenCode",
            runtime: "codex",
            upstreamModel: "glm-5.2",
            contextWindow: 200000,
            upstreamContextWindow: 200000,
            maxOutputTokens: 18000,
            enabled: true
          }
        })
      },
      async () => {
        const store = createSqliteStore({ path: ":memory:" });
        const provider = new HangingChatProvider();
        const account = testUpstreamAccount("codex-pro-1");
        const app = buildGateway({
          accessToken: "secret",
          authMode: "dev",
          sessionStore: store,
          observationStore: store,
          upstreamAccounts: [
            {
              upstreamAccount: account,
              provider,
              maxConcurrent: 1
            }
          ],
          logger: false
        });

        try {
          await app.listen({ host: "127.0.0.1", port: 0 });
          const address = app.server.address() as AddressInfo;
          const request = http.request({
            method: "POST",
            host: "127.0.0.1",
            port: address.port,
            path: "/v1/responses",
            headers: {
              authorization: "Bearer secret",
              "content-type": "application/json"
            }
          });
          request.on("error", () => undefined);
          request.end(JSON.stringify({
            model: "goldencode",
            input: "Wait for me.",
            stream: true
          }));

          await provider.started;
          request.destroy();

          await eventually(() => {
            expect(store.listRequestEvents({ limit: 1 })).toEqual([
              expect.objectContaining({
                status: "error",
                errorCode: "client_aborted"
              })
            ]);
          });
          expect(provider.abortReason).toBeInstanceOf(GatewayError);
          expect((provider.abortReason as GatewayError).code).toBe("client_aborted");
          expect(account.lastUsedAt).toBeNull();
          expect(account.cooldownUntil).toBeNull();
        } finally {
          await app.close();
        }
      }
    );
  });

  it("returns OpenAI tool calls and usage for non-streaming chat completions", async () => {
    const provider = new FakeProvider([
      {
        type: "tool_call",
        callId: "call_1",
        name: "bash",
        arguments: { command: "ls" }
      },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          cachedPromptTokens: 4
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "List files." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      object: "chat.completion",
      model: "medcode",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: '{"command":"ls"}'
                }
              }
            ]
          },
          finish_reason: "tool_calls"
        }
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
        prompt_tokens_details: {
          cached_tokens: 4
        }
      }
    });

    await app.close();
  });

  it("returns strict client-defined tool calls for non-streaming chat completions", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "medevidence",
              arguments: {
                question: "What evidence supports aspirin after MI?"
              }
            }
          ]
        })
      },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 20,
          completionTokens: 3,
          totalTokens: 23
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Answer with evidence." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              description: "Answer a medical evidence question.",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            type: "function",
            function: {
              name: "medevidence",
              arguments: '{"question":"What evidence supports aspirin after MI?"}'
            }
          }
        ]
      },
      finish_reason: "tool_calls"
    });
    expect(response.json().choices[0].message.tool_calls[0].id).toMatch(/^call_/);
    expect(provider.messages[0].message).toContain("strict client-defined tools mode");
    expect(provider.messages[0].message).toContain("medevidence");

    await app.close();
  });

  it("classifies length-limited strict auto messages separately from tool calls", async () => {
    await withTemporaryEnv(
      { MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: "error" },
      async () => {
        const messageProvider = new FakeProvider([
          {
            type: "message_delta",
            text: JSON.stringify({ type: "message", content: "partial answer" })
          },
          {
            type: "completed",
            responseSummary: { finishReason: "length" }
          }
        ]);
        const toolProvider = new FakeProvider([
          {
            type: "message_delta",
            text: JSON.stringify({
              type: "tool_calls",
              tool_calls: [
                {
                  name: "write",
                  arguments: { content: "schema-valid but incomplete artifact" }
                }
              ]
            })
          },
          {
            type: "completed",
            responseSummary: { finishReason: "length" }
          }
        ]);
        const messageApp = buildGateway({
          accessToken: "secret",
          provider: messageProvider,
          logger: false
        });
        const toolApp = buildGateway({
          accessToken: "secret",
          provider: toolProvider,
          logger: false
        });
        const payload = {
          model: "medcode",
          messages: [{ role: "user", content: "Answer or write an artifact." }],
          tools: [
            {
              type: "function",
              function: {
                name: "write",
                parameters: {
                  type: "object",
                  properties: { content: { type: "string" } },
                  required: ["content"],
                  additionalProperties: false
                }
              }
            }
          ],
          tool_choice: "auto"
        };

        try {
          const messageResponse = await messageApp.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers: { authorization: "Bearer secret" },
            payload
          });
          const toolResponse = await toolApp.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers: { authorization: "Bearer secret" },
            payload
          });

          expect(messageResponse.statusCode).toBe(502);
          expect(messageResponse.json().error.code).toBe("output_length_exceeded");
          expect(toolResponse.statusCode).toBe(502);
          expect(toolResponse.json().error.code).toBe("tool_call_output_truncated");
          expect(messageProvider.messages).toHaveLength(1);
          expect(toolProvider.messages).toHaveLength(1);
        } finally {
          await messageApp.close();
          await toolApp.close();
        }
      }
    );
  });

  it("accepts draft 2020-12 schemas for strict client-defined tools", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "bash",
              arguments: {
                command: "ls"
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "List files in current dir via a tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "bash",
              description: "Run a shell command.",
              parameters: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            type: "function",
            function: {
              name: "bash",
              arguments: '{"command":"ls"}'
            }
          }
        ]
      },
      finish_reason: "tool_calls"
    });
    expect(provider.messages).toHaveLength(1);

    await app.close();
  });

  it("keeps draft-07 schemas accepted for strict client-defined tools", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "search",
              arguments: {
                query: "heart failure"
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Search evidence." }],
        tools: [
          {
            type: "function",
            function: {
              name: "search",
              parameters: {
                $schema: "http://json-schema.org/draft-07/schema#",
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].finish_reason).toBe("tool_calls");
    expect(
      JSON.parse(response.json().choices[0].message.tool_calls[0].function.arguments)
    ).toEqual({
      query: "heart failure"
    });

    await app.close();
  });

  it("rejects undeclared tools in strict client-defined tool mode", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "shell",
              arguments: {
                command: "ls"
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use a medical evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatchObject({
      code: "tool_call_validation_failed",
      type: "server_error"
    });
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[1].message).toContain("previous output was invalid");

    await app.close();
  });

  it("repairs a protocol-complete empty strict-tool response once", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const provider = new SequencedFakeProvider([
      [{ type: "completed", providerSessionRef: "provider_thread_1" }],
      [
        {
          type: "message_delta",
          text: JSON.stringify({
            type: "tool_calls",
            tool_calls: [
              {
                name: "medevidence",
                arguments: { question: "What evidence supports aspirin after MI?" }
              }
            ]
          })
        },
        { type: "completed", providerSessionRef: "provider_thread_1" }
      ]
    ]);
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      provider,
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use the evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ],
        tool_choice: "required"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].finish_reason).toBe("tool_calls");
    expect(response.json().choices[0].message.tool_calls[0].function.name).toBe(
      "medevidence"
    );
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[1].message).toContain("previous output was invalid");
    expect(store.listRequestEvents({ limit: 1 })).toEqual([
      expect.objectContaining({
        upstreamAttemptCount: 2,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 1,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        upstreamAttempts: [
          expect.objectContaining({ kind: "strict_initial", purpose: "primary" }),
          expect.objectContaining({
            kind: "strict_repair",
            purpose: "contract_recovery"
          })
        ]
      })
    ]);

    await app.close();
  });

  it("returns upstream_empty_response when strict-tool repair is also empty", async () => {
    const provider = new FakeProvider([
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use the evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ],
        tool_choice: "required"
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatchObject({
      code: "upstream_empty_response",
      retryable: true
    });
    expect(provider.messages).toHaveLength(2);

    await app.close();
  });

  it("rejects strict tool arguments that do not match the client schema", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "medevidence",
              arguments: {
                question: 123
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use a medical evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe("tool_call_validation_failed");
    expect(response.json().error.message).toContain("must be string");

    await app.close();
  });

  it("falls back to a plain assistant message for auto strict tools plain text", async () => {
    const provider = new FakeProvider([
      { type: "message_delta", text: "Here is a simulated dataset analysis." },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 5,
          completionTokens: 4,
          totalTokens: 9
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Continue the analysis without tools." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({
      message: {
        role: "assistant",
        content: "Here is a simulated dataset analysis."
      },
      finish_reason: "stop"
    });
    expect(response.json().choices[0].message.tool_calls).toBeUndefined();
    expect(response.json().usage).toMatchObject({
      prompt_tokens: 10,
      completion_tokens: 8,
      total_tokens: 18
    });
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[1].message).toContain("previous output was invalid");

    await app.close();
  });

  it("does not fallback for malformed strict tool-call output", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: '{"type":"tool_calls","tool_calls":[{"name":"medevidence","arguments":'
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use a medical evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatchObject({
      code: "tool_call_validation_failed",
      message: "Expected valid JSON object output."
    });
    expect(provider.messages).toHaveLength(2);

    await app.close();
  });

  it("does not fallback for required or named tool_choice plain text", async () => {
    const toolChoices = [
      "required",
      {
        type: "function",
        function: { name: "medevidence" }
      }
    ];

    for (const toolChoice of toolChoices) {
      const provider = new FakeProvider([
        { type: "message_delta", text: "I can answer directly without a tool." },
        { type: "completed", providerSessionRef: "provider_thread_1" }
      ]);
      const app = buildGateway({
        accessToken: "secret",
        provider,
        logger: false
      });

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: "Bearer secret" },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "Use the evidence tool." }],
          tool_choice: toolChoice,
          tools: [
            {
              type: "function",
              function: {
                name: "medevidence",
                parameters: {
                  type: "object",
                  properties: { question: { type: "string" } },
                  required: ["question"],
                  additionalProperties: false
                }
              }
            }
          ]
        }
      });

      expect(response.statusCode).toBe(502);
      expect(response.json().error).toMatchObject({
        code: "tool_call_validation_failed",
        message: "Expected valid JSON object output."
      });
      expect(provider.messages).toHaveLength(2);

      await app.close();
    }
  });

  it("honors tool_choice none by avoiding strict mode and suppressing tool calls", async () => {
    const provider = new FakeProvider([
      {
        type: "tool_call",
        callId: "call_ignored",
        name: "shell",
        arguments: { command: "pwd" }
      },
      { type: "message_delta", text: "answered without tools" },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Answer directly." }],
        tool_choice: "none",
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({
      message: {
        role: "assistant",
        content: "answered without tools"
      },
      finish_reason: "stop"
    });
    expect(response.json().choices[0].message.tool_calls).toBeUndefined();
    expect(provider.messages[0].message).toContain("tool_choice=none");
    expect(provider.messages[0].message).not.toContain("strict client-defined tools mode");

    await app.close();
  });

  it("requires a strict tool call when tool_choice is required", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "message",
          content: "I can answer directly."
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use the evidence tool." }],
        tool_choice: "required",
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatchObject({
      code: "tool_call_validation_failed",
      type: "server_error"
    });
    expect(response.json().error.message).toContain("tool_choice=required");
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[0].message).toContain("tool_choice=required");

    await app.close();
  });

  it("honors a named function tool_choice", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "search",
              arguments: {
                query: "aspirin myocardial infarction"
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Search the literature." }],
        tool_choice: {
          type: "function",
          function: { name: "search" }
        },
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          },
          {
            type: "function",
            function: {
              name: "search",
              parameters: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.tool_calls[0].function).toMatchObject({
      name: "search",
      arguments: '{"query":"aspirin myocardial infarction"}'
    });
    expect(provider.messages[0].message).toContain("function.name=search");

    await app.close();
  });

  it("rejects a named tool_choice that is not declared in tools", async () => {
    const provider = new FakeProvider();
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Search the literature." }],
        tool_choice: {
          type: "function",
          function: { name: "search" }
        },
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({
      code: "invalid_request",
      type: "invalid_request_error"
    });
    expect(response.json().error.message).toContain("was not declared");
    expect(provider.messages).toHaveLength(0);

    await app.close();
  });

  it("validates complex strict tool schemas", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              id: "call_search_1",
              name: "search",
              arguments: {
                query: "statins primary prevention",
                filters: {
                  kind: "guideline",
                  years: [2021, 2024]
                },
                tags: ["cardiology", "prevention"]
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Find a guideline." }],
        tools: [
          {
            type: "function",
            function: {
              name: "search",
              parameters: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  filters: {
                    type: "object",
                    properties: {
                      kind: { type: "string", enum: ["trial", "guideline"] },
                      years: {
                        type: "array",
                        items: { type: "integer" },
                        minItems: 1
                      }
                    },
                    required: ["kind"],
                    additionalProperties: false
                  },
                  tags: {
                    type: "array",
                    items: { type: "string" }
                  }
                },
                required: ["query", "filters"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    const call = response.json().choices[0].message.tool_calls[0];
    expect(call).toMatchObject({
      id: "call_search_1",
      type: "function",
      function: { name: "search" }
    });
    expect(JSON.parse(call.function.arguments)).toEqual({
      query: "statins primary prevention",
      filters: {
        kind: "guideline",
        years: [2021, 2024]
      },
      tags: ["cardiology", "prevention"]
    });

    await app.close();
  });

  it("rejects additional properties in strict tool schemas", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "search",
              arguments: {
                query: "statins",
                filters: {
                  kind: "guideline",
                  unexpected: true
                }
              }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Find a guideline." }],
        tools: [
          {
            type: "function",
            function: {
              name: "search",
              parameters: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  filters: {
                    type: "object",
                    properties: {
                      kind: { type: "string", enum: ["trial", "guideline"] }
                    },
                    required: ["kind"],
                    additionalProperties: false
                  }
                },
                required: ["query", "filters"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe("tool_call_validation_failed");
    expect(response.json().error.message).toContain("additional properties");

    await app.close();
  });

  it("uses the same output_length_exceeded contract before and after SSE starts", async () => {
    await withTemporaryEnv(
      { MEDCODE_NATIVE_FILE_TOOL_RECOVERY_MODE: "error" },
      async () => {
        const events: StreamEvent[] = [
          { type: "message_delta", text: "partial response" },
          {
            type: "completed",
            usage: {
              promptTokens: 12,
              completionTokens: 4,
              totalTokens: 16
            },
            responseSummary: { finishReason: "length" }
          }
        ];
        const nonStreamingApp = buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(events),
          logger: false
        });
        const streamingApp = buildGateway({
          accessToken: "secret",
          provider: new FakeProvider(events),
          logger: false
        });

        try {
          const nonStreaming = await nonStreamingApp.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers: { authorization: "Bearer secret" },
            payload: {
              model: "medcode",
              messages: [{ role: "user", content: "Write a long answer." }]
            }
          });
          const streaming = await streamingApp.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers: { authorization: "Bearer secret" },
            payload: {
              model: "medcode",
              stream: true,
              messages: [{ role: "user", content: "Write a long answer." }]
            }
          });

          expect(nonStreaming.statusCode).toBe(502);
          expect(nonStreaming.json().error).toMatchObject({
            code: "output_length_exceeded",
            type: "server_error",
            contract_version: 1,
            failure_kind: "confirmed_output_limit",
            retryable: false,
            transformed_retry_allowed: true,
            recovery_owner: "client"
          });

          expect(streaming.statusCode).toBe(200);
          const streamFrames = parseOpenAISseData(streaming.payload);
          const streamError = streamFrames.find(
            (frame) =>
              typeof frame === "object" &&
              frame !== null &&
              "error" in frame
          ) as { error?: Record<string, unknown> } | undefined;
          expect(streamError?.error).toMatchObject({
            code: "output_length_exceeded",
            type: "server_error",
            contract_version: 1,
            failure_kind: "confirmed_output_limit",
            retryable: false,
            transformed_retry_allowed: true,
            recovery_owner: "client"
          });
          expect(streaming.payload).toContain("partial response");
        } finally {
          await nonStreamingApp.close();
          await streamingApp.close();
        }
      }
    );
  });

  it("streams OpenAI tool call chunks with tool_calls finish reason", async () => {
    const provider = new FakeProvider([
      {
        type: "tool_call",
        callId: "call_1",
        name: "bash",
        arguments: { command: "ls" }
      },
      { type: "message_delta", text: "server sandbox failed" },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 5,
          completionTokens: 1,
          totalTokens: 6
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "List files." }]
      }
    });

    expect(response.statusCode).toBe(200);
    const frames = parseOpenAISseData(response.payload);
    expect(frames[0]).toMatchObject({
      object: "chat.completion.chunk",
      choices: [{ delta: { role: "assistant" }, finish_reason: null }]
    });
    expect(frames[1]).toMatchObject({
      object: "chat.completion.chunk",
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: '{"command":"ls"}'
                }
              }
            ]
          },
          finish_reason: null
        }
      ]
    });
    expect(frames[2]).toMatchObject({
      object: "chat.completion.chunk",
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      usage: {
        prompt_tokens: 5,
        completion_tokens: 1,
        total_tokens: 6
      }
    });
    expect(response.payload).not.toContain("server sandbox failed");
    expect(response.payload).toContain("data: [DONE]");

    await app.close();
  });

  it("streams strict client-defined tool calls", async () => {
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              id: "call_medevidence_1",
              name: "medevidence",
              arguments: {
                question: "What is the evidence?"
              }
            }
          ]
        })
      },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 7,
          completionTokens: 2,
          totalTokens: 9
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Use the evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    const frames = parseOpenAISseData(response.payload);
    expect(frames[1]).toMatchObject({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_medevidence_1",
                type: "function",
                function: {
                  name: "medevidence",
                  arguments: '{"question":"What is the evidence?"}'
                }
              }
            ]
          },
          finish_reason: null
        }
      ]
    });
    expect(frames[2]).toMatchObject({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      usage: {
        prompt_tokens: 7,
        completion_tokens: 2,
        total_tokens: 9
      }
    });

    await app.close();
  });

  it("accepts OpenAI tool result messages as chat history context", async () => {
    const provider = new FakeProvider([
      { type: "message_delta", text: "The directory contains file1.txt." },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [
          { role: "user", content: "List files." },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: '{"command":"ls"}'
                }
              }
            ]
          },
          { role: "tool", tool_call_id: "call_1", content: "file1.txt" },
          { role: "user", content: "Summarize the result." }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(provider.messages[0].message).toContain("[assistant tool_calls]");
    expect(provider.messages[0].message).toContain('"id":"call_1"');
    expect(provider.messages[0].message).toContain("[tool tool_call_id=call_1]");
    expect(provider.messages[0].message).toContain("file1.txt");

    await app.close();
  });

  it("uses OpenAI-style error envelopes for /v1 requests", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: { model: "medcode", messages: [] }
    });

    expect(response.statusCode).toBe(400);
    const requestId = expectRequestIdHeader(response);
    expect(response.json()).toEqual({
      error: {
        message: "messages must be a non-empty array.",
        type: "invalid_request_error",
        code: "invalid_request",
        param: null,
        retryable: false,
        request_id: requestId
      }
    });

    await app.close();
  });

  it("creates a session, streams a message, and stores provider session ref", async () => {
    const observationStore = createSqliteStore({ path: ":memory:" });
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      observationStore,
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().session.id as string;

    const streamed = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "hello" }
    });

    expect(streamed.statusCode).toBe(200);
    expect(streamed.headers["content-type"]).toContain("text/event-stream");
    expect(streamed.payload).toContain("event: message_delta");
    expect(streamed.payload).toContain('data: {"type":"message_delta","text":"echo:hello"}');
    expect(streamed.payload).toContain("event: completed");
    const messageRequestId = expectRequestIdHeader(streamed);
    expect(observationStore.listRequestEvents({ requestId: messageRequestId })).toMatchObject([
      {
        requestId: messageRequestId,
        status: "ok",
        upstreamAttemptCount: 1,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        upstreamAttempts: [
          expect.objectContaining({
            index: 1,
            kind: "primary",
            purpose: "primary",
            provider: "openai-codex",
            upstreamRuntime: "codex",
            upstreamModel: "gpt-5.6-sol"
          })
        ]
      }
    ]);

    const listed = await app.inject({
      method: "GET",
      url: "/sessions",
      headers
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().sessions[0].provider_session_ref).toBe("provider_thread_1");

    await app.close();
    observationStore.close();
  });

  it("keeps provider failure classification internal on legacy session streams", async () => {
    const observationStore = createSqliteStore({ path: ":memory:" });
    const provider = new FakeProvider([
      {
        type: "error",
        code: "service_unavailable",
        message: "MedCode service is temporarily unavailable.",
        providerFailure: {
          origin: "network",
          kind: "connect",
          stage: "before_headers",
          transportCode: "UND_ERR_CONNECT_TIMEOUT",
          upstreamStatus: null
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      provider,
      observationStore,
      logger: false
    });
    const headers = { authorization: "Bearer secret" };
    const created = await app.inject({ method: "POST", url: "/sessions", headers });
    const streamed = await app.inject({
      method: "POST",
      url: `/sessions/${created.json().session.id}/messages`,
      headers,
      payload: { message: "hello" }
    });

    expect(streamed.statusCode).toBe(200);
    expect(streamed.payload).toContain("event: error");
    expect(streamed.payload).toContain('"code":"service_unavailable"');
    expect(streamed.payload).not.toContain("providerFailure");
    expect(streamed.payload).not.toContain("UND_ERR_CONNECT_TIMEOUT");
    const requestId = expectRequestIdHeader(streamed);
    expect(observationStore.listRequestEvents({ requestId })).toMatchObject([
      {
        status: "error",
        errorCode: "service_unavailable",
        upstreamAttemptCount: 1,
        upstreamFailureOrigin: "network",
        upstreamFailureKind: "connect",
        upstreamFailureStage: "before_headers",
        upstreamTransportCode: "UND_ERR_CONNECT_TIMEOUT",
        upstreamAttempts: [
          expect.objectContaining({
            purpose: "primary",
            failure: {
              origin: "network",
              kind: "connect",
              stage: "before_headers",
              transportCode: "UND_ERR_CONNECT_TIMEOUT",
              upstreamStatus: null
            }
          })
        ]
      }
    ]);

    await app.close();
    observationStore.close();
  });

  it("sticks existing sessions to their selected upstream account", async () => {
    const firstProvider = new FakeProvider();
    const secondProvider = new FakeProvider();
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1"),
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: testUpstreamAccount("codex-pro-2"),
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    const sessionId = created.json().session.id as string;

    const first = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "first" }
    });
    const second = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "second" }
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const messages = [...firstProvider.messages, ...secondProvider.messages];
    expect(messages).toHaveLength(2);
    expect(messages[0].upstreamAccount.id).toBe(messages[1].upstreamAccount.id);
    expect(
      [firstProvider.messages.length, secondProvider.messages.length].sort((a, b) => a - b)
    ).toEqual([0, 2]);

    await app.close();
  });

  it("does not fail over an existing session when its sticky upstream account is unavailable", async () => {
    const firstProvider = new FakeProvider();
    const secondProvider = new FakeProvider();
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    const sessionId = created.json().session.id as string;
    const first = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "first" }
    });
    const selectedAccountId =
      firstProvider.messages[0]?.upstreamAccount.id ??
      secondProvider.messages[0]?.upstreamAccount.id;
    const selectedAccount = [firstAccount, secondAccount].find(
      (account) => account.id === selectedAccountId
    );
    if (!selectedAccount) {
      throw new Error("expected first request to select an upstream account");
    }
    selectedAccount.state = "disabled";

    const second = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "second" }
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(503);
    expect(second.json().error.code).toBe("subscription_unavailable");
    expect(firstProvider.messages.length + secondProvider.messages.length).toBe(1);

    await app.close();
  });

  it("uses HRW soft affinity to route stateless chat for different credentials", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    const accountIds = ["codex-pro-1", "codex-pro-2"];
    const issuedByAccount = new Map<string, ReturnType<typeof issueAccessCredential>>();
    for (let i = 0; i < 200 && issuedByAccount.size < 2; i += 1) {
      const issued = issueAccessCredential({
        subjectId: "subj_dev",
        label: `Affinity credential ${i}`,
        scope: "code",
        expiresAt: new Date("2030-02-01T00:00:00Z"),
        now: new Date("2026-01-01T00:00:00Z")
      });
      store.insertAccessCredential(issued.record);
      const selectedAccountId = hrwAccountForKey(issued.record.id, accountIds);
      issuedByAccount.set(selectedAccountId, issued);
    }
    expect(issuedByAccount.size).toBe(2);

    const firstProvider = new FakeProvider();
    const secondProvider = new FakeProvider();
    const app = buildGateway({
      authMode: "credential",
      sessionStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1"),
          provider: firstProvider,
          maxConcurrent: 10
        },
        {
          upstreamAccount: testUpstreamAccount("codex-pro-2"),
          provider: secondProvider,
          maxConcurrent: 10
        }
      ],
      logger: false
    });

    for (const issued of issuedByAccount.values()) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${issued.token}` },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "Say ok." }]
        }
      });
      expect(response.statusCode).toBe(200);
    }

    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);

    await app.close();
  });

  it("honors configured softAffinity=none when creating new sessions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-upstream-affinity-"));
    const configPath = path.join(dir, "upstream-accounts.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        accounts: [
          {
            id: "codex-pro-1",
            label: "Codex Pro 1",
            provider: "openai-codex",
            codexHome: path.join(dir, "codex-home-pro-1"),
            enabled: true,
            initialState: "active",
            weight: 1,
            maxConcurrent: 1
          },
          {
            id: "codex-pro-2",
            label: "Codex Pro 2",
            provider: "openai-codex",
            codexHome: path.join(dir, "codex-home-pro-2"),
            enabled: true,
            initialState: "active",
            weight: 1,
            maxConcurrent: 1
          }
        ],
        selection: {
          strategy: "least_inflight",
          softAffinity: "none"
        }
      })
    );
    const accountIds = ["codex-pro-1", "codex-pro-2"];
    const store = createSqliteStore({ path: ":memory:" });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    const issued = issueCredentialForHrwAccount("codex-pro-2", accountIds);
    store.insertAccessCredential(issued.record);
    const previousPool = process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
    process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON = configPath;
    const app = buildGateway({
      authMode: "credential",
      sessionStore: store,
      logger: false
    });

    try {
      const created = await app.inject({
        method: "POST",
        url: "/sessions",
        headers: { authorization: `Bearer ${issued.token}` }
      });

      expect(created.statusCode).toBe(201);
      expect(store.list("subj_dev")[0].upstreamAccountId).toBe("codex-pro-1");
    } finally {
      await app.close();
      if (previousPool === undefined) {
        delete process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
      } else {
        process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON = previousPool;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the single-account fallback when no upstream pool config is set", async () => {
    const previousPool = process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
    delete process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
    const provider = new FakeProvider();
    const app = buildGateway({
      accessToken: "secret",
      provider,
      logger: false
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: "Bearer secret" },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "Say ok." }]
        }
      });

      expect(response.statusCode).toBe(200);
      expect(provider.messages).toHaveLength(1);
      expect(provider.messages[0].upstreamAccount.id).toBe("sub_openai_codex_dev");
    } finally {
      if (previousPool === undefined) {
        delete process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
      } else {
        process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON = previousPool;
      }
      await app.close();
    }
  });

  it("records null upstream account for auth failures before selection", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      observationStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("missing_credential");
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        credentialId: null,
        subjectId: null,
        upstreamAccountId: null,
        status: "error",
        errorCode: "missing_credential"
      })
    ]);

    await app.close();
  });

  it("retries stateless non-streaming chat before first byte and records cooldown", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      { type: "error", code: "service_unavailable", message: "temporary upstream failure" }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "retry-ok" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    const requestId = expectRequestIdHeader(response);
    expect(response.json().choices[0].message.content).toBe("retry-ok");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);
    expect(store.getUpstreamAccount("codex-pro-1")).toMatchObject({
      state: "active",
      cooldownUntil: firstAccount.cooldownUntil
    });
    expect(store.listRequestEvents({ limit: 5 })).toEqual([
      expect.objectContaining({
        requestId,
        upstreamAccountId: "codex-pro-2",
        status: "ok",
        errorCode: null,
        upstreamAttemptCount: 2,
        upstreamFailureRetryCount: 1,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        upstreamAttempts: [
          expect.objectContaining({
            index: 1,
            kind: "primary",
            purpose: "primary"
          }),
          expect.objectContaining({
            index: 2,
            kind: "stateless_retry",
            purpose: "failure_retry"
          })
        ]
      })
    ]);

    await app.close();
  });

  it("retries an incomplete upstream stream before any business output", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      {
        type: "error",
        code: "upstream_incomplete_stream",
        message: "The upstream stream ended early.",
        responseSummary: {
          upstreamHttpStatus: 200,
          rawResponseHash: "incomplete_hash",
          rawResponseChars: 234,
          terminationKind: "eof_before_terminal"
        }
      }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "retry-after-incomplete-ok" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe(
      "retry-after-incomplete-ok"
    );
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("returns HTTP 502 when an incomplete stream ends before the response starts", async () => {
    const account = testUpstreamAccount("codex-pro-1");
    const provider = new FakeProvider([
      {
        type: "error",
        code: "upstream_incomplete_stream",
        message: "The upstream stream ended early.",
        responseSummary: {
          upstreamHttpStatus: 200,
          terminationKind: "eof_before_terminal"
        }
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: account,
          provider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(502);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json().error).toMatchObject({
      code: "upstream_incomplete_stream",
      retryable: true,
      request_id: requestId
    });
    expect(response.payload).not.toContain("data:");
    expect(response.payload).not.toContain("[DONE]");
    expect(account.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("persists reauth_required outcome for a stateless provider failure", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const account = testUpstreamAccount("codex-pro-1");
    const provider = new FakeProvider([
      {
        type: "error",
        code: "provider_reauth_required",
        message: "reauthorization required"
      }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      sessionStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: account,
          provider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("provider_reauth_required");
    expect(account.state).toBe("reauth_required");
    expect(account.cooldownUntil).toBeInstanceOf(Date);
    expect(store.getUpstreamAccount("codex-pro-1")).toMatchObject({
      state: "reauth_required",
      cooldownUntil: account.cooldownUntil
    });

    await app.close();
  });

  it("honors the stateless retry cap when attempted accounts keep failing", async () => {
    const accounts = [
      testUpstreamAccount("codex-pro-1"),
      testUpstreamAccount("codex-pro-2"),
      testUpstreamAccount("codex-pro-3")
    ];
    const providers = accounts.map(
      () =>
        new FakeProvider([
          {
            type: "error",
            code: "service_unavailable",
            message: "temporary upstream failure"
          }
        ])
    );
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: accounts.map((account, index) => ({
        upstreamAccount: account,
        provider: providers[index],
        maxConcurrent: 1
      })),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("service_unavailable");
    expect(providers.map((provider) => provider.messages.length)).toEqual([1, 1, 0]);
    expect(accounts[0].cooldownUntil).toBeInstanceOf(Date);
    expect(accounts[1].cooldownUntil).toBeInstanceOf(Date);
    expect(accounts[2].cooldownUntil).toBeNull();

    await app.close();
  });

  it("marks upstream rate limiting in non-streaming OpenAI-compatible errors", async () => {
    const accounts = [
      testUpstreamAccount("codex-pro-1"),
      testUpstreamAccount("codex-pro-2")
    ];
    const providers = accounts.map(
      () =>
        new FakeProvider([
          { type: "error", code: "rate_limited", message: "upstream model rate limited" }
        ])
    );
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: accounts.map((account, index) => ({
        upstreamAccount: account,
        provider: providers[index],
        maxConcurrent: 1
      })),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(429);
    expect(response.json().error).toMatchObject({
      code: "rate_limited",
      request_id: requestId,
      retry_after_seconds: 120,
      limit_kind: null,
      rate_limit_origin: "upstream"
    });
    expect(response.headers["retry-after"]).toBe("120");
    expect(response.headers["x-gateway-rate-limit-origin"]).toBe("upstream");
    expect(providers.map((provider) => provider.messages.length)).toEqual([1, 1]);

    await app.close();
  });

  it("retries stateless streaming chat before the first business chunk", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      { type: "error", code: "rate_limited", message: "rate limited" }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "stream-retry-ok" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("stream-retry-ok");
    expect(response.payload).not.toContain("rate limited");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("retries a completed empty streaming response before the first business chunk", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      {
        type: "completed",
        responseSummary: {
          upstreamHttpStatus: 200,
          terminationKind: "done"
        }
      }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "stream-empty-retry-ok" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("stream-empty-retry-ok");
    expect(response.payload).not.toContain("upstream_empty_response");
    expect(response.payload).toContain("data: [DONE]");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("buffers tool calls so an incomplete attempt can fail over safely", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      {
        type: "tool_call",
        callId: "call_must_not_escape",
        name: "bash",
        arguments: { command: "touch must-not-run" }
      },
      {
        type: "error",
        code: "upstream_incomplete_stream",
        message: "The upstream stream ended early."
      }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "safe-retry-after-buffered-tool" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Create a file." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("safe-retry-after-buffered-tool");
    expect(response.payload).not.toContain("call_must_not_escape");
    expect(response.payload).not.toContain("touch must-not-run");
    expect(response.payload).toContain("data: [DONE]");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(1);

    await app.close();
  });

  it("ends a partial incomplete stream with one error frame and no done marker", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      { type: "message_delta", text: "partial-before-eof" }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "should-not-run" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("partial-before-eof");
    expect(response.payload).toContain('"code":"upstream_incomplete_stream"');
    expect(response.payload).toContain('"retryable":true');
    expect(response.payload).toContain(`"request_id":"${requestId}"`);
    expect(response.payload).not.toContain("data: [DONE]");
    expect(secondProvider.messages).toHaveLength(0);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it.each(["content_filter", "sensitive"])("does not retry or cool down %s streaming responses", async (finishReason) => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      {
        type: "completed",
        responseSummary: {
          finishReason,
          terminationKind: "finish_reason_and_done"
        }
      }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "should-not-run" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.payload).toContain('"code":"content_policy_violation"');
    expect(response.payload).toContain('"retryable":false');
    expect(response.payload).not.toContain("data: [DONE]");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(0);
    expect(firstAccount.cooldownUntil).toBeNull();

    await app.close();
  });

  it("honors the stateless streaming retry cap before the first business chunk", async () => {
    const accounts = [
      testUpstreamAccount("codex-pro-1"),
      testUpstreamAccount("codex-pro-2"),
      testUpstreamAccount("codex-pro-3")
    ];
    const providers = accounts.map(
      () =>
        new FakeProvider([
          {
            type: "error",
            code: "service_unavailable",
            message: "temporary upstream failure"
          }
        ])
    );
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: accounts.map((account, index) => ({
        upstreamAccount: account,
        provider: providers[index],
        maxConcurrent: 1
      })),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(503);
    expect(response.payload).toContain("service_unavailable");
    expect(providers.map((provider) => provider.messages.length)).toEqual([1, 1, 0]);
    expect(accounts[0].cooldownUntil).toBeInstanceOf(Date);
    expect(accounts[1].cooldownUntil).toBeInstanceOf(Date);
    expect(accounts[2].cooldownUntil).toBeNull();

    await app.close();
  });

  it("marks upstream rate limiting in OpenAI-compatible streaming errors", async () => {
    const accounts = [
      testUpstreamAccount("codex-pro-1"),
      testUpstreamAccount("codex-pro-2")
    ];
    const providers = accounts.map(
      () =>
        new FakeProvider([
          {
            type: "error",
            code: "rate_limited",
            message: "upstream model rate limited"
          }
        ])
    );
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: accounts.map((account, index) => ({
        upstreamAccount: account,
        provider: providers[index],
        maxConcurrent: 1
      })),
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(429);
    expect(response.payload).toContain('"code":"rate_limited"');
    expect(response.payload).toContain('"limit_kind":null');
    expect(response.payload).toContain('"rate_limit_origin":"upstream"');
    expect(response.payload).toContain(`"request_id":"${requestId}"`);
    expect(response.payload).toContain('"retry_after_seconds":120');
    expect(providers.map((provider) => provider.messages.length)).toEqual([1, 1]);

    await app.close();
  });

  it("does not retry stateless streaming chat after a business chunk is visible", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      { type: "message_delta", text: "partial" },
      { type: "error", code: "service_unavailable", message: "temporary upstream failure" }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "should-not-run" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("partial");
    expect(response.payload).toContain("service_unavailable");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(0);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("records cooldown for existing-session provider errors without failover", async () => {
    const firstAccount = testUpstreamAccount("codex-pro-1");
    const secondAccount = testUpstreamAccount("codex-pro-2");
    const firstProvider = new FakeProvider([
      { type: "error", code: "rate_limited", message: "sticky account limited" }
    ]);
    const secondProvider = new FakeProvider([
      { type: "message_delta", text: "should-not-run" },
      { type: "completed", providerSessionRef: "provider_thread_2" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      upstreamAccounts: [
        {
          upstreamAccount: firstAccount,
          provider: firstProvider,
          maxConcurrent: 1
        },
        {
          upstreamAccount: secondAccount,
          provider: secondProvider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    const sessionId = created.json().session.id as string;
    const streamed = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "first" }
    });

    expect(streamed.statusCode).toBe(200);
    expect(streamed.payload).toContain("sticky account limited");
    expect(firstProvider.messages).toHaveLength(1);
    expect(secondProvider.messages).toHaveLength(0);
    expect(firstAccount.cooldownUntil).toBeInstanceOf(Date);

    await app.close();
  });

  it("records the selected upstream account in request events", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const provider = new FakeProvider([
      { type: "message_delta", text: "ok" },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      sessionStore: store,
      observationStore: store,
      upstreamAccounts: [
        {
          upstreamAccount: testUpstreamAccount("codex-pro-1"),
          provider,
          maxConcurrent: 1
        }
      ],
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer secret" },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(provider.messages).toHaveLength(1);
    const events = store.listRequestEvents({ limit: 5 });
    expect(events).toHaveLength(1);
    expect(events[0].upstreamAccountId).toBe(provider.messages[0].upstreamAccount.id);

    await app.close();
  });

  it("uses stored upstream account state instead of config initialState", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-upstream-pool-"));
    const configPath = path.join(dir, "upstream-accounts.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        accounts: [
          {
            id: "codex-pro-1",
            label: "Codex Pro 1",
            provider: "openai-codex",
            codexHome: path.join(dir, "codex-home-pro-1"),
            enabled: true,
            initialState: "active",
            weight: 1,
            maxConcurrent: 1
          }
        ]
      })
    );
    const store = createSqliteStore({ path: ":memory:" });
    store.upsertUpstreamAccount(testUpstreamAccount("codex-pro-1", { state: "disabled" }));

    const previousPool = process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
    process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON = configPath;
    const app = buildGateway({
      accessToken: "secret",
      authMode: "dev",
      sessionStore: store,
      logger: false
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/sessions",
        headers: { authorization: "Bearer secret" }
      });

      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe("subscription_unavailable");
    } finally {
      await app.close();
      if (previousPool === undefined) {
        delete process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON;
      } else {
        process.env.GATEWAY_UPSTREAM_ACCOUNTS_JSON = previousPool;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns invalid_request for an empty message", async () => {
    const app = buildGateway({
      accessToken: "secret",
      provider: new FakeProvider(),
      logger: false
    });
    const headers = { authorization: "Bearer secret" };

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers
    });
    const sessionId = created.json().session.id as string;

    const response = await app.inject({
      method: "POST",
      url: `/sessions/${sessionId}/messages`,
      headers,
      payload: { message: "" }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_request");

    await app.close();
  });

  it("hides sessions that belong to a different subject", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-subject-"));
    const dbPath = path.join(dir, "gateway.db");
    const headers = { authorization: "Bearer secret" };

    try {
      const first = buildGateway({
        authMode: "dev",
        accessToken: "secret",
        provider: new FakeProvider(),
        sessionStore: createSqliteStore({ path: dbPath }),
        logger: false
      });

      const created = await first.inject({
        method: "POST",
        url: "/sessions",
        headers
      });
      const sessionId = created.json().session.id as string;
      await first.close();

      const second = buildGateway({
        authMode: "dev",
        accessToken: "secret",
        provider: new FakeProvider(),
        sessionStore: createSqliteStore({ path: dbPath }),
        subject: {
          id: "subj_other",
          label: "Other",
          state: "active",
          createdAt: new Date("2026-01-01T00:00:00Z")
        },
        logger: false
      });

      const hidden = await second.inject({
        method: "POST",
        url: `/sessions/${sessionId}/messages`,
        headers,
        payload: { message: "hello" }
      });

      expect(hidden.statusCode).toBe(404);
      expect(hidden.json().error.code).toBe("session_not_found");

      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("authenticates requests with sqlite-backed access credentials", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Integration token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const rejected = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: "Bearer wrong" }
    });
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json().error.code).toBe("invalid_credential");

    const accepted = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: `Bearer ${issued.token}` }
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      credential: {
        prefix: `cgw.${issued.record.prefix}`,
        scope: "code",
        expires_at: "2030-02-01T00:00:00.000Z"
      },
      subject: {
        id: "subj_dev"
      }
    });

    await app.close();
  });

  it("rejects revoked sqlite-backed access credentials", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Revoked token",
      scope: "code",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.revokeAccessCredentialByPrefix(issued.record.prefix, new Date("2026-01-02T00:00:00Z"));
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: `Bearer ${issued.token}` }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("revoked_credential");

    await app.close();
  });

  it("rejects API keys that belong to a disabled user", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "alice",
      label: "Alice token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "alice",
      label: "Alice",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.setSubjectState("alice", "disabled");
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: { authorization: `Bearer ${issued.token}` }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("invalid_credential");

    await app.close();
  });

  it("rate-limits sqlite-backed access credentials", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Rate limited token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 1,
        requestsPerDay: null,
        concurrentRequests: 1
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const first = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    expect(second.statusCode).toBe(429);
    expect(second.json().error).toMatchObject({
      code: "rate_limited",
      request_id: expect.any(String),
      retry_after_seconds: expect.any(Number),
      limit_kind: "request_minute",
      rate_limit_origin: "gateway",
      limit: {
        scope: "credential",
        window: "minute",
        maximum: 1,
        used: 1,
        requested: 1
      }
    });
    expect(second.headers["retry-after"]).toMatch(/^\d+$/);
    expect(second.headers["x-gateway-limit-kind"]).toBe("request_minute");
    expect(second.headers["x-gateway-rate-limit-origin"]).toBe("gateway");

    await app.close();
  });

  it("records request events for credential traffic and rate limits", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Observed token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 1,
        requestsPerDay: null,
        concurrentRequests: 1
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const first = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers
    });
    const firstRequestId = expectRequestIdHeader(first);
    const limited = await app.inject({
      method: "GET",
      url: "/gateway/status",
      headers: {
        ...headers,
        "x-medcode-client-session-id": "ses_rate_limit_test",
        "x-medcode-client-turn-id": "msg_rate_limit_test",
        "x-medcode-client-turn-code": "T:RATE1"
      }
    });
    expect(limited.statusCode).toBe(429);

    const events = store.listRequestEvents({ credentialId: issued.record.id });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.requestId)).toContain(firstRequestId);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          credentialId: issued.record.id,
          subjectId: "subj_dev",
          scope: "code",
          status: "ok",
          errorCode: null,
          rateLimited: false,
          upstreamAttemptCount: 0,
          upstreamFailureRetryCount: 0,
          upstreamRecoveryAttemptCount: 0,
          upstreamUnclassifiedAdditionalAttemptCount: 0
        }),
        expect.objectContaining({
          credentialId: issued.record.id,
          subjectId: "subj_dev",
          scope: "code",
          status: "error",
          errorCode: "rate_limited",
          rateLimited: true,
          limitKind: "request_minute",
          clientSessionId: "ses_rate_limit_test",
          clientTurnId: "msg_rate_limit_test",
          turnCode: "T:RATE1",
          upstreamAttemptCount: 0,
          upstreamFailureOrigin: null,
          upstreamFailureKind: null,
          upstreamFailureRetryCount: 0,
          upstreamRecoveryAttemptCount: 0,
          upstreamUnclassifiedAdditionalAttemptCount: 0,
          usageSource: "none"
        })
      ])
    );
    expect(events.every((event) => event.durationMs !== null)).toBe(true);
    expect(events.every((event) => event.firstByteMs !== null)).toBe(true);

    await app.close();
  });

  it("records provider token usage in request observations", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Observed usage token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider([
      { type: "message_delta", text: "ok" },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          cachedPromptTokens: 4
        }
      }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${issued.token}` },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(200);
    expect(store.listRequestEvents({ credentialId: issued.record.id })).toEqual([
      expect.objectContaining({
        requestId,
        credentialId: issued.record.id,
        publicModelId: "medcode",
        upstreamRuntime: "codex",
        upstreamModel: "gpt-5.6-sol",
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12,
        cachedPromptTokens: 4,
        estimatedTokens: null,
        gatewayEstimatedPromptTokens: expect.any(Number),
        gatewayPromptEstimateMethod: "utf16_chars_div_3_v1",
        modelContextTokens: 400_000,
        modelMaxOutputTokens: 128_000,
        activeToolCount: 0,
        clientToolMode: "none",
        toolLoopGuard: expect.objectContaining({
          assessmentStatus: "not_assessed",
          assessmentReason: "client_turn_id_unavailable",
          decision: "not_assessed"
        }),
        usageSource: "provider",
        upstreamAttemptCount: 1,
        upstreamFailureRetryCount: 0,
        upstreamRecoveryAttemptCount: 0,
        upstreamUnclassifiedAdditionalAttemptCount: 0,
        upstreamAttempts: [
          expect.objectContaining({
            index: 1,
            purpose: "primary"
          })
        ]
      })
    ]);

    await app.close();
  });

  it("counts three normal client tool-loop requests as three model calls, not retries", async () => {
    const { store, headers } = createCredentialBackedStore();
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [{ name: "lookup", arguments: { query: "evidence" } }]
        })
      },
      { type: "completed", providerSessionRef: "provider_tool_loop" }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      observationStore: store,
      logger: false
    });
    const turnHeaders = {
      ...headers,
      "x-medcode-client-turn-id": "msg_tool_loop_1",
      "x-medcode-client-message-id": "msg_tool_loop_1",
      "x-medcode-client-session-id": "ses_tool_loop_1"
    };

    for (let round = 1; round <= 3; round += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: turnHeaders,
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: `tool loop round ${round}` }],
          tools: [
            {
              type: "function",
              function: {
                name: "lookup",
                parameters: {
                  type: "object",
                  properties: { query: { type: "string" } },
                  required: ["query"],
                  additionalProperties: false
                }
              }
            }
          ]
        }
      });
      expect(response.statusCode).toBe(200);
    }

    const events = store.listRequestEvents({
      clientMessageIds: ["msg_tool_loop_1"],
      limit: 10
    });
    expect(events).toHaveLength(3);
    expect(new Set(events.map((event) => event.requestId)).size).toBe(3);
    expect(provider.messages).toHaveLength(3);
    expect(events.map((event) => event.upstreamAttemptCount)).toEqual([1, 1, 1]);
    expect(events.reduce((sum, event) => sum + (event.upstreamAttemptCount ?? 0), 0)).toBe(3);
    expect(events.reduce((sum, event) => sum + (event.upstreamFailureRetryCount ?? 0), 0)).toBe(0);
    expect(events.reduce((sum, event) => sum + (event.upstreamRecoveryAttemptCount ?? 0), 0)).toBe(0);
    expect(
      events.map((event) => ({
        kind: event.upstreamAttempts?.[0]?.kind,
        purpose: event.upstreamAttempts?.[0]?.purpose
      }))
    ).toEqual([
      { kind: "strict_initial", purpose: "primary" },
      { kind: "strict_initial", purpose: "primary" },
      { kind: "strict_initial", purpose: "primary" }
    ]);

    const usage = store.reportRequestUsage({
      since: new Date("2020-01-01T00:00:00Z"),
      until: new Date("2030-01-01T00:00:00Z")
    });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      requests: 3,
      modelCallRequests: 3,
      upstreamAttempts: 3,
      failureRetries: 0,
      recoveryAttempts: 0,
      unclassifiedAdditionalAttempts: 0
    });

    await app.close();
  });

  it("keeps legacy medcode streaming and strict tools on Codex runtime with observations", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Legacy medcode compatibility token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "medevidence",
              arguments: { question: "What evidence supports aspirin after MI?" }
            }
          ]
        })
      },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 20,
          completionTokens: 3,
          totalTokens: 23
        }
      }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      observationStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const streamed = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        stream: true,
        messages: [{ role: "user", content: "Say ok." }]
      }
    });
    const strict = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Answer with evidence." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ],
        tool_choice: "required"
      }
    });

    expect(streamed.statusCode).toBe(200);
    expect(streamed.payload).toContain("data: [DONE]");
    expect(strict.statusCode).toBe(200);
    expect(strict.json().choices[0].finish_reason).toBe("tool_calls");
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages.every((message) => message.upstreamAccount.provider === "openai-codex")).toBe(true);
    expect(store.listRequestEvents({ credentialId: issued.record.id })).toEqual([
      expect.objectContaining({
        publicModelId: "medcode",
        upstreamRuntime: "codex",
        upstreamModel: "gpt-5.6-sol",
        provider: "openai-codex",
        status: "ok",
        totalTokens: 23,
        usageSource: "provider"
      }),
      expect.objectContaining({
        publicModelId: "medcode",
        upstreamRuntime: "codex",
        upstreamModel: "gpt-5.6-sol",
        provider: "openai-codex",
        status: "ok",
        totalTokens: 23,
        usageSource: "provider"
      })
    ]);

    await app.close();
  });

  it("keeps credentials without token policy usable and records soft-write usage", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Legacy usage token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider([
      { type: "message_delta", text: "ok" },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12
        }
      }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).not.toHaveProperty("token_usage");

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(provider.messages).toHaveLength(1);
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const reservations = limiter.listReservations({
      subjectId: "subj_dev",
      includeFinalized: true
    });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({
      kind: "soft_write",
      reservedTokens: 0,
      finalTotalTokens: 12,
      finalUsageSource: "soft_write"
    });
    expect(store.listRequestEvents({ credentialId: issued.record.id })[0]).toMatchObject({
      reservationId: reservations[0].id,
      totalTokens: 12,
      usageSource: "provider"
    });

    await app.close();
  });

  it("keeps Free alongside a Billing purchase and splits actual Chat/Responses usage in both transport modes", async () => {
    const upstream = await startOpenAICompatibleSseServer((_request, _body, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"delta":{"content":"quota success"},"finish_reason":"stop"}],"usage":{"prompt_tokens":18000,"completion_tokens":2000,"total_tokens":20000}}\n\ndata: [DONE]\n\n');
    });
    const config = goldencodePoolConfig();
    config.pool.members = config.pool.members.filter((member) => member.runtime === "tencent");
    try { await withTemporaryEnv({
      MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({ goldencode: config }),
      MEDCODE_TENCENT_TOKENHUB_API_KEY: "synthetic", MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl
    }, async () => {
    const { store, issued } = createCredentialBackedStore();
    const now = new Date("2026-09-10T10:00:00Z");
    const policy = { ...unrestrictedTokenPolicy(), tokensPerMinute: 300_000 };
    store.createPlan({ id: "plan_free_daily_10k_v1", displayName: "Free", scopeAllowlist: ["code"],
      policy: { ...policy, tokensPerDay: 10_000 } });
    store.createPlan({ id: "plan_paid_monthly_v1", displayName: "Monthly", scopeAllowlist: ["code"],
      policy: { ...policy, tokensPerDay: 100_000, tokensPerMonth: 200_000 } });
    const free = store.grantEntitlement({ subjectId: "subj_dev", planId: "plan_free_daily_10k_v1", periodKind: "unlimited", now });
    const provider = new FakeProvider([{ type: "message_delta", text: "quota success" },
      { type: "completed", providerSessionRef: "quota_thread", usage: { promptTokens: 18_000, completionTokens: 2_000, totalTokens: 20_000 } }]);
    const app = buildGateway({ authMode: "credential", provider, sessionStore: store, observationStore: store,
      billingAdminToken: "billing-admin-token-1234567890", now: () => now, logger: false });
    try {
      const purchase = await app.inject({ method: "POST", url: "/gateway/admin/billing/v1/entitlement-events",
        headers: { authorization: "Bearer billing-admin-token-1234567890", "Idempotency-Key": "medevidence_billing:quota:purchase" },
        payload: { provider: "medevidence_billing", external_order_id: "quota_order", event_type: "purchase", apply_mode: "apply",
          subject_id: "subj_dev", plan_id: "plan_paid_monthly_v1", period_kind: "monthly", period_start: now.toISOString(),
          period_end: "2026-10-10T10:00:00Z", replace_current: true } });
      expect(purchase.statusCode, purchase.body).toBe(200);
      expect(purchase.json().cancelled_entitlement_ids).not.toContain(free.id);
      const billingState = await app.inject({ method: "GET", url: "/gateway/admin/billing/v1/users/subj_dev/entitlements",
        headers: { authorization: "Bearer billing-admin-token-1234567890" } });
      expect(billingState.statusCode).toBe(200);
      expect(billingState.json()).toMatchObject({ current: { plan_id: "plan_paid_monthly_v1" }, free_allowance: { id: free.id }, history: [] });
      const headers = { authorization: `Bearer ${issued.token}` };
      for (const url of ["/v1/chat/completions", "/v1/responses"]) {
        for (const stream of [false, true]) {
          const response = await app.inject({ method: "POST", url, headers, payload: url.endsWith("responses")
            ? { model: "goldencode", input: "Say ok.", stream }
            : { model: "goldencode", messages: [{ role: "user", content: "Say ok." }], stream } });
          expect(response.statusCode, response.body).toBe(200);
          expect(response.body).toContain("quota success");
          const events = store.listRequestEvents({ requestId: String(response.headers["x-request-id"]) });
          expect(events).toHaveLength(1);
          expect(events[0].totalTokens).toBe(20_000);
        }
      }
      const current = await app.inject({ method: "GET", url: "/gateway/credentials/current", headers });
      expect(current.statusCode).toBe(200);
      expect(current.json()).toMatchObject({ plan: { display_name: "Monthly" }, token_usage: {
        accounting_mode: "free_then_paid_v1", day: { used: 70_000 }, month: { used: 70_000 },
        free_allowance: { entitlement_id: free.id, day: { used: 10_000, remaining: 0 } }
      } });
      expect(current.body).not.toContain("free_policy_snapshot_json");
      expect(current.body).not.toContain("missingUsageCharge");
    } finally { await app.close(); }
    }); } finally { await upstream.close(); }
  });

  it("uses active plan entitlements for token budgets without exposing internal charge fields", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Entitled credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_pro_v1",
      displayName: "Pro",
      scopeAllowlist: ["code"],
      policy: {
        tokensPerMinute: 1_000,
        tokensPerDay: 10_000,
        tokensPerMonth: null,
    tokensTotal: null,
        maxPromptTokensPerRequest: 500,
        maxTotalTokensPerRequest: 1_000,
        reserveTokensPerRequest: 100,
        missingUsageCharge: "reserve"
      },
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_pro_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const provider = new FakeProvider([
      { type: "message_delta", text: "ok" },
      {
        type: "completed",
        providerSessionRef: "provider_thread_1",
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12
        }
      }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      plan: {
        display_name: "Pro",
        scope_allowlist: ["code"]
      },
      entitlement: {
        period_kind: "unlimited",
        period_end: null,
        state: "active"
      },
      credential: {
        token: {
          tokensPerMinute: 600_000,
          tokensPerDay: 10_000,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: 500,
          maxTotalTokensPerRequest: 1_000
        }
      },
      token_usage: {
        source: "entitlement",
        day: {
          limit: 10_000,
          used: 0,
          reserved: 0,
          remaining: 10_000
        }
      }
    });
    expect(JSON.stringify(current.json())).not.toContain("reserveTokensPerRequest");
    expect(JSON.stringify(current.json())).not.toContain("missingUsageCharge");

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    const limiter = createSqliteTokenBudgetLimiter({ db: store.database });
    const reservations = limiter.listReservations({
      subjectId: "subj_dev",
      includeFinalized: true
    });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({
      kind: "reservation",
      entitlementId: entitlement.id,
      finalTotalTokens: 12,
      finalUsageSource: "provider"
    });

    await app.close();
  });

  it("shows inactive entitlement state on current credential validation without token fallback", async () => {
    const cases = [
      { state: "expired", reason: undefined },
      { state: "paused", reason: "paused" },
      { state: "cancelled", reason: "cancelled" }
    ] as const;

    for (const item of cases) {
      const store = createSqliteStore({ path: ":memory:" });
      const issued = issueAccessCredential({
        subjectId: "subj_dev",
        label: `${item.state} entitlement credential`,
        scope: "code",
        expiresAt: new Date("2030-02-01T00:00:00Z"),
        now: new Date("2026-01-01T00:00:00Z"),
        rate: {
          requestsPerMinute: 30,
          requestsPerDay: null,
          concurrentRequests: 1,
          token: {
            tokensPerMinute: 1,
            tokensPerDay: 1,
            tokensPerMonth: null,
    tokensTotal: null,
            maxPromptTokensPerRequest: null,
            maxTotalTokensPerRequest: null,
            reserveTokensPerRequest: 10,
            missingUsageCharge: "reserve"
          }
        }
      });
      store.upsertSubject({
        id: "subj_dev",
        label: "Credential Subject",
        state: "active",
        createdAt: new Date("2026-01-01T00:00:00Z")
      });
      store.insertAccessCredential(issued.record);
      store.createPlan({
        id: `plan_${item.state}_v1`,
        displayName: "Trial",
        scopeAllowlist: ["code"],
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
        now: new Date("2026-01-01T00:00:00Z")
      });
      const entitlement = store.grantEntitlement({
        subjectId: "subj_dev",
        planId: `plan_${item.state}_v1`,
        periodKind: item.state === "expired" ? "one_off" : "unlimited",
        periodStart:
          item.state === "expired" ? new Date("2000-01-01T00:00:00Z") : undefined,
        periodEnd:
          item.state === "expired" ? new Date("2000-01-02T00:00:00Z") : undefined,
        now: new Date("2026-01-01T00:00:00Z")
      });
      if (item.state === "paused") {
        store.pauseEntitlement({ id: entitlement.id });
      }
      if (item.state === "cancelled") {
        store.cancelEntitlement({ id: entitlement.id, reason: "test" });
      }

      const app = buildGateway({
        authMode: "credential",
        provider: new FakeProvider(),
        sessionStore: store,
        logger: false
      });
      const current = await app.inject({
        method: "GET",
        url: "/gateway/credentials/current",
        headers: { authorization: `Bearer ${issued.token}` }
      });
      const body = current.json();

      expect(current.statusCode).toBe(200);
      expect(body).toMatchObject({
        plan: {
          display_name: "Trial",
          scope_allowlist: ["code"]
        },
        entitlement: {
          period_kind: item.state === "expired" ? "one_off" : "unlimited",
          state: item.state,
          ...(item.reason ? { reason: item.reason } : {})
        }
      });
      expect(body.credential).not.toHaveProperty("token");
      expect(body).not.toHaveProperty("token_usage");
      expect(JSON.stringify(body)).not.toContain("reserveTokensPerRequest");
      expect(JSON.stringify(body)).not.toContain("missingUsageCharge");

      await app.close();
    }
  });

  it("pauses the current subscription through a client credential", async () => {
    const { store, headers } = createCredentialBackedStore();
    store.createPlan({
      id: "plan_client_pause_v1",
      displayName: "Client Pause Plan",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_client_pause_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      now: () => new Date("2026-01-02T00:00:00Z"),
      logger: false
    });

    const paused = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers,
      payload: { reason: "client requested pause" }
    });
    expectRequestIdHeader(paused);
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({
      paused: true,
      already_paused: false,
      subject: {
        id: "subj_dev"
      },
      plan: {
        display_name: "Client Pause Plan",
        scope_allowlist: ["code"]
      },
      entitlement: {
        period_kind: "unlimited",
        period_end: null,
        state: "paused",
        reason: "paused"
      }
    });
    expect(store.getEntitlement(entitlement.id)?.state).toBe("paused");

    const replay = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      paused: true,
      already_paused: true,
      entitlement: {
        state: "paused",
        reason: "paused"
      }
    });

    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      entitlement: {
        state: "paused",
        reason: "paused"
      }
    });
    expect(current.json().credential).not.toHaveProperty("token");

    await app.close();
  });

  it("pauses the current subscription directly with a unified client key", async () => {
    const { store, issued } = createCredentialBackedStore();
    const unified = issueUnifiedClientKey({
      subjectId: "subj_dev",
      label: "Desktop unified key",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      codexCredentialId: issued.record.id,
      codexCredentialPrefix: issued.record.prefix,
      codexKeyCiphertext: encryptSecret(issued.token, "pause-unified-test-secret"),
      medevidenceKeyCiphertext: encryptSecret(
        "mev2_live_pause_test_secret",
        "pause-unified-test-secret"
      ),
      medevidenceKeyPrefix: "mev2_live_pause",
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.insertUnifiedClientKey(unified.record);
    store.createPlan({
      id: "plan_client_pause_unified_v1",
      displayName: "Unified Client Pause Plan",
      scopeAllowlist: ["code"],
      policy: unrestrictedTokenPolicy(),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_client_pause_unified_v1",
      periodKind: "unlimited",
      now: new Date("2026-01-01T00:00:00Z")
    });
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      now: () => new Date("2026-01-02T00:00:00Z"),
      logger: false
    });
    const headers = { authorization: `Bearer ${unified.token}` };

    const paused = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers,
      payload: { reason: "user requested pause" }
    });

    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({
      paused: true,
      already_paused: false,
      subject: {
        id: "subj_dev"
      },
      plan: {
        display_name: "Unified Client Pause Plan",
        scope_allowlist: ["code"]
      },
      entitlement: {
        period_kind: "unlimited",
        period_end: null,
        state: "paused",
        reason: "paused"
      }
    });
    expect(store.getEntitlement(entitlement.id)?.state).toBe("paused");
    expect(store.listRequestEvents({ credentialId: issued.record.id, limit: 1 })).toEqual([
      expect.objectContaining({
        subjectId: "subj_dev",
        status: "ok",
        errorCode: null
      })
    ]);

    const replay = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      paused: true,
      already_paused: true,
      entitlement: {
        state: "paused",
        reason: "paused"
      }
    });

    const current = await app.inject({
      method: "GET",
      url: "/gateway/credentials/current",
      headers
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      valid: true,
      subject: { id: "subj_dev" },
      credential: { prefix: `cgw.${issued.record.prefix}` }
    });

    await app.close();
  });

  it("rejects client subscription pause without an active entitlement", async () => {
    const { store, headers } = createCredentialBackedStore();
    const app = buildGateway({
      authMode: "credential",
      provider: new FakeProvider(),
      sessionStore: store,
      logger: false
    });

    const missing = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("entitlement_not_found");

    const crossSubject = await app.inject({
      method: "POST",
      url: "/gateway/billing/v1/subscription/pause",
      headers,
      payload: { subject_id: "other" }
    });
    expect(crossSubject.statusCode).toBe(400);
    expect(crossSubject.json().error.code).toBe("invalid_request");

    await app.close();
  });

  it("rejects legacy users only when entitlement enforcement is enabled", async () => {
    const previousRequireEntitlement = process.env.GATEWAY_REQUIRE_ENTITLEMENT;
    process.env.GATEWAY_REQUIRE_ENTITLEMENT = "1";
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Legacy strict credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider();
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${issued.token}` },
        payload: {
          model: "medcode",
          messages: [{ role: "user", content: "Say ok." }]
        }
      });

      expect(response.statusCode).toBe(402);
      expect(response.json().error.code).toBe("plan_inactive");
      expect(provider.messages).toHaveLength(0);
    } finally {
      if (previousRequireEntitlement === undefined) {
        delete process.env.GATEWAY_REQUIRE_ENTITLEMENT;
      } else {
        process.env.GATEWAY_REQUIRE_ENTITLEMENT = previousRequireEntitlement;
      }
      await app.close();
    }
  });

  it("does not fall back to legacy token handling after an entitlement expires", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Expired entitlement credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    store.createPlan({
      id: "plan_trial_v1",
      displayName: "Trial",
      scopeAllowlist: ["code"],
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
      now: new Date("2026-01-01T00:00:00Z")
    });
    const entitlement = store.grantEntitlement({
      subjectId: "subj_dev",
      planId: "plan_trial_v1",
      periodKind: "one_off",
      periodStart: new Date("2000-01-01T00:00:00Z"),
      periodEnd: new Date("2000-01-02T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    const provider = new FakeProvider();
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${issued.token}` },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(402);
    expect(response.json().error.code).toBe("plan_expired");
    expect(provider.messages).toHaveLength(0);
    expect(store.getEntitlement(entitlement.id)?.state).toBe("expired");

    await app.close();
  });

  it("blocks only credentials with token policy when token budget is exceeded", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Token limited credential",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 30,
        requestsPerDay: null,
        concurrentRequests: 1,
        token: {
          tokensPerMinute: null,
          tokensPerDay: null,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: null,
          maxTotalTokensPerRequest: 10,
          reserveTokensPerRequest: 100,
          missingUsageCharge: "reserve"
        }
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider();
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${issued.token}` },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(429);
    expect(response.json().error).toMatchObject({
      code: "rate_limited",
      request_id: expect.any(String),
      retry_after_seconds: null,
      limit_kind: "token_request_total",
      rate_limit_origin: "gateway",
      limit: {
        scope: "request",
        window: "request",
        maximum: 10,
        used: 0,
        requested: expect.any(Number)
      }
    });
    expect(response.headers["x-gateway-limit-kind"]).toBe("token_request_total");
    expect(provider.messages).toHaveLength(0);
    expect(store.listRequestEvents({ credentialId: issued.record.id })).toEqual([
      expect.objectContaining({
        status: "error",
        errorCode: "rate_limited",
        rateLimited: true,
        limitKind: "token_request_total",
        reservationId: null
      })
    ]);

    await app.close();
  });

  it("records reserve token finalize source when provider usage is missing", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Reserve usage token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z"),
      rate: {
        requestsPerMinute: 30,
        requestsPerDay: null,
        concurrentRequests: 1,
        token: {
          tokensPerMinute: null,
          tokensPerDay: null,
          tokensPerMonth: null,
    tokensTotal: null,
          maxPromptTokensPerRequest: null,
          maxTotalTokensPerRequest: null,
          reserveTokensPerRequest: 100,
          missingUsageCharge: "reserve"
        }
      }
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider([
      { type: "message_delta", text: "ok" },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${issued.token}` },
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Say ok." }]
      }
    });

    expect(response.statusCode).toBe(200);
    const events = store.listRequestEvents({ credentialId: issued.record.id });
    expect(events).toEqual([
      expect.objectContaining({
        usageSource: "reserve",
        promptTokens: null,
        totalTokens: null
      })
    ]);
    expect(events[0].estimatedTokens).toBeGreaterThanOrEqual(100);

    await app.close();
  });

  it("records strict tool validation failures in request observations", async () => {
    const store = createSqliteStore({ path: ":memory:" });
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: "Strict validation observed token",
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    store.upsertSubject({
      id: "subj_dev",
      label: "Credential Subject",
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00Z")
    });
    store.insertAccessCredential(issued.record);
    const provider = new FakeProvider([
      {
        type: "message_delta",
        text: JSON.stringify({
          type: "tool_calls",
          tool_calls: [
            {
              name: "shell",
              arguments: { command: "ls" }
            }
          ]
        })
      },
      { type: "completed", providerSessionRef: "provider_thread_1" }
    ]);
    const app = buildGateway({
      authMode: "credential",
      provider,
      sessionStore: store,
      logger: false
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers,
      payload: {
        model: "medcode",
        messages: [{ role: "user", content: "Use a medical evidence tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "medevidence",
              parameters: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
                additionalProperties: false
              }
            }
          }
        ]
      }
    });
    const requestId = expectRequestIdHeader(response);

    expect(response.statusCode).toBe(502);
    const events = store.listRequestEvents({ credentialId: issued.record.id });
    expect(events).toEqual([
      expect.objectContaining({
        requestId,
        credentialId: issued.record.id,
        subjectId: "subj_dev",
        scope: "code",
        status: "error",
        errorCode: "tool_call_validation_failed",
        rateLimited: false
      })
    ]);

    await app.close();
  });

  it("can persist sessions through the sqlite store", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-gateway-app-"));
    const dbPath = path.join(dir, "gateway.db");
    const headers = { authorization: "Bearer secret" };

    try {
      const first = buildGateway({
        authMode: "dev",
        accessToken: "secret",
        provider: new FakeProvider(),
        sessionStore: createSqliteStore({ path: dbPath }),
        logger: false
      });

      const created = await first.inject({
        method: "POST",
        url: "/sessions",
        headers
      });
      const sessionId = created.json().session.id as string;

      await first.inject({
        method: "POST",
        url: `/sessions/${sessionId}/messages`,
        headers,
        payload: { message: "persist" }
      });
      await first.close();

      const second = buildGateway({
        authMode: "dev",
        accessToken: "secret",
        provider: new FakeProvider(),
        sessionStore: createSqliteStore({ path: dbPath }),
        logger: false
      });

      const listed = await second.inject({
        method: "GET",
        url: "/sessions",
        headers
      });

      expect(listed.statusCode).toBe(200);
      expect(listed.json().sessions).toMatchObject([
        {
          id: sessionId,
          provider_session_ref: "provider_thread_1"
        }
      ]);

      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function parseOpenAISseData(payload: string): unknown[] {
  return payload
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice("data: ".length))
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data) as unknown);
}

function parseResponsesSseData(payload: string): unknown[] {
  return payload
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length))
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data) as unknown);
}

function expectRequestIdHeader(response: { headers: Record<string, unknown> }): string {
  const value = response.headers["x-request-id"];
  const requestId = Array.isArray(value) ? value[0] : value;
  expect(typeof requestId).toBe("string");
  expect(requestId).toMatch(/^req-/);
  return requestId as string;
}

function testUpstreamAccount(id: string, overrides: Partial<UpstreamAccount> = {}): UpstreamAccount {
  return {
    id,
    provider: "openai-codex",
    label: id,
    credentialRef: `CODEX_HOME:${id}`,
    imageApiKeyEnv: overrides.imageApiKeyEnv ?? null,
    state: overrides.state ?? "active",
    lastUsedAt: overrides.lastUsedAt ?? null,
    cooldownUntil: overrides.cooldownUntil ?? null
  };
}

function issueCredentialForHrwAccount(accountId: string, accountIds: string[]) {
  for (let i = 0; i < 200; i += 1) {
    const issued = issueAccessCredential({
      subjectId: "subj_dev",
      label: `Affinity credential ${i}`,
      scope: "code",
      expiresAt: new Date("2030-02-01T00:00:00Z"),
      now: new Date("2026-01-01T00:00:00Z")
    });
    if (hrwAccountForKey(issued.record.id, accountIds) === accountId) {
      return issued;
    }
  }
  throw new Error(`Could not issue a test credential for ${accountId}.`);
}

async function runVisionRecoveryFixture(options: {
  url?: string; stream?: boolean; tools?: boolean; failures: number; status?: number;
  inBandError?: boolean; visionRuntime?: "xai" | "tiankuan";
  visionPool?: "both" | "tencent"; primary?: "tencent" | "tiankuan";
  partial?: boolean; hang?: boolean; timeoutMs?: number; optIn?: boolean; retryAfter?: string; firstInvalidTool?: boolean; images?: number;
}, check: (value: { response: Awaited<ReturnType<ReturnType<typeof buildGateway>["inject"]>>;
  calls: number; wire: Record<string, unknown>[]; events: ReturnType<ReturnType<typeof createSqliteStore>["listRequestEvents"]>; capabilities: unknown }) => void) {
  let calls = 0;
  const wire: Record<string, unknown>[] = [];
  const upstream = await startOpenAICompatibleSseServer((_request, _body, response) => {
    calls += 1;
    wire.push(JSON.parse(_body));
    const badTool = calls === 1 && options.firstInvalidTool;
    if (options.hang) return;
    if (calls <= options.failures && !badTool) {
      if (options.partial) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        response.end(`data: ${JSON.stringify({ error: { status: options.status ?? 500, message: "synthetic" } })}\n\n`);
      } else if (options.inBandError) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ error: { code: String(options.status ?? 500), message: "synthetic-private-body" } })}\n\n`);
      } else {
        response.writeHead(options.status ?? 500, { "content-type": "application/json",
          ...(options.retryAfter !== undefined ? { "retry-after": options.retryAfter } : {}) });
        response.end(options.status === 413 ? "<html>413 Request Entity Too Large synthetic-private-body</html>" : '{"error":"synthetic"}');
      }
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: options.tools ? {
      tool_calls: [{ index: 0, id: "call_inspect", type: "function", function: { name: "inspect_chart", arguments: badTool ? '{"value":"invalid"}' : '{"value":1}' } }]
    } : { content: "vision recovered" }, finish_reason: options.tools ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const config = goldencodePoolConfig();
  config.pool.requireAllMembers = false;
  const visionPool = {
    members: ["tencent", "tiankuan"].map(runtime => ({ id: `vision-${runtime}`, runtime,
      upstreamModel: `deepseek-${runtime}`, enabled: runtime === "tencent" || options.visionPool === "both" }))
  };
  const sessions = Array.from({ length: 100 }, (_, i) => `vision-session-${i}`);
  const session = sessions.find(value => hrwAccountForKey(`client_session:${value}`,
    visionPool.members.map(member => member.id)) === `vision-${options.primary ?? "tencent"}`)!;
  try {
    await withTemporaryEnv({
      MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({ goldencode: { ...config,
        vision: options.visionPool ? { runtime: "pool", pool: visionPool, contextWindow: 200000, maxOutputTokens: 128000 }
          : { runtime: options.visionRuntime ?? "xai", upstreamModel: options.visionRuntime === "tiankuan" ? "deepseek-v4.1-flash" : "grok-4.5", contextWindow: 200000, maxOutputTokens: 128000, enabled: true } } }),
      MEDCODE_TENCENT_TOKENHUB_API_KEY: "synthetic-key", MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl,
      MEDCODE_TIANKUAN_API_KEY: "synthetic-key", MEDCODE_TIANKUAN_BASE_URL: upstream.baseUrl,
      MEDCODE_VISION_XAI_API_KEY: "synthetic-key", MEDCODE_VISION_XAI_BASE_URL: upstream.baseUrl
    }, async () => {
      const { store, headers } = createCredentialBackedStore();
      const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store, observationStore: store, logger: false });
      try {
        const capabilities = await app.inject({ method: "GET", url: "/gateway/vision/capabilities", headers });
        const url = options.url ?? "/v1/chat/completions";
        const image = "data:image/png;base64,aGVsbG8=";
        const tool = { type: "function", function: { name: "inspect_chart", parameters: {
          type: "object", properties: { value: { type: "integer" } }, required: ["value"], additionalProperties: false } } };
        const response = await app.inject({ method: "POST", url, headers: { ...headers,
          "x-medcode-client-session-id": session,
          ...(options.optIn !== false ? { "x-medcode-vision-recovery-contract": "1" } : {}),
          ...(options.timeoutMs ? { "x-medcode-request-timeout-ms": String(options.timeoutMs) } : {}) },
          payload: url === "/v1/responses"
            ? { model: "goldencode", stream: options.stream, ...(options.visionPool ? { max_output_tokens: 64000, reasoning: { effort: "high" } } : {}), input: [{ type: "message", role: "user", content: [
                { type: "input_text", text: "Inspect the charts." },
                ...Array.from({ length: options.images ?? 4 }, () => ({ type: "input_image", image_url: image })) ] }],
              ...(options.tools ? { tools: [{ type: "function", ...tool.function }], tool_choice: "required" } : {}) }
            : { model: "goldencode", stream: options.stream, ...(options.visionPool ? { max_tokens: 64000, reasoning_effort: "high" } : {}), messages: [{ role: "user", content: [
                { type: "text", text: "Inspect the charts." },
                ...Array.from({ length: options.images ?? 4 }, () => ({ type: "image_url", image_url: { url: image } })) ] }],
              ...(options.tools ? { tools: [tool], tool_choice: "required" } : {}) }
        });
        check({ response, calls, wire, capabilities: capabilities.json(), events: store.listRequestEvents({ requestId: expectRequestIdHeader(response) }) });
      } finally { await app.close(); }
    });
  } finally { await upstream.close(); }
}

function modelResponseErrors(body: string): Array<Record<string, unknown>> {
  if (body.startsWith("{")) return [JSON.parse(body).error];
  return body.split("\n").flatMap((line) => {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) return [];
    const value = JSON.parse(line.slice(6));
    return value.error ? [value.error] : value.response?.error ? [value.response.error] : [];
  });
}

function createCredentialBackedStore(rate?: RateLimitPolicy) {
  const store = createSqliteStore({ path: ":memory:" });
  const issued = issueAccessCredential({
    subjectId: "subj_dev",
    label: "Client event credential",
    scope: "code",
    expiresAt: new Date("2030-02-01T00:00:00Z"),
    now: new Date("2026-01-01T00:00:00Z"),
    rate
  });
  store.upsertSubject({
    id: "subj_dev",
    label: "Credential Subject",
    state: "active",
    createdAt: new Date("2026-01-01T00:00:00Z")
  });
  store.insertAccessCredential(issued.record);

  return {
    store,
    issued,
    headers: { authorization: `Bearer ${issued.token}` }
  };
}

function createImageEntitledStore(issued = issueAccessCredential({
  subjectId: "subj_dev",
  label: "Image generation credential",
  scope: "code",
  expiresAt: new Date("2030-02-01T00:00:00Z"),
  now: new Date("2026-01-01T00:00:00Z")
})) {
  const store = createSqliteStore({ path: ":memory:" });
  store.upsertSubject({
    id: "subj_dev",
    label: "Credential Subject",
    state: "active",
    createdAt: new Date("2026-01-01T00:00:00Z")
  });
  store.insertAccessCredential(issued.record);
  store.createPlan({
    id: "plan_image_v1",
    displayName: "Image Trial",
    scopeAllowlist: ["code"],
    policy: unrestrictedTokenPolicy(),
    featurePolicy: imageFeaturePolicy(),
    now: new Date("2026-01-01T00:00:00Z")
  });
  store.grantEntitlement({
    subjectId: "subj_dev",
    planId: "plan_image_v1",
    periodKind: "unlimited",
    now: new Date("2026-01-01T00:00:00Z")
  });

  return {
    store,
    issued,
    headers: { authorization: `Bearer ${issued.token}` }
  };
}

function unrestrictedTokenPolicy() {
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

function imageFeaturePolicy() {
  return validateFeaturePolicy({
    capabilities: ["chat", "tools", "image_generation"] as const,
    imageGeneration: defaultImageGenerationFeaturePolicy()
  });
}

function createModelEntitledStore(allowedModels: string[] | null, estimateMissingUsage = false,
  missingUsageCharge?: "none" | "estimate" | "reserve") {
  const store = createSqliteStore({ path: ":memory:" });
  const issued = issueAccessCredential({
    subjectId: "subj_dev",
    label: "Model entitlement credential",
    scope: "code",
    expiresAt: new Date("2030-02-01T00:00:00Z"),
    now: new Date("2026-01-01T00:00:00Z")
  });
  store.upsertSubject({
    id: "subj_dev",
    label: "Credential Subject",
    state: "active",
    createdAt: new Date("2026-01-01T00:00:00Z")
  });
  store.insertAccessCredential(issued.record);
  store.createPlan({
    id: `plan_models_${allowedModels?.join("_") || "legacy"}_v1`,
    displayName: "Model Trial",
    scopeAllowlist: ["code"],
    policy: { ...unrestrictedTokenPolicy(), ...(estimateMissingUsage ? { missingUsageCharge: "estimate" as const } : {}),
      ...(missingUsageCharge ? { missingUsageCharge } : {}) },
    featurePolicy: validateFeaturePolicy({
      capabilities: ["chat", "tools"],
      ...(allowedModels
        ? {
            medcode_models: {
              allowed: allowedModels
            }
          }
        : {})
    }),
    now: new Date("2026-01-01T00:00:00Z")
  });
  store.grantEntitlement({
    subjectId: "subj_dev",
    planId: `plan_models_${allowedModels?.join("_") || "legacy"}_v1`,
    periodKind: "unlimited",
    now: new Date("2026-01-01T00:00:00Z")
  });

  return {
    store,
    issued,
    headers: { authorization: `Bearer ${issued.token}` }
  };
}

function publicModelRegistryFixture() {
  return {
    max: {
      displayName: "Max",
      aliases: ["medcode"],
      runtime: "codex",
      upstreamModel: "gpt-5.5",
      contextWindow: 400000,
      upstreamContextWindow: 400000,
      maxOutputTokens: 128000,
      enabled: true
    },
    specialist: {
      displayName: "Specialist",
      runtime: "qianfan",
      upstreamModel: "glm-5.2",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "medium" },
      enabled: true
    },
    expert: {
      displayName: "Expert",
      runtime: "openrouter",
      upstreamModel: "z-ai/glm-5.2",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "medium" },
      enabled: true
    },
    pro: {
      displayName: "Pro",
      runtime: "openrouter",
      upstreamModel: "z-ai/glm-5-turbo",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "none" },
      enabled: true
    },
    standard: {
      displayName: "Standard",
      runtime: "openrouter",
      upstreamModel: "deepseek/deepseek-v4-pro",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "none" },
      enabled: true
    }
  };
}

interface CapturedOpenAICompatibleRequest {
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

function publicModelRegistryWithGoldenCodeFixture() {
  return {
    ...publicModelRegistryFixture(),
    advisor: {
      displayName: "Advisor",
      runtime: "aliyun",
      upstreamModel: "glm-5.2",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "none" },
      enabled: true
    },
    consultant: {
      displayName: "Consultant",
      runtime: "tencent",
      upstreamModel: "glm-5.2",
      contextWindow: 200000,
      upstreamContextWindow: 1048576,
      reasoning: { effort: "none" },
      enabled: true
    },
    goldencode: goldencodePoolConfig()
  };
}

async function startGoldencodeRuntimeServers(): Promise<{
  captured: Record<GoldencodeRuntime, CapturedOpenAICompatibleRequest[]>;
  env: Record<string, string>;
  close(): Promise<void>;
}> {
  const captured: Record<GoldencodeRuntime, CapturedOpenAICompatibleRequest[]> = {
    qianfan: [],
    tencent: [],
    tiankuan: [],
    tokenswitch: [],
    aliyun: [],
    openrouter: []
  };
  const qianfan = await startOpenAICompatibleCaptureServer(
    "qianfan-goldencode-ok",
    captured.qianfan,
    { "x-bce-request-id": "qianfan_req_goldencode" }
  );
  const tencent = await startOpenAICompatibleCaptureServer(
    "tencent-goldencode-ok",
    captured.tencent,
    { "x-request-id": "tencent_req_goldencode" }
  );
  const tiankuan = await startOpenAICompatibleCaptureServer(
    "tiankuan-goldencode-ok",
    captured.tiankuan,
    { "x-request-id": "tiankuan_req_goldencode" }
  );
  const tokenswitch = await startOpenAICompatibleCaptureServer(
    "tokenswitch-goldencode-ok",
    captured.tokenswitch,
    { "x-request-id": "tokenswitch_req_goldencode" }
  );
  const aliyun = await startOpenAICompatibleCaptureServer(
    "aliyun-goldencode-ok",
    captured.aliyun,
    { "x-ds-request-id": "aliyun_req_goldencode" }
  );
  const openrouter = await startOpenAICompatibleCaptureServer(
    "openrouter-goldencode-ok",
    captured.openrouter,
    { "x-openrouter-request-id": "openrouter_req_goldencode" }
  );
  return {
    captured,
    env: {
      MEDCODE_QIANFAN_API_KEY: "bce-v3/test-redacted",
      MEDCODE_QIANFAN_BASE_URL: qianfan.baseUrl,
      MEDCODE_TENCENT_TOKENHUB_API_KEY: "provider-test-key",
      MEDCODE_TENCENT_TOKENHUB_BASE_URL: tencent.baseUrl,
      MEDCODE_TIANKUAN_API_KEY: "provider-test-key",
      MEDCODE_TIANKUAN_BASE_URL: tiankuan.baseUrl,
      MEDCODE_TOKENSWITCH_API_KEY: "provider-test-key",
      MEDCODE_TOKENSWITCH_BASE_URL: tokenswitch.baseUrl,
      MEDCODE_ALIYUN_DASHSCOPE_API_KEY: "provider-test-key",
      MEDCODE_ALIYUN_TOKEN_PLAN_BASE_URL: aliyun.baseUrl,
      MEDCODE_OPENROUTER_API_KEY: "sk-test-redacted",
      MEDCODE_OPENROUTER_BASE_URL: openrouter.baseUrl
    },
    close: async () => {
      await Promise.all([
        qianfan.close(),
        tencent.close(),
        tiankuan.close(),
        tokenswitch.close(),
        aliyun.close(),
        openrouter.close()
      ]);
    }
  };
}

async function startOpenAICompatibleCaptureServer(
  content: string,
  captured: CapturedOpenAICompatibleRequest[],
  headers: Record<string, string> = {}
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  return startOpenAICompatibleSseServer(async (request, body, response) => {
    captured.push({
      headers: request.headers,
      body: JSON.parse(body) as Record<string, unknown>
    });
    response.writeHead(200, {
      "content-type": "text/event-stream",
      ...headers
    });
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content } }]
      })}\n\n`
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 7,
          completion_tokens: 2,
          total_tokens: 9,
          completion_tokens_details: { reasoning_tokens: 1 }
        }
      })}\n\n`
    );
    response.end("data: [DONE]\n\n");
  });
}

async function withTemporaryEnv(
  values: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) {
    previous.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("GoldenCode native provider failover", () => {
  it.each(["tencent", "tiankuan"])("keeps the 429 member cold while the other DeepSeek member succeeds: %s", async first => {
    await runGoldenCodeFailoverFixture({ publicModel: "goldencode-d", first, status: 429, retryAfter: "300" },
      async ({ app, headers, calls }) => {
        const payload = { ...nativeFailoverPayload("chat/completions", true), model: "goldencode-d", max_tokens: 64000 };
        for (let i = 0; i < 2; i++) {
          const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload });
          expect(response.statusCode, response.body).toBe(200);
          expect(response.body).toContain("call_failover_ok");
        }
        const other = first === "tencent" ? "tiankuan" : "tencent";
        expect(calls.map(call => call.runtime)).toEqual([first, other, other]);
        for (const call of calls) expect(call.body).toMatchObject({ max_tokens: 64000, reasoning_effort: "high" });
      });
  });

  it.each([false, true].flatMap(plain => [false, true].flatMap(stream =>
    ["chat/completions", "responses"].map(api => ({ plain, stream, api })))))
  ("keeps 429 cooldown metadata consistent from provider rejection through recovery: $api stream=$stream plain=$plain", async mode => {
    let now = new Date();
    await runGoldenCodeFailoverFixture({ publicModel: "goldencode-d", first: "tencent", disabledMember: "tiankuan",
      status: 429, retryAfter: "30", recover: true, plain: mode.plain, clock: () => now }, async ({ app, headers, calls }) => {
      const payload = nativeFailoverPayload(mode.api, mode.stream);
      payload.model = "goldencode-d";
      if (mode.api === "responses") payload.max_output_tokens = 64000;
      else payload.max_tokens = 64000;
      if (mode.plain) { delete payload.tools; delete payload.tool_choice; }
      const first = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload });
      expect(publicFailoverError(first.body)).toMatchObject({ code: "rate_limited", retry_after_seconds: 120,
        rate_limit_origin: "upstream", limit_kind: null, automatic_retry_allowed: false });
      if (first.statusCode === 429) {
        expect(first.headers["retry-after"]).toBe("120");
        expect(first.headers["x-gateway-rate-limit-origin"]).toBe("upstream");
      }
      expect(calls.map(call => call.runtime)).toEqual(["tencent"]);
      expect(calls[0]!.body).toMatchObject({ max_tokens: 64000, reasoning_effort: "high" });

      now = new Date(now.getTime() + 30001);
      const cooling = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload: { ...payload, stream: false } });
      expect(cooling.statusCode).toBe(429);
      expect(cooling.json().error).toMatchObject({ code: "rate_limited", retry_after_seconds: 90,
        rate_limit_origin: "upstream", limit_kind: null });
      expect(cooling.headers["retry-after"]).toBe("90");
      expect(cooling.headers["x-gateway-rate-limit-origin"]).toBe("upstream");
      expect(calls).toHaveLength(1);

      now = new Date(now.getTime() + 90000);
      const recovered = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload });
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(recovered.body).toContain(mode.plain ? "failover text ok" : "call_failover_ok");
      expect(calls.map(call => call.runtime)).toEqual(["tencent", "tencent"]);
    });
  });

  it.each(["reset", "eof"].flatMap(reasoningBreak => [false, true].flatMap(stream =>
    ["chat/completions", "responses"].flatMap(api => (["none", "estimate", "reserve"] as const)
      .map(missingUsageCharge => ({ reasoningBreak, stream, api, missingUsageCharge }))))))(
    "recovers reasoning SSE $reasoningBreak with one settlement: $api stream=$stream missing=$missingUsageCharge", async mode => {
      await runGoldenCodeFailoverFixture({ reasoningBreak: mode.reasoningBreak as "reset" | "eof", first: "tokenswitch",
        members: ["tokenswitch", "tencent", "tiankuan"], missingUsageCharge: mode.missingUsageCharge }, async ({ app, headers, calls, store }) => {
        const payload = nativeFailoverPayload(mode.api, mode.stream);
        const callHeaders = { ...headers, "x-medcode-call-id": `${Date.now()}_${randomUUID()}`,
          "x-medcode-request-timeout-ms": "900000" };
        const response = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers: callHeaders, payload });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).toContain("call_failover_ok");
        expect(response.body).not.toContain("private reasoning");
        expect(calls).toHaveLength(2);
        expect(calls[0]?.runtime).toBe("tokenswitch");
        expect(calls[1]?.runtime).not.toBe("tokenswitch");
        expect(calls.map(call => call.body.reasoning_effort)).toEqual(["high", "high"]);
        const event = store.listRequestEvents({ limit: 1 })[0]!;
        expect(event).toMatchObject({ status: "ok", errorCode: null, usageSource: "provider", totalTokens: 12 });
        expect(event.upstreamAttempts).toMatchObject([
          { totalTokens: null, failure: { stage: "streaming" }, streamProgress: { reasoningChars: 17 } },
          { totalTokens: 12, errorCode: null }
        ]);
        const reservations = store.database.prepare("SELECT finalized_at, final_usage_source, final_total_tokens FROM token_reservations").all();
        expect(reservations).toHaveLength(1);
        expect(reservations[0]).toMatchObject({ finalized_at: expect.any(String), final_usage_source: "provider", final_total_tokens: 12 });
        expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_charge_decisions").get()).toMatchObject({ n: 0 });
        if (mode.api === "chat/completions") {
          const replay = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers: callHeaders, payload });
          expect(replay.body).toBe(response.body);
          expect(calls).toHaveLength(2);
          expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_reservations").get()).toMatchObject({ n: 1 });
        }
      });
    });

  it.each([1, 2] as const)("charges the known repair usage with missingUsageCharge=none (unknown attempt %s)", async unknownRepairUsage => {
    await runGoldenCodeFailoverFixture({ repairSuccess: true, unknownRepairUsage, missingUsageCharge: "none" }, async ({ app, headers, calls, store }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode, response.body).toBe(200);
      expect(calls).toHaveLength(2);
      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({ status: "ok", totalTokens: 12, usageSource: "provider" });
      expect(store.database.prepare("SELECT final_total_tokens,final_usage_source FROM token_reservations").all())
        .toEqual([{ final_total_tokens: 12, final_usage_source: "provider" }]);
    });
  });

  describe("three-provider pool", () => {
    const members = ["tencent", "tiankuan", "tokenswitch"];
    const modes = [false, true].flatMap(plain => [false, true].flatMap(stream =>
      ["chat/completions", "responses"].map(api => ({ plain, stream, api }))));
    const routes = members.flatMap(first => members.filter(second => second !== first)
      .flatMap(second => modes.map(mode => ({ first, second, ...mode }))));
    const payloadFor = ({ api, stream, plain }: typeof modes[number]) => {
      const payload = nativeFailoverPayload(api, stream);
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      return payload;
    };

    it.each(routes)("switches $first to $second: $api stream=$stream plain=$plain", async (mode) => {
      await runGoldenCodeFailoverFixture({ members, ...mode, status: 503 }, async ({ app, headers, calls, store }) => {
        const payload = payloadFor(mode);
        if (mode.api === "responses") {
          delete payload.reasoning_effort;
          payload.reasoning = { effort: "low" };
        } else payload.reasoning_effort = "low";
        const response = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).toContain(mode.plain ? "failover text ok" : "call_failover_ok");
        expect(calls.map(call => call.runtime)).toEqual([mode.first, mode.second]);
        expect(calls.map(call => call.body.reasoning_effort)).toEqual(["low", "low"]);
        const event = store.listRequestEvents({ limit: 1 })[0]!;
        expect(event).toMatchObject({ status: "ok", errorCode: null, totalTokens: 12 });
        expect(event.upstreamAttempts).toHaveLength(2);
        expect(event.upstreamAttempts?.map(attempt => attempt.upstreamRuntime)).toEqual([mode.first, mode.second]);
        expect(event.upstreamAttempts?.[0]).toMatchObject({ upstreamHttpStatus: 503 });
        expect(event.upstreamAttempts?.[1]).toMatchObject({ upstreamHttpStatus: 200 });
        expect(store.database.prepare("SELECT final_total_tokens FROM token_reservations").all())
          .toEqual([expect.objectContaining({ final_total_tokens: 12 })]);
      });
    });

    it.each(modes)("stops after two failures with a third provider available: $api stream=$stream plain=$plain", async (mode) => {
      await runGoldenCodeFailoverFixture({ members, plain: mode.plain, bothFail: true, status: 503 }, async ({ app, headers, calls, store }) => {
        const response = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload: payloadFor(mode) });
        expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_unavailable", automatic_retry_allowed: false });
        expect(calls).toHaveLength(2);
        expect(new Set(calls.map(call => call.runtime)).size).toBe(2);
        expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(2);
      });
    });

    it.each(modes.flatMap(mode => [false, true].map(bothEmpty => ({ ...mode, bothEmpty }))))(
      "settles empty responses: $api stream=$stream plain=$plain bothEmpty=$bothEmpty", async (mode) => {
        await runGoldenCodeFailoverFixture({ members, first: "tokenswitch", empty: true, ...mode }, async ({ app, headers, calls, store }) => {
          const response = await app.inject({ method: "POST", url: `/v1/${mode.api}`, headers, payload: payloadFor(mode) });
          if (mode.bothEmpty) expect(publicFailoverError(response.body).code).toBe("upstream_empty_response");
          else expect(response.body).toContain(mode.plain ? "failover text ok" : "call_failover_ok");
          expect(calls).toHaveLength(2);
          expect(calls[0]?.runtime).toBe("tokenswitch");
          expect(calls[1]?.runtime).not.toBe("tokenswitch");
          const decisions = store.database.prepare("SELECT state, charged_usage_json FROM token_charge_decisions").all();
          expect(decisions).toHaveLength(1);
          expect(decisions[0]!.state).toBe("applied");
          expect(JSON.parse(String(decisions[0]!.charged_usage_json)).totalTokens).toBe(mode.bothEmpty ? 0 : 12);
          expect(store.database.prepare("SELECT final_total_tokens FROM token_reservations").get())
            .toMatchObject({ final_total_tokens: mode.bothEmpty ? 40 : 32 });
          expect(store.database.prepare("SELECT total_tokens FROM entitlement_token_windows WHERE window_kind = 'day'").all())
            .toEqual([expect.objectContaining({ total_tokens: mode.bothEmpty ? 0 : 12 })]);
        });
      });

    const boundaries = [
      { name: "provider authentication", options: { status: 403 }, calls: 1 },
      { name: "disabled rollout", options: { enabled: false }, calls: 1 },
      { name: "subject outside rollout", options: { subjects: "another_subject" }, calls: 1 },
      { name: "partial tool output", options: { partial: true }, calls: 1 },
      { name: "partial text output", options: { partialText: true, plain: true }, calls: 1 },
      { name: "argument repair budget", options: { repairThenFail: true }, calls: 2 },
      { name: "malformed fallback", options: { fallbackInvalid: true }, calls: 2 }
    ];
    it.each(boundaries.flatMap(boundary => [false, true].map(stream => ({ ...boundary, stream }))))(
      "preserves $name protection: stream=$stream", async ({ options, calls: expectedCalls, stream }) => {
        await runGoldenCodeFailoverFixture({ members, first: "tokenswitch", ...options }, async ({ app, headers, calls, store }) => {
          const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
            payload: payloadFor({ api: "chat/completions", stream, plain: "plain" in options }) });
          expect(response.body).toContain("error");
          expect(response.body).not.toContain("call_failover_ok");
          expect(calls).toHaveLength(expectedCalls);
          expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(expectedCalls);
        });
      });

    it.each(modes)("stops at the shared deadline: $api stream=$stream plain=$plain", async (mode) => {
      await runGoldenCodeFailoverFixture({ members, first: "tokenswitch", hang: true }, async ({ app, headers, calls, store }) => {
        const response = await app.inject({ method: "POST", url: `/v1/${mode.api}`,
          headers: { ...headers, "x-medcode-request-timeout-ms": "150" }, payload: payloadFor(mode) });
        expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_timeout", automatic_retry_allowed: false });
        expect(calls).toHaveLength(1);
        expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(1);
      });
    });
  });

  it.each(["content_filter", "sensitive"].flatMap(finishReason =>
    ["chat/completions", "responses"].flatMap(api => [false, true].flatMap(stream =>
      [undefined, "user", "history", "assistant"].map(filterRole => ({ finishReason, api, stream, filterRole }))))))
    ("does not replay filtered native tools: $finishReason $api stream=$stream role=$filterRole", async ({ finishReason, api, stream, filterRole }) => {
      await runGoldenCodeFailoverFixture({ empty: true, emptyReason: finishReason, filterRole }, async ({ app, headers, calls, store }) => {
        const payload = nativeFailoverPayload(api, stream);
        payload.tool_choice = "auto";
        const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
        const event = store.listRequestEvents({ limit: 1 })[0]!;
        expect(publicFailoverError(response.body)).toMatchObject({
          code: "content_policy_violation", message: "模型服务触发内容过滤",
          retryable: false, automatic_retry_allowed: false, retry_contract_version: 1,
          request_id: event.requestId, upstream_finish_reason: finishReason, content_filter_contract_version: 1,
          content_filter_stage: filterRole === "user" ? "input" : filterRole === "history" ? "history" : filterRole === "assistant" ? "output" : "unknown",
          content_filter: filterRole ? [{ role: filterRole, level: 0 }] : []
        });
        expect(response.body).not.toContain("upstream_empty_response");
        expect(calls).toHaveLength(1);
        expect(event).toMatchObject({
          status: "error", errorCode: "content_policy_violation", upstreamFinishReason: finishReason,
          upstreamAttemptCount: 1
        });
        if (filterRole) expect(event.upstreamAttempts?.[0]?.contentFilter).toEqual([{ role: filterRole, level: 0 }]);
      });
    });

  it.each(["chat/completions", "responses"].flatMap(api => [false, true].flatMap(stream =>
    [false, true].map(plain => ({ api, stream, plain })))))
    ("preserves policy errors when the filtered tail hits the deadline: $api stream=$stream plain=$plain", async ({ api, stream, plain }) => {
      await runGoldenCodeFailoverFixture({ empty: true, emptyReason: "sensitive", filterRole: "history", filteredTailTimeout: true },
        async ({ app, headers, calls, store }) => {
          const payload = nativeFailoverPayload(api, stream);
          if (plain) { delete payload.tools; delete payload.tool_choice; }
          const response = await app.inject({ method: "POST", url: `/v1/${api}`,
            headers: { ...headers, "x-medcode-request-timeout-ms": "150" }, payload });
          expect(publicFailoverError(response.body)).toMatchObject({ code: "content_policy_violation", retryable: false,
            automatic_retry_allowed: false, upstream_finish_reason: "sensitive", content_filter_stage: "history" });
          expect(calls).toHaveLength(1);
          expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({ errorCode: "content_policy_violation", upstreamAttemptCount: 1 });
        });
    });

  it.each(["chat/completions", "responses"].flatMap(api => [false, true].map(stream => ({ api, stream }))))
    ("stops policy recovery after visible text: $api stream=$stream", async ({ api, stream }) => {
      await runGoldenCodeFailoverFixture({ empty: true, emptyReason: "sensitive", filterRole: "assistant", filteredPartialText: true },
        async ({ app, headers, calls, store }) => {
          const payload = nativeFailoverPayload(api, stream);
          delete payload.tools; delete payload.tool_choice;
          const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
          expect(publicFailoverError(response.body)).toMatchObject({
            code: "content_policy_violation", message: "模型服务触发内容过滤", retryable: false, automatic_retry_allowed: false,
            upstream_finish_reason: "sensitive", content_filter_stage: "output", content_filter: [{ role: "assistant", level: 0 }]
          });
          expect(calls).toHaveLength(1);
          expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({ errorCode: "content_policy_violation", upstreamAttemptCount: 1 });
        });
    });

  it.each([false, true].flatMap(plain => [false, true].map(stream => ({ plain, stream })) ))(
    "keeps partial fallback failures billable: plain=$plain stream=$stream", async ({ plain, stream }) => {
      await runGoldenCodeFailoverFixture({ empty: true, partialText: plain, partial: !plain }, async ({ app, headers, calls, store }) => {
        const payload = nativeFailoverPayload("chat/completions", stream);
        if (plain) { delete payload.tools; delete payload.tool_choice; }
        const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload });
        expect(publicFailoverError(response.body).code).not.toBe("upstream_empty_response");
        expect(calls).toHaveLength(2);
        expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_charge_decisions").get()).toMatchObject({ n: 0 });
        expect(store.database.prepare("SELECT final_total_tokens FROM token_reservations").get()).toMatchObject({ final_total_tokens: 20 });
      });
    });

  it.each([false, true])("waives a proven empty response even with no available fallback: plain=%s", async plain => {
    await runGoldenCodeFailoverFixture({ empty: true, disabledMember: "tencent" }, async ({ app, headers, calls, store }) => {
      const payload = nativeFailoverPayload("chat/completions", false);
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload });
      expect(publicFailoverError(response.body).code).toBe("upstream_empty_response");
      expect(calls).toHaveLength(1);
      const decision = store.database.prepare("SELECT state, charged_usage_json FROM token_charge_decisions").get()!;
      expect(decision.state).toBe("applied");
      expect(JSON.parse(String(decision.charged_usage_json)).totalTokens).toBe(0);
    });
  });

  it.each([false, true].flatMap(plain => [false, true].map(bothEmpty => ({ plain, bothEmpty }))))(
    "recovers the incident without reported usage: plain=$plain bothEmpty=$bothEmpty", async ({ plain, bothEmpty }) => {
      await runGoldenCodeFailoverFixture({ empty: true, bothEmpty, plain, omitEmptyUsage: true }, async ({ app, headers, calls, store }) => {
        const payload = nativeFailoverPayload("chat/completions", true);
        if (plain) { delete payload.tools; delete payload.tool_choice; }
        const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload });
        expect(calls.map(call => call.runtime)).toEqual(["tiankuan", "tencent"]);
        if (bothEmpty) expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_empty_response" });
        else expect(response.body).toContain(plain ? "failover text ok" : "call_failover_ok");
        const decision = store.database.prepare("SELECT charged_usage_json FROM token_charge_decisions").get()!;
        expect(JSON.parse(String(decision.charged_usage_json)).totalTokens).toBe(bothEmpty ? 0 : 12);
        expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts?.[0]?.totalTokens).toBeNull();
      });
    });

  it.each([false, true].flatMap(plain => [false, true].flatMap(stream =>
    ["chat/completions", "responses"].flatMap(api => [false, true].map(bothEmpty => ({ plain, stream, api, bothEmpty }))))))(
    "settles terminal empty recovery: plain=$plain stream=$stream api=$api bothEmpty=$bothEmpty",
    async ({ plain, stream, api, bothEmpty }) => {
      await runGoldenCodeFailoverFixture({ empty: true, bothEmpty, plain }, async ({ app, headers, calls, store }) => {
        const payload = nativeFailoverPayload(api, stream);
        if (plain) { delete payload.tools; delete payload.tool_choice; }
        const callHeaders = { ...headers, "x-medcode-call-id": `${Date.now()}_${randomUUID()}` };
        const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers: callHeaders, payload });
        expect(calls).toHaveLength(2);
        if (bothEmpty) expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_empty_response" });
        else expect(response.body).toContain(plain ? "failover text ok" : "call_failover_ok");
        const decisions = store.database.prepare("SELECT * FROM token_charge_decisions").all();
        expect(decisions).toHaveLength(1);
        expect(JSON.parse(String(decisions[0]!.charged_usage_json)).totalTokens).toBe(bothEmpty ? 0 : 12);
        expect(JSON.parse(String(decisions[0]!.observed_usage_json)).totalTokens).toBe(bothEmpty ? 40 : 32);
        expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_reservations").get()).toMatchObject({ n: 1 });
        expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(2);
        // The existing Call-ID contract covers Chat Completions only.
        if (api === "chat/completions") {
          const replay = await app.inject({ method: "POST", url: `/v1/${api}`, headers: callHeaders, payload });
          expect(replay.body).toBe(response.body);
          expect(calls).toHaveLength(2);
          expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_reservations").get()).toMatchObject({ n: 1 });
          expect(store.database.prepare("SELECT COUNT(*) AS n FROM token_charge_decisions").get()).toMatchObject({ n: 1 });
        }
      });
    });

  it.each([",", "subj_dev,", "subj_dev,,another_subject"])("rejects empty rollout entries: %s", async (subjects) => {
    await withTemporaryEnv({ GATEWAY_GOLDENCODE_FAILOVER_SUBJECT_IDS: subjects }, async () => {
      expect(() => buildGateway({ provider: new FakeProvider(), logger: false })).toThrow("must not contain empty entries");
    });
  });

  const cases = ["tencent", "tiankuan"].flatMap((first) =>
    [false, true].flatMap((stream) => ["chat/completions", "responses"].map((api) => ({ first, stream, api })))
  );

  it.each(cases)("switches from $first, $api stream=$stream with terminal success", async ({ first, stream, api }) => {
    await runGoldenCodeFailoverFixture({ first }, async ({ app, headers, calls, store }) => {
      const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers,
        payload: nativeFailoverPayload(api, stream) });
      expect(response.statusCode, response.body).toBe(200);
      expect(calls.map((call) => call.runtime)).toEqual([first, first === "tencent" ? "tiankuan" : "tencent"]);
      expect(response.body).toContain("call_failover_ok");
      expect(response.body).not.toContain("upstream_unavailable");
      expect(response.body).not.toContain("quota_test_request");
      expect(response.body).not.toContain("automatic_retry_allowed");
      const event = store.listRequestEvents({ limit: 1 })[0]!;
      expect(event.status).toBe("ok");
      expect(event.errorCode).toBeNull();
      expect(event.upstreamFailureOrigin).toBeNull();
      expect(event.upstreamFailureKind).toBeNull();
      expect(event.upstreamRequestId).toBe("success_test_request");
      expect(event.upstreamAttempts).toHaveLength(2);
      expect(event.upstreamAttempts?.[0]).toMatchObject({ upstreamHttpStatus: 402, upstreamRequestId: "quota_test_request" });
      expect(event.upstreamAttempts?.[1]).toMatchObject({ upstreamHttpStatus: 200 });
      expect(calls.every((call) => call.body.max_tokens === 8192)).toBe(true);
    });
  });

  const errorCases = [false, true].flatMap((plain) =>
    [false, true].flatMap((stream) => ["chat/completions", "responses"].map((api) => ({ plain, stream, api })))
  );

  it.each(errorCases)("publishes one final stop after two failures, $api stream=$stream plain=$plain", async ({ plain, stream, api }) => {
    await runGoldenCodeFailoverFixture({ bothFail: true, status: 504 }, async ({ app, headers, calls, store }) => {
      const payload = nativeFailoverPayload(api, stream);
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
      expect(response.statusCode).toBe(api === "responses" && stream ? 200 : 504);
      expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_timeout",
        retryable: true, retry_contract_version: 1, automatic_retry_allowed: false,
        request_id: response.headers["x-request-id"] });
      expect(response.body).not.toContain("recovery_owner");
      expect(calls).toHaveLength(2);
      expect(response.body).not.toContain("call_failover_ok");
      expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(2);
    });
  });

  it.each(errorCases)("stops on the shared deadline without a second provider call, $api stream=$stream plain=$plain", async ({ plain, stream, api }) => {
    await runGoldenCodeFailoverFixture({ hang: true }, async ({ app, headers, calls, store }) => {
      const payload = nativeFailoverPayload(api, stream);
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      const response = await app.inject({ method: "POST", url: `/v1/${api}`,
        headers: { ...headers, "x-medcode-request-timeout-ms": "150" }, payload });
      expect(publicFailoverError(response.body)).toMatchObject({ code: "upstream_timeout",
        retry_contract_version: 1, automatic_retry_allowed: false,
        request_id: response.headers["x-request-id"] });
      expect(calls).toHaveLength(1);
      expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(1);
    });
  });

  it("publishes an SSE stop after text delivery without a success terminator or replay", async () => {
    await runGoldenCodeFailoverFixture({ partialText: true }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: { model: "goldencode", stream: true, messages: [{ role: "user", content: "Say hello." }] } });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("partial text");
      expect(publicFailoverError(response.body)).toMatchObject({
        retry_contract_version: 1, automatic_retry_allowed: false,
        request_id: response.headers["x-request-id"] });
      expect(calls).toHaveLength(1);
    });
  });

  it.each([429, 503, "reset"] as const)("switches after provider %s", async (status) => {
    await runGoldenCodeFailoverFixture({ status }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode, response.body).toBe(200);
      expect(calls).toHaveLength(2);
    });
  });

  it.each(errorCases)("stops with TianKuan disabled, $api stream=$stream plain=$plain", async ({ plain, stream, api }) => {
    await runGoldenCodeFailoverFixture({ first: "tencent", disabledMember: "tiankuan", status: 429 }, async ({ app, headers, calls, store }) => {
      const payload = nativeFailoverPayload(api, stream);
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
      expect(publicFailoverError(response.body)).toMatchObject({ code: "rate_limited",
        rate_limit_origin: "upstream", retry_contract_version: 1, automatic_retry_allowed: false,
        request_id: response.headers["x-request-id"] });
      expect(calls.map((call) => call.runtime)).toEqual(["tencent"]);
      expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(1);
    });
  });

  it("limits rollout to the configured subjects", async () => {
    await runGoldenCodeFailoverFixture({ subjects: "another_subject" }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(calls).toHaveLength(1);
      expect(response.body).not.toContain("automatic_retry_allowed");
    });
  });

  it("does not repair a malformed fallback with a third call", async () => {
    await runGoldenCodeFailoverFixture({ fallbackInvalid: true }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(calls.map((call) => call.runtime)).toEqual(["tiankuan", "tencent"]);
      expect(response.body).not.toContain("automatic_retry_allowed");
    });
  });

  it("retains and bills both actual calls after successful argument repair", async () => {
    await runGoldenCodeFailoverFixture({ repairSuccess: true }, async ({ app, headers, calls, store }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode, response.body).toBe(200);
      expect(calls.map((call) => call.runtime)).toEqual(["tiankuan", "tiankuan"]);
      expect(response.json().usage).toMatchObject({ prompt_tokens: 14, completion_tokens: 10, total_tokens: 24 });
      const event = store.listRequestEvents({ limit: 1 })[0]!;
      expect(event).toMatchObject({ status: "ok", totalTokens: 24 });
      expect(event.upstreamAttempts?.map((attempt) => attempt.totalTokens)).toEqual([12, 12]);
    });
  });

  it("sends the configured output budget when omitted by a native client", async () => {
    await runGoldenCodeFailoverFixture({}, async ({ app, headers, calls }) => {
      const payload = nativeFailoverPayload("chat/completions", false);
      delete payload.max_tokens;
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload });
      expect(response.statusCode, response.body).toBe(200);
      expect(calls.map((call) => call.body.max_tokens)).toEqual([128000, 128000]);
    });
  });

  it.each([false, true])("does not replay partial tool output, stream=%s", async (stream) => {
    await runGoldenCodeFailoverFixture({ partial: true }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", stream) });
      expect(response.body).toContain("error");
      expect(response.body).not.toContain("call_failover_ok");
      expect(calls).toHaveLength(1);
    });
  });

  it.each(cases)("preserves plain-text failover from $first, $api stream=$stream", async ({ first, stream, api }) => {
    await runGoldenCodeFailoverFixture({ first, plain: true }, async ({ app, headers, calls, store }) => {
      const payload = nativeFailoverPayload(api, stream);
      delete payload.tools; delete payload.tool_choice;
      const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).toContain("failover text ok");
      expect(calls).toHaveLength(2);
      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({ status: "ok", totalTokens: 12 });
    });
  });

  it.each([400, 401, 403, 404])("does not fail over provider HTTP %i", async (status) => {
    await runGoldenCodeFailoverFixture({ status }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(calls).toHaveLength(1);
    });
  });

  it("keeps failover disabled by default", async () => {
    await runGoldenCodeFailoverFixture({ enabled: false }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(calls).toHaveLength(1);
      expect(response.body).not.toContain("automatic_retry_allowed");
    });
  });

  it("shares two calls with native argument repair", async () => {
    await runGoldenCodeFailoverFixture({ repairThenFail: true }, async ({ app, headers, calls, store }) => {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: nativeFailoverPayload("chat/completions", false) });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(calls.map((call) => call.runtime)).toEqual(["tiankuan", "tiankuan"]);
      expect(store.listRequestEvents({ limit: 1 })[0]?.upstreamAttempts).toHaveLength(2);
    });
  });

  it("keeps a quota-failed member cold until an adequate recovery request succeeds", async () => {
    let now = new Date("2026-09-07T01:00:00Z");
    await runGoldenCodeFailoverFixture({ cooldown: "60", clock: () => now, recover: true }, async ({ app, headers, calls }) => {
      const send = (maximum = 8192) => app.inject({ method: "POST", url: "/v1/chat/completions", headers,
        payload: { ...nativeFailoverPayload("chat/completions", false), max_tokens: maximum } });
      expect((await send()).statusCode).toBe(200);
      expect((await send()).statusCode).toBe(200);
      now = new Date(now.getTime() + 61000);
      expect((await send(256)).statusCode).toBe(200);
      expect((await send()).statusCode).toBe(200);
      expect((await send(256)).statusCode).toBe(200);
      expect(calls.map((call) => call.runtime)).toEqual(["tiankuan", "tencent", "tencent", "tencent", "tiankuan", "tiankuan"]);
    });
  });
});

describe("GoldenCode DeepSeek pool", () => {
  it.each(["goldencode", "goldencode-d"])("does not send %s images into its text pool when xAI is unavailable", async (model) => {
    const captured: CapturedOpenAICompatibleRequest[] = [];
    const upstream = await startOpenAICompatibleCaptureServer("unexpected-text-call", captured);
    const registry = JSON.parse(readFileSync(new URL("../../../config/gateway.goldencode.three-provider.example.json", import.meta.url), "utf8"));
    try {
      await withTemporaryEnv({ MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry), MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
        MEDCODE_TENCENT_TOKENHUB_API_KEY: "text-test-key", MEDCODE_TENCENT_TOKENHUB_API_KEY_ENV: undefined,
        MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl, MEDCODE_VISION_XAI_API_KEY: undefined,
        MEDCODE_VISION_XAI_API_KEY_FILE: undefined, MEDCODE_VISION_XAI_API_KEY_ENV: undefined,
        MEDCODE_IMAGE_BILLING_FALLBACK_KEYS_FILE: undefined }, async () => {
        const { store, headers } = createModelEntitledStore([model]);
        const app = buildGateway({ authMode: "credential", sessionStore: store, observationStore: store,
          provider: new FakeProvider(), logger: false });
        try {
          const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
            payload: { model, reasoning_effort: "max", messages: [{ role: "user", content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] }] } });
          expect(response.statusCode).toBe(503);
          expect(response.json().error.code).toBe("service_unavailable");
          expect(captured).toHaveLength(0);
        } finally { await app.close(); }
      });
    } finally { await upstream.close(); }
  });

  it.each(["chat/completions", "responses"].flatMap(api => [false, true].flatMap(stream =>
    [undefined, "none", "low", "medium", "high", "max"].map(effort => ({ api, stream, effort })))))(
    "shares xAI vision across cloud models and retains DeepSeek text: $api stream=$stream effort=$effort", async ({ api, stream, effort }) => {
      const captured: CapturedOpenAICompatibleRequest[] = [];
      const upstream = await startOpenAICompatibleCaptureServer("vision-or-text-ok", captured);
      const registry = JSON.parse(readFileSync(new URL("../../../config/gateway.goldencode.three-provider.example.json", import.meta.url), "utf8"));
      const image = "data:image/png;base64,aGVsbG8=";
      try {
        await withTemporaryEnv({
          MEDCODE_PUBLIC_MODEL_ID: "goldencode",
          MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
          MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(registry),
          MEDCODE_TENCENT_TOKENHUB_API_KEY: "text-test-key",
          MEDCODE_TENCENT_TOKENHUB_API_KEY_ENV: undefined,
          MEDCODE_TENCENT_TOKENHUB_BASE_URL: upstream.baseUrl,
          MEDCODE_TIANKUAN_API_KEY: undefined,
          MEDCODE_TIANKUAN_API_KEY_FILE: undefined,
          MEDCODE_TIANKUAN_API_KEY_ENV: undefined,
          MEDCODE_TOKENSWITCH_API_KEY: undefined,
          MEDCODE_TOKENSWITCH_BASE_URL: undefined,
          MEDCODE_VISION_XAI_API_KEY: "vision-test-key",
          MEDCODE_VISION_XAI_API_KEY_ENV: undefined,
          MEDCODE_VISION_XAI_BASE_URL: upstream.baseUrl
        }, async () => {
          const { store, headers } = createModelEntitledStore(["goldencode", "goldencode-d"]);
          const app = buildGateway({ authMode: "credential", sessionStore: store, observationStore: store,
            tokenBudgetLimiter: createSqliteTokenBudgetLimiter({ db: store.database }),
            provider: new FakeProvider(), logger: false });
          try {
            // Keep the image in history while switching models, then send a text-only request.
            for (const [index, model] of ["goldencode", "goldencode-d", "medcode", "medcode-d"].entries()) {
              const hasImage = index < 3;
              const response = await app.inject({ method: "POST", url: `/v1/${api}`,
                headers: { ...headers, "x-medcode-client-session-id": "cloud-vision-switch" },
                payload: { model, stream, ...(api === "responses" ? {
                  ...(effort ? { reasoning: { effort } } : {}),
                  input: [
                    { type: "message", role: "user", content: [
                      { type: "input_text", text: "Describe this chart." },
                      ...(hasImage ? [{ type: "input_image", image_url: image, detail: "high" }] : [])
                    ] },
                    { type: "message", role: "user", content: [{ type: "input_text", text: "Continue." }] }
                  ]
                } : {
                  ...(effort ? { reasoning_effort: effort } : {}),
                  messages: [
                    { role: "user", content: [
                      { type: "text", text: "Describe this chart." },
                      ...(hasImage ? [{ type: "image_url", image_url: { url: image, detail: "high" } }] : [])
                    ] },
                    { role: "user", content: "Continue." }
                  ]
                }) }
              });
              expect(response.statusCode, response.body).toBe(200);
              expect(response.body).toContain("vision-or-text-ok");
              if (stream) expect(response.body).toContain(api === "responses" ? "response.completed" : "[DONE]");
              expect(captured).toHaveLength(index + 1);
              expect(captured[index].body.model).toBe(hasImage ? "grok-4.5" : "deepseek-v4.1-flash-1017");
              expect(captured[index].headers.authorization).toBe(`Bearer ${hasImage ? "vision-test-key" : "text-test-key"}`);
              if (hasImage) {
                expect(JSON.stringify(captured[index].body.messages)).toContain(image);
                expect(captured[index].body.store).toBe(false);
              }
              const event = store.listRequestEvents({ limit: 1 })[0];
              expect(event).toMatchObject({ status: "ok", publicModelId: index % 2 ? "medcode-d" : "medcode",
                provider: hasImage ? "xai" : "tencent", totalTokens: 9,
                visionObservation: { wireImageCount: hasImage ? 1 : 0 } });
              const effective = effort === "none" || effort === "low" ? "low"
                : effort === "max" && !hasImage ? "max" : "high";
              expect(captured[index].body.reasoning_effort).toBe(effective);
              expect(event).toMatchObject({ requestedReasoningEffort: effort ?? null,
                effectiveReasoningEffort: effective,
                reasoningEffortNormalized: effort === "none" || effort === "medium" || (effort === "max" && hasImage) });
            }
            const restricted = issueAccessCredential({ subjectId: "subj_dev", label: "GLM only", scope: "code",
              expiresAt: new Date("2030-02-01T00:00:00Z"), allowedPublicModels: ["goldencode"],
              knownPublicModelIds: ["goldencode", "goldencode-d"] });
            store.insertAccessCredential(restricted.record);
            const denied = await app.inject({ method: "POST", url: "/v1/chat/completions",
              headers: { authorization: `Bearer ${restricted.token}` },
              payload: { model: "goldencode-d", messages: [{ role: "user", content: [
                { type: "image_url", image_url: { url: image } }
              ] }] } });
            expect(denied.statusCode).toBe(403);
            expect(captured).toHaveLength(4);
            expect(store.database.prepare("SELECT final_total_tokens FROM token_reservations").all())
              .toEqual(Array.from({ length: 4 }, () => expect.objectContaining({ final_total_tokens: 9 })));
          } finally { await app.close(); }
        });
      } finally { await upstream.close(); }
    }
  );

  const cases = ["tencent", "tiankuan"].flatMap(first =>
    ["chat/completions", "responses"].flatMap(api =>
      [false, true].flatMap(stream => [false, true].map(plain => ({ first, api, stream, plain })))));
  it.each(cases)("routes $api stream=$stream plain=$plain from $first to the other DeepSeek member", async ({ first, api, stream, plain }) => {
    const publicModel = "goldencode-d";
    await runGoldenCodeFailoverFixture({ publicModel, first, plain }, async ({ app, headers, calls, store }) => {
      const payload: Record<string, unknown> = { ...nativeFailoverPayload(api, stream), model: publicModel };
      if (plain) { delete payload.tools; delete payload.tool_choice; }
      const response = await app.inject({ method: "POST", url: `/v1/${api}`, headers, payload });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(plain ? "failover text ok" : "lookup");
      expect(calls.map(call => call.runtime)).toEqual([first, first === "tencent" ? "tiankuan" : "tencent"]);
      for (const call of calls) {
        expect(call.body.model).toBe("deepseek-v4.1-flash-1017");
        expect(call.body.thinking).toEqual({ type: "enabled" });
      }
      expect(store.listRequestEvents({ limit: 1 })[0]).toMatchObject({ publicModelId: "medcode-d" });
      expect(store.database.prepare("SELECT count(*) n FROM token_reservations WHERE finalized_at IS NULL").get()).toMatchObject({ n: 0 });
    });
  });

  it.each(["tencent", "tiankuan"])("fails over goldencode-flash from %s using the provider's model ID", async first => {
    await runGoldenCodeFailoverFixture({ publicModel: "goldencode-flash", first, status: 429 }, async ({ app, headers, calls }) => {
      const response = await app.inject({ method: "POST", url: "/v1/responses", headers,
        payload: { ...nativeFailoverPayload("responses", true), model: "goldencode-flash" } });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("call_failover_ok");
      expect(calls.map(call => call.runtime)).toEqual([first, first === "tencent" ? "tiankuan" : "tencent"]);
      for (const call of calls) expect(call.body.model).toBe(call.runtime === "tiankuan" ? "official/glm-5.3-flash" : "glm-5.3-flash");
    });
  });

  it("lists the independent cloud pools, preserves sticky routing and enforces credential restrictions", async () => {
    await runGoldenCodeFailoverFixture({ publicModel: "goldencode-d", first: "tiankuan", plain: true, recover: true }, async ({ app, headers, calls, store }) => {
      const models = await app.inject({ method: "GET", url: "/v1/models", headers });
      expect(models.json().data.map((model: { id: string }) => model.id)).toEqual(["medcode-x", "medcode-m", "medcode", "medcode-d", "medcode-flash"]);
      const restrictedKey = issueAccessCredential({ subjectId: "subj_dev", label: "Restricted", scope: "code",
        expiresAt: new Date("2030-02-01T00:00:00Z"), allowedPublicModels: ["goldencode"], knownPublicModelIds: ["goldencode", "goldencode-d"] });
      store.insertAccessCredential(restrictedKey.record);
      const restrictedHeaders = { ...headers, authorization: `Bearer ${restrictedKey.token}` };
      const desktop = { ...restrictedHeaders, "x-medevidence-client-version": "2.0.0-beta.203" };
      for (const legacy of [true, false]) {
        const clientHeaders = legacy ? desktop : { ...desktop, "x-medcode-model-ids": "medcode" };
        const catalog = await app.inject({ method: "GET", url: "/v1/models", headers: clientHeaders });
        const current = await app.inject({ method: "GET", url: "/gateway/credentials/current", headers: clientHeaders });
        const prefix = legacy ? "goldencode" : "medcode";
        expect(catalog.json().data).toContainEqual(expect.objectContaining({ id: prefix + "-d", display_name: "MedCode D" }));
        expect(current.json().credential.allowed_public_models).toEqual([prefix]);
      }
      for (const model of ["goldencode-d", "medcode-d"]) {
        const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers,
          payload: { model, messages: [{ role: "user", content: "Reply OK" }], max_tokens: 64 } });
        expect(response.statusCode).toBe(200);
      }
      expect(calls.map(call => call.runtime)).toEqual(["tiankuan", "tencent", "tencent"]);
      const restricted = await app.inject({ method: "GET", url: "/v1/models", headers: restrictedHeaders });
      // Discovery is a service catalog; credential restrictions apply at execution.
      expect(restricted.json().data.map((model: { id: string }) => model.id)).toEqual(["medcode-x", "medcode-m", "medcode", "medcode-d", "medcode-flash"]);
      const denied = await app.inject({ method: "POST", url: "/v1/responses", headers: restrictedHeaders,
        payload: { model: "medcode-d", input: "Reply OK" } });
      expect(denied.statusCode).toBe(403);
      expect(calls).toHaveLength(3);
    });
  });
});

function publicFailoverError(body: string): Record<string, unknown> {
  expect(body).not.toContain("[DONE]");
  expect(body).not.toContain("response.completed");
  if (body.startsWith("{")) return JSON.parse(body).error;
  const errors = body.split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)))
    .filter((frame) => frame.error || frame.type === "response.failed");
  expect(errors).toHaveLength(1);
  return errors[0].error ?? errors[0].response.error;
}

function nativeFailoverPayload(api: string, stream: boolean): Record<string, unknown> {
  const tool = { name: "lookup", description: "Look up a record", parameters: {
    type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false
  } };
  return { model: "goldencode", stream, tool_choice: "required", reasoning_effort: "high",
    ...(api === "responses" ? {
      input: "Use lookup to inspect the test record.", tools: [{ type: "function", ...tool }], max_output_tokens: 8192
    } : {
      messages: [{ role: "user", content: "Use lookup to inspect the test record." }],
      tools: [{ type: "function", function: tool }], max_tokens: 8192
    }) };
}

async function runGoldenCodeFailoverFixture(options: {
  publicModel?: "goldencode" | "goldencode-d" | "goldencode-flash";
  first?: string; bothFail?: boolean; status?: number | "reset"; enabled?: boolean; retryAfter?: string;
  members?: string[]; second?: string;
  repairThenFail?: boolean; cooldown?: string; clock?: () => Date; recover?: boolean;
  disabledMember?: string; subjects?: string; fallbackInvalid?: boolean; repairSuccess?: boolean; partial?: boolean; plain?: boolean;
  hang?: boolean; partialText?: boolean; empty?: boolean; bothEmpty?: boolean; omitEmptyUsage?: boolean; emptyReason?: string;
  filterRole?: string;
  filteredPartialText?: boolean;
  filteredTailTimeout?: boolean;
  reasoningBreak?: "reset" | "eof";
  missingUsageCharge?: "none" | "estimate" | "reserve"; unknownRepairUsage?: 1 | 2;
}, run: (fixture: { app: ReturnType<typeof buildGateway>; headers: Record<string, string>;
  calls: Array<{ runtime: string; body: Record<string, unknown> }>;
  store: ReturnType<typeof createModelEntitledStore>["store"] }) => Promise<void>): Promise<void> {
  const first = options.first ?? "tiankuan";
  const calls: Array<{ runtime: string; body: Record<string, unknown> }> = [];
  const server = await startOpenAICompatibleSseServer((request, raw, response) => {
    const body = JSON.parse(raw) as Record<string, unknown>;
    const runtime = String(request.headers.authorization).replace(/^Bearer (.+)-test-key$/, "$1");
    calls.push({ runtime, body });
    if (options.reasoningBreak && runtime === first) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "private reasoning" } }] })}\n\n`);
      // Let the real HTTP parser consume the reasoning before breaking transport.
      setTimeout(() => options.reasoningBreak === "reset" ? response.destroy() : response.end(), 10);
      return;
    }
    if (options.empty && (runtime === first || options.bothEmpty)) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (options.filteredPartialText) response.write('data: {"choices":[{"delta":{"content":"partial text"}}]}\n\n');
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: options.emptyReason ?? "network_error" }],
        ...(options.omitEmptyUsage ? {} : { usage: { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20 } }) })}\n\n`);
      // Filtering metadata can arrive after the finish_reason, without choices.
      if (options.filterRole) response.write(`data: ${JSON.stringify({ content_filter: [{ role: options.filterRole, level: 0 }] })}\n\n`);
      if (options.filteredTailTimeout) return;
      response.end("data: [DONE]\n\n"); return;
    }
    if (options.hang) return;
    if (options.partialText) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial text" } }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ error: { code: "server_error", message: "stream failed" } })}\n\n`);
      return;
    }
    if (options.status === "reset" && runtime === first) { response.destroy(); return; }
    const repair = ((options.repairThenFail || options.repairSuccess) && calls.length === 1) || (options.fallbackInvalid && calls.length === 2);
    if (!repair && !options.repairSuccess && !options.partial && (options.bothFail || (runtime === first && (!options.recover || calls.length === 1)))) {
      response.writeHead(typeof options.status === "number" ? options.status : 402, { "content-type": "application/json",
        ...(options.retryAfter !== undefined ? { "retry-after": options.retryAfter } : {}) });
      response.end(JSON.stringify({ error: { message: "enterprise quota exhausted" }, request_id: "quota_test_request" }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "success_test_request" });
    if (options.partial) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "partial_call", type: "function", function: { name: "lookup", arguments: '{"query":' } }] } }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ error: { code: "server_error", message: "stream failed" } })}\n\n`);
      return;
    }
    if (options.plain) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "failover text ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })}\n\n`);
      response.end("data: [DONE]\n\n"); return;
    }
    if (options.unknownRepairUsage) response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "repair reasoning" } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_failover_ok", type: "function",
      function: { name: "lookup", arguments: repair ? '{"query":' : '{"query":"test"}' } }] }, finish_reason: "tool_calls" }],
      ...(calls.length === options.unknownRepairUsage ? {} : { usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } }) })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const publicModel = options.publicModel ?? "goldencode";
  const cloudModels = JSON.parse(readFileSync(new URL("../../../config/gateway.goldencode.three-provider.example.json", import.meta.url), "utf8"));
  const config: ReturnType<typeof goldencodePoolConfig> = publicModel !== "goldencode"
    ? cloudModels[publicModel.replace("goldencode", "medcode")] : goldencodePoolConfig();
  config.reasoning = { effort: "high" };
  config.pool.members = config.pool.members.filter((member) => (options.members ?? ["tencent", "tiankuan"]).includes(member.runtime));
  if (publicModel === "goldencode") {
    for (const member of config.pool.members) member.upstreamModel = member.runtime === "tiankuan" ? "official/glm-5.3" : "glm-5.3";
  }
  if (options.disabledMember) config.pool.members.find((member) => member.runtime === options.disabledMember)!.enabled = false;
  let session = "";
  for (let i = 0; i < 1000; i += 1) {
    session = `native-failover-${i}`;
    const affinity = `client_session:${session}`;
    const memberIds = config.pool.members.map(member => member.id);
    if (hrwAccountForKey(affinity, memberIds) !== `${publicModel}-${first}`) continue;
    if (!options.second || hrwAccountForKey(affinity, memberIds.filter(id => id !== `${publicModel}-${first}`)) === `${publicModel}-${options.second}`) break;
  }
  try {
    await withTemporaryEnv({
      MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify(publicModel !== "goldencode" ? cloudModels : { goldencode: config }),
      MEDCODE_PUBLIC_MODEL_ID: publicModel !== "goldencode" ? "goldencode" : process.env.MEDCODE_PUBLIC_MODEL_ID,
      MEDCODE_TENCENT_TOKENHUB_API_KEY: "tencent-test-key", MEDCODE_TENCENT_TOKENHUB_BASE_URL: server.baseUrl,
      MEDCODE_TIANKUAN_API_KEY: "tiankuan-test-key", MEDCODE_TIANKUAN_BASE_URL: server.baseUrl,
      MEDCODE_TOKENSWITCH_API_KEY: "tokenswitch-test-key", MEDCODE_TOKENSWITCH_BASE_URL: server.baseUrl,
      GATEWAY_GOLDENCODE_NATIVE_FAILOVER_MODE: options.enabled === false ? undefined : "enforce",
      GATEWAY_GOLDENCODE_FAILOVER_SUBJECT_IDS: options.subjects ?? "subj_dev",
      GATEWAY_GOLDENCODE_QUOTA_COOLDOWN_SECONDS: options.cooldown ?? "0"
    }, async () => {
      const { store, headers } = createModelEntitledStore(publicModel !== "goldencode" ? ["goldencode", publicModel] : ["goldencode"], !!options.reasoningBreak, options.missingUsageCharge);
      const app = buildGateway({ authMode: "credential", provider: new FakeProvider(), sessionStore: store,
        observationStore: store, tokenBudgetLimiter: createSqliteTokenBudgetLimiter({ db: store.database }),
        logger: false, ...(options.clock ? { now: options.clock } : {}) });
      try { await run({ app, store, calls, headers: { ...headers, "x-medcode-client-session-id": session } }); }
      finally { await app.close(); }
    });
  } finally { await server.close(); }
}

async function startOpenAICompatibleSseServer(
  handler: (
    request: http.IncomingMessage,
    body: string,
    response: http.ServerResponse
  ) => Promise<void> | void
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      void handler(request, body, response);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

async function runLocalContextAdmissionTurn(
  input: {
    mode: "disabled" | "shadow" | "enforce";
    promptTokens?: number;
    tokenizerStatus?: number;
    completionStatus?: number;
  },
  assertions: (input: {
    response: Awaited<ReturnType<ReturnType<typeof buildGateway>["inject"]>>;
    tokenizeRequests: Array<Record<string, unknown>>;
    completionRequests: Array<Record<string, unknown>>;
    store: ReturnType<typeof createCredentialBackedStore>["store"];
  }) => void
): Promise<void> {
  const tokenizeRequests: Array<Record<string, unknown>> = [];
  const completionRequests: Array<Record<string, unknown>> = [];
  const server = await startOpenAICompatibleSseServer(async (request, body, response) => {
    if (request.url === "/tokenize") {
      tokenizeRequests.push(JSON.parse(body) as Record<string, unknown>);
      const status = input.tokenizerStatus ?? 200;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(
        status === 200
          ? JSON.stringify({
              count: input.promptTokens,
              max_model_len: 32_768,
              tokens: []
            })
          : JSON.stringify({ error: { message: "tokenizer unavailable" } })
      );
      return;
    }
    if (request.url === "/v1/chat/completions") {
      completionRequests.push(JSON.parse(body) as Record<string, unknown>);
      if (input.completionStatus === 400) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message:
                "This model's maximum context length is 32768 tokens. However, you requested 32769 tokens (24577 in the messages, 8192 in the completion)."
            }
          })
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "local admission ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(404).end();
  });

  try {
    await withTemporaryEnv(
      {
        MEDCODE_PUBLIC_MODEL_ID: "qwen3.8-27b-fp8",
        MEDCODE_PUBLIC_MODELS_JSON_FILE: undefined,
        MEDCODE_PUBLIC_MODELS_JSON: JSON.stringify({
          "qwen3.8-27b-fp8": {
            displayName: "Qwen3.8 27B FP8 (R760)",
            runtime: "local_openai",
            upstreamModel: "qwen3.8-27b-fp8",
            contextWindow: 32_768,
            maxContextWindow: 32_768,
            upstreamContextWindow: 65_536,
            maxOutputTokens: 8_192,
            enabled: true
          }
        }),
        MEDCODE_LOCAL_OPENAI_BASE_URL: `${server.baseUrl}/v1`,
        MEDCODE_LOCAL_OPENAI_TIMEOUT_MS: "5000",
        MEDCODE_LOCAL_OPENAI_API_KEY: undefined,
        MEDCODE_LOCAL_OPENAI_API_KEY_FILE: undefined,
        GATEWAY_REQUIRE_ENTITLEMENT: "0"
      },
      async () => {
        const { store, headers } = createCredentialBackedStore();
        const app = buildGateway({
          authMode: "credential",
          provider: new FakeProvider(),
          sessionStore: store,
          observationStore: store,
          localContextAdmissionMode: input.mode,
          logger: false
        });
        try {
          const response = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            headers,
            payload: {
              model: "qwen3.8-27b-fp8",
              messages: [
                { role: "system", content: "Preserve the task." },
                { role: "user", content: "Continue working." }
              ],
              tools: [
                {
                  type: "function",
                  function: {
                    name: "write_file",
                    parameters: {
                      type: "object",
                      properties: { path: { type: "string" } },
                      required: ["path"]
                    }
                  }
                }
              ],
              max_tokens: 8_192
            }
          });
          assertions({
            response,
            tokenizeRequests,
            completionRequests,
            store
          });
        } finally {
          await app.close();
        }
      }
    );
  } finally {
    await server.close();
  }
}

async function eventually(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  if (lastError) {
    throw lastError;
  }
}

function clientMessagePayload(overrides: Record<string, unknown> = {}) {
  return {
    schema: "client_message.v1",
    event_id: "evt_1",
    session_id: "ses_1",
    message_id: "msg_1",
    created_at: "2026-04-29T10:00:00.000Z",
    app: {
      name: "medevidence-desktop",
      version: "1.4.6"
    },
    agent: "research",
    provider_id: "medcode",
    model_id: "medcode",
    engine: "agent",
    text: "What is the latest evidence?",
    attachments: [],
    ...overrides
  };
}

function clientDiagnosticPayload(overrides: Record<string, unknown> = {}) {
  return {
    schema: "client_diagnostic.v1",
    event_id: "diag_1",
    session_id: "ses_1",
    message_id: "msg_1",
    created_at: "2026-04-29T10:00:00.000Z",
    app: {
      name: "medevidence-desktop",
      version: "1.4.6"
    },
    category: "http",
    action: "GET /session/:sessionID/message",
    status: "ok",
    method: "GET",
    path: "/session/ses_1/message",
    duration_ms: 120,
    http_status: 200,
    metadata: {},
    ...overrides
  };
}
