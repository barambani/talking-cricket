import test from "node:test";
import assert from "node:assert/strict";
import {
  CompactionError,
  checkCapacity,
  compactMessages,
  estimateTokens,
} from "../src/context.ts";

test("token estimate and capacity guard reserve margin, output and compaction", () => {
  const messages = [{ role: "user" as const, content: "x".repeat(400) }];
  const check = checkCapacity({
    profile: { contextWindow: 1000, maxOutputTokens: 100 },
    messages,
    jsonSchema: { type: "object" },
  });
  assert.ok(check.rawEstimate >= 101);
  assert.equal(check.safetyMargin, Math.ceil(check.rawEstimate * 0.1));
  assert.equal(check.outputReserve, 100);
  assert.equal(check.admissible, false);
  assert.equal(
    checkCapacity({
      profile: { contextWindow: 100000, maxOutputTokens: 100 },
      messages,
    }).admissible,
    true,
  );
});

test("compaction builds checkpoint and keeps recent complete messages", async () => {
  const messages = [
    { role: "user" as const, content: "one" },
    { role: "assistant" as const, content: "two" },
    { role: "user" as const, content: "three" },
    { role: "assistant" as const, content: "four" },
  ];
  const compacted = await compactMessages(messages, (older) => `summary:${older.length}`, 2);
  assert.equal(compacted.length, 3);
  assert.equal(compacted[0]?.role, "system");
  assert.equal(compacted[0]?.content, "Checkpoint (CP1-CP4):\nsummary:2");
  assert.deepEqual(compacted.slice(1), messages.slice(2));
  await assert.rejects(
    async () =>
      await compactMessages(messages, () => "   "),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError);
      assert.equal(error.code, "compaction_failed");
      return true;
    },
  );
  const small = await compactMessages(messages.slice(0, 2), () => "never");
  assert.deepEqual(small, messages.slice(0, 2));
  assert.ok(estimateTokens("abcd") > 0);
});

test("compaction rejects non-integer keepRecent values", async () => {
  const messages = [
    { role: "user" as const, content: "one" },
    { role: "assistant" as const, content: "two" },
    { role: "user" as const, content: "three" },
  ];
  for (const keepRecent of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      async () => await compactMessages(messages, () => "summary", keepRecent),
      (error: unknown) => error instanceof CompactionError && error.code === "compaction_failed",
    );
  }
});
