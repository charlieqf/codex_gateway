import { createHash, randomUUID } from "node:crypto";
import {
  classifyProviderFailure,
  GatewayError,
  type MessageInput,
  type ProviderChatMessage,
  type ProviderAdapter,
  type ProviderErrorDiagnostic,
  type ProviderErrorEvidence,
  type ProviderFailureClassification,
  type ProviderHealth,
  type ProviderKind,
  type ProviderFailureKind,
  type ProviderFailureStage,
  type ProviderPromptTokenCount,
  type ProviderResponseSummary,
  type ProviderStreamProgress,
  type ProviderStreamTermination,
  type StreamEvent,
  type TokenUsage,
  type UpstreamAccount
} from "@codex-gateway/core";
import { buildOpenRouterIdentityGuardPrompt } from "./openrouter-identity-guard.js";
import { parseProviderError } from "./provider-error-evidence.js";
import { collectProviderContentFilter, contentPolicyViolationError, isContentFilteredFinishReason } from "./provider-content-filter.js";
import { reportModelProgress } from "./model-call-progress.js";
import {
  contextCompactionRequiredError,
  localContextWindowDetails
} from "./local-context-admission.js";

export interface OpenAICompatibleProviderOptions {
  providerKind: Extract<
    ProviderKind,
    | "openrouter"
    | "qianfan"
    | "aliyun"
    | "tencent"
    | "tiankuan"
    | "tokenswitch"
    | "local-openai"
    | "xai"
  >;
  baseUrl: string;
  apiKey: string;
  apiKeyEnv: string;
  upstreamModel: string;
  reasoning?: Record<string, unknown>;
  reasoningParameterStyle?: "object" | "effort_field";
  timeoutMs: number;
  siteUrl?: string;
  appTitle?: string;
  apiKeyRequired?: boolean;
  includeIdentityGuard?: boolean;
  preserveChatMessages?: boolean;
  healthCheck?: "configured" | "models";
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleProviderAdapter implements ProviderAdapter {
  readonly kind: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAICompatibleProviderOptions) {
    this.kind = options.providerKind;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async health(_upstreamAccount: UpstreamAccount): Promise<ProviderHealth> {
    const apiKeyRequired = this.options.apiKeyRequired ?? true;
    if (apiKeyRequired && !this.options.apiKey) {
      return {
        state: "unhealthy",
        checkedAt: new Date(),
        detail: `${this.options.apiKeyEnv} is missing.`
      };
    }
    if (this.options.healthCheck !== "models") {
      return {
        state: "healthy",
        checkedAt: new Date(),
        detail: `${this.options.providerKind} provider is configured.`
      };
    }

    const abort = createAbortSignal(undefined, Math.min(this.options.timeoutMs, 10_000));
    try {
      const response = await this.fetchImpl(modelsUrl(this.options.baseUrl), {
        method: "GET",
        headers: this.headers(),
        signal: abort.signal
      });
      if (!response.ok) {
        return {
          state: "unhealthy",
          checkedAt: new Date(),
          detail: `${this.options.providerKind} model discovery failed.`
        };
      }
      const payload = (await response.json().catch(() => null)) as unknown;
      const modelAvailable = openAIModelsContain(payload, this.options.upstreamModel);
      return {
        state: modelAvailable ? "healthy" : "degraded",
        checkedAt: new Date(),
        detail: modelAvailable
          ? `${this.options.providerKind} model is ready.`
          : `${this.options.providerKind} model is not listed.`
      };
    } catch {
      return {
        state: "unhealthy",
        checkedAt: new Date(),
        detail: `${this.options.providerKind} model discovery failed.`
      };
    } finally {
      abort.cleanup();
    }
  }

  async countPromptTokens(input: MessageInput): Promise<ProviderPromptTokenCount> {
    const abort = createAbortSignal(input.signal, Math.min(this.options.timeoutMs, 30_000));
    try {
      const response = await this.fetchImpl(tokenizeUrl(this.options.baseUrl), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: this.options.upstreamModel,
          messages: this.requestMessages(input),
          ...(nativeToolCallsEnabled(input) ? { tools: input.clientTools } : {}),
          return_token_strs: false
        }),
        signal: abort.signal
      });
      if (!response.ok) {
        throw new Error(`Provider tokenizer returned HTTP ${response.status}.`);
      }
      const payload = (await response.json()) as unknown;
      if (!isRecord(payload)) {
        throw new Error("Provider tokenizer returned an invalid response.");
      }
      const promptTokens = positiveSafeInteger(payload.count);
      const maxContextTokens = positiveSafeInteger(payload.max_model_len);
      if (promptTokens === null || maxContextTokens === null) {
        throw new Error("Provider tokenizer returned invalid token limits.");
      }
      return {
        promptTokens,
        maxContextTokens,
        source: "provider_tokenizer"
      };
    } finally {
      abort.cleanup();
    }
  }

  async *message(input: MessageInput): AsyncIterable<StreamEvent> {
    const abort = createAbortSignal(input.signal, this.options.timeoutMs);
    const startedAt = performance.now();
    let failureStage: ProviderFailureStage = "before_headers";
    let response: Response | undefined;
    let errorRequestId: string | null = null;
    let providerError: ProviderResponseSummary["providerError"];
    const contentFilter: NonNullable<ProviderResponseSummary["contentFilter"]> = [];
    let usage: TokenUsage | undefined;
    let finishReason: string | null = null;
    let terminationKind: ProviderStreamTermination = "error";
    let semanticOutputChars = 0;
    let visibleOutputChars = 0;
    const rawResponseHash = createHash("sha256");
    let rawResponseChars = 0;
    const nativeToolCalls = nativeToolCallsEnabled(input) ? new NativeToolCallAccumulator() : null;
    const progress: ProviderStreamProgress = {
      responseBytes: 0, responseChunks: 0, firstResponseByteMs: null,
      lastResponseByteMs: null, sseDataEvents: 0, reasoningChars: 0,
      observedToolCallCount: 0, toolArgumentBytes: 0
    };
    const responseSummary = (terminationKind: ProviderStreamTermination): ProviderResponseSummary => ({
      finishReason,
      upstreamRequestId: this.safeRequestId(response ? upstreamRequestId(response.headers) : null) ?? errorRequestId,
      ...(providerError ? { providerError } : {}),
      ...(contentFilter.length ? { contentFilter: structuredClone(contentFilter) } : {}),
      upstreamHttpStatus: response?.status ?? null,
      semanticOutputChars,
      visibleOutputChars,
      rawResponseHash: failureStage === "streaming" ? rawResponseHash.copy().digest("hex") : null,
      rawResponseChars: failureStage === "streaming" ? rawResponseChars : null,
      terminationKind,
      streamProgress: {
        ...progress,
        ...(nativeToolCalls?.progress() ?? {}),
        ...(usage ? { reportedUsage: { ...usage } } : {})
      }
    });
    try {
      response = await this.fetchImpl(chatCompletionsUrl(this.options.baseUrl), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(this.requestBody(input)),
        signal: abort.signal
      });
      failureStage = "after_headers";

      if (!response.ok) {
        const { error: normalized, responseSummary } = await this.errorFromResponse(response, input, failureStage);
        yield {
          type: "error",
          code: normalized.code,
          message: normalized.message,
          gatewayError: normalized,
          providerFailure: normalized.providerFailure,
          responseSummary
        };
        return;
      }

      if (!response.body) {
        const normalized = this.normalizeAndReport(
          new GatewayError({
            code: "upstream_unavailable",
            message: "MedCode service is temporarily unavailable.",
            httpStatus: 503,
            upstreamStatus: response.status
          }),
          "missing_response_body",
          input,
          {
            stage: failureStage,
            upstreamStatus: response.status,
            originHint: "provider",
            kindHint: "response_body_missing"
          }
        );
        yield {
          type: "error",
          code: normalized.code,
          message: normalized.message,
          providerFailure: normalized.providerFailure,
          responseSummary: responseSummary("error")
        };
        return;
      }

      failureStage = "streaming";
      let sawDone = false;
      let sawFinishReason = false;
      for await (const chunk of parseOpenAISse(response.body, {
        onChunk: (bytes) => {
          if (bytes === 0) return;
          const elapsed = Math.max(0, Math.round(performance.now() - startedAt));
          progress.responseBytes += bytes;
          progress.responseChunks += 1;
          progress.firstResponseByteMs ??= elapsed;
          progress.lastResponseByteMs = elapsed;
        },
        onData: (data) => {
          rawResponseHash.update(data, "utf8");
          rawResponseChars += data.length;
          progress.sseDataEvents += 1;
        }
      })) {
        if (chunk.type === "done") {
          sawDone = true;
          break;
        }
        if (isRecord(chunk.value)) collectProviderContentFilter(chunk.value.content_filter, contentFilter);
        if (isRecord(chunk.value) && chunk.value.error != null) {
          // Once filtering is confirmed, a broken trailing stream must not turn
          // the request back into a retryable transport/empty-output failure.
          if (isContentFilteredFinishReason(finishReason)) {
            throw contentPolicyViolationError(response.status);
          }
          const details = parseProviderError(chunk.value);
          providerError = details.evidence;
          errorRequestId = this.safeRequestId(...details.requestIds);
          const normalized = this.normalizeAndReport(
            openAIStreamError(chunk.value, providerError),
            "stream_error_frame",
            input,
            { stage: failureStage }
          );
          yield {
            type: "error",
            code: normalized.code,
            message: normalized.message,
            gatewayError: normalized,
            providerFailure: normalized.providerFailure,
            responseSummary: responseSummary("error")
          };
          return;
        }
        const event = mapOpenAIStreamChunk(chunk.value, nativeToolCalls);
        if (event.usage) usage = event.usage;
        if (event.finishReason !== null && !isContentFilteredFinishReason(finishReason)) {
          finishReason = event.finishReason;
          sawFinishReason = true;
        }
        semanticOutputChars += event.semanticOutputChars;
        progress.reasoningChars += event.reasoningChars ?? 0;
        // Read trailing usage/moderation metadata, but never publish content from
        // the filtering frame or any subsequent frame.
        if (isContentFilteredFinishReason(finishReason)) continue;
        // Visible text is observed once by the stream consumer. Only reasoning
        // and partial tools need this parser-side metadata callback.
        if (event.activity && event.events.length === 0) reportModelProgress(input.onModelProgress, event.activity);
        visibleOutputChars += event.visibleOutputChars;
        for (const mappedEvent of event.events) {
          yield mappedEvent;
        }
      }
      terminationKind = providerStreamTermination(sawDone, sawFinishReason);
      if (isContentFilteredFinishReason(finishReason)) throw contentPolicyViolationError(response.status);
      const completedSummary = responseSummary(terminationKind);

      if (terminationKind === "eof_before_terminal") {
        const normalized = this.normalizeAndReport(
          new GatewayError({
            code: "upstream_incomplete_stream",
            message: "MedCode upstream response ended before completion.",
            httpStatus: 502,
            upstreamStatus: response.status
          }),
          "incomplete_sse_eof",
          input,
          {
            stage: failureStage,
            upstreamStatus: response.status,
            originHint: "provider",
            kindHint: "stream_incomplete"
          }
        );
        yield {
          type: "error",
          code: normalized.code,
          message: normalized.message,
          gatewayError: normalized,
          providerFailure: normalized.providerFailure,
          responseSummary: completedSummary
        };
        return;
      }

      if (nativeToolCalls) {
        for (const event of nativeToolCalls.drain()) {
          yield event;
        }
      }

      yield {
        type: "completed",
        ...(usage ? { usage } : {}),
        responseSummary: completedSummary
      };
    } catch (err) {
      const filtered = isContentFilteredFinishReason(finishReason);
      // A confirmed policy failure takes precedence over errors while draining
      // the tail. Report an error event to every consumer, including raw sessions.
      const normalized = filtered ? withProviderFailure(contentPolicyViolationError(response?.status), classifyProviderFailure({
        stage: failureStage, upstreamStatus: response?.status, originHint: "provider", kindHint: "http_request"
      })) : this.normalizeAndReport(err, "exception", input, {
        stage: failureStage,
        upstreamStatus: response?.status,
        ...(failureStage === "streaming" && err instanceof SyntaxError
          ? { originHint: "provider" as const, kindHint: "stream_protocol" as const }
          : {})
      });
      yield {
        type: "error",
        code: normalized.code,
        message: normalized.message,
        gatewayError: normalized,
        providerFailure: normalized.providerFailure,
        ...(filtered && usage ? { usage } : {}),
        responseSummary: responseSummary(filtered ? terminationKind : "error")
      };
    } finally {
      abort.cleanup();
    }
  }

  private requestBody(input: MessageInput): Record<string, unknown> {
    return {
      model: this.options.upstreamModel,
      messages: this.requestMessages(input),
      stream: true,
      stream_options: {
        include_usage: true
      },
      ...(input.maximumOutputTokens === undefined
        ? {}
        : { max_tokens: input.maximumOutputTokens }),
      ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
      ...this.reasoningPayload(input),
      ...(nativeToolCallsEnabled(input)
        ? {
            tools: input.clientTools,
            tool_choice: input.clientToolChoice ?? "auto"
          }
        : {}),
      ...(this.options.providerKind === "xai" ? { store: false } : {})
    };
  }

  private requestMessages(input: MessageInput): Array<Record<string, unknown>> {
    if (
      this.options.preserveChatMessages === true &&
      input.chatMessages &&
      input.chatMessages.length > 0
    ) {
      return input.chatMessages.map(providerChatMessage);
    }

    return [
      ...(this.options.includeIdentityGuard === false
        ? []
        : [
            {
              role: "system",
              content: buildOpenRouterIdentityGuardPrompt()
            }
          ]),
      {
        role: "user",
        content: this.userContent(input)
      }
    ];
  }

  private userContent(input: MessageInput): string | Array<Record<string, unknown>> {
    if (!input.images || input.images.length === 0) {
      return input.message;
    }
    return [
      ...input.images.map((image) => ({
        type: "image_url",
        image_url: {
          url: image.imageUrl,
          ...(image.detail ? { detail: image.detail } : {})
        }
      })),
      {
        type: "text",
        text: input.message
      }
    ];
  }

  private reasoningPayload(input: MessageInput): Record<string, unknown> {
    const reasoning = this.reasoningForInput(input);
    if (!reasoning) {
      return {};
    }
    if (this.options.reasoningParameterStyle !== "effort_field") {
      return { reasoning };
    }
    const effort = reasoning.effort;
    if (this.options.providerKind === "tencent" && this.options.upstreamModel === "minimax-m4") {
      return { reasoning_effort: effort, reasoning_split: true };
    }
    // DeepSeek separates the thinking switch from its low/high/max budget.
    // Do not rely on a vendor's default or change GLM payloads.
    if (/^deepseek(?:\/|[-])/i.test(this.options.upstreamModel) && typeof effort === "string") {
      return effort === "none"
        ? { thinking: { type: "disabled" } }
        : { thinking: { type: "enabled" }, reasoning_effort: effort };
    }
    return typeof effort === "string" && effort.length > 0
      ? { reasoning_effort: effort }
      : {};
  }

  private reasoningForInput(input: MessageInput): Record<string, unknown> | undefined {
    if (input.reasoningEffort) {
      return {
        ...(this.options.reasoning ?? {}),
        effort: input.reasoningEffort
      };
    }
    return this.options.reasoning;
  }

  private headers(): HeadersInit {
    return {
      ...(this.options.apiKey
        ? { authorization: `Bearer ${this.options.apiKey}` }
        : {}),
      "content-type": "application/json",
      ...(this.options.providerKind === "openrouter" && this.options.siteUrl
        ? { "HTTP-Referer": this.options.siteUrl }
        : {}),
      ...(this.options.providerKind === "openrouter" && this.options.appTitle
        ? { "X-OpenRouter-Title": this.options.appTitle }
        : {})
    };
  }

  private async errorFromResponse(
    response: Response,
    input: MessageInput,
    stage: ProviderFailureStage
  ): Promise<{ error: GatewayError; responseSummary: ProviderResponseSummary }> {
    // HTTP status remains authoritative if the optional diagnostic body cannot be read.
    const body = await response.text().catch(() => null);
    let parsedBody: unknown = body;
    if (body) {
      try { parsedBody = JSON.parse(body); } catch { /* Non-JSON error body. */ }
    }
    const details = parseProviderError(parsedBody, response.status);
    const contentFilter = collectProviderContentFilter(isRecord(parsedBody) ? parsedBody.content_filter : undefined);
    const requestId = this.safeRequestId(upstreamRequestId(response.headers), ...details.requestIds);
    const normalized = this.normalizeAndReport(
      new UpstreamHttpError(response.status, body || response.statusText),
      "http_response",
      input,
      { stage, upstreamStatus: response.status }
    );
    const retryAfter = response.headers.get("retry-after")?.trim();
    const parsedDelay = retryAfter && /^\d+$/.test(retryAfter)
      ? Math.ceil(Number(retryAfter))
      : retryAfter && /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter)
        ? Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000)) : NaN;
    const error = response.status === 429 && Number.isSafeInteger(parsedDelay) && parsedDelay <= 86400
      ? new GatewayError({ ...normalized, message: normalized.message,
          retryAfterSeconds: parsedDelay, upstreamRetryAfterSeconds: parsedDelay })
      : normalized;
    return { error, responseSummary: {
      finishReason: null, upstreamRequestId: requestId, upstreamHttpStatus: response.status,
      providerError: details.evidence,
      ...(contentFilter.length ? { contentFilter } : {}),
      semanticOutputChars: 0, visibleOutputChars: 0,
      rawResponseHash: body === null ? null : createHash("sha256").update(body).digest("hex"),
      rawResponseChars: body?.length ?? null,
      terminationKind: "error"
    } };
  }

  private normalizeAndReport(
    err: unknown,
    source: string,
    input: MessageInput,
    context: ProviderFailureContext
  ): GatewayError {
    const abortSource = providerAbortSource(input.signal, err);
    const failure = classifyProviderFailure({
      error: err,
      stage: context.stage,
      upstreamStatus: context.upstreamStatus,
      abortSource,
      originHint: context.originHint,
      kindHint: context.kindHint
    });
    // Preserve an internal gateway abort marker through normalization, while
    // retaining the adapter's actual stage and HTTP status. It distinguishes a
    // bounded attempt cutoff from cancellation of the whole client request.
    const abortFailure = input.signal?.aborted && input.signal.reason instanceof GatewayError
      ? input.signal.reason.providerFailure : undefined;
    if (failure.origin === "gateway" && abortFailure?.origin === "gateway") {
      failure.transportCode = abortFailure.transportCode ?? failure.transportCode;
    }
    const normalizedBase =
      input.signal?.aborted && input.signal.reason instanceof GatewayError
        ? input.signal.reason
        : failure.kind === "body_timeout" || failure.kind === "headers_timeout"
          ? new GatewayError({ code: "upstream_timeout", message: "MedCode service timed out.", httpStatus: 504 })
          : this.normalize(err, input);
    const normalized = withProviderFailure(
      new GatewayError({
        ...normalizedBase,
        message: modelRequestErrorMessage(normalizedBase, failure, input)
      }),
      failure
    );
    if (input.onProviderError) {
      try {
        input.onProviderError(createProviderErrorDiagnostic(err, source, normalized));
      } catch {
        // Diagnostic hooks must not mask provider errors.
      }
    }
    return normalized;
  }

  private safeRequestId(...candidates: unknown[]): string | null {
    for (const candidate of candidates) {
      if (typeof candidate === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(candidate) &&
        (!this.options.apiKey || !candidate.includes(this.options.apiKey)) && !/^(sk-|xai-|cgu_)/i.test(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private normalize(err: unknown, input?: MessageInput): GatewayError {
    if (err instanceof GatewayError) {
      return err;
    }
    if (err instanceof UpstreamHttpError) {
      if (err.status === 413) {
        const hasImages = Boolean(input?.images?.length);
        return new GatewayError({
          code: "invalid_request",
          message: hasImages
            ? "发送的内容超过上游请求大小限制，请缩小图片、减少本轮图片或分批处理后重试。"
            : "发送的内容超过上游请求大小限制，请减少本轮内容或分批处理后重试。",
          httpStatus: 413,
          upstreamStatus: 413,
          // The provider's limit and rejected byte count are not known. Never
          // substitute the Gateway's local limit or infer a token overflow.
          requestLimitDetails: { kind: "request_bytes", origin: "upstream", maximum: null, actual: null },
          recoveryOwner: "client",
          transformedRetryAllowed: true,
          recommendedAction: hasImages ? "reduce_image_payload" : "reduce_request_payload"
        });
      }
      if (err.status === 429) {
        return new GatewayError({
          code: "rate_limited",
          message: "MedCode service rate limit reached.",
          httpStatus: 429,
          retryAfterSeconds: 60,
          upstreamStatus: err.status
        });
      }
      if (err.status === 400) {
        const contextWindowDetails =
          this.options.providerKind === "local-openai"
            ? localContextWindowDetails(err.message, input?.maximumOutputTokens)
            : null;
        if (contextWindowDetails) {
          return contextCompactionRequiredError(contextWindowDetails, err.status);
        }
        return new GatewayError({
          code: "invalid_request",
          message: "MedCode upstream rejected the request.",
          httpStatus: 400,
          upstreamStatus: err.status
        });
      }
      if (err.status === 408 || err.status === 504) {
        return new GatewayError({
          code: "upstream_timeout",
          message: "MedCode service timed out.",
          httpStatus: 504,
          upstreamStatus: err.status
        });
      }
      return new GatewayError({
        code: "upstream_unavailable",
        message: "MedCode service is temporarily unavailable.",
        httpStatus: err.status >= 500 ? 503 : 502,
        upstreamStatus: err.status
      });
    }

    if (isAbortError(err)) {
      return new GatewayError({
        code: "upstream_timeout",
        message: "MedCode service timed out.",
        httpStatus: 504
      });
    }

    return new GatewayError({
      code: "upstream_unavailable",
      message: "MedCode service is temporarily unavailable.",
      httpStatus: 503
    });
  }
}

// Describe the failed operation, not the availability of the entire product.
// Keep codes and recovery metadata unchanged for installed Desktop clients.
function modelRequestErrorMessage(
  error: GatewayError,
  failure: ProviderFailureClassification,
  input: MessageInput
): string {
  const operation = input.images?.length ? "图片分析" : "模型处理";
  const retry = "请稍后在当前对话中重试；如持续失败，请联系支持并提供请求编号。";
  if (error.code === "upstream_timeout") {
    return `${operation}响应超时，本次请求未完成。${retry}`;
  }
  if (error.code !== "upstream_unavailable") {
    return error.message;
  }
  if (failure.kind === "http_auth" || failure.kind === "provider_reauth") {
    return `${operation}服务的接入配置异常，本次请求未完成。请联系支持并提供请求编号。`;
  }
  if (failure.origin === "network" || failure.origin === "proxy") {
    return `${operation}连接异常，本次请求未完成。${retry}`;
  }
  if (failure.kind === "http_server") {
    return `${operation}时发生处理错误，本次请求未完成。${retry}`;
  }
  return `${operation}未返回有效结果，本次请求未完成。${retry}`;
}

interface ParsedOpenAIChunk {
  activity?: "reasoning" | "generating";
  events: StreamEvent[];
  usage?: TokenUsage;
  finishReason: string | null;
  semanticOutputChars: number;
  visibleOutputChars: number;
  reasoningChars?: number;
}

interface ProviderFailureContext {
  stage: ProviderFailureStage;
  upstreamStatus?: number | null;
  originHint?: ProviderFailureClassification["origin"];
  kindHint?: ProviderFailureKind;
}

interface ParsedOpenAISseData {
  type: "data";
  value: unknown;
  rawData: string;
}

interface ParsedOpenAISseDone {
  type: "done";
}

async function* parseOpenAISse(
  body: ReadableStream<Uint8Array>,
  observe: { onChunk(bytes: number): void; onData(data: string): void }
): AsyncIterable<ParsedOpenAISseData | ParsedOpenAISseDone> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      observe.onChunk(value.byteLength);
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) {
          continue;
        }
        const data = trimmed.slice("data:".length).trim();
        if (!data) {
          continue;
        }
        if (data === "[DONE]") {
          yield { type: "done" };
          return;
        }
        observe.onData(data);
        yield {
          type: "data",
          value: JSON.parse(data) as unknown,
          rawData: data
        };
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice("data:".length).trim();
      if (data === "[DONE]") {
        yield { type: "done" };
        return;
      }
      if (data) {
        observe.onData(data);
        yield {
          type: "data",
          value: JSON.parse(data) as unknown,
          rawData: data
        };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function providerStreamTermination(
  sawDone: boolean,
  sawFinishReason: boolean
): ProviderStreamTermination {
  if (sawDone && sawFinishReason) {
    return "finish_reason_and_done";
  }
  if (sawDone) {
    return "done";
  }
  return "eof_before_terminal";
}

function mapOpenAIStreamChunk(
  chunk: unknown,
  nativeToolCalls: NativeToolCallAccumulator | null = null
): ParsedOpenAIChunk {
  if (!isRecord(chunk)) {
    return { events: [], finishReason: null, semanticOutputChars: 0, visibleOutputChars: 0 };
  }
  const usage = mapUsage(chunk.usage);
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const choice = choices[0];
  if (!isRecord(choice)) {
    return usage
      ? { events: [], usage, finishReason: null, semanticOutputChars: 0, visibleOutputChars: 0 }
      : { events: [], finishReason: null, semanticOutputChars: 0, visibleOutputChars: 0 };
  }

  const events: StreamEvent[] = [];
  const delta = choice.delta;
  let semanticOutputChars = 0;
  let reasoningOutputChars = 0;
  let generating = false;
  if (isRecord(delta)) {
    const content = delta.content;
    if (typeof content === "string" && content.length > 0) {
      events.push({ type: "message_delta", text: content });
      semanticOutputChars += content.length;
    }
    const refusal = delta.refusal;
    if (typeof refusal === "string" && refusal.length > 0) {
      events.push({ type: "message_delta", text: refusal });
      semanticOutputChars += refusal.length;
    }
    const reasoningContent =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
    if (reasoningContent.length > 0) {
      // Reasoning never reaches the caller as an event, so it counts as
      // upstream activity only.
      semanticOutputChars += reasoningContent.length;
      reasoningOutputChars += reasoningContent.length;
    }
    if (nativeToolCalls === null) {
      semanticOutputChars += structuredOutputChars(delta.tool_calls);
      semanticOutputChars += structuredOutputChars(delta.function_call);
    }
    if (nativeToolCalls) semanticOutputChars += nativeToolCalls.append(delta.tool_calls);
    generating = hasToolOutput(delta.function_call) ||
      (Array.isArray(delta.tool_calls) && delta.tool_calls.some(call => isRecord(call) && hasToolOutput(call.function)));
  }

  return {
    events,
    ...(generating ? { activity: "generating" as const } : reasoningOutputChars > 0 ? { activity: "reasoning" as const } : {}),
    ...(usage ? { usage } : {}),
    finishReason:
      typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    semanticOutputChars,
    visibleOutputChars: semanticOutputChars - reasoningOutputChars,
    reasoningChars: reasoningOutputChars
  };
}

function hasToolOutput(value: unknown): boolean {
  return isRecord(value) && (
    typeof value.name === "string" && value.name.length > 0 ||
    typeof value.arguments === "string" && value.arguments.length > 0
  );
}

function structuredOutputChars(value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function openAIStreamError(
  chunk: Record<string, unknown>,
  evidence: ProviderErrorEvidence
): GatewayError | UpstreamHttpError {
  const error = chunk.error;
  const errorRecord = isRecord(error) ? error : null;
  const rawText = safeJson(error);
  const status = evidence.status;
  const classifierText = [
    errorRecord?.code,
    errorRecord?.type,
    errorRecord?.message,
    rawText
  ]
    .map((value) => (typeof value === "string" ? value : ""))
    .join(" ");

  if (/content[_ -]?filter|content[_ -]?policy|moderation|safety/i.test(classifierText)) {
    return contentPolicyViolationError(evidence.statusSource !== "fallback" ? status : undefined);
  }
  return new UpstreamHttpError(status, rawText);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

interface PendingNativeToolCall {
  index: number;
  id: string | null;
  name: string;
  argumentsJson: string;
}

class NativeToolCallAccumulator {
  private readonly pending = new Map<number, PendingNativeToolCall>();

  append(value: unknown): number {
    if (!Array.isArray(value)) {
      return 0;
    }
    let argumentChars = 0;
    for (const [fallbackIndex, item] of value.entries()) {
      if (!isRecord(item)) {
        continue;
      }
      const index =
        typeof item.index === "number" && Number.isInteger(item.index)
          ? item.index
          : fallbackIndex;
      const current =
        this.pending.get(index) ??
        ({
          index,
          id: null,
          name: "",
          argumentsJson: ""
        } satisfies PendingNativeToolCall);

      if (typeof item.id === "string" && item.id.length > 0) {
        current.id = item.id;
      }

      if (isRecord(item.function)) {
        if (typeof item.function.name === "string" && item.function.name.length > 0) {
          current.name += item.function.name;
        }
        if (typeof item.function.arguments === "string") {
          current.argumentsJson += item.function.arguments;
          argumentChars += item.function.arguments.length;
        }
      }

      this.pending.set(index, current);
    }
    return argumentChars;
  }

  progress(): Pick<ProviderStreamProgress, "observedToolCallCount" | "toolArgumentBytes"> {
    return {
      observedToolCallCount: this.pending.size,
      toolArgumentBytes: [...this.pending.values()].reduce((bytes, call) => bytes + Buffer.byteLength(call.argumentsJson, "utf8"), 0)
    };
  }

  drain(): StreamEvent[] {
    if (this.pending.size === 0) {
      return [];
    }

    const events = [...this.pending.values()]
      .sort((a, b) => a.index - b.index)
      .filter((item) => item.name.length > 0)
      .map((item) => {
        const argumentsJson = item.argumentsJson || "{}";
        return {
          type: "tool_call" as const,
          callId: item.id ?? `call_${randomUUID().replaceAll("-", "")}`,
          name: item.name,
          arguments: parseToolArguments(argumentsJson),
          argumentsJson
        };
      });
    this.pending.clear();
    return events;
  }
}

function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function nativeToolCallsEnabled(input: MessageInput): boolean {
  return (
    input.clientTools !== undefined &&
    input.clientTools.length > 0 &&
    input.clientToolChoice !== "none"
  );
}

function mapUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const promptTokens = tokenCount(value.prompt_tokens);
  const completionTokens = tokenCount(value.completion_tokens);
  const totalTokens = tokenCount(value.total_tokens);
  const promptDetails = isRecord(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : null;
  const completionDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : null;
  const cachedPromptTokens = tokenCount(promptDetails?.cached_tokens);
  const reasoningTokens = tokenCount(completionDetails?.reasoning_tokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens: totalTokens || promptTokens + completionTokens,
    ...(cachedPromptTokens > 0 ? { cachedPromptTokens } : {}),
    ...(completionDetails && "reasoning_tokens" in completionDetails
      ? { reasoningTokens }
      : {})
  };
}

function createAbortSignal(
  inputSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup(): void } {
  const controller = new AbortController();
  const abortFromInput = () => controller.abort(inputSignal?.reason);
  if (inputSignal?.aborted) {
    abortFromInput();
  } else {
    inputSignal?.addEventListener("abort", abortFromInput, { once: true });
  }
  const timeout = setTimeout(() => {
    controller.abort(new Error("upstream_timeout"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      inputSignal?.removeEventListener("abort", abortFromInput);
    }
  };
}

function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function modelsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/models`;
}

function tokenizeUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "")}/tokenize`;
}

function openAIModelsContain(value: unknown, model: string): boolean {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    return false;
  }
  return value.data.some((entry) => isRecord(entry) && entry.id === model);
}

function providerChatMessage(message: ProviderChatMessage): Record<string, unknown> {
  return {
    role: message.role,
    ...(message.content === undefined ? {} : { content: message.content }),
    ...(typeof message.name === "string" ? { name: message.name } : {}),
    ...(typeof message.tool_call_id === "string"
      ? { tool_call_id: message.tool_call_id }
      : {}),
    ...(message.tool_calls === undefined ? {} : { tool_calls: message.tool_calls })
  };
}

function upstreamRequestId(headers: Headers): string | null {
  return (
    headers.get("x-request-id") ??
    headers.get("x-openrouter-request-id") ??
    headers.get("x-bce-request-id") ??
    headers.get("openai-request-id") ??
    headers.get("x-zai-request-id") ??
    headers.get("x-ds-request-id")
  );
}

class UpstreamHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "UpstreamHttpError";
  }
}

function createProviderErrorDiagnostic(
  err: unknown,
  source: string,
  normalized: GatewayError
): ProviderErrorDiagnostic {
  return {
    source,
    code: normalized.code,
    publicMessage: normalized.message,
    rawMessage: sanitizeProviderErrorText(errorMessage(err)),
    failure:
      normalized.providerFailure ??
      classifyProviderFailure({ error: err, stage: "unknown" }),
    ...(err instanceof UpstreamHttpError ? { rawStatus: err.status } : {})
  };
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.message === "upstream_timeout") {
    return true;
  }
  return err instanceof DOMException && err.name === "AbortError";
}

function providerAbortSource(
  inputSignal: AbortSignal | undefined,
  err: unknown
): "client" | "gateway" | null {
  if (inputSignal?.aborted) {
    return gatewayErrorCode(inputSignal.reason) === "upstream_timeout"
      ? "gateway"
      : "client";
  }
  if (
    gatewayErrorCode(err) === "upstream_timeout" ||
    (err instanceof Error && err.message === "upstream_timeout") ||
    (err instanceof DOMException && err.name === "TimeoutError")
  ) {
    return "gateway";
  }
  return null;
}

function gatewayErrorCode(value: unknown): string | null {
  return value instanceof GatewayError ? value.code : null;
}

function withProviderFailure(
  error: GatewayError,
  providerFailure: ProviderFailureClassification
): GatewayError & { readonly providerFailure: ProviderFailureClassification } {
  if (error.providerFailure === providerFailure) {
    return error as GatewayError & {
      readonly providerFailure: ProviderFailureClassification;
    };
  }
  return new GatewayError({
    code: error.code,
    message: error.message,
    httpStatus: error.httpStatus,
    retryAfterSeconds: error.retryAfterSeconds,
    upstreamRetryAfterSeconds: error.upstreamRetryAfterSeconds,
    upstreamStatus: error.upstreamStatus,
    contractVersion: error.contractVersion,
    failureKind: error.failureKind,
    transformedRetryAllowed: error.transformedRetryAllowed,
    recommendedAction: error.recommendedAction,
    recoveryOwner: error.recoveryOwner,
    parameter: error.parameter,
    requestedValue: error.requestedValue,
    supportedValues: error.supportedValues,
    contextWindowDetails: error.contextWindowDetails,
    imageLimitDetails: error.imageLimitDetails,
    requestLimitDetails: error.requestLimitDetails,
    providerFailure
  }) as GatewayError & { readonly providerFailure: ProviderFailureClassification };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function sanitizeProviderErrorText(value: string): string {
  const redacted = value
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted>")
    .replace(/\bbce-v3\/[A-Za-z0-9_-]+\/[A-Za-z0-9]+\b/g, "bce-v3/<redacted>")
    .replace(
      /\b(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|cookie|set-cookie|password)\s*[:=]\s*["']?[^"',\s;}]+/gi,
      "$1=<redacted>"
    )
    .replace(
      /([?&]X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s"'<>]+/gi,
      "$1<redacted>"
    )
    .replace(
      /(\b(?:q-ak|q-signature|x-cos-security-token)=)[^&\s"'<>]+/gi,
      "$1<redacted>"
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-<redacted>");
  return redacted.length > 2048 ? `${redacted.slice(0, 2048)}...[truncated]` : redacted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
