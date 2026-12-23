import type { ModelProfile, ProviderId } from "./config.ts";
import {
  CapacityError,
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

export interface Provider {
  readonly capabilities: ProfileCapabilities;
  complete(request: ModelRequest, apiKey: string, sessionId: string): Promise<ProviderResult>;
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
      : normalizedInput !== null || normalizedOutput !== null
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

function parseProviderJsonConstraints(text: string, jsonSchema?: JsonSchema): unknown {
  if (jsonSchema === undefined) return undefined;
  return extractJsonText(text);
}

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

export class OpenAIResponsesProvider implements Provider {
  readonly capabilities: ProfileCapabilities;
  private readonly fetchImpl: FetchLike;

  constructor(profile: ModelProfile, fetchImpl: FetchLike = fetch) {
    this.capabilities = capabilitiesFor(profile);
    this.fetchImpl = fetchImpl;
  }

  async complete(
    request: ModelRequest,
    apiKey: string,
    _sessionId: string,
  ): Promise<ProviderResult> {
    const body: Record<string, unknown> = {
      model: this.capabilities.model,
      store: false,
      input: [
        { role: "system", content: request.system },
        ...request.messages.map((message) => ({
          role: message.role,
          content: message.content,
          ...(message.role === "assistant" && message.reasoningContent !== undefined
            ? { reasoning_content: message.reasoningContent }
            : {}),
        })),
      ],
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
    let response: Response;
    try {
      response = await this.fetchImpl(this.capabilities.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      return {
        kind: "transport_error",
        message: "provider network request failed",
        usage: emptyUsage(),
        retryable: true,
      };
    }
    let data: Record<string, unknown>;
    try {
      const parsed = (await response.json()) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        data = {};
      } else {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = {};
    }
    const usageRaw = (data.usage ?? {}) as Record<string, unknown>;
    const usage = reportedUsage(
      typeof usageRaw.input_tokens === "number" ? usageRaw.input_tokens : null,
      typeof usageRaw.output_tokens === "number" ? usageRaw.output_tokens : null,
      typeof usageRaw.reasoning_tokens === "number" ? usageRaw.reasoning_tokens : null,
      typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : null,
    );
    if (!response.ok) {
      const status = response.status;
      const kind =
        status === 400 && String(data.error ?? data.message ?? "").toLowerCase().includes("context")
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
      return { kind: "transport_error", message: "provider response failed", usage };
    }
    const text = responseTextFromOpenAI(data);
    if (text === undefined || text.trim().length === 0) {
      return { kind: "incomplete", message: "provider response has no text", usage };
    }
    try {
      const parsed = parseProviderJsonConstraints(text, request.jsonSchema);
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
}

export class OpenCodeGoProvider implements Provider {
  readonly capabilities: ProfileCapabilities;
  private readonly fetchImpl: FetchLike;

  constructor(profile: ModelProfile, fetchImpl: FetchLike = fetch) {
    this.capabilities = capabilitiesFor(profile);
    this.fetchImpl = fetchImpl;
  }

  async complete(
    request: ModelRequest,
    apiKey: string,
    sessionId: string,
  ): Promise<ProviderResult> {
    const body: Record<string, unknown> = {
      model: this.capabilities.model,
      messages: [
        { role: "system", content: request.system },
        ...request.messages.map((message) => ({
          role: message.role,
          content: message.content,
          ...(message.role === "assistant" && message.reasoningContent !== undefined
            ? { reasoning_content: message.reasoningContent }
            : {}),
        })),
      ],
      max_tokens: request.maxOutputTokens ?? this.capabilities.maxOutputTokens,
      stream: false,
    };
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
    let response: Response;
    try {
      response = await this.fetchImpl(this.capabilities.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "x-opencode-session": sessionId,
        },
        body: JSON.stringify(body),
      });
    } catch {
      return {
        kind: "transport_error",
        message: "provider network request failed",
        usage: emptyUsage(),
        retryable: true,
      };
    }
    let data: Record<string, unknown>;
    try {
      const parsed = (await response.json()) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        data = {};
      } else {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = {};
    }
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
        status === 400 && String(data.error ?? data.message ?? "").toLowerCase().includes("context")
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
    try {
      const parsed = parseProviderJsonConstraints(content, request.jsonSchema);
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
}

export function createProvider(profile: ModelProfile, fetchImpl?: FetchLike): Provider {
  const capabilities = capabilitiesFor(profile);
  if (capabilities.provider === "openai") {
    return new OpenAIResponsesProvider(profile, fetchImpl);
  }
  return new OpenCodeGoProvider(profile, fetchImpl);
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
  ): Promise<ProviderResult> {
    this.calls.push({ request, apiKey, sessionId });
    return await this.responder(request, apiKey, sessionId);
  }
}

export async function completeGuarded(
  provider: Provider,
  request: ModelRequest,
  apiKey: string,
  sessionId: string,
): Promise<ProviderResult> {
  const caps = provider.capabilities;
  const capacityProfile = {
    contextWindow: caps.contextWindow,
    maxOutputTokens: caps.maxOutputTokens,
  };
  const outputReserve = request.maxOutputTokens ?? caps.maxOutputTokens;
  let system = request.system;
  let messages = [...request.messages];
  const evaluate = () =>
    checkCapacity({
      profile: capacityProfile,
      messages: [
        { role: "system", content: system },
        ...messages.map((message) => ({ role: message.role, content: message.content })),
      ],
      ...(request.jsonSchema === undefined ? {} : { jsonSchema: request.jsonSchema }),
      outputReserve,
    });
  let check = evaluate();
  if (!check.admissible && messages.length > 2) {
    const contextMessages: ContextMessage[] = [
      { role: "system", content: system },
      ...messages.map((message) => ({
        role: message.role,
        content: message.content,
        ...(message.reasoningContent === undefined
          ? {}
          : { reasoningContent: message.reasoningContent }),
      })),
    ];
    try {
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
          if (summary.kind !== "final" || summary.text.trim().length === 0) {
            throw new CapacityError(check);
          }
          return summary.text;
        },
        2,
      );
      const checkpoint = compacted[0];
      if (checkpoint !== undefined) {
        system = `${system}\n\n${checkpoint.content}`;
        messages = compacted.slice(1).map((message) => ({
          role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
          content: message.content,
        }));
        check = evaluate();
      }
    } catch {
      // Fall through to explicit capacity rejection; never silently truncate.
    }
  }
  if (!check.admissible) {
    return { kind: "capacity_rejected", message: "capacity_exhausted", usage: emptyUsage() };
  }
  return await provider.complete({ ...request, system, messages }, apiKey, sessionId);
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
