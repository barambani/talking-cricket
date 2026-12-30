import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, errorLogFields, logLevelFromEnv, parseLogLevel } from "../src/log.ts";

test("logger emits bounded JSON lines, filters levels, supports child context and redacts secrets", async () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.debug("debug.hidden", { step: 1 });
  logger.info("action.done", {
    token: "ghp_secretsecretsecret",
    authorization: "Bearer abc.def",
    password: "hunter2",
    message: "Bearer sk-1234567890abcdef and ghp_abcdefghijklmnop",
    inputTokens: 123,
    outputTokens: 45,
    tokens: "secret-plain-tokens",
    access_tokens: "secret-access-tokens",
    refresh_tokens: "secret-refresh-tokens",
    total_tokens_used: "secret-total-usage",
    nested: { apiKey: "sk-abcdefghijklmnop", count: 2 },
  });
  logger.child({ scope: "child", credentialPointer: "keychain:svc#acct" }).warn("child.warn", {
    reason: "test",
  });
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(first.level, "info");
  assert.equal(first.token, "[redacted]");
  assert.equal(first.authorization, "[redacted]");
  assert.equal(first.password, "[redacted]");
  assert.equal(first.message, "Bearer [redacted] and [redacted]");
  assert.equal(first.inputTokens, 123);
  assert.equal(first.outputTokens, 45);
  assert.equal(first.tokens, "[redacted]");
  assert.equal(first.access_tokens, "[redacted]");
  assert.equal(first.refresh_tokens, "[redacted]");
  assert.equal(first.total_tokens_used, "[redacted]");
  assert.deepEqual(first.nested, { apiKey: "[redacted]", count: 2 });
  const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
  assert.equal(second.scope, "child");
  assert.equal(second.credentialPointer, "[redacted]");
});

test("logger appends to local log file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-log-"));
  const file = join(dir, "talking-cricket.log");
  try {
    const logger = createLogger({ filePath: file, level: "debug" });
    logger.debug("file.event", { ok: true, token: "ghp_shouldnotappear12345" });
    const content = await readFile(file, "utf8");
    const parsed = JSON.parse(content.trim()) as Record<string, unknown>;
    assert.equal(parsed.event, "file.event");
    assert.equal(parsed.token, "[redacted]");
    assert.ok(!content.includes("ghp_shouldnotappear12345"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("logger redacts secrets before truncating long strings", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  const longMessage = `${"a".repeat(495)}ghp_${"b".repeat(30)}`;
  logger.info("long.event", {
    message: longMessage,
    nested: { message: longMessage },
    safeText: "task-management planning",
  });
  const parsed = JSON.parse(lines[0] ?? "{}") as {
    message: string;
    nested: { message: string };
    safeText: string;
  };
  assert.ok(parsed.message.length <= 500);
  assert.ok(!parsed.message.includes("ghp_"));
  assert.ok(!parsed.message.includes("bbbb"));
  assert.ok(parsed.nested.message.length <= 500);
  assert.ok(!parsed.nested.message.includes("ghp_"));
  assert.equal(parsed.safeText, "task-management planning");
});

test("logger strips C1 control characters from logged strings", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("c1.event", { message: "bad\u009b31mtext\u0085end" });
  const parsed = JSON.parse(lines[0] ?? "{}") as { message: string };
  assert.equal(parsed.message, "bad31mtext end");
  assert.ok(!lines[0]?.includes("\u009b"));
  assert.ok(!lines[0]?.includes("\u0085"));
});

test("logger normalizes unicode line separators in events and fields", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("line\u2028separator\u2029event", {
    message: "a\u2028b\u2029c",
    nested: { text: "x\u2028y" },
  });
  const line = lines[0] ?? "";
  assert.ok(!line.includes("\u2028"));
  assert.ok(!line.includes("\u2029"));
  const parsed = JSON.parse(line) as {
    event: string;
    message: string;
    nested: { text: string };
  };
  assert.equal(parsed.event, "line separator event");
  assert.equal(parsed.message, "a b c");
  assert.equal(parsed.nested.text, "x y");
});

test("logger strips bidi format controls and sanitizes fallback events", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("bidi.event\u202e\u2066", { message: "a\u202eb\u0085c" });
  const parsed = JSON.parse(lines[0] ?? "{}") as { event: string; message: string };
  assert.equal(parsed.event, "bidi.event");
  assert.equal(parsed.message, "ab c");
  for (const char of ["\u202e", "\u2066", "\u0085"]) {
    assert.ok(!lines[0]?.includes(char), JSON.stringify(char));
  }

  const badFields = {
    get boom(): string {
      throw new Error("getter boom");
    },
  };
  logger.info("bad.event\u202e\u0007\u0085 ghp_abcdefghijklmnop", badFields);
  const fallback = JSON.parse(lines[1] ?? "{}") as { event: string };
  assert.ok(fallback.event.startsWith("bad.event"));
  assert.ok(fallback.event.includes("[redacted]"));
  assert.ok(fallback.event.includes(" "));
  for (const char of ["\u202e", "\u0007", "\u0085"]) {
    assert.ok(!lines[1]?.includes(char), JSON.stringify(char));
  }
  assert.ok(!lines[1]?.includes("ghp_"));
});

test("logger fallback tolerates a throwing clock", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => {
      throw new Error("clock failure");
    },
  });
  assert.doesNotThrow(() => logger.info("clock.event\u202e", { ok: true }));
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0] ?? "{}") as { time: string; event: string };
  assert.equal(parsed.time, new Date(0).toISOString());
  assert.equal(parsed.event, "clock.event");
  assert.ok(!lines[0]?.includes("\u202e"));
});

test("logger redacts bearer and token secrets before stripping control characters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("control.secret", {
    bearer: "Bearer\u0000opaqueSecretToken123",
    sk: "Bearer\u0000sk-abcdefghijklmnop",
    embedded: "ghp_abc\u0000defghijklmnop",
  });
  const parsed = JSON.parse(lines[0] ?? "{}") as {
    bearer: string;
    sk: string;
    embedded: string;
  };
  assert.equal(parsed.bearer, "Bearer [redacted]");
  assert.equal(parsed.sk, "Bearer [redacted]");
  assert.equal(parsed.embedded, "[redacted]");
});

test("logger swallows throwing fields and error property getters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  const badFields = {
    get boom(): string {
      throw new Error("getter boom");
    },
  };
  assert.doesNotThrow(() => logger.info("bad.fields", badFields));
  assert.equal(lines.length, 1);
  const fallback = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(fallback.event, "bad.fields");
  assert.equal(fallback.level, "info");
  assert.equal(fallback.time, "2026-12-19T00:00:00.000Z");

  const error = new Error("safe message");
  Object.defineProperty(error, "code", {
    get() {
      throw new Error("code getter");
    },
  });
  assert.doesNotThrow(() => logger.error("bad.error", { error }));
  assert.equal(lines.length, 2);
  const parsed = JSON.parse(lines[1] ?? "{}") as {
    error?: { name?: string; message?: string };
  };
  assert.equal(parsed.error?.name, "Error");
  assert.equal(parsed.error?.message, "safe message");
});

test("logger keeps reserved time, level and event fields authoritative over context and fields", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("real.event", {
    time: "1999-01-01T00:00:00.000Z",
    level: "debug",
    event: "fake.event",
    ok: true,
  });
  logger
    .child({ time: "bad", level: "error", event: "child.fake", scope: "child" })
    .warn("child.real", { level: "debug", event: "overridden" });
  const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(first.event, "real.event");
  assert.equal(first.level, "info");
  assert.equal(first.time, "2026-12-19T00:00:00.000Z");
  assert.equal(first.ok, true);
  const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
  assert.equal(second.event, "child.real");
  assert.equal(second.level, "warn");
  assert.equal(second.time, "2026-12-19T00:00:00.000Z");
  assert.equal(second.scope, "child");
});

test("logger child creation and error fields tolerate hostile getters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  const badChildFields = {
    get boom(): string {
      throw new Error("child getter boom");
    },
  };
  let child: ReturnType<typeof logger.child> | undefined;
  assert.doesNotThrow(() => {
    child = logger.child(badChildFields);
  });
  assert.doesNotThrow(() => child?.info("child.bad_fields", { ok: true }));
  const fallback = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(fallback.event, "child.bad_fields");
  assert.equal(fallback.level, "info");

  const hostile = new Error("initial");
  Object.defineProperty(hostile, "name", {
    get() {
      throw new Error("name getter");
    },
  });
  Object.defineProperty(hostile, "message", {
    get() {
      throw new Error("message getter");
    },
  });
  assert.doesNotThrow(() => {
    const fields = errorLogFields(hostile);
    assert.equal(fields.errorName, "Error");
    assert.equal(fields.errorMessage, "");
  });
  assert.doesNotThrow(() => logger.error("hostile.error", { error: hostile }));
  const logged = JSON.parse(lines[1] ?? "{}") as { error?: { name?: string; message?: string } };
  assert.equal(logged.error?.name, "Error");
  assert.equal(logged.error?.message, "");
});

test("logger sanitizes and redacts object keys without prototype assignment", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  const fields = JSON.parse(
    '{"ghp_abcdefghijklmnop":"ok","bad\\u009bkey":"v","__proto__":{"polluted":true},"ok":1}',
  ) as Record<string, unknown>;
  logger.info("key.event", fields);
  const line = lines[0] ?? "";
  assert.ok(!line.includes("ghp_abcdefghijklmnop"));
  assert.ok(!line.includes("\u009b"));
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assert.equal(parsed["[redacted]"], "ok");
  assert.equal(parsed.badkey, "v");
  assert.equal(parsed.ok, 1);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true);
  assert.deepEqual(parsed["__proto__"], { polluted: true });
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("logger redacts error codes, non-primitive values and unserializable fields", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  const error = Object.assign(new Error("boom"), {
    code: "ghp_abcdefghijklmnop",
  });
  const symbol = Symbol("ghp_abcdefghijklmnop");
  const fn = function leaked(): string {
    return "ghp_abcdefghijklmnop";
  };
  logger.error("error.code", { error, codeOnly: error });
  logger.info("value.non_primitive", { symbol, fn, safe: "kept" });
  assert.ok(!lines.join("\n").includes("ghp_abcdefghijklmnop"));
  const errorLine = JSON.parse(lines[0] ?? "{}") as {
    error?: { code?: string };
    codeOnly?: { code?: string };
  };
  assert.equal(errorLine.error?.code, "[redacted]");
  assert.equal(errorLine.codeOnly?.code, "[redacted]");
  const fields = errorLogFields(error);
  assert.equal(fields.errorCode, "[redacted]");
  const valueLine = JSON.parse(lines[1] ?? "{}") as {
    symbol?: string;
    fn?: string;
    safe?: string;
  };
  assert.ok(valueLine.symbol?.includes("[redacted]"));
  assert.ok(!valueLine.symbol?.includes("ghp_"));
  assert.ok(!valueLine.fn?.includes("ghp_"));
  assert.equal(valueLine.safe, "kept");

  const unserializable = () => {};
  Object.defineProperty(unserializable, "toString", {
    value() {
      throw new Error("cannot stringify");
    },
  });
  logger.info("value.unserializable", { value: unserializable });
  const unserializableLine = JSON.parse(lines[2] ?? "{}") as { value?: string };
  assert.equal(unserializableLine.value, "[unserializable]");
  assert.equal(errorLogFields(unserializable).errorMessage, "[unserializable]");
});

test("logger redacts tokens split by preserved whitespace", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("token.whitespace", {
    newline: "prefix ghp_abc\ndefghijklmnop suffix",
    tab: "prefix ghp_abc\tdefghijklmnop suffix",
    space: "prefix ghp_abc defghijklmnop suffix",
    skNewline: "prefix sk-abc\ndefghijklmnop suffix",
    longNewline: "prefix ghp_abcdefghij\nklmnop suffix",
    shortNewline: "prefix ghp_abcde\nfghij suffix",
    shortTab: "prefix ghp_abcde\tfghij suffix",
    shortSkNewline: "prefix sk-abcde\nfghij suffix",
    multiNewline: "prefix ghp_abc\nde\nfghij suffix",
  });
  const line = lines[0] ?? "";
  assert.ok(!line.includes("ghp_"));
  assert.ok(!line.includes("sk-"));
  assert.ok(!line.includes("defghijklmnop"));
  assert.ok(!line.includes("fghij"));
  const parsed = JSON.parse(line) as Record<string, string>;
  for (const key of [
    "newline",
    "tab",
    "space",
    "skNewline",
    "longNewline",
    "shortNewline",
    "shortTab",
    "shortSkNewline",
    "multiNewline",
  ]) {
    assert.equal(parsed[key], "prefix [redacted] suffix", key);
  }
});

test("logger redacts split tokens across unicode whitespace and zero-width characters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("token.unicode_split", {
    bearerNewline: "Authorization: Bearer abc\ndefghijklmnop",
    bearerNbsp: "Authorization: Bearer abc\u00a0defghijklmnop",
    bearerZwsp: "Authorization: Bearer abc\u200bdefghijklmnop",
    ghpZwsp: "ghp_ab\u200bcdefghijklmnop",
    ghpLeadingZwsp: "ghp_\u200babcdefghijklmnop",
    ghpNbsp: "ghp_ab\u00a0cdefghijklmnop",
    ghpShortNbsp: "prefix ghp_abcde\u00a0fghij suffix",
    ghpLineSeparator: "ghp_abc\u2028defghijklmnop",
    skZwsp: "sk-abc\u200bdefghijklmnop",
  });
  const line = lines[0] ?? "";
  assert.ok(!line.includes("ghp_"));
  assert.ok(!line.includes("sk-"));
  assert.ok(!line.includes("defghijklmnop"));
  const parsed = JSON.parse(line) as Record<string, string>;
  assert.equal(parsed.bearerNewline, "Authorization: Bearer [redacted]");
  assert.equal(parsed.bearerNbsp, "Authorization: Bearer [redacted]");
  assert.equal(parsed.bearerZwsp, "Authorization: Bearer [redacted]");
  assert.equal(parsed.ghpZwsp, "[redacted]");
  assert.equal(parsed.ghpLeadingZwsp, "[redacted]");
  assert.equal(parsed.ghpNbsp, "[redacted]");
  assert.equal(parsed.ghpShortNbsp, "prefix [redacted] suffix");
  assert.equal(parsed.ghpLineSeparator, "[redacted]");
  assert.equal(parsed.skZwsp, "[redacted]");
});

test("logger redacts sensitive object keys after stripping control characters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("key.control", {
    ["pass\u0000word"]: "hunter2",
    ["api_\u0000key"]: "sekret",
    ["token\u001b"]: "tok",
  });
  const line = lines[0] ?? "";
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assert.equal(parsed.password, "[redacted]");
  assert.equal(parsed.api_key, "[redacted]");
  assert.equal(parsed.token, "[redacted]");
  assert.ok(!line.includes("hunter2"));
  assert.ok(!line.includes("sekret"));
});

test("logger redacts bearer tokens split by control characters", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("bearer.control", {
    nul: "Bearer abc\u0000supersecretsuffix",
    esc: "Bearer tok\u001ben\u001fmore",
    end: "Bearer abc\u0000",
  });
  const line = lines[0] ?? "";
  const parsed = JSON.parse(line) as Record<string, string>;
  for (const key of ["nul", "esc", "end"]) {
    assert.equal(parsed[key], "Bearer [redacted]", key);
  }
  assert.ok(!line.includes("supersecretsuffix"));
  assert.ok(!line.includes("more"));
});

test("parseLogLevel and logLevelFromEnv normalize values and default invalid input to info", () => {
  assert.equal(parseLogLevel(undefined), "info");
  assert.equal(parseLogLevel(""), "info");
  assert.equal(parseLogLevel(" DEBUG "), "debug");
  assert.equal(parseLogLevel("Info"), "info");
  assert.equal(parseLogLevel("WARN"), "warn");
  assert.equal(parseLogLevel("error\t"), "error");
  assert.equal(parseLogLevel("verbose"), "info");
  assert.equal(logLevelFromEnv({}), "info");
  assert.equal(logLevelFromEnv({ TALKING_CRICKET_LOG_LEVEL: "debug" }), "debug");
  assert.equal(logLevelFromEnv({ TALKING_CRICKET_LOG_LEVEL: " WARN " }), "warn");
  assert.equal(logLevelFromEnv({ TALKING_CRICKET_LOG_LEVEL: "bogus" }), "info");
});

test("logger redacts space-fragmented token and bearer secrets", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("token.space_fragments", {
    ghp: "contact: ghp_abc def ghi jkl mno pqr stu vwx yz",
    bearer: "Authorization: Bearer abc def ghi jkl mno",
    sk: "key: sk-abc def ghi jkl mno pqr stu vwx yz",
    prose: "failed to parse ghp_abc token for user",
    combo: "Bearer sk-1234567890abcdef and ghp_abcdefghijklmnop",
  });
  const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, string>;
  assert.equal(parsed.ghp, "contact: [redacted]");
  assert.equal(parsed.bearer, "Authorization: Bearer [redacted]");
  assert.equal(parsed.sk, "key: [redacted]");
  assert.equal(parsed.prose, "failed to parse ghp_abc token for user");
  assert.equal(parsed.combo, "Bearer [redacted] and [redacted]");
});

test("logger does not over-redact short token-like prefixes in ordinary prose", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-19T00:00:00.000Z"),
  });
  logger.info("token.false_positive", {
    message: "failed to parse ghp_abc token for user",
    skMessage: "failed to parse sk-abc token for user",
  });
  const parsed = JSON.parse(lines[0] ?? "{}") as { message: string; skMessage: string };
  assert.equal(parsed.message, "failed to parse ghp_abc token for user");
  assert.equal(parsed.skMessage, "failed to parse sk-abc token for user");
});
