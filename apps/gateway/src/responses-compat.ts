import { randomUUID } from "node:crypto";
import { validateVisionInputLimits } from "./services/vision-input-policy.js";
import {
  beginVisionScan,
  noteVisionContainer,
  type VisionObservation
} from "./services/vision-observation.js";
import {
  GatewayError,
  desktopCloudPublicModelIds,
  normalizePublicModelId,
  isRecord,
  type MessageImageInput
} from "@codex-gateway/core";
import {
  gatewayErrorMetadata,
  gatewayErrorPublicMessage,
  gatewayErrorRetryable,
  type GatewayErrorResponseContext
} from "./http/error-response.js";
import {
  appendMessageImageInput,
  type ChatCompletionRequest,
  type ChatCompletionMessage,
  type ChatCompletionToolChoice,
  type OpenAIChatToolCall,
  type OpenAIChatToolDefinition
} from "./openai-compat.js";

export interface ParsedResponsesRequest {
  stream: boolean;
  instructions: string | null;
  promptCacheKey: string | null;
  chatRequest: ChatCompletionRequest;
}

export interface ResponsesStreamState {
  responseId: string;
  createdAt: number;
}

export interface ResponsesSseEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface ResponsesResult {
  response: Record<string, unknown>;
  events: ResponsesSseEvent[];
}

export function parseResponsesRequest(
  body: unknown,
  requiredModel?: string | readonly string[],
  observation?: VisionObservation
): ParsedResponsesRequest | GatewayError {
  if (!isRecord(body)) {
    return invalidRequest("Request body must be a JSON object.");
  }

  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    return invalidRequest("model must be a non-empty string.");
  }
  const allowedModels = typeof requiredModel === "string" ? [requiredModel] : requiredModel ?? desktopCloudPublicModelIds;
  const requested = requiredModel === undefined ? normalizePublicModelId(model) : model;
  if (!requested || !allowedModels.includes(requested)) {
    return invalidRequest(`This Responses endpoint requires model=${allowedModels.join(" or ")}.`);
  }

  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return invalidRequest("stream must be a boolean when provided.");
  }
  const stream = body.stream === true;

  if (body.store !== undefined && typeof body.store !== "boolean") {
    return invalidRequest("store must be a boolean when provided.");
  }
  if (body.store === true) {
    return unsupportedParameter(
      "store",
      "store=true is not supported; send store=false and replay the full input history."
    );
  }
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    return unsupportedParameter(
      "previous_response_id",
      "previous_response_id is not supported; replay the full input history instead."
    );
  }

  let instructions: string | null = null;
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== "string") {
      return invalidRequest("instructions must be a string when provided.");
    }
    instructions = body.instructions;
  }

  const messages: ChatCompletionMessage[] = [];
  const images: MessageImageInput[] = [];
  if (instructions?.trim()) {
    messages.push({ role: "developer", content: instructions });
  }
  const inputError = appendResponsesInput(messages, images, body.input, observation);
  if (inputError) {
    return inputError;
  }
  // Every input item was scanned, so the totals are exact even if admission now rejects.
  if (observation) observation.scanned = true;
  const imageLimitError = validateVisionInputLimits(images);
  if (imageLimitError) return imageLimitError;
  if (messages.length === 0) {
    return invalidRequest("input must contain at least one supported message or tool item.");
  }

  const tools = parseResponsesTools(body.tools);
  if (tools instanceof GatewayError) {
    return tools;
  }
  const toolChoice = parseResponsesToolChoice(body.tool_choice, tools);
  if (toolChoice instanceof GatewayError) {
    return toolChoice;
  }

  let reasoningEffort: string | undefined;
  if (body.reasoning !== undefined && body.reasoning !== null) {
    if (!isRecord(body.reasoning)) {
      return invalidRequest("reasoning must be an object when provided.");
    }
    if (body.reasoning.effort !== undefined && body.reasoning.effort !== null) {
      if (
        typeof body.reasoning.effort !== "string" ||
        body.reasoning.effort.trim().length === 0
      ) {
        return invalidRequest("reasoning.effort must be a non-empty string when provided.");
      }
      reasoningEffort = body.reasoning.effort.trim();
    }
  }

  let promptCacheKey: string | null = null;
  if (body.prompt_cache_key !== undefined && body.prompt_cache_key !== null) {
    if (
      typeof body.prompt_cache_key !== "string" ||
      body.prompt_cache_key.trim().length === 0 ||
      body.prompt_cache_key.trim().length > 128
    ) {
      return invalidRequest("prompt_cache_key must be a string between 1 and 128 characters.");
    }
    promptCacheKey = body.prompt_cache_key.trim();
  }

  let maximumOutputTokens: number | undefined;
  if (body.max_output_tokens !== undefined && body.max_output_tokens !== null) {
    if (
      !Number.isSafeInteger(body.max_output_tokens) ||
      (body.max_output_tokens as number) <= 0
    ) {
      return invalidRequest("max_output_tokens must be a positive integer when provided.");
    }
    maximumOutputTokens = body.max_output_tokens as number;
  }

  const chatRequest: ChatCompletionRequest = {
    model,
    messages,
    stream: false,
    ...(images.length > 0 ? { images } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(maximumOutputTokens !== undefined ? { maximumOutputTokens } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    toolChoice,
    preserveAutoToolChoice: true
  };

  return {
    stream,
    instructions,
    promptCacheKey,
    chatRequest
  };
}

export function createResponsesResult(
  request: ParsedResponsesRequest,
  chatCompletion: unknown,
  now = new Date(),
  streamState?: ResponsesStreamState
): ResponsesResult | GatewayError {
  if (!isRecord(chatCompletion)) {
    return upstreamShapeError();
  }
  const choices = chatCompletion.choices;
  if (!Array.isArray(choices) || !isRecord(choices[0]) || !isRecord(choices[0].message)) {
    return upstreamShapeError();
  }

  const message = choices[0].message;
  const output: Array<Record<string, unknown>> = [];
  const content = typeof message.content === "string" ? message.content : "";
  if (content.length > 0) {
    output.push(createAssistantMessageOutput(content));
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    for (const rawToolCall of message.tool_calls) {
      const toolCall = parseChatToolCall(rawToolCall);
      if (toolCall instanceof GatewayError) {
        return toolCall;
      }
      output.push({
        id: `fc_${randomUUID().replaceAll("-", "")}`,
        type: "function_call",
        status: "completed",
        call_id: toolCall.id,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments
      });
    }
  }
  if (output.length === 0) {
    output.push(createAssistantMessageOutput(""));
  }

  const responseId = streamState?.responseId ?? createResponseId();
  const createdAt = streamState?.createdAt ?? Math.floor(now.getTime() / 1000);
  const completedAt = Math.floor(now.getTime() / 1000);
  const usage = responsesUsage(chatCompletion.usage);
  const response = baseResponse({
    id: responseId,
    createdAt,
    completedAt,
    status: "completed",
    model: request.chatRequest.model,
    output,
    instructions: request.instructions,
    reasoningEffort: request.chatRequest.reasoningEffort ?? null,
    toolChoice: request.chatRequest.toolChoice,
    tools: request.chatRequest.tools ?? [],
    usage
  });

  return {
    response,
    events: responsesEvents(
      response,
      output,
      request,
      createdAt,
      usage,
      streamState === undefined
    )
  };
}

export function createResponsesStreamStart(
  request: ParsedResponsesRequest,
  now = new Date()
): { state: ResponsesStreamState; event: ResponsesSseEvent } {
  const state = {
    responseId: createResponseId(),
    createdAt: Math.floor(now.getTime() / 1000)
  };
  const response = baseResponse({
    id: state.responseId,
    createdAt: state.createdAt,
    completedAt: null,
    status: "in_progress",
    model: request.chatRequest.model,
    output: [],
    instructions: request.instructions,
    reasoningEffort: request.chatRequest.reasoningEffort ?? null,
    toolChoice: request.chatRequest.toolChoice,
    tools: request.chatRequest.tools ?? [],
    usage: null
  });
  return {
    state,
    event: event("response.created", { response })
  };
}

export function createResponsesFailedEvent(
  request: ParsedResponsesRequest,
  state: ResponsesStreamState,
  error: GatewayError,
  now = new Date(),
  context: GatewayErrorResponseContext = {}
): ResponsesSseEvent {
  const response = {
    ...baseResponse({
      id: state.responseId,
      createdAt: state.createdAt,
      completedAt: Math.floor(now.getTime() / 1000),
      status: "failed",
      model: request.chatRequest.model,
      output: [],
      instructions: request.instructions,
      reasoningEffort: request.chatRequest.reasoningEffort ?? null,
      toolChoice: request.chatRequest.toolChoice,
      tools: request.chatRequest.tools ?? [],
      usage: null
    }),
    error: {
      code: error.code,
      message: gatewayErrorPublicMessage(error),
      retryable: gatewayErrorRetryable(error),
      ...(context.requestId ? { request_id: context.requestId } : {}),
      ...gatewayErrorMetadata(error, context)
    }
  };
  return event("response.failed", { response });
}

function appendResponsesInput(
  messages: ChatCompletionMessage[],
  images: MessageImageInput[],
  input: unknown,
  observation?: VisionObservation
): GatewayError | null {
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    noteVisionContainer(observation, 0, "user");
    return null;
  }
  if (!Array.isArray(input)) {
    return invalidRequest("input must be a string or an array.");
  }

  beginVisionScan(observation);
  for (const [index, item] of input.entries()) {
    if (!isRecord(item) || typeof item.type !== "string") {
      return invalidRequest(`input[${index}] must be an object with a type.`);
    }
    if (item.type === "reasoning") {
      continue;
    }
    if (item.type === "message") {
      if (
        typeof item.role !== "string" ||
        !["system", "developer", "user", "assistant"].includes(item.role)
      ) {
        return invalidRequest(`input[${index}].role is not supported.`);
      }
      noteVisionContainer(observation, index, item.role);
      const text = responsesContentText(
        item.content,
        `input[${index}].content`,
        images,
        observation,
        index
      );
      if (text instanceof GatewayError) {
        return text;
      }
      messages.push({ role: item.role, content: text });
      continue;
    }
    if (item.type === "function_call") {
      if (
        typeof item.call_id !== "string" ||
        !item.call_id ||
        typeof item.name !== "string" ||
        !item.name ||
        typeof item.arguments !== "string"
      ) {
        return invalidRequest(`input[${index}] is not a valid function_call item.`);
      }
      const call: OpenAIChatToolCall = {
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments }
      };
      const previous = messages.at(-1);
      if (
        previous?.role === "assistant" &&
        (previous.tool_calls === undefined || Array.isArray(previous.tool_calls))
      ) {
        previous.tool_calls = [...(previous.tool_calls ?? []), call];
      } else {
        messages.push({ role: "assistant", content: null, tool_calls: [call] });
      }
      continue;
    }
    if (item.type === "function_call_output") {
      if (typeof item.call_id !== "string" || !item.call_id) {
        return invalidRequest(`input[${index}].call_id must be a non-empty string.`);
      }
      // A native tool output is not a user carrier, so its images count as outside.
      noteVisionContainer(observation, index, "tool");
      const output = toolOutputText(item.output, `input[${index}].output`, images, observation, index);
      if (output instanceof GatewayError) {
        return output;
      }
      messages.push({ role: "tool", tool_call_id: item.call_id, content: output });
      continue;
    }
    return invalidRequest(`input[${index}].type=${item.type} is not supported.`);
  }
  return null;
}

function responsesContentText(
  value: unknown,
  path: string,
  images: MessageImageInput[],
  observation?: VisionObservation,
  container?: number
): string | GatewayError {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return invalidRequest(`${path} must be a string or an array.`);
  }
  const parts: string[] = [];
  for (const [index, part] of value.entries()) {
    if (!isRecord(part)) {
      return invalidRequest(`${path}[${index}] must be a supported text part.`);
    }
    if (
      ["input_text", "output_text", "text"].includes(String(part.type)) &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
      continue;
    }
    if (part.type === "refusal" && typeof part.refusal === "string") {
      parts.push(part.refusal);
      continue;
    }
    if (part.type === "input_image") {
      const error = appendMessageImageInput(
        images,
        part.image_url,
        part.detail,
        `${path}[${index}]`,
        observation,
        container
      );
      if (error) {
        return error;
      }
      parts.push("\n[Image attachment provided separately to the vision model.]\n");
      continue;
    }
    if (part.type === "input_file") {
      parts.push("\n[File attachment omitted: MedCode cannot access file content.]\n");
      continue;
    }
    return unsupportedParameter(
      `${path}[${index}]`,
      `Content part type=${String(part.type)} is not supported.`
    );
  }
  return parts.join("");
}

function toolOutputText(
  value: unknown,
  path: string,
  images: MessageImageInput[],
  observation?: VisionObservation,
  container?: number
): string | GatewayError {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return responsesContentText(value, path, images, observation, container);
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return invalidRequest(`${path} must be serializable.`);
  }
}

function parseResponsesTools(value: unknown): OpenAIChatToolDefinition[] | GatewayError {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    return invalidRequest("tools must be an array when provided.");
  }
  const tools: OpenAIChatToolDefinition[] = [];
  for (const [index, item] of value.entries()) {
    if (!isRecord(item) || typeof item.type !== "string") {
      return invalidRequest(`tools[${index}] must be an object with a type.`);
    }
    if (item.type !== "function") {
      continue;
    }
    if (typeof item.name !== "string" || !item.name) {
      return invalidRequest(`tools[${index}].name must be a non-empty string.`);
    }
    if (item.parameters !== undefined && !isRecord(item.parameters)) {
      return invalidRequest(`tools[${index}].parameters must be an object.`);
    }
    tools.push({
      type: "function",
      function: {
        name: item.name,
        ...(typeof item.description === "string" ? { description: item.description } : {}),
        ...(isRecord(item.parameters) ? { parameters: item.parameters } : {})
      }
    });
  }
  return tools;
}

function parseResponsesToolChoice(
  value: unknown,
  tools: OpenAIChatToolDefinition[]
): ChatCompletionToolChoice | GatewayError {
  if (value === undefined || value === null) {
    return "auto";
  }
  if (value === "auto" || value === "none" || value === "required") {
    return value;
  }
  if (isRecord(value) && value.type === "function" && typeof value.name === "string") {
    if (!tools.some((tool) => tool.function.name === value.name)) {
      return invalidRequest(`tool_choice references unknown function ${value.name}.`);
    }
    return { type: "function", function: { name: value.name } };
  }
  return invalidRequest("tool_choice is not supported.");
}

function parseChatToolCall(value: unknown): OpenAIChatToolCall | GatewayError {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.type !== "function" ||
    !isRecord(value.function) ||
    typeof value.function.name !== "string" ||
    typeof value.function.arguments !== "string"
  ) {
    return upstreamShapeError();
  }
  return {
    id: value.id,
    type: "function",
    function: { name: value.function.name, arguments: value.function.arguments }
  };
}

function responsesEvents(
  completedResponse: Record<string, unknown>,
  output: Array<Record<string, unknown>>,
  request: ParsedResponsesRequest,
  createdAt: number,
  usage: Record<string, unknown> | null,
  includeCreatedEvent: boolean
): ResponsesSseEvent[] {
  const responseId = String(completedResponse.id);
  const created = baseResponse({
    id: responseId,
    createdAt,
    completedAt: null,
    status: "in_progress",
    model: request.chatRequest.model,
    output: [],
    instructions: request.instructions,
    reasoningEffort: request.chatRequest.reasoningEffort ?? null,
    toolChoice: request.chatRequest.toolChoice,
    tools: request.chatRequest.tools ?? [],
    usage: null
  });
  const events: ResponsesSseEvent[] = includeCreatedEvent
    ? [event("response.created", { response: created })]
    : [];

  output.forEach((item, outputIndex) => {
    if (item.type === "function_call") {
      const pending = { ...item, status: "in_progress", arguments: "" };
      events.push(event("response.output_item.added", { output_index: outputIndex, item: pending }));
      events.push(
        event("response.function_call_arguments.delta", {
          item_id: item.id,
          output_index: outputIndex,
          delta: item.arguments
        })
      );
      events.push(
        event("response.function_call_arguments.done", {
          item_id: item.id,
          output_index: outputIndex,
          arguments: item.arguments
        })
      );
      events.push(event("response.output_item.done", { output_index: outputIndex, item }));
      return;
    }

    const content = Array.isArray(item.content) && isRecord(item.content[0])
      ? item.content[0]
      : { type: "output_text", text: "", annotations: [] };
    const text = typeof content.text === "string" ? content.text : "";
    events.push(
      event("response.output_item.added", {
        output_index: outputIndex,
        item: { ...item, status: "in_progress", content: [] }
      })
    );
    events.push(
      event("response.content_part.added", {
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] }
      })
    );
    events.push(
      event("response.output_text.delta", {
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        delta: text
      })
    );
    events.push(
      event("response.output_text.done", {
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        text
      })
    );
    events.push(
      event("response.content_part.done", {
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: content
      })
    );
    events.push(event("response.output_item.done", { output_index: outputIndex, item }));
  });

  events.push(
    event("response.completed", {
      response: { ...completedResponse, usage }
    })
  );
  return events;
}

function baseResponse(input: {
  id: string;
  createdAt: number;
  completedAt: number | null;
  status: "in_progress" | "completed" | "failed";
  model: string;
  output: Array<Record<string, unknown>>;
  instructions: string | null;
  reasoningEffort: string | null;
  toolChoice: ChatCompletionToolChoice;
  tools: OpenAIChatToolDefinition[];
  usage: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    id: input.id,
    object: "response",
    created_at: input.createdAt,
    completed_at: input.completedAt,
    status: input.status,
    error: null,
    incomplete_details: null,
    instructions: input.instructions,
    max_output_tokens: null,
    model: input.model,
    output: input.output,
    parallel_tool_calls: false,
    previous_response_id: null,
    reasoning: { effort: input.reasoningEffort, summary: null },
    store: false,
    temperature: null,
    text: { format: { type: "text" } },
    tool_choice: responsesToolChoice(input.toolChoice),
    tools: input.tools.map((tool) => ({ type: "function", ...tool.function })),
    top_p: null,
    truncation: "disabled",
    usage: input.usage,
    user: null,
    metadata: {}
  };
}

function createAssistantMessageOutput(content: string): Record<string, unknown> {
  return {
    id: `msg_${randomUUID().replaceAll("-", "")}`,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: content, annotations: [] }]
  };
}

function createResponseId(): string {
  return `resp_${randomUUID().replaceAll("-", "")}`;
}

function responsesToolChoice(value: ChatCompletionToolChoice): unknown {
  if (typeof value === "string") {
    return value;
  }
  return { type: "function", name: value.function.name };
}

function responsesUsage(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) {
    return null;
  }
  const inputTokens = numberOrZero(value.prompt_tokens);
  const outputTokens = numberOrZero(value.completion_tokens);
  const totalTokens = numberOrZero(value.total_tokens) || inputTokens + outputTokens;
  const inputDetails = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
  const outputDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : {};
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: numberOrZero(inputDetails.cached_tokens) },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: numberOrZero(outputDetails.reasoning_tokens) },
    total_tokens: totalTokens
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function event(eventName: string, payload: Record<string, unknown>): ResponsesSseEvent {
  return { event: eventName, data: { type: eventName, ...payload } };
}

function invalidRequest(message: string): GatewayError {
  return new GatewayError({ code: "invalid_request", message, httpStatus: 400 });
}

function unsupportedParameter(parameter: string, message: string): GatewayError {
  return new GatewayError({
    code: "unsupported_parameter",
    message: `${parameter}: ${message}`,
    httpStatus: 400
  });
}

function upstreamShapeError(): GatewayError {
  return new GatewayError({
    code: "service_unavailable",
    message: "MedCode returned an invalid compatibility response.",
    httpStatus: 503
  });
}
