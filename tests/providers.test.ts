import test from "node:test";
import assert from "node:assert/strict";
import {
  FakeProvider,
  OpenAIResponsesProvider,
  OpenCodeGoProvider,
  ProviderError,
  capabilitiesFor,
  completeGuarded,
  probeProvider,
  reportedUsage,
  type FetchLike,
  type Provider,
  type ProviderResult,
} from "../src/providers.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("OpenAI Responses adapter sends stateless context, effort and strict schema", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const fetchImpl: FetchLike = async (url, init) => {
    captured = { url, init };
    return jsonResponse({
      id: "resp-1",
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] },
      ],
      usage: {
        input_tokens: 20,
        output_tokens: 5,
        total_tokens: 25,
        output_tokens_details: { reasoning_tokens: 3 },
      },
    });
  };
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hello" }],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
    "sk-test",
    "session-1",
  );
  assert.equal(result.kind, "final");
  if (result.kind === "final") {
    assert.deepEqual(result.parsed, { ok: true });
    assert.equal(result.usage.input, 20);
    assert.equal(result.usage.reasoning, 3);
    assert.equal(result.usage.source, "reported");
  }
  const body = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
  assert.equal(body.model, "gpt-6.3-astra");
  assert.equal(body.store, false);
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.equal((captured?.init?.headers as Record<string, string>).Authorization, "Bearer sk-test");
  assert.deepEqual(
    (body.text as { format: { strict: boolean } }).format.strict,
    true,
  );
});

test("opencode-go adapter sends chat completions, max_tokens, session header and no effort", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const fetchImpl: FetchLike = async (url, init) => {
    captured = { url, init };
    return jsonResponse({
      id: "os-1",
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "{\"ok\":true}", reasoning_content: "think" },
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    });
  };
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const provider = new OpenCodeGoProvider(profile, fetchImpl);
  const result = await provider.complete(
    {
      profile,
      system: "system",
      messages: [
        { role: "assistant", content: "prior", reasoningContent: "prior-thought" },
        { role: "user", content: "hello" },
      ],
      jsonSchema: { type: "object" },
    },
    "oc-test",
    "session-42",
  );
  assert.equal(result.kind, "final");
  const headers = captured?.init?.headers as Record<string, string>;
  assert.equal(headers["x-opencode-session"], "session-42");
  assert.equal(headers.Authorization, "Bearer oc-test");
  const body = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
  assert.equal(body.model, "deepseek-v4.1-flash");
  assert.equal(body.max_tokens, 384000);
  assert.equal("reasoning_effort" in body, false);
  assert.ok(typeof body.response_format === "object");
  const messages = body.messages as Array<Record<string, unknown>>;
  assert.equal(messages[1]?.reasoning_content, "prior-thought");
  assert.equal(result.kind === "final" ? result.usage.source : undefined, "reported");
});

test("provider adapters classify HTTP, invalid JSON and truncated responses", async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const httpFail = new OpenCodeGoProvider(profile, async () => jsonResponse({}, 500));
  const failed = await httpFail.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "sess",
  );
  assert.equal(failed.kind, "transport_error");
  if (failed.kind === "transport_error") assert.equal(failed.retryable, true);

  const truncated = new OpenCodeGoProvider(profile, async () =>
    jsonResponse({ choices: [{ finish_reason: "length", message: { content: "x" } }] }),
  );
  const truncatedResult = await truncated.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "sess",
  );
  assert.equal(truncatedResult.kind, "incomplete");

  const invalidJson = new OpenCodeGoProvider(profile, async () =>
    jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "not json" } }] }),
  );
  const invalidJsonResult = await invalidJson.complete(
    {
      profile,
      system: "s",
      messages: [{ role: "user", content: "u" }],
      jsonSchema: { type: "object" },
    },
    "k",
    "sess",
  );
  assert.equal(invalidJsonResult.kind, "incomplete");
});

test("capabilities are profile-qualified and probe requires strict JSON ok", async () => {
  assert.equal(capabilitiesFor({ provider: "openai", model: "gpt-6.3-astra" }).apiFamily, "openai-responses");
  assert.equal(
    capabilitiesFor({ provider: "opencode-go", model: "deepseek-v4.1-flash" }).apiFamily,
    "openai-completions",
  );
  assert.throws(
    () => capabilitiesFor({ provider: "openai", model: "unknown" }),
    (error: unknown) => error instanceof ProviderError && error.code === "profile_unsupported",
  );
  const provider = new FakeProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    () => ({ kind: "final", text: "{\"ok\":true}", parsed: { ok: true }, usage: reportedUsage(1, 1, 0, 2) }),
  );
  const probe = await probeProvider(provider, "k", "probe-session");
  assert.equal(probe.outcome, "passed");
  assert.equal(provider.calls.length, 1);
});


test("completeGuarded compacts older messages and rejects indivisible oversized input", async () => {
  const calls: Array<{ readonly system: string; readonly messages: number }> = [];
  const smallProvider: Provider = {
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "small-model",
      effort: "",
      contextWindow: 2700,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    },
    async complete(request): Promise<ProviderResult> {
      calls.push({ system: request.system, messages: request.messages.length });
      if (request.system.includes("Summarise the older conversation")) {
        return { kind: "final", text: "short checkpoint", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
      }
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const compacted = await completeGuarded(
    smallProvider,
    {
      profile,
      system: "sys",
      messages: Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        content: `message-${index}-${"x".repeat(600)}`,
      })),
    },
    "key",
    "session",
  );
  assert.equal(compacted.kind, "final");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.system.includes("Summarise"), true);
  assert.equal(calls[1]?.messages, 2);
  assert.equal(calls[1]?.system.includes("Checkpoint (CP1-CP4)"), true);

  let called = false;
  const tinyProvider: Provider = {
    ...smallProvider,
    capabilities: { ...smallProvider.capabilities, contextWindow: 1000, maxOutputTokens: 100 },
    async complete(): Promise<ProviderResult> {
      called = true;
      return { kind: "final", text: "never", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  const rejected = await completeGuarded(
    tinyProvider,
    {
      profile,
      system: "sys",
      messages: [{ role: "user", content: "x".repeat(20_000) }],
    },
    "key",
    "session",
  );
  assert.equal(rejected.kind, "capacity_rejected");
  assert.equal(called, false);
});

test("OpenAI Responses streaming emits reasoning/text deltas and final usage", async () => {
  const deltas: Array<{ kind: string; text: string }> = [];
  let capturedBody: Record<string, unknown> | undefined;
  const sse = [
    `data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "think " })}`,
    "",
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "{\"ok\":" })}`,
    "",
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "true}" })}`,
    "",
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp-stream", status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, output_tokens_details: { reasoning_tokens: 7 } } } })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fetchImpl: FetchLike = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-1",
    { onDelta: (delta) => deltas.push(delta) },
  );
  assert.equal(capturedBody?.stream, true);
  assert.deepEqual(deltas, [
    { kind: "reasoning", text: "think " },
    { kind: "text", text: "{\"ok\":" },
    { kind: "text", text: "true}" },
  ]);
  assert.equal(result.kind, "final");
  if (result.kind === "final") {
    assert.deepEqual(result.parsed, { ok: true });
    assert.equal(result.usage.input, 10);
    assert.equal(result.usage.reasoning, 7);
  }
});

test("opencode-go streaming emits reasoning/content deltas, finish reason and usage", async () => {
  const deltas: Array<{ kind: string; text: string }> = [];
  let capturedBody: Record<string, unknown> | undefined;
  const sse = [
    `data: ${JSON.stringify({ id: "oc-stream", error: null, choices: [{ delta: { reasoning_content: "plan " } }] })}`,
    "",
    `data: ${JSON.stringify({ id: "oc-stream", choices: [{ delta: { content: "{\"ok\":" } }] })}`,
    "",
    `data: ${JSON.stringify({ id: "oc-stream", choices: [{ delta: { content: "true}" }, finish_reason: "stop" }] })}`,
    "",
    `data: ${JSON.stringify({ id: "oc-stream", choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fetchImpl: FetchLike = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const provider = new OpenCodeGoProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "oc-test",
    "session-stream",
    { onDelta: (delta) => deltas.push(delta) },
  );
  assert.equal(capturedBody?.stream, true);
  assert.deepEqual(capturedBody?.stream_options, { include_usage: true });
  assert.deepEqual(deltas, [
    { kind: "reasoning", text: "plan " },
    { kind: "text", text: "{\"ok\":" },
    { kind: "text", text: "true}" },
  ]);
  assert.equal(result.kind, "final");
  if (result.kind === "final") {
    assert.deepEqual(result.parsed, { ok: true });
    assert.equal(result.usage.input, 12);
  }
});


test("SSE parser handles CRLF split across transport chunks", async () => {
  const encoder = new TextEncoder();
  const chunks = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: '{"ok":' })}\r\n\r`,
    "\ndata: " + JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }) + "\r\n\r\n",
    "data: [DONE]\r\n\r\n",
  ];
  const fetchImpl: FetchLike = async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-crlf",
    { onDelta: () => {} },
  );
  // Delta text is intentionally not valid JSON, so the final outcome is incomplete,
  // but it must be derived from the parsed SSE text rather than "provider response has no text".
  assert.equal(result.kind, "incomplete");
  if (result.kind === "incomplete") assert.notEqual(result.message, "provider response has no text");
});

test("streaming HTTP 400 context errors are classified without a second non-streaming POST", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.stream, true);
    return jsonResponse({ error: { message: "maximum context length exceeded" } }, 400);
  };
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-400",
    { onDelta: () => {} },
  );
  assert.equal(calls, 1);
  assert.equal(result.kind, "capacity_rejected");
});

test("non-SSE streaming response is reused without a second request", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.stream, true);
    return jsonResponse({
      id: "resp-fallback",
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] },
      ],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    });
  };
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
    "sk-test",
    "session-fallback",
    { onDelta: () => {} },
  );
  assert.equal(calls, 1);
  assert.equal(result.kind, "final");
});


test("non-streaming HTTP 400 nested error context failures classify as capacity_rejected", async () => {
  const fetchImpl: FetchLike = async () =>
    jsonResponse({ error: { message: "maximum context length exceeded" } }, 400);
  const provider = new OpenCodeGoProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    fetchImpl,
  );
  const result = await provider.complete(
    {
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "oc-test",
    "session-400-nonstream",
  );
  assert.equal(result.kind, "capacity_rejected");
});


test("streaming without a terminal event is rejected instead of finalized", async () => {
  const sseOpenAi = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "{\"ok\":true}" })}\n\n`;
  const openAi = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      new Response(sseOpenAi, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const openAiResult = await openAi.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-no-terminal",
    { onDelta: () => {} },
  );
  assert.equal(openAiResult.kind, "transport_error");
  if (openAiResult.kind === "transport_error") assert.equal(openAiResult.retryable, true);

  const sseOpenCode = `data: ${JSON.stringify({ choices: [{ delta: { content: "{\"ok\":true}" } }] })}\n\n`;
  const openCode = new OpenCodeGoProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    async () =>
      new Response(sseOpenCode, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const openCodeResult = await openCode.complete(
    {
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "key",
    "session-no-terminal",
    { onDelta: () => {} },
  );
  assert.equal(openCodeResult.kind, "transport_error");
  if (openCodeResult.kind === "transport_error") assert.equal(openCodeResult.retryable, true);
});


test("OpenAI streaming requires response.completed even when [DONE] is present", async () => {
  const sse = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "{\"ok\":true}" })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-done-only",
    { onDelta: () => {} },
  );
  assert.equal(result.kind, "transport_error");
  if (result.kind === "transport_error") assert.equal(result.retryable, true);
});


test("OpenAI streaming honors incomplete/failed final response status", async () => {
  const sse = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "{\"ok\":true}" })}`,
    "",
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "incomplete", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-incomplete-status",
    { onDelta: () => {} },
  );
  assert.equal(result.kind, "incomplete");
});


test("stopping an SSE stream early cancels the underlying reader", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", usage: {}, output: [] } })}\n\n`,
        ),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object" },
    },
    "sk-test",
    "session-cancel",
    { onDelta: () => {} },
  );
  assert.equal(result.kind, "incomplete");
  assert.equal(cancelled, true);
});


test("OpenAI non-streaming refusal content parts are classified as refusal", async () => {
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      jsonResponse({
        id: "resp-refusal",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "refusal", refusal: "I cannot help with that." }] },
        ],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
    },
    "sk-test",
    "session-refusal",
  );
  assert.equal(result.kind, "refusal");
});

test("OpenAI failed response status is an explicit non-retryable transport error", async () => {
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () => jsonResponse({ id: "resp-failed", status: "failed" }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
    },
    "sk-test",
    "session-failed",
  );
  assert.equal(result.kind, "transport_error");
  if (result.kind === "transport_error") assert.equal(result.retryable, false);
});

test("provider JSON parsing leaves response shape validation to downstream consumers", async () => {
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      jsonResponse({
        id: "resp-shape",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "{\"ok\":\"wrong\"}" }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
    "sk-test",
    "session-shape",
  );
  assert.equal(result.kind, "final");
  if (result.kind === "final") assert.deepEqual(result.parsed, { ok: "wrong" });
});

test("completeGuarded preserves reasoningContent in capacity checks and compaction", async () => {
  const seen: Array<{ readonly system: string; readonly messages: readonly { readonly role: string; readonly content: string; readonly reasoningContent?: string }[] }> = [];
  const provider: Provider = {
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "reasoning-model",
      effort: "",
      contextWindow: 4800,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: true,
    },
    async complete(request): Promise<ProviderResult> {
      seen.push({ system: request.system, messages: request.messages });
      if (request.system.includes("Summarise the older conversation")) {
        return { kind: "final", text: "short checkpoint", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
      }
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const reasoning = `reasoning:${"r".repeat(4000)}`;
  const result = await completeGuarded(
    provider,
    {
      profile,
      system: "sys",
      messages: [
        { role: "user", content: "a".repeat(3000) },
        { role: "user", content: "b".repeat(3000) },
        { role: "assistant", content: "ok", reasoningContent: reasoning },
        { role: "user", content: "c".repeat(800) },
      ],
    },
    "key",
    "session-reasoning",
  );
  assert.equal(result.kind, "final");
  assert.equal(seen.length, 2);
  assert.ok(seen[0]?.system.includes("Summarise"));
  assert.ok(seen[1]?.system.includes("Checkpoint (CP1-CP4)"));
  const assistant = seen[1]?.messages.find((message) => message.role === "assistant");
  assert.equal(assistant?.reasoningContent, reasoning);
});

test("provider adapters accept schema-less plain-text compaction responses", async () => {
  const openAi = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      jsonResponse({
        id: "compact-openai",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "short checkpoint plain text" }] }],
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      }),
  );
  const openAiResult = await openAi.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "summarise",
      messages: [{ role: "user", content: "older conversation" }],
    },
    "sk-test",
    "session-compact-openai",
  );
  assert.equal(openAiResult.kind, "final");
  if (openAiResult.kind === "final") {
    assert.equal(openAiResult.text, "short checkpoint plain text");
    assert.equal(openAiResult.parsed, undefined);
  }

  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const openCode = new OpenCodeGoProvider(profile, async () =>
    jsonResponse({
      id: "compact-open-code",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "plain summary" } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }),
  );
  const openCodeResult = await openCode.complete(
    {
      profile,
      system: "summarise",
      messages: [{ role: "user", content: "older conversation" }],
    },
    "oc-test",
    "session-compact-opencode",
  );
  assert.equal(openCodeResult.kind, "final");
  if (openCodeResult.kind === "final") {
    assert.equal(openCodeResult.text, "plain summary");
    assert.equal(openCodeResult.parsed, undefined);
  }
});

test("completeGuarded compacts with real adapter plain-text summary and JSON final response", async () => {
  const profile = { provider: "openai" as const, model: "gpt-6.3-astra", effort: "low" as const };
  const bodies: Record<string, unknown>[] = [];
  const real = new OpenAIResponsesProvider(profile, async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.text === undefined) {
      return jsonResponse({
        id: "sum-real",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "short checkpoint" }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    }
    return jsonResponse({
      id: "final-real",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] }],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  const smallProvider: Provider = {
    capabilities: { ...real.capabilities, contextWindow: 2700, maxOutputTokens: 100 },
    complete: (request, apiKey, sessionId, options) =>
      real.complete(request, apiKey, sessionId, options),
  };
  const result = await completeGuarded(
    smallProvider,
    {
      profile,
      system: "sys",
      messages: [
        { role: "user", content: "a".repeat(400) },
        { role: "assistant", content: "b".repeat(400) },
        { role: "user", content: "r".repeat(800) },
        { role: "assistant", content: "s".repeat(800) },
      ],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
    "key",
    "session-real-compaction",
  );
  assert.equal(result.kind, "final");
  if (result.kind === "final") assert.deepEqual(result.parsed, { ok: true });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]?.text, undefined);
  assert.ok(bodies[1]?.text !== undefined);
});

test("completeGuarded surfaces compaction usage and preserves summary provider failures", async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const makeProvider = (summary: ProviderResult): Provider => ({
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "small-model",
      effort: "",
      contextWindow: 2700,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    },
    async complete(request): Promise<ProviderResult> {
      if (request.system.includes("Summarise the older conversation")) return summary;
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  });
  const request = {
    profile,
    system: "sys",
    messages: [
      { role: "user" as const, content: "a".repeat(400) },
      { role: "assistant" as const, content: "b".repeat(400) },
      { role: "user" as const, content: "r".repeat(800) },
      { role: "assistant" as const, content: "s".repeat(800) },
    ],
  };
  const summaryUsage = reportedUsage(3, 4, 0, 7);
  const observed: Array<{ input: number | null; output: number | null; total: number | null }> = [];
  const ok = await completeGuarded(
    makeProvider({ kind: "final", text: "short checkpoint", parsed: undefined, usage: summaryUsage }),
    request,
    "key",
    "session-usage",
    undefined,
    { onCompactionUsage: (usage) => observed.push(usage) },
  );
  assert.equal(ok.kind, "final");
  assert.deepEqual(observed, [summaryUsage]);

  const refusalUsage = reportedUsage(5, 6, 0, 11);
  const failedObserved: Array<{ total: number | null }> = [];
  const failedLedger: Array<{ outcome: string; total: number | null }> = [];
  const failed = await completeGuarded(
    makeProvider({
      kind: "refusal",
      message: "summary refused",
      usage: refusalUsage,
    }),
    request,
    "key",
    "session-refusal",
    undefined,
    {
      onCompactionUsage: (usage) => {
        failedObserved.push(usage);
        failedLedger.push({ outcome: "compacted", total: usage.total });
      },
    },
  );
  failedLedger.push({ outcome: failed.kind, total: failed.usage.total });
  assert.equal(failed.kind, "refusal");
  if (failed.kind === "refusal") assert.equal(failed.message, "summary refused");
  assert.deepEqual(failed.usage, refusalUsage);
  assert.deepEqual(failedObserved, []);
  assert.deepEqual(failedLedger, [{ outcome: "refusal", total: 11 }]);

  const emptyUsageResult = reportedUsage(7, 8, 0, 15);
  const emptyObserved: Array<{ total: number | null }> = [];
  const empty = await completeGuarded(
    makeProvider({ kind: "final", text: "   ", parsed: undefined, usage: emptyUsageResult }),
    request,
    "key",
    "session-empty-summary",
    undefined,
    { onCompactionUsage: (usage) => emptyObserved.push(usage) },
  );
  assert.equal(empty.kind, "incomplete");
  assert.deepEqual(empty.usage, emptyUsageResult);
  assert.deepEqual(emptyObserved, []);
});

test("completeGuarded preserves retained message roles after compaction", async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const seen: Array<readonly { readonly role: string; readonly content: string }[]> = [];
  const provider: Provider = {
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "small-model",
      effort: "",
      contextWindow: 2700,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    },
    async complete(request): Promise<ProviderResult> {
      seen.push(request.messages);
      if (request.system.includes("Summarise the older conversation")) {
        return { kind: "final", text: "short checkpoint", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
      }
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  const result = await completeGuarded(
    provider,
    {
      profile,
      system: "sys",
      messages: [
        { role: "user", content: "a".repeat(600) },
        { role: "assistant", content: "b".repeat(600) },
        { role: "assistant", content: "r".repeat(600) },
        { role: "system", content: "s".repeat(600) },
      ],
    },
    "key",
    "session-role-preservation",
  );
  assert.equal(result.kind, "final");
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1]?.map((message) => message.role), ["assistant", "system"]);
});

test("completeGuarded propagates compaction usage callback failures", async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const provider: Provider = {
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "small-model",
      effort: "",
      contextWindow: 2700,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    },
    async complete(request): Promise<ProviderResult> {
      if (request.system.includes("Summarise the older conversation")) {
        return { kind: "final", text: "short checkpoint", parsed: undefined, usage: reportedUsage(3, 4, 0, 7) };
      }
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  await assert.rejects(
    async () =>
      await completeGuarded(
        provider,
        {
          profile,
          system: "sys",
          messages: [
            { role: "user", content: "a".repeat(600) },
            { role: "assistant", content: "b".repeat(600) },
            { role: "user", content: "r".repeat(600) },
            { role: "assistant", content: "s".repeat(600) },
          ],
        },
        "key",
        "session-usage-callback-throw",
        undefined,
        {
          onCompactionUsage: () => {
            throw new Error("compaction usage ledger failed");
          },
        },
      ),
    /compaction usage ledger failed/,
  );
});

test("completeGuarded propagates exceptions thrown during compaction summarization", async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  const throwingProvider: Provider = {
    capabilities: {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid",
      model: "small-model",
      effort: "",
      contextWindow: 2700,
      maxOutputTokens: 100,
      adapterContractVersion: "1",
      strictSchemaRequired: true,
      requiresReasoningReplay: false,
    },
    async complete(request): Promise<ProviderResult> {
      if (request.system.includes("Summarise the older conversation")) {
        throw new Error("summary transport exploded");
      }
      return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
    },
  };
  await assert.rejects(
    async () =>
      await completeGuarded(
        throwingProvider,
        {
          profile,
          system: "sys",
          messages: [
            { role: "user", content: "a".repeat(400) },
            { role: "assistant", content: "b".repeat(400) },
            { role: "user", content: "r".repeat(800) },
            { role: "assistant", content: "s".repeat(800) },
          ],
        },
        "key",
        "session-throw-summary",
      ),
    /summary transport exploded/,
  );
});

test("provider requests time out stalled headers and SSE streams as retryable transport errors", { timeout: 2000 }, async () => {
  const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" };
  let headersAborted = false;
  const stalledHeaders = new OpenCodeGoProvider(
    profile,
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          headersAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
    20,
  );
  const headerResult = await stalledHeaders.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "session-timeout-headers",
  );
  assert.equal(headerResult.kind, "transport_error");
  if (headerResult.kind === "transport_error") {
    assert.equal(headerResult.retryable, true);
    assert.match(headerResult.message, /timed out/);
  }
  assert.equal(headersAborted, true);

  let streamCancelled = false;
  const stalledStream = new OpenCodeGoProvider(
    profile,
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"id":"partial"}\n\n'));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    20,
  );
  const streamResult = await stalledStream.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "session-timeout-stream",
    { onDelta() {} },
  );
  assert.equal(streamResult.kind, "transport_error");
  if (streamResult.kind === "transport_error") assert.equal(streamResult.retryable, true);
  assert.equal(streamCancelled, true);
});

test("OpenAI provider requests time out stalled headers and SSE streams as retryable transport errors", { timeout: 2000 }, async () => {
  const profile = { provider: "openai" as const, model: "gpt-6.3-astra", effort: "low" as const };
  let headersAborted = false;
  const stalledHeaders = new OpenAIResponsesProvider(
    profile,
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          headersAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
    20,
  );
  const headerResult = await stalledHeaders.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "session-openai-timeout-headers",
  );
  assert.equal(headerResult.kind, "transport_error");
  if (headerResult.kind === "transport_error") {
    assert.equal(headerResult.retryable, true);
    assert.match(headerResult.message, /timed out/);
  }
  assert.equal(headersAborted, true);

  let streamCancelled = false;
  const stalledStream = new OpenAIResponsesProvider(
    profile,
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"x"}\n\n'));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    20,
  );
  const streamResult = await stalledStream.complete(
    { profile, system: "s", messages: [{ role: "user", content: "u" }] },
    "k",
    "session-openai-timeout-stream",
    { onDelta() {} },
  );
  assert.equal(streamResult.kind, "transport_error");
  if (streamResult.kind === "transport_error") assert.equal(streamResult.retryable, true);
  assert.equal(streamCancelled, true);
});

test("provider body read failures are transport errors distinct from JSON parse failures", async () => {
  const openAiProfile = { provider: "openai" as const, model: "gpt-6.3-astra", effort: "low" as const };
  const openCodeProfile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" as const };
  const brokenBody = (): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"x"'));
          controller.error(new Error("socket reset"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const adapters = [
    {
      name: "openai",
      profile: openAiProfile,
      make: (fetchImpl: FetchLike): Provider => new OpenAIResponsesProvider(openAiProfile, fetchImpl),
    },
    {
      name: "opencode",
      profile: openCodeProfile,
      make: (fetchImpl: FetchLike): Provider => new OpenCodeGoProvider(openCodeProfile, fetchImpl),
    },
  ];
  for (const adapter of adapters) {
    const request = {
      profile: adapter.profile,
      system: "s",
      messages: [{ role: "user" as const, content: "u" }],
      jsonSchema: { type: "object" },
    };
    const broken = adapter.make(async () => brokenBody());
    const readError = await broken.complete(request, "k", `session-read-${adapter.name}`);
    assert.equal(readError.kind, "transport_error", adapter.name);
    if (readError.kind === "transport_error") {
      assert.equal(readError.retryable, true, adapter.name);
      assert.match(readError.message, /body read failed/, adapter.name);
    }
    const malformed = adapter.make(
      async () =>
        new Response("{not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const parseError = await malformed.complete(request, "k", `session-parse-${adapter.name}`);
    assert.equal(parseError.kind, "incomplete", adapter.name);
  }
});

test("OpenAI streaming response.completed refusal is classified as refusal", async () => {
  const sse = [
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp-refusal",
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal: "I cannot help with that." }] }],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      },
    })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const provider = new OpenAIResponsesProvider(
    { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    async () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  );
  const result = await provider.complete(
    {
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      system: "system",
      messages: [{ role: "user", content: "hi" }],
    },
    "sk-test",
    "session-stream-refusal",
    { onDelta() {} },
  );
  assert.equal(result.kind, "refusal");
});
