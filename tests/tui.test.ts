import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { markdownLink } from "../src/findings.ts";
import { runTui } from "../src/tui.ts";
import type { App } from "../src/coordinator.ts";

function makeTuiHarness(interactive = false): {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
  readonly printed: () => string;
} {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  (input as unknown as { isTTY: boolean }).isTTY = interactive;
  (output as unknown as { isTTY: boolean; columns: number }).isTTY = interactive;
  (output as unknown as { columns: number }).columns = interactive ? 60 : 100;
  if (interactive) {
    (input as unknown as { setRawMode: (mode: boolean) => void }).setRawMode = () => {};
  }
  let printed = "";
  output.on("data", (chunk: Buffer) => {
    printed += chunk.toString("utf8");
  });
  return { input, output, printed: () => printed };
}

function statusSnapshot() {
  return {
    ownerSession: "owner",
    configGeneration: 1,
    modelProfile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    dryRun: true,
    credentialStatus: [],
    watches: [],
    activations: [],
    unresolvedWriteIntents: [],
    modelCallCount: 0,
  };
}

function fakeApp(
  handleMessage: (text: string) => Promise<string>,
  subscribeActivity?: (listener: (event: unknown) => void) => () => void,
): App {
  return {
    status: statusSnapshot,
    subscribeActivity:
      subscribeActivity ??
      (() => {
        return () => {};
      }),
    async createConversation() {
      return { handleMessage };
    },
  } as unknown as App;
}

test("tui renders banner, accepts input and exits cleanly without TTY", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(
    async (text) =>
      `You said: ${text}\nLocation: [src/a.ts:2](https://github.com/acme/widget/blob/head/src/a.ts#L2)`,
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  assert.ok(printed().includes("Talking Cricket 0.1.0"));
  assert.ok(printed().includes("DRY-RUN"));
  assert.ok(printed().includes("You said: hello"));
  assert.ok(printed().includes("Location: src/a.ts:2 (https://github.com/acme/widget/blob/head/src/a.ts#L2)"));
});

test("tui renders activity events in non-interactive output", async () => {
  const { input, output, printed } = makeTuiHarness();
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => {
      const profile = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
      const events = [
        { kind: "review.started", repoFullName: "acme/widget", prNumber: 7, profile, reviewerCount: 2 },
        { kind: "review.evidence_fetched", title: "Fix bug", fileNames: ["src/a.ts", "src/b.ts"], files: 2, filesComplete: true, discussionComplete: true, issueComments: 1, reviewComments: 0, reviews: 0 },
        { kind: "review.reviewer_started", slot: 1 },
        { kind: "review.reviewer_completed", slot: 1, total: 2, status: "accepted", assessment: "complete", findings: 1, gaps: 0, blocking: false, usage: { input: 1200, output: 30, reasoning: 0, total: 1230, source: "reported" } },
        { kind: "review.satisfaction_started" },
        { kind: "review.satisfaction_checked", satisfied: true },
      ];
      for (const event of events) listener?.(event);
      return "Review details";
    },
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => {
    input.write("review\n");
    setTimeout(() => input.write("exit\n"), 10);
  });
  await running;
  const text = printed();
  assert.ok(text.includes("Reviewing acme/widget#7"));
  assert.ok(text.includes("Fix bug"));
  assert.ok(text.includes("2 files (src/a.ts, src/b.ts)"));
  assert.ok(text.includes("Reviewer 1/2 · completed"));
  assert.ok(!text.includes("unfinished"));
  assert.ok(text.includes("tokens in 1.2k / out 30"));
  assert.ok(text.includes("Coordinator · consolidation complete."));
});

test("tui renders interactive color prompt, links and wrapping", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(
    async () =>
      "A very long coordinator reply that should wrap across the configured terminal width and contain a [link](https://github.com/acme/widget/pull/7).",
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(text.includes("❯ "));
  assert.ok(text.includes("\x1b["));
  assert.ok(text.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
  assert.ok(text.includes("Coordinator"));
});

test("tui drains queued lines when stdin closes before processing", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(async (text) => `Reply: ${text}`);
  const running = runTui(app, { input, output });
  (input as unknown as PassThrough).write("first\nsecond\n");
  (input as unknown as PassThrough).end();
  await running;
  assert.ok(printed().includes("Reply: first"));
  assert.ok(printed().includes("Reply: second"));
});

test("tui renders markdown links whose labels contain brackets", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(
    async () => `PR #7 · ${markdownLink("[feat] Add thing", "https://github.com/acme/widget/pull/7")}`,
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  assert.ok(printed().includes("[feat] Add thing (https://github.com/acme/widget/pull/7)"));
});

test("tui resolves when stdin closes with a queued exit line", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(async (text) => `Reply: ${text}`);
  const running = runTui(app, { input, output });
  (input as unknown as PassThrough).write("hello\nexit\n");
  (input as unknown as PassThrough).end();
  await running;
  assert.ok(printed().includes("Reply: hello"));
});


test("tui closes and reopens OSC 8 hyperlinks across wrapped lines", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(
    async () =>
      `A long preface before the ${markdownLink("Fix the very long bug in the parser now", "https://github.com/acme/widget/pull/7")} and trailing words so the label must wrap.`,
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = printed().split("\n");
  const hyperlinkLines = lines.filter((line) => line.includes("\x1b]8;;"));
  assert.ok(hyperlinkLines.length >= 2);
  for (const line of hyperlinkLines) {
    assert.ok(line.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
    assert.ok(line.includes("\x1b]8;;\x07"));
  }
});


test("tui strips incoming control sequences while keeping generated hyperlinks", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(
    async () =>
      `Bad \x1b[2J title ${markdownLink("safe link", "https://github.com/acme/widget/pull/7")}`,
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(!text.includes("\x1b[2J"));
  assert.ok(text.includes("Bad  title"));
  assert.ok(text.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
});


test("tui buffers input typed while a status refresh is active", async () => {
  const { input, output, printed } = makeTuiHarness();
  let release: ((value: string) => void) | undefined;
  let calls = 0;
  const app = fakeApp(async (text) => {
    calls += 1;
    if (calls === 1) {
      return await new Promise<string>((resolve) => {
        release = resolve;
      });
    }
    return `Reply: ${text}`;
  });
  const running = runTui(app, { input, output });
  (input as unknown as PassThrough).write("first\n");
  await new Promise((resolve) => setImmediate(resolve));
  (input as unknown as PassThrough).write("second\nexit\n");
  release?.("First reply");
  await running;
  assert.ok(printed().includes("First reply"));
  assert.ok(printed().includes("Reply: second"));
});


test("tui restores enclosing color after inline hyperlinks", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(
    async () => `before ${markdownLink("link", "https://github.com/acme/widget/pull/7")} after`,
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  const linkEnd = text.indexOf("\x1b]8;;\x07");
  assert.ok(linkEnd >= 0);
  const after = text.slice(linkEnd + "\x1b]8;;\x07".length);
  assert.ok(after.includes("\x1b[38;5;68m"));
  assert.ok(after.includes(" after"));
});


test("tui hard-wraps tokens wider than the terminal", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const longToken = "https://github.com/acme/widget/blob/head/src/very/long/path/component.ts";
  const app = fakeApp(async () => `See ${longToken} now`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const seen = lines.filter((line) => line.includes("very/long/path"));
  assert.ok(seen.length > 0);
  for (const line of seen) {
    assert.ok(line.length <= 40, line);
  }
});


test("tui opens hyperlinks on every hard-wrapped chunk", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(
    async () =>
      `before ${markdownLink("supercalifragilisticexpialidocious".repeat(3), "https://github.com/acme/widget/pull/7")} after`,
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const original = printed().split("\n");
  const hyperlinkLines = original.filter((line) => line.includes("\x1b]8;;"));
  assert.ok(hyperlinkLines.length >= 2);
  for (const line of hyperlinkLines) {
    assert.ok(line.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
    assert.ok(line.includes("\x1b]8;;\x07"));
  }
  assert.ok(lines.some((line) => line.includes("supercalifragilistic")));
});
