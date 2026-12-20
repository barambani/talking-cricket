import test from "node:test";
import assert from "node:assert/strict";
import {
  CapacityError,
  CompactionError,
  assertCapacity,
  attachmentValid,
  checkCapacity,
  compactMessages,
  compatibilityKeyFor,
  contextItemDigest,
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
  assert.throws(
    () =>
      assertCapacity({
        profile: { contextWindow: 1000, maxOutputTokens: 100 },
        messages,
      }),
    (error: unknown) => {
      assert.ok(error instanceof CapacityError);
      if (error instanceof CapacityError) {
        assert.equal(error.code, "capacity_exhausted");
        assert.equal(error.check.admissible, false);
      }
      return true;
    },
  );
  assert.equal(
    assertCapacity({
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
});

test("reasoning attachments validate compatibility key, item digest and context identity", () => {
  const caps = {
    provider: "opencode-go",
    apiFamily: "openai-completions",
    endpoint: "https://example.invalid/v1/chat/completions",
    model: "deepseek-v4.1-flash",
    effort: "",
    adapterContractVersion: "1",
  };
  const key = compatibilityKeyFor(caps);
  const item = { role: "assistant" as const, content: "answer" };
  const attachment = {
    compatibilityKey: key,
    contextIdentity: "cycle-1:epoch-1",
    boundItemIndex: 0,
    boundItemDigest: contextItemDigest(item),
    data: "private",
  };
  assert.equal(attachmentValid(attachment, key, item, 0, "cycle-1:epoch-1"), true);
  assert.equal(attachmentValid(attachment, key, item, 1, "cycle-1:epoch-1"), false);
  assert.equal(attachmentValid(attachment, key, item, 0, "cycle-2:epoch-2"), false);
  assert.equal(attachmentValid(attachment, { ...key, model: "other" }, item, 0, "cycle-1:epoch-1"), false);
  assert.ok(estimateTokens("abcd") > 0);
});
