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
