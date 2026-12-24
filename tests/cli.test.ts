import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliIO } from "../src/cli.ts";
import type { App } from "../src/coordinator.ts";

function fakeIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      write(text: string) {
        out.push(text);
      },
      writeError(text: string) {
        err.push(text);
      },
      async question() {
        return "no";
      },
    },
    out,
    err,
  };
}

function configRaw(): Record<string, unknown> {
  return {
    schema_version: 1,
    model_profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    secret_stores: {
      pass: { kind: "pass", command: "/usr/bin/pass" },
      keychain: { kind: "keychain", command: "/usr/bin/security" },
    },
    credentials: {
      github: { store: "keychain", service: "tc-github", account: "token" },
      "opencode-go": { store: "pass", entry: "talking-cricket/opencode-go" },
    },
  };
}

test("cli help and validate-config exit codes and JSON diagnostics", async () => {
  const help = fakeIO();
  assert.equal(await runCli(["--help"], { io: help.io }), 0);
  assert.ok(help.out.join("").includes("Usage:"));
  assert.ok(help.out.join("").includes("--dry-run"));

  const dir = await mkdtemp(join(tmpdir(), "tc-cli-"));
  try {
    const validPath = join(dir, "config.json");
    await writeFile(validPath, JSON.stringify(configRaw()), "utf8");
    const valid = fakeIO();
    assert.equal(await runCli(["validate-config", "--config", validPath], { io: valid.io }), 0);
    assert.equal((JSON.parse(valid.out.join("")) as { ok: boolean }).ok, true);

    const invalidPath = join(dir, "bad.json");
    await writeFile(invalidPath, JSON.stringify({ ...configRaw(), dry_run: true }), "utf8");
    const invalid = fakeIO();
    assert.equal(await runCli(["validate-config", "--config", invalidPath], { io: invalid.io }), 2);
    const parsed = JSON.parse(invalid.out.join("")) as { ok: boolean; diagnostics: Array<{ code: string }> };
    assert.equal(parsed.ok, false);
    assert.ok(parsed.diagnostics.some((item) => item.code === "dry_run_not_allowed"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cli status prints JSON through shared app and closes it", async () => {
  const ioState = fakeIO();
  let closed = false;
  const fakeApp = {
    status() {
      return { ownerSession: "owner", configGeneration: 1, dryRun: true };
    },
    close() {
      closed = true;
    },
  } as unknown as App;
  const code = await runCli(["status"], {
    io: ioState.io,
    createApp: async () => fakeApp,
  });
  assert.equal(code, 0);
  assert.equal(closed, true);
  assert.equal((JSON.parse(ioState.out.join("")) as { ownerSession: string }).ownerSession, "owner");
  assert.equal(await runCli(["unknown-command"], { io: fakeIO().io, createApp: async () => fakeApp }), 2);
});

test("cli probe command records outcome and maps pass/fail exit codes", async () => {
  const ioState = fakeIO();
  let outcome: "passed" | "failed" = "passed";
  let closed = false;
  const fakeApp = {
    async probeProfile() {
      return { outcome, detail: "probe", profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" }, checkedAt: 1 };
    },
    close() {
      closed = true;
    },
  } as unknown as App;
  const codePass = await runCli(["probe"], {
    io: ioState.io,
    createApp: async () => fakeApp,
  });
  assert.equal(codePass, 0);
  assert.equal((JSON.parse(ioState.out.join("")) as { outcome: string }).outcome, "passed");
  assert.equal(closed, true);

  const failIO = fakeIO();
  outcome = "failed";
  const codeFail = await runCli(["probe"], {
    io: failIO.io,
    createApp: async () => fakeApp,
  });
  assert.equal(codeFail, 4);
});


test("cli review confirmation exposes both inline and PR-level comment counts", async () => {
  const ioState = fakeIO();
  const prComment = {
    criticality: "critical",
    title: "CI",
    explanation: "Fail",
    implications: "Blocked",
    minimalFix: "Fix",
  };
  const frozen = {
    status: "frozen",
    cycle: { id: "cycle-cli", repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [prComment, prComment],
      complete: true,
      blocking: true,
      verdict: "comment",
    },
  };
  const fakeApp = {
    dryRun: false,
    async review() {
      return frozen;
    },
    async prepareSupervisedPublish(_cycle: unknown, draft: unknown) {
      return { draft, payloadDigest: "digest-cli" };
    },
    async publishSupervised() {
      return { outcome: "posted" };
    },
    close() {},
  } as unknown as App;
  const code = await runCli(["review", "https://github.com/acme/widget/pull/7"], {
    io: ioState.io,
    createApp: async () => fakeApp,
  });
  assert.equal(code, 4);
  const firstOutput = JSON.parse(
    ioState.out.find((chunk) => chunk.includes('"cycleId"')) ?? "{}",
  ) as { prCommentCount?: number; inlineCommentCount?: number };
  assert.equal(firstOutput.prCommentCount, 2);
  assert.equal(firstOutput.inlineCommentCount, 0);
});


test("cli tui forwards injected input and output streams", async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  (input as unknown as { isTTY: boolean }).isTTY = false;
  (output as unknown as { isTTY: boolean; columns: number }).isTTY = false;
  (output as unknown as { columns: number }).columns = 80;
  let printed = "";
  output.on("data", (chunk: Buffer) => {
    printed += chunk.toString("utf8");
  });
  const app = {
    status: () => ({
      ownerSession: "owner",
      configGeneration: 1,
      modelProfile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      dryRun: true,
      credentialStatus: [],
      watches: [],
      activations: [],
      unresolvedWriteIntents: [],
      modelCallCount: 0,
    }),
    subscribeActivity: () => () => {},
    createConversation: async () => ({
      handleMessage: async (text: string) => `Reply: ${text}`,
    }),
    close() {},
  } as unknown as App;
  const io: CliIO = {
    input,
    output,
    write() {},
    writeError() {},
    question: async () => "no",
  };
  const running = runCli(["tui"], {
    io,
    createApp: async () => app,
  });
  setImmediate(() => (input as unknown as PassThrough).write("hello\nexit\n"));
  assert.equal(await running, 0);
  assert.ok(printed.includes("Talking Cricket 0.1.0"));
  assert.ok(printed.includes("Reply: hello"));
});


test("cli tui rejects IO without input/output streams instead of using process stdio", async () => {
  const io = fakeIO();
  const app = { close() {} } as unknown as App;
  const code = await runCli(["tui"], { io: io.io, createApp: async () => app });
  assert.equal(code, 2);
  assert.ok(io.err.join("").includes("tui requires input and output streams"));
});
