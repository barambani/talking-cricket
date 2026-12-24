import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log.ts";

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
