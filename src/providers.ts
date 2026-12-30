import { isRecord } from "./json.ts";
import { readResponseTextWithSignal } from "./github.ts";
import type { ModelProfile, ProviderId } from "./config.ts";
import {
  CapacityError,
  CompactionError,
  checkCapacity,
  compactMessages,
  type ContextMessage,
} from "./context.ts";

export type JsonSchema = Record<string, unknown>;
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ProfileCapabilities {
  readonly provider: ProviderId;
  readonly apiFamily: "openai-responses" | "openai-completions";
  readonly endpoint: string;
  readonly model: string;
  readonly effort: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly adapterContractVersion: string;
  readonly strictSchemaRequired: true;
  readonly requiresReasoningReplay: boolean;
}

export interface ProviderMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
  readonly reasoningContent?: string;
}

export interface ModelRequest {
  readonly profile: ModelProfile;
  readonly system: string;
  readonly messages: readonly ProviderMessage[];
  readonly jsonSchema?: JsonSchema;
  readonly maxOutputTokens?: number;
}

export type UsageSource = "reported" | "partial" | "unavailable";

export interface TokenUsage {
  readonly input: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly total: number | null;
  readonly source: UsageSource;
}

export type ProviderResult =
  | {
      readonly kind: "final";
      readonly text: string;
      readonly parsed: unknown;
      readonly usage: TokenUsage;
      readonly responseId?: string;
    }
  | {
      readonly kind: "incomplete" | "refusal" | "transport_error" | "capacity_rejected" | "unsupported";
      readonly message: string;
      readonly usage: TokenUsage;
      readonly status?: number;
      readonly retryable?: boolean;
    };

export interface ModelDelta {
  readonly kind: "text" | "reasoning";
  readonly text: string;
}

export interface CompletionOptions {
  readonly onDelta?: (delta: ModelDelta) => void;
  readonly onCompactionUsage?: (usage: TokenUsage) => void;
}

export interface Provider {
  readonly capabilities: ProfileCapabilities;
  complete(
    request: ModelRequest,
    apiKey: string,
    sessionId: string,
    options?: CompletionOptions,
  ): Promise<ProviderResult>;
}

export const PROVIDER_REQUEST_TIMEOUT_MS = 300_000;

async function* readSseData(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new Error("aborted");
      if (done) break;
      bytes += value?.byteLength ?? 0;
      if (bytes > 10_000_000 || buffer.length > 10_000_000) throw new Error("provider stream too large");
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let separator = buffer.indexOf("\n\n");
      while (separator !== -1) {
        const rawEvent = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const dataLines = rawEvent
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) yield dataLines.join("\n");
        separator = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    const trailing = buffer
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (trailing.length > 0) yield trailing.join("\n");
    completed = true;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!completed) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
  }
}

function resultFromText(
  text: string,
  usage: TokenUsage,
  responseId: string | undefined,
  parseJson: boolean,
): ProviderResult {
  if (text.trim().length === 0) {
    return { kind: "incomplete", message: "provider response has no text", usage };
  }
  if (!parseJson) {
    return {
      kind: "final",
      text,
      parsed: undefined,
      usage,
      ...(responseId === undefined ? {} : { responseId }),
    };
  }
  try {
    return {
      kind: "final",
      text,
      parsed: extractJsonText(text),
      usage,
      ...(responseId === undefined ? {} : { responseId }),
    };
  } catch (error) {
    return {
      kind: "incomplete",
      message: error instanceof Error ? error.message : "invalid JSON output",
      usage,
    };
  }
}

export class ProviderError extends Error {
  readonly code: "capability_unsupported" | "profile_unsupported" | "invalid_provider_response";

  constructor(code: ProviderError["code"], message: string) {
    super(`${code}: ${message}`);
    this.name = "ProviderError";
    this.code = code;
  }
}

export function emptyUsage(): TokenUsage {
  return { input: null, output: null, reasoning: null, total: null, source: "unavailable" };
}

export function reportedUsage(
  input: number | null | undefined,
  output: number | null | undefined,
  reasoning: number | null | undefined,
  total: number | null | undefined,
): TokenUsage {
  const normalizedInput = typeof input === "number" && Number.isFinite(input) ? input : null;
  const normalizedOutput = typeof output === "number" && Number.isFinite(output) ? output : null;
  const normalizedReasoning =
    typeof reasoning === "number" && Number.isFinite(reasoning) ? reasoning : null;
  const normalizedTotal =
    typeof total === "number" && Number.isFinite(total)
      ? total
      : normalizedInput !== null || normalizedOutput !== null
        ? (normalizedInput ?? 0) + (normalizedOutput ?? 0)
        : null;
  const source: UsageSource =
    normalizedInput !== null && normalizedOutput !== null
      ? "reported"
      : normalizedInput !== null || normalizedOutput !== null || normalizedTotal !== null
        ? "partial"
        : "unavailable";
  return {
    input: normalizedInput,
    output: normalizedOutput,
    reasoning: normalizedReasoning,
    total: normalizedTotal,
    source,
  };
}

export function capabilitiesFor(profile: ModelProfile): ProfileCapabilities {
  if (profile.provider === "openai" && profile.model === "gpt-6.3-astra") {
    return {
      provider: "openai",
      apiFamily: "openai-responses",
      endpoint: "https://api.openai.com/v1/responses",
      model: profile.model,
      effort: profile.effort ?? "low",
      contextWindow: 272000,
      maxOutputTokens: 128000,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    };
  }
  if (profile.provider === "opencode-go" && profile.model === "deepseek-v4.1-flash") {
    return {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      model: profile.model,
      effort: "",
      contextWindow: 1000000,
      maxOutputTokens: 384000,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: true,
    };
  }
  throw new ProviderError(
    "profile_unsupported",
    `unsupported profile ${profile.provider}/${profile.model}`,
  );
}

function extractJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError("invalid_provider_response", "provider output is not valid JSON");
  }
}

// The provider's strict schema guarantee owns response shape; this only checks JSON syntax.
// Downstream shape validation remains in review.ts validateReport/validateSynthesisDraft.
function responseTextFromOpenAI(data: Record<string, unknown>): string | undefined {
  if (typeof data.output_text === "string" && data.output_text.length > 0) return data.output_text;
  const output = data.output;
  if (Array.isArray(output)) {
    const texts: string[] = [];
    for (const item of output) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record.type !== "message") continue;
      const content = record.content;
      if (typeof content === "string") {
        texts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part !== "object" || part === null) continue;
          const partRecord = part as Record<string, unknown>;
          if (typeof partRecord.text === "string") texts.push(partRecord.text);
        }
      }
    }
    if (texts.length > 0) return texts.join("");
  }
  return undefined;
}

function responseRefusalFromOpenAI(data: Record<string, unknown>): string | undefined {
  const output = data.output;
  if (!Array.isArray(output)) return undefined;
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message") continue;
    const content = item.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isRecord(part) && part.type === "refusal" && typeof part.refusal === "string") {
        return part.refusal;
      }
    }
  }
  return undefined;
}

function providerErrorText(data: unknown): string {
  if (!isRecord(data)) return "";
  const error = data.error;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return typeof data.message === "string" ? data.message : "";
}

async function readProviderJsonObject(
  response: Response,
  signal: AbortSignal,
): Promise<{ readonly data: Record<string, unknown> } | { readonly error: ProviderResult }> {
  let text: string;
  try {
    text = await readResponseTextWithSignal(response, signal);
  } catch {
    return {
      error: {
        kind: "transport_error",
        message: signal.aborted ? "provider request timed out" : "provider response body read failed",
        usage: emptyUsage(),
        retryable: true,
      },
    };
  }
  try {
    const parsed = (text.trim().length === 0 ? {} : JSON.parse(text)) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { data: {} };
    }
    return { data: parsed as Record<string, unknown> };
  } catch {
    return { data: {} };
  }
}

async function streamingHttpError(response: Response, signal: AbortSignal): Promise<ProviderResult> {
  let errorText = "";
  try {
    const text = await readResponseTextWithSignal(response, signal);
    const data = (text.trim().length === 0 ? {} : JSON.parse(text)) as Record<string, unknown>;
    errorText = providerErrorText(data);
  } catch {
    // Ignore unreadable error body.
  }
  const kind =
    response.status === 400 && errorText.toLowerCase().includes("context")
      ? "capacity_rejected"
      : "transport_error";
  return {
    kind,
    message: `provider HTTP ${response.status}`,
    usage: emptyUsage(),
    status: response.status,
    retryable: response.status === 429 || response.status >= 500,
  };
}

type PostedProviderRequest =
  | { readonly response: Response; readonly error?: never }
  | { readonly error: ProviderResult; readonly response?: never };

async function postProviderJson(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  extraHeaders: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<PostedProviderRequest> {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal,
    });
    return { response };
  } catch {
    return {
      error: {
        kind: "transport_error",
        message: signal.aborted ? "provider request timed out" : "provider network request failed",
        usage: emptyUsage(),
        retryable: true,
      },
    };
  }
}

function providerMessages(request: ModelRequest): Record<string, unknown>[] {
  return [
    { role: "system", content: request.system },
    ...request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.role === "assistant" && message.reasoningContent !== undefined
        ? { reasoning_content: message.reasoningContent }
        : {}),
    })),
  ];
}

function openAiUsage(usageRaw: Record<string, unknown>): TokenUsage {
  const details = isRecord(usageRaw.output_tokens_details)
    ? usageRaw.output_tokens_details
    : {};
  return reportedUsage(
    typeof usageRaw.input_tokens === "number" ? usageRaw.input_tokens : null,
    typeof usageRaw.output_tokens === "number" ? usageRaw.output_tokens : null,
    typeof details.reasoning_tokens === "number"
      ? details.reasoning_tokens
      : typeof usageRaw.reasoning_tokens === "number"
        ? usageRaw.reasoning_tokens
        : null,
    typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : null,
  );
}

async function openSseStream(
  fetchImpl: FetchLike,
  endpoint: string,
  apiKey: string,
  body: Record<string, unknown>,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<{ readonly kind: "response"; readonly response: Response } | { readonly kind: "error"; readonly result: ProviderResult }> {
  const posted = await postProviderJson(fetchImpl, endpoint, apiKey, body, headers, signal);
  if (posted.error !== undefined) return { kind: "error", result: posted.error };
  const response = posted.response;
  if (!response.ok) return { kind: "error", result: await streamingHttpError(response, signal) };
  return { kind: "response", response };
}

async function consumeSseEvents(
  response: Response,
  onEvent: (event: Record<string, unknown>) => ProviderResult | undefined,
  onInterrupted: () => ProviderResult,
  onDone: (() => void) | undefined,
  signal: AbortSignal,
): Promise<ProviderResult | undefined> {
  try {
    for await (const raw of readSseData(response, signal)) {
      if (raw === "[DONE]") {
        onDone?.();
        break;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      const early = onEvent(parsed);
      if (early !== undefined) return early;
    }
  } catch {
    return onInterrupted();
  }
  return undefined;
}

export class OpenAIResponsesProvider implements Provider {
  readonly capabilities: ProfileCapabilities;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(profile: ModelProfile, fetchImpl: FetchLike = fetch, timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS) {
    this.capabilities = capabilitiesFor(profile);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async complete(
    request: ModelRequest,
    apiKey: string,
    _sessionId: string,
    options?: CompletionOptions,
  ): Promise<ProviderResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (options?.onDelta !== undefined) {
        return await this.completeStreaming(request, apiKey, options, controller.signal);
      }
      const body = this.openAiRequestBody(request, false);
      const posted = await postProviderJson(
        this.fetchImpl,
        this.capabilities.endpoint,
        apiKey,
        body,
        {},
        controller.signal,
      );
      if (posted.error !== undefined) return posted.error;
      const response = posted.response;
      return await this.parseOpenAiResponse(
        response,
        request.jsonSchema !== undefined,
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseOpenAiResponse(
    response: Response,
    parseJson: boolean,
    signal: AbortSignal,
  ): Promise<ProviderResult> {
    const read = await readProviderJsonObject(response, signal);
    if ("error" in read) return read.error;
    const data = read.data;
    const usageRaw = isRecord(data.usage) ? data.usage : {};
    const usage = openAiUsage(usageRaw);
    if (!response.ok) {
      const status = response.status;
      const kind =
        status === 400 && providerErrorText(data).toLowerCase().includes("context")
          ? "capacity_rejected"
          : "transport_error";
      return {
        kind,
        message: `provider HTTP ${status}`,
        usage,
        status,
        retryable: status === 429 || status >= 500,
      };
    }
    const statusValue = typeof data.status === "string" ? data.status : undefined;
    if (statusValue === "incomplete") {
      return { kind: "incomplete", message: "provider response incomplete", usage };
    }
    if (statusValue === "failed") {
      return { kind: "transport_error", message: "provider response failed", usage, retryable: false };
    }
    if (responseRefusalFromOpenAI(data) !== undefined) {
      return { kind: "refusal", message: "provider refused request", usage };
    }
    const text = responseTextFromOpenAI(data);
    if (text === undefined || text.trim().length === 0) {
      return { kind: "incomplete", message: "provider response has no text", usage };
    }
    if (!parseJson) {
      return {
        kind: "final",
        text,
        parsed: undefined,
        usage,
        ...(typeof data.id === "string" ? { responseId: data.id } : {}),
      };
    }
    try {
      const parsed = extractJsonText(text);
      return {
        kind: "final",
        text,
        parsed,
        usage,
        ...(typeof data.id === "string" ? { responseId: data.id } : {}),
      };
    } catch (error) {
      return {
        kind: "incomplete",
        message: error instanceof Error ? error.message : "invalid JSON output",
        usage,
      };
    }
  }

  private openAiRequestBody(request: ModelRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.capabilities.model,
      store: false,
      ...(stream ? { stream: true } : {}),
      input: providerMessages(request),
      max_output_tokens: request.maxOutputTokens ?? this.capabilities.maxOutputTokens,
    };
    if (this.capabilities.effort.length > 0) {
      body.reasoning = { effort: this.capabilities.effort };
    }
    if (request.jsonSchema !== undefined) {
      body.text = {
        format: {
          type: "json_schema",
          name: "response",
          schema: request.jsonSchema,
          strict: true,
        },
      };
    }
    return body;
  }

  private async completeStreaming(
    request: ModelRequest,
    apiKey: string,
    options: CompletionOptions,
    signal: AbortSignal,
  ): Promise<ProviderResult> {
    const opened = await openSseStream(
      this.fetchImpl,
      this.capabilities.endpoint,
      apiKey,
      this.openAiRequestBody(request, true),
      {},
      signal,
    );
    if (opened.kind === "error") return opened.result;
    const response = opened.response;
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
      return await this.parseOpenAiResponse(response, request.jsonSchema !== undefined, signal);
    }
    let text = "";
    let responseId: string | undefined;
    let usage = emptyUsage();
    let finalResponse: Record<string, unknown> | undefined;
    let incomplete = false;
    let failed = false;
    let refusal = false;
    let sawTerminal = false;
    const early = await consumeSseEvents(
      response,
      (event) => {
        const type = typeof event.type === "string" ? event.type : "";
        if (typeof event.response_id === "string" && responseId === undefined) {
          responseId = event.response_id;
        }
        if (
          (type === "response.output_text.delta" || type === "response.text.delta") &&
          typeof event.delta === "string"
        ) {
          text += event.delta;
          options.onDelta?.({ kind: "text", text: event.delta });
          return undefined;
        }
        if (type.includes("reasoning") && type.endsWith(".delta") && typeof event.delta === "string") {
          options.onDelta?.({ kind: "reasoning", text: event.delta });
          return undefined;
        }
        if (type === "response.refusal.delta") {
          refusal = true;
          if (typeof event.delta === "string") {
            text += event.delta;
            options.onDelta?.({ kind: "text", text: event.delta });
          }
          return undefined;
        }
        if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
          sawTerminal = true;
          if (isRecord(event.response)) {
            finalResponse = event.response;
            if (event.response.status === "incomplete") incomplete = true;
            if (event.response.status === "failed") failed = true;
          }
          if (type === "response.incomplete") incomplete = true;
          if (type === "response.failed") failed = true;
          return undefined;
        }
        if (type === "error" || (event.error !== undefined && event.error !== null)) {
          return {
            kind: "transport_error",
            message: "provider streaming error",
            usage: emptyUsage(),
            retryable: false,
          };
        }
        return undefined;
      },
      () => ({
        kind: "transport_error",
        message: "provider stream interrupted",
        usage: emptyUsage(),
        retryable: true,
      }),
      undefined,
      signal,
    );
    if (early !== undefined) return early;
    if (!sawTerminal) {
      return {
        kind: "transport_error",
        message: "provider stream ended without terminal event",
        usage,
        retryable: true,
      };
    }
    if (finalResponse !== undefined) {
      if (typeof finalResponse.id === "string") responseId = finalResponse.id;
      const usageRaw = isRecord(finalResponse.usage) ? finalResponse.usage : {};
      usage = openAiUsage(usageRaw);
      if (responseRefusalFromOpenAI(finalResponse) !== undefined) refusal = true;
      if (text.length === 0) {
        text = responseTextFromOpenAI(finalResponse) ?? "";
      }
    }
    if (failed) {
      return { kind: "transport_error", message: "provider response failed", usage, retryable: false };
    }
    if (incomplete) return { kind: "incomplete", message: "provider response incomplete", usage };
    if (refusal) return { kind: "refusal", message: "provider refused request", usage };
    return resultFromText(text, usage, responseId, request.jsonSchema !== undefined);
  }
}

export class OpenCodeGoProvider implements Provider {
  readonly capabilities: ProfileCapabilities;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(profile: ModelProfile, fetchImpl: FetchLike = fetch, timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS) {
    this.capabilities = capabilitiesFor(profile);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async complete(
    request: ModelRequest,
    apiKey: string,
    sessionId: string,
    options?: CompletionOptions,
  ): Promise<ProviderResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (options?.onDelta !== undefined) {
        return await this.completeStreaming(request, apiKey, sessionId, options, controller.signal);
      }
      const body = this.openCodeRequestBody(request, false);
      const posted = await postProviderJson(
        this.fetchImpl,
        this.capabilities.endpoint,
        apiKey,
        body,
        { "x-opencode-session": sessionId },
        controller.signal,
      );
      if (posted.error !== undefined) return posted.error;
      const response = posted.response;
      return await this.parseOpenCodeResponse(
        response,
        request.jsonSchema !== undefined,
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseOpenCodeResponse(
    response: Response,
    parseJson: boolean,
    signal: AbortSignal,
  ): Promise<ProviderResult> {
    const read = await readProviderJsonObject(response, signal);
    if ("error" in read) return read.error;
    const data = read.data;
    const usageRaw = (data.usage ?? {}) as Record<string, unknown>;
    const usageDetails = (usageRaw.completion_tokens_details ?? {}) as Record<string, unknown>;
    const usage = reportedUsage(
      typeof usageRaw.prompt_tokens === "number" ? usageRaw.prompt_tokens : null,
      typeof usageRaw.completion_tokens === "number" ? usageRaw.completion_tokens : null,
      typeof usageDetails.reasoning_tokens === "number" ? usageDetails.reasoning_tokens : null,
      typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : null,
    );
    if (!response.ok) {
      const status = response.status;
      const kind =
        status === 400 && providerErrorText(data).toLowerCase().includes("context")
          ? "capacity_rejected"
          : "transport_error";
      return {
        kind,
        message: `provider HTTP ${status}`,
        usage,
        status,
        retryable: status === 429 || status >= 500,
      };
    }
    const choices = data.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return { kind: "incomplete", message: "provider returned no choices", usage };
    }
    const choice = choices[0];
    if (typeof choice !== "object" || choice === null) {
      return { kind: "incomplete", message: "provider returned invalid choice", usage };
    }
    const choiceRecord = choice as Record<string, unknown>;
    if (choiceRecord.finish_reason === "length") {
      return { kind: "incomplete", message: "provider output truncated", usage };
    }
    if (choiceRecord.finish_reason === "content_filter") {
      return { kind: "refusal", message: "provider refused or filtered content", usage };
    }
    const message = choiceRecord.message;
    if (typeof message !== "object" || message === null) {
      return { kind: "incomplete", message: "provider returned no message", usage };
    }
    const content = (message as Record<string, unknown>).content;
    if (typeof content !== "string" || content.trim().length === 0) {
      return { kind: "incomplete", message: "provider returned empty content", usage };
    }
    if (!parseJson) {
      return {
        kind: "final",
        text: content,
        parsed: undefined,
        usage,
        ...(typeof data.id === "string" ? { responseId: data.id } : {}),
      };
    }
    try {
      const parsed = extractJsonText(content);
      return {
        kind: "final",
        text: content,
        parsed,
        usage,
        ...(typeof data.id === "string" ? { responseId: data.id } : {}),
      };
    } catch (error) {
      return {
        kind: "incomplete",
        message: error instanceof Error ? error.message : "invalid JSON output",
        usage,
      };
    }
  }

  private openCodeRequestBody(request: ModelRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.capabilities.model,
      messages: providerMessages(request),
      max_tokens: request.maxOutputTokens ?? this.capabilities.maxOutputTokens,
      stream,
    };
    if (stream) body.stream_options = { include_usage: true };
    if (request.jsonSchema !== undefined) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: "response",
          schema: request.jsonSchema,
          strict: true,
        },
      };
    }
    return body;
  }

  private async completeStreaming(
    request: ModelRequest,
    apiKey: string,
    sessionId: string,
    options: CompletionOptions,
    signal: AbortSignal,
  ): Promise<ProviderResult> {
    const opened = await openSseStream(
      this.fetchImpl,
      this.capabilities.endpoint,
      apiKey,
      this.openCodeRequestBody(request, true),
      { "x-opencode-session": sessionId },
      signal,
    );
    if (opened.kind === "error") return opened.result;
    const response = opened.response;
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
      return await this.parseOpenCodeResponse(response, request.jsonSchema !== undefined, signal);
    }
    let text = "";
    let responseId: string | undefined;
    let finishReason: string | null = null;
    let sawTerminal = false;
    let usage = emptyUsage();
    const early = await consumeSseEvents(
      response,
      (event) => {
        if (typeof event.id === "string" && responseId === undefined) responseId = event.id;
        if (isRecord(event.usage)) {
          const usageRaw = event.usage;
          const details = isRecord(usageRaw.completion_tokens_details)
            ? usageRaw.completion_tokens_details
            : {};
          usage = reportedUsage(
            typeof usageRaw.prompt_tokens === "number" ? usageRaw.prompt_tokens : null,
            typeof usageRaw.completion_tokens === "number" ? usageRaw.completion_tokens : null,
            typeof details.reasoning_tokens === "number" ? details.reasoning_tokens : null,
            typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : null,
          );
        }
        if (event.error !== undefined && event.error !== null) {
          return { kind: "transport_error", message: "provider streaming error", usage, retryable: false };
        }
        const choices = Array.isArray(event.choices) ? event.choices : [];
        const choice = choices[0];
        if (!isRecord(choice)) return undefined;
        if (typeof choice.finish_reason === "string") {
          finishReason = choice.finish_reason;
          sawTerminal = true;
        }
        if (!isRecord(choice.delta)) return undefined;
        const delta = choice.delta;
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
          options.onDelta?.({ kind: "reasoning", text: delta.reasoning_content });
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          text += delta.content;
          options.onDelta?.({ kind: "text", text: delta.content });
        }
        return undefined;
      },
      () => ({
        kind: "transport_error",
        message: "provider stream interrupted",
        usage,
        retryable: true,
      }),
      () => {
        sawTerminal = true;
      },
      signal,
    );
    if (early !== undefined) return early;
    if (!sawTerminal) {
      return {
        kind: "transport_error",
        message: "provider stream ended without terminal event",
        usage,
        retryable: true,
      };
    }
    if (finishReason === "length") return { kind: "incomplete", message: "provider output truncated", usage };
    if (finishReason === "content_filter") {
      return { kind: "refusal", message: "provider refused or filtered content", usage };
    }
    return resultFromText(text, usage, responseId, request.jsonSchema !== undefined);
  }
}

export function createProvider(profile: ModelProfile, fetchImpl?: FetchLike, timeoutMs?: number): Provider {
  const capabilities = capabilitiesFor(profile);
  if (capabilities.provider === "openai") {
    return new OpenAIResponsesProvider(profile, fetchImpl, timeoutMs);
  }
  return new OpenCodeGoProvider(profile, fetchImpl, timeoutMs);
}

export type FakeResponder = (
  request: ModelRequest,
  apiKey: string,
  sessionId: string,
) => Promise<ProviderResult> | ProviderResult;

export class FakeProvider implements Provider {
  readonly capabilities: ProfileCapabilities;
  readonly calls: Array<{
    readonly request: ModelRequest;
    readonly apiKey: string;
    readonly sessionId: string;
  }> = [];
  private readonly responder: FakeResponder;

  constructor(
    profile: ModelProfile,
    responder?: FakeResponder,
  ) {
    this.capabilities = capabilitiesFor(profile);
    this.responder =
      responder ??
      (() => ({
        kind: "final",
        text: "{}",
        parsed: {},
        usage: reportedUsage(10, 5, 0, 15),
      }));
  }

  async complete(
    request: ModelRequest,
    apiKey: string,
    sessionId: string,
    _options?: CompletionOptions,
  ): Promise<ProviderResult> {
    this.calls.push({ request, apiKey, sessionId });
    return await this.responder(request, apiKey, sessionId);
  }
}

export type GuardedActivityPhase = "checking_capacity" | "compacting" | "calling_model";

export async function completeGuarded(
  provider: Provider,
  request: ModelRequest,
  apiKey: string,
  sessionId: string,
  onActivity?: (phase: GuardedActivityPhase) => void,
  options?: CompletionOptions,
): Promise<ProviderResult> {
  const notify = (phase: GuardedActivityPhase): void => {
    try {
      onActivity?.(phase);
    } catch {
      // Progress callbacks must never break model calls.
    }
  };
  const caps = provider.capabilities;
  const capacityProfile = {
    contextWindow: caps.contextWindow,
    maxOutputTokens: caps.maxOutputTokens,
  };
  const outputReserve = request.maxOutputTokens ?? caps.maxOutputTokens;
  notify("checking_capacity");
  let system = request.system;
  let messages = [...request.messages];
  const evaluate = () =>
    checkCapacity({
      profile: capacityProfile,
      messages: [
        { role: "system", content: system },
        ...messages.map((message) => ({
          role: message.role,
          content: message.content,
          ...(message.reasoningContent === undefined
            ? {}
            : { reasoningContent: message.reasoningContent }),
        })),
      ],
      ...(request.jsonSchema === undefined ? {} : { jsonSchema: request.jsonSchema }),
      outputReserve,
    });
  let check = evaluate();
  if (!check.admissible && messages.length > 2) {
    const contextMessages: ContextMessage[] = messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.reasoningContent === undefined
        ? {}
        : { reasoningContent: message.reasoningContent }),
    }));
    let compactionFailure: ProviderResult | undefined;
    try {
      notify("compacting");
      const compacted = await compactMessages(
        contextMessages,
        async (older) => {
          const olderText = older.map((message) => `${message.role}: ${message.content}`).join("\n");
          const sumRequest: ModelRequest = {
            profile: request.profile,
            system:
              "Summarise the older conversation into a concise CP1-CP4 checkpoint covering task/progress, candidate findings, remaining work and operative instructions. Return plain text.",
            messages: [{ role: "user", content: olderText }],
            maxOutputTokens: Math.min(2048, outputReserve),
          };
          const sumCheck = checkCapacity({
            profile: capacityProfile,
            messages: [
              { role: "system", content: sumRequest.system },
              { role: "user", content: olderText },
            ],
            outputReserve: sumRequest.maxOutputTokens ?? outputReserve,
          });
          if (!sumCheck.admissible) throw new CapacityError(sumCheck);
          const summary = await provider.complete(sumRequest, apiKey, `${sessionId}:compact`);
          if (summary.kind !== "final") {
            compactionFailure = summary;
            throw new CapacityError(check);
          }
          if (summary.text.trim().length === 0) {
            compactionFailure = {
              kind: "incomplete",
              message: "compaction summary was empty",
              usage: summary.usage,
            };
            throw new CapacityError(check);
          }
          options?.onCompactionUsage?.(summary.usage);
          return summary.text;
        },
        2,
      );
      const checkpoint = compacted[0];
      if (checkpoint !== undefined) {
        system = `${system}\n\n${checkpoint.content}`;
        messages = compacted.slice(1).map((message) => ({
          role:
            message.role === "system" || message.role === "user" || message.role === "assistant"
              ? message.role
              : ("user" as const),
          content: message.content,
          ...(message.reasoningContent === undefined
            ? {}
            : { reasoningContent: message.reasoningContent }),
        }));
        check = evaluate();
      }
    } catch (error) {
      if (compactionFailure !== undefined) return compactionFailure;
      if (!(error instanceof CapacityError) && !(error instanceof CompactionError)) throw error;
      // Fall through to explicit capacity rejection; never silently truncate.
    }
  }
  if (!check.admissible) {
    return { kind: "capacity_rejected", message: "capacity_exhausted", usage: emptyUsage() };
  }
  notify("calling_model");
  return await provider.complete({ ...request, system, messages }, apiKey, sessionId, options);
}

export async function probeProvider(
  provider: Provider,
  apiKey: string,
  sessionId: string,
): Promise<{ readonly outcome: "passed" | "failed"; readonly detail: string }> {
  const result = await provider.complete(
    {
      profile: {
        provider: provider.capabilities.provider,
        model: provider.capabilities.model,
        ...(provider.capabilities.provider === "openai"
          ? { effort: provider.capabilities.effort as "low" | "medium" | "high" | "xhigh" | "max" }
          : {}),
      },
      system: "Return the JSON object {\"ok\": true}.",
      messages: [{ role: "user", content: "Probe strict JSON schema support." }],
      jsonSchema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      maxOutputTokens: 64,
    },
    apiKey,
    sessionId,
  );
  if (result.kind !== "final") {
    return { outcome: "failed", detail: result.kind };
  }
  const parsed = result.parsed;
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).ok === true
  ) {
    return { outcome: "passed", detail: "strict JSON schema" };
  }
  return { outcome: "failed", detail: "probe response did not match schema" };
}
