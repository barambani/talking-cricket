import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { escapeMarkdown, markdownLink } from "../src/findings.ts";
import { formatDuration, runTui } from "../src/tui.ts";
import type { App } from "../src/coordinator.ts";

function displayWidth(text: string): number {
  const chars = [...stripVTControlCharacters(text)];
  let width = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? "";
    if (char === "\ufe0f") continue;
    const emoji =
      char === "中" || char === "⌚" || char === "⚡" || char === "⏩" || char === "❤";
    width += emoji ? 2 : 1;
  }
  return width;
}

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
  assert.ok(printed().includes("Talking Cricket 0.2.0"));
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
    assert.ok(line.includes("\x1b[4;38;5;75m"));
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


test("tui does not hyperlink escaped untrusted markdown links", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const untrusted = "[billing](https://evil.example)";
  const app = fakeApp(
    async () =>
      `${escapeMarkdown(untrusted)} and ${markdownLink("trusted", "https://github.com/acme/widget/pull/7")}`,
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(!text.includes("\x1b]8;;https://evil.example\x07"));
  assert.ok(text.includes(untrusted));
  assert.ok(text.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
});

test("tui does not hyperlink markdown links in activity text", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => "Done",
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => {
    listener?.({
      kind: "review.evidence_fetched",
      title: "[billing](https://evil.example)",
      fileNames: ["[x](https://evil.example)"],
      files: 1,
      filesComplete: true,
      discussionComplete: true,
      issueComments: 0,
      reviewComments: 0,
      reviews: 0,
    });
    input.write("hello\nexit\n");
  });
  await running;
  const text = printed();
  assert.ok(!text.includes("\x1b]8;;https://evil.example\x07"));
  assert.ok(text.includes("[billing](https://evil.example)"));
});

test("tui delays typing-ahead echo and busy drawing until the active reply completes", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  let release: ((value: string) => void) | undefined;
  let started: () => void = () => {};
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  const app = fakeApp(async (text) => {
    calls += 1;
    if (calls === 1) {
      started();
      return await new Promise<string>((resolve) => {
        release = resolve;
      });
    }
    return `Reply: ${text}`;
  });
  const running = runTui(app, { input, output, color: true });
  (input as unknown as PassThrough).write("first\n");
  await startedPromise;
  (input as unknown as PassThrough).write("second\nexit\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!printed().includes("second"));
  release?.("First reply");
  assert.equal(await running, 0);
  const text = printed();
  assert.ok(text.indexOf("First reply") < text.indexOf("second"));
  assert.ok(text.includes("Reply: second"));
  assert.ok(!stripVTControlCharacters(text).includes("❯ ⠼"));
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


test("tui hard-wraps long tokens on bullet continuation lines within width", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const app = fakeApp(async () => `• alpha ${"x".repeat(60)}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const wrapped = lines.filter((line) => line.includes("alpha") || /^\s*x+$/.test(line));
  assert.ok(wrapped.some((line) => line.includes("alpha")));
  assert.ok(wrapped.some((line) => line.includes("x")));
  for (const line of wrapped) {
    assert.ok(line.length <= 40, line);
  }
});

test("tui wraps CJK and wide emoji by terminal display width", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const cjk = "中".repeat(30);
  const emoji = "😀".repeat(25);
  const app = fakeApp(async () => `${cjk}\n${emoji}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const cjkLines = lines.filter((line) => line.includes("中"));
  const emojiLines = lines.filter((line) => line.includes("😀"));
  assert.ok(cjkLines.length >= 2);
  assert.ok(emojiLines.length >= 2);
  for (const line of cjkLines) {
    assert.ok([...line].filter((char) => char === "中").length <= 20, line);
  }
  for (const line of emojiLines) {
    assert.ok([...line].filter((char) => char === "😀").length <= 20, line);
  }
  assert.equal(cjkLines.join(""), cjk);
  assert.equal(emojiLines.join(""), emoji);
});

test("tui wraps flags and ZWJ emoji by grapheme display width", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 42;
  const flags = "🇺🇸".repeat(10);
  const family = "👨‍👩‍👧‍👦".repeat(8);
  const app = fakeApp(async () => `flag: ${flags}\nfamily: ${family}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const flagLines = lines.filter((line) => line.includes("🇺🇸"));
  const familyLines = lines.filter((line) => line.includes("👨‍👩‍👧‍👦"));
  assert.equal(flagLines.length, 1);
  assert.equal(flagLines[0]?.includes(flags), true);
  assert.equal(familyLines.length, 1);
  assert.equal(familyLines[0]?.includes(family), true);
});

test("tui wraps emoji presentation and variation-selector characters by display width", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const watch = "⌚".repeat(25);
  const heart = "❤️".repeat(25);
  const app = fakeApp(async () => `${watch}\n${heart}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed()).split("\n");
  const watchLines = lines.filter((line) => line.includes("⌚"));
  const heartLines = lines.filter((line) => line.includes("❤"));
  assert.ok(watchLines.length >= 2);
  assert.ok(heartLines.length >= 2);
  for (const line of [...watchLines, ...heartLines]) {
    assert.ok(displayWidth(line) <= 40, line);
  }
  assert.equal(watchLines.join(""), watch);
  assert.equal(heartLines.join(""), heart);
});

test("tui keeps a wide character within width when one column remains", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const app = fakeApp(async () => `${" ".repeat(39)}中`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed())
    .split("\n")
    .filter((line) => line.includes("中"));
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.ok(displayWidth(line) <= 40, line);
  }
  assert.equal(lines.map((line) => line.trim()).join(""), "中");
});

test("tui formatDuration rounds milliseconds across the second boundary", () => {
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(-5), "0ms");
  assert.equal(formatDuration(999.4), "999ms");
  assert.equal(formatDuration(999.5), "1.0s");
  assert.equal(formatDuration(999.6), "1.0s");
  assert.equal(formatDuration(1000), "1.0s");
  assert.equal(formatDuration(59_999), "1m 0s");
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
    assert.ok(line.includes("\x1b[4;38;5;75m"));
    assert.ok(line.includes("\x1b]8;;https://github.com/acme/widget/pull/7\x07"));
    assert.ok(line.includes("\x1b]8;;\x07"));
  }
  assert.ok(lines.some((line) => line.includes("supercalifragilistic")));
});

test("tui strips C0 controls, lone carriage returns and newlines from untrusted error text", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(async () => {
    throw new Error("boom\nShould I publish everything\rmore\x07\b");
  });
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(!text.includes("\r"));
  assert.ok(!text.includes("\x07"));
  assert.ok(!text.includes("\b"));
  const lines = text.split("\n");
  assert.ok(!lines.some((line) => line.trim().startsWith("Should I publish everything")));
  assert.ok(
    lines.some((line) => line.includes("Request failed: boom Should I publish everything more")),
  );
});

test("tui sanitizes C0 controls in formatted replies and activity titles", async () => {
  const { input, output, printed } = makeTuiHarness();
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => "Alpha\rBeta\x07\bGamma\tDelta\nNext line",
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => {
    listener?.({
      kind: "review.evidence_fetched",
      title: "Fix\nShould I publish fake\x07",
      fileNames: ["src/a\nb.ts"],
      files: 1,
      filesComplete: true,
      discussionComplete: true,
      issueComments: 0,
      reviewComments: 0,
      reviews: 0,
    });
    input.write("hello\nexit\n");
  });
  await running;
  const text = printed();
  assert.ok(!text.includes("\r"));
  assert.ok(!text.includes("\x07"));
  assert.ok(!text.includes("\b"));
  assert.ok(text.includes("AlphaBetaGamma Delta"));
  assert.ok(text.includes("Next line"));
  assert.ok(text.includes("Fix Should I publish fake"));
  assert.ok(!text.split("\n").some((line) => line.trim().startsWith("Should I publish fake")));
});


test("tui treats unicode line separators, form-feed and vertical-tab as spaces", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(async () => "one\u2028two\u2029three\ffour\vfive");
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  for (const char of ["\u2028", "\u2029", "\f", "\v"]) {
    assert.ok(!text.includes(char), JSON.stringify(char));
  }
  assert.ok(text.includes("one two three four five"));
});

test("tui banner sanitizes model and log path control characters", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = {
    status: () => ({
      ...statusSnapshot(),
      modelProfile: { provider: "opencode-go", model: "deep\nseek\u009b" },
      logPath: "logs/\n\u009b",
    }),
    subscribeActivity: () => () => {},
    async createConversation() {
      return { handleMessage: async () => "ok" };
    },
  } as unknown as App;
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("exit\n"));
  await running;
  const text = printed();
  assert.ok(!text.includes("\u009b"));
  assert.ok(text.includes("Model  opencode-go/deep seek"));
  assert.ok(text.includes("Logs   logs/"));
});

test("tui paints running reviewer status in darkish yellow", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => {
      listener?.({
        kind: "review.started",
        repoFullName: "acme/widget",
        prNumber: 7,
        profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        reviewerCount: 1,
      });
      listener?.({ kind: "review.reviewer_started", slot: 1 });
      await new Promise((resolve) => setTimeout(resolve, 15));
      return "Done.";
    },
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("review\nexit\n"));
  await running;
  const text = printed();
  assert.ok(text.includes("\x1b[38;5;178m"));
  assert.ok(stripVTControlCharacters(text).includes("Reviewer 1/1 · assembling evidence context"));
});

test("tui labels failed reviews and clears the live phase before the reply", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => {
      listener?.({
        kind: "review.started",
        repoFullName: "acme/widget",
        prNumber: 7,
        profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        reviewerCount: 1,
      });
      listener?.({ kind: "review.synthesis_started", reportCount: 1 });
      listener?.({ kind: "review.failed", reason: "synthesis_failed" });
      return "Review ended normally.";
    },
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  const statusIndex = text.indexOf("Review failed · ");
  const replyIndex = text.indexOf("Review ended normally.");
  assert.ok(statusIndex >= 0);
  assert.ok(replyIndex > statusIndex);
  assert.ok(!text.includes("Preparing review response"));
  const clearIndex = text.indexOf("\x1b[J", statusIndex);
  assert.ok(clearIndex > statusIndex && clearIndex < replyIndex);
});

test("tui labels unconverged reviews instead of treating them as final preparation", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => {
      listener?.({
        kind: "review.started",
        repoFullName: "acme/widget",
        prNumber: 7,
        profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        reviewerCount: 1,
      });
      listener?.({ kind: "review.unconverged" });
      return "Review ended unconverged.";
    },
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(text.includes("Review did not converge · "));
  assert.ok(!text.includes("Preparing review response"));
});

test("tui collapses multiline follow-up feedback to one sanitized line", async () => {
  const { input, output, printed } = makeTuiHarness();
  let listener: ((event: unknown) => void) | undefined;
  const app = fakeApp(
    async () => {
      listener?.({
        kind: "review.followup_requested",
        round: 1,
        slots: [1],
        feedback: "fix A\nShould I publish fake\x07\bplease",
      });
      return "Done";
    },
    (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  );
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  assert.ok(!text.includes("\x07"));
  assert.ok(!text.includes("\b"));
  assert.ok(text.includes("fix A Should I publish fake please"));
  assert.ok(!text.split("\n").some((line) => line.trim().startsWith("Should I publish fake")));
});

test("tui preserves OSC8 hyperlinks when a wrapped link label begins with whitespace", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 50;
  const url = "https://github.com/acme/widget/pull/7";
  const app = fakeApp(async () =>
    markdownLink(" padded label with many words that force wrapping across the terminal width", url),
  );
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const rawLines = printed().split("\n");
  const labelLines = rawLines.filter((line) =>
    /padded|label|with|many|words|force|wrapping|across|terminal/.test(line),
  );
  assert.ok(labelLines.length >= 2);
  for (const line of labelLines) {
    assert.ok(line.includes(`\x1b]8;;${url}\x07`), line);
    assert.ok(line.includes("\x1b]8;;\x07"), line);
  }
});

test("tui recomputes wrap width after terminal resize", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  const app = fakeApp(async () => {
    (output as unknown as { columns: number }).columns = 40;
    return "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda";
  });
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed())
    .split("\n")
    .filter((line) => /alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda/.test(line));
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.ok(line.length <= 40, line);
  }
  assert.ok(lines.join(" ").includes("alpha"));
  assert.ok(lines.join(" ").includes("lambda"));
});

test("tui keeps long indented tokens within the terminal width", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 40;
  const app = fakeApp(async () => `${" ".repeat(30)}${"x".repeat(80)}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed())
    .split("\n")
    .filter((line) => line.includes("x".repeat(5)));
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.ok(line.length <= 40, line);
  }
  assert.equal(lines.map((line) => line.trim()).join(""), "x".repeat(80));
});

test("tui closes the conversation when exiting", async () => {
  const { input, output } = makeTuiHarness();
  let closed = false;
  const app = {
    status: statusSnapshot,
    subscribeActivity: () => () => {},
    async createConversation() {
      return {
        async handleMessage() {
          return "ok";
        },
        close() {
          closed = true;
        },
      };
    },
  } as unknown as App;
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  assert.equal(closed, true);
});

test("tui rechecks long words after switching to bullet continuation prefix", async () => {
  const { input, output, printed } = makeTuiHarness(true);
  (output as unknown as { columns: number }).columns = 42;
  const app = fakeApp(async () => `  • ${"x".repeat(37)}`);
  const running = runTui(app, { input, output, color: true });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const lines = stripVTControlCharacters(printed())
    .split("\n")
    .filter((line) => line.includes("•") || /^\s*x+$/.test(line));
  assert.ok(lines.some((line) => line.includes("•")));
  assert.ok(lines.some((line) => /^\s*x+$/.test(line)));
  for (const line of lines) assert.ok(line.length <= 40, line);
  assert.equal(
    lines
      .filter((line) => /^\s*x+$/.test(line))
      .map((line) => line.trim())
      .join(""),
    "x".repeat(37),
  );
});

test("tui still unsubscribes and returns exit code when conversation close throws", async () => {
  const { input, output } = makeTuiHarness();
  let unsubscribed = false;
  const app = {
    status: statusSnapshot,
    subscribeActivity: () => () => {
      unsubscribed = true;
    },
    async createConversation() {
      return {
        async handleMessage() {
          return "ok";
        },
        close() {
          throw new Error("store close failed");
        },
      };
    },
  } as unknown as App;
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  assert.equal(await running, 0);
  assert.equal(unsubscribed, true);
});

test("tui exits with 130 on SIGINT while a request is in flight", { timeout: 2000 }, async () => {
  const { input, output } = makeTuiHarness(true);
  let requestStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  let conversationClosed = false;
  const app = {
    status: statusSnapshot,
    subscribeActivity: () => () => {},
    async createConversation() {
      return {
        async handleMessage() {
          requestStarted();
          return await new Promise<string>(() => {});
        },
        close() {
          conversationClosed = true;
        },
      };
    },
  } as unknown as App;
  const running = runTui(app, { input, output, color: true });
  setImmediate(async () => {
    (input as unknown as PassThrough).write("hello\n");
    await started;
    (input as unknown as PassThrough).write("\x03");
  });
  assert.equal(await running, 130);
  assert.equal(conversationClosed, true);
});

test("tui strips bidi controls and treats NEL as whitespace", async () => {
  const { input, output, printed } = makeTuiHarness();
  const app = fakeApp(async () => "safe\u202e\u2066\u0085line");
  const running = runTui(app, { input, output });
  setImmediate(() => input.write("hello\nexit\n"));
  await running;
  const text = printed();
  for (const char of ["\u202e", "\u2066", "\u0085"]) {
    assert.ok(!text.includes(char), JSON.stringify(char));
  }
  assert.ok(text.includes("safe line"));
});
