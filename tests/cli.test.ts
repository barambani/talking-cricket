import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli, createCliIO, type CliIO } from "../src/cli.ts";
import { HARNESS_VERSION, type App } from "../src/coordinator.ts";
import { capabilitiesFor } from "../src/providers.ts";
import { Store } from "../src/store.ts";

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
  assert.ok(printed.includes("Talking Cricket 0.2.0"));
  assert.ok(printed.includes("Reply: hello"));
});


test("cli tui rejects IO without input/output streams instead of using process stdio", async () => {
  const io = fakeIO();
  const app = { close() {} } as unknown as App;
  const code = await runCli(["tui"], { io: io.io, createApp: async () => app });
  assert.equal(code, 2);
  assert.ok(io.err.join("").includes("tui requires input and output streams"));
});

test("cli validates review URL before creating the app", async () => {
  const io = fakeIO();
  let created = 0;
  const code = await runCli(["review"], {
    io: io.io,
    createApp: async () => {
      created += 1;
      return { close() {} } as unknown as App;
    },
  });
  assert.equal(code, 2);
  assert.equal(created, 0);
  assert.ok(io.err.join("").includes("review requires a PR URL"));
});

test("cli rejects malformed review URLs before creating the app", async () => {
  for (const url of [
    "not-a-url",
    "https://github.com/acme/widget",
    "https://github.com/acme/widget/pull/abc",
  ]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli(["review", url], {
      io: io.io,
      createApp: async () => {
        created += 1;
        return { close() {} } as unknown as App;
      },
    });
    assert.equal(code, 2, url);
    assert.equal(created, 0, url);
    assert.ok(io.err.join("").includes("PR URL"), url);
  }
});

test("cli rejects unknown commands before creating the app", async () => {
  const io = fakeIO();
  let created = 0;
  const code = await runCli(["definitely-unknown"], {
    io: io.io,
    createApp: async () => {
      created += 1;
      return { close() {} } as unknown as App;
    },
  });
  assert.equal(code, 2);
  assert.equal(created, 0);
  assert.ok(io.err.join("").includes("unknown command"));
});

test("cli default IO question resolves empty on EOF instead of hanging", { timeout: 2000 }, async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  let written = "";
  output.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  const io = createCliIO(input, output, output);
  const pending = io.question("Publish? ");
  input.end();
  assert.equal(await pending, "");
  assert.ok(written.includes("Publish? "));
});

test("cli default IO question returns an entered answer", { timeout: 2000 }, async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  const io = createCliIO(input, output, output);
  const pending = io.question("Continue? ");
  input.write("yes\n");
  assert.equal(await pending, "yes");
});

test("cli review confirmation treats EOF as a decline without hanging", { timeout: 2000 }, async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  const io = createCliIO(input, output, output);
  const frozen = {
    status: "frozen",
    cycle: { id: "cycle-cli", repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  };
  const confirmedAnswers: boolean[] = [];
  const fakeApp = {
    dryRun: false,
    async review() {
      return frozen;
    },
    async prepareSupervisedPublish(_cycle: unknown, draft: unknown) {
      return { draft, payloadDigest: "digest-cli" };
    },
    async publishSupervised(_pending: unknown, confirmed: boolean) {
      confirmedAnswers.push(confirmed);
      return { outcome: "rejected", intentId: "i1" };
    },
    close() {},
  } as unknown as App;
  input.end();
  const code = await runCli(["review", "https://github.com/acme/widget/pull/7"], {
    io,
    createApp: async () => fakeApp,
  });
  assert.equal(code, 4);
  assert.deepEqual(confirmedAnswers, [false]);
});

test("cli sanitizes control characters in unknown command errors", async () => {
  for (const command of ["\x1b[2J", "bad\x9b31m", "bad\u2028line\ftab\v", "bad\u202e\u2066\u0085"]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli([command], {
      io: io.io,
      createApp: async () => {
        created += 1;
        return { close() {} } as unknown as App;
      },
    });
    assert.equal(code, 2);
    assert.equal(created, 0);
    const error = io.err.join("");
    assert.ok(error.includes("unknown command"));
    assert.ok(!error.includes("\x1b"));
    assert.ok(!error.includes("\x9b"));
    for (const char of ["\u2028", "\u2029", "\f", "\v", "\u202e", "\u2066", "\u0085"]) {
      assert.ok(!error.includes(char), JSON.stringify(char));
    }
  }
});

test("cli rejects extra or empty positionals before creating the app", async () => {
  for (const argv of [
    ["status", "bogus"],
    ["tui", "foo"],
    ["review", ""],
    ["review", "   "],
    ["review", "https://github.com/acme/widget/pull/7", "extra"],
    ["watch-stop", ""],
    ["watch-stop", "   "],
    ["watch-reconfirm", "", "new_baseline"],
    ["watch-reconfirm", "   ", "catch_up"],
    ["watch-reconfirm", "w1", "catch_up", "extra"],
    ["reload-config", "extra"],
    ["poll-once", "extra"],
    ["probe", "extra"],
    ["validate-config", "extra"],
  ]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli(argv, {
      io: io.io,
      createApp: async () => {
        created += 1;
        return { close() {} } as unknown as App;
      },
    });
    assert.equal(code, 2, argv.join(" "));
    assert.equal(created, 0, argv.join(" "));
    assert.ok(io.err.join("").length > 0, argv.join(" "));
  }
});

test("cli parser rejects missing or dash-prefixed config values and empty --config=", async () => {
  for (const argv of [
    ["--config", "--dry-run", "status"],
    ["--config=", "status"],
    ["--config=-foo", "status"],
    ["--config", "", "status"],
    ["--config"],
  ]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli(argv, {
      io: io.io,
      createApp: async () => {
        created += 1;
        return { close() {} } as unknown as App;
      },
    });
    assert.equal(code, 2, argv.join(" "));
    assert.equal(created, 0, argv.join(" "));
    assert.ok(io.err.join("").includes("invalid arguments"));
  }
});

test("cli rejects unknown flags before creating the app", async () => {
  const url = "https://github.com/acme/widget/pull/7";
  for (const argv of [
    ["status", "--dry-runn"],
    ["tui", "--dry-run=false"],
    ["review", "--dryrun", url],
  ]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli(argv, {
      io: io.io,
      createApp: async () => {
        created += 1;
        return { close() {} } as unknown as App;
      },
    });
    assert.equal(code, 2, argv.join(" "));
    assert.equal(created, 0, argv.join(" "));
    assert.ok(io.err.join("").includes("invalid arguments"), argv.join(" "));
  }
});

test("cli watch-reconfirm rejects unknown frontier values before creating the app", async () => {
  const bad = fakeIO();
  let created = 0;
  const badCode = await runCli(["watch-reconfirm", "w1", "catchup"], {
    io: bad.io,
    createApp: async () => {
      created += 1;
      return { close() {} } as unknown as App;
    },
  });
  assert.equal(badCode, 2);
  assert.equal(created, 0);
  assert.ok(bad.err.join("").includes("new_baseline or catch_up"));

  const calls: Array<[string, string]> = [];
  const fakeApp = {
    async reconfirmWatch(watchId: string, frontier: string) {
      calls.push([watchId, frontier]);
      return { ok: true };
    },
    close() {},
  } as unknown as App;
  const good = fakeIO();
  assert.equal(
    await runCli(["watch-reconfirm", "w1", "catch_up"], {
      io: good.io,
      createApp: async () => fakeApp,
    }),
    0,
  );
  assert.deepEqual(calls.at(-1), ["w1", "catch_up"]);
  const defaulted = fakeIO();
  assert.equal(
    await runCli(["watch-reconfirm", "w1"], {
      io: defaulted.io,
      createApp: async () => fakeApp,
    }),
    0,
  );
  assert.deepEqual(calls.at(-1), ["w1", "new_baseline"]);
});

test("cli trims watch ids before validation and command execution", async () => {
  const stopped: string[] = [];
  const reconfirmed: Array<[string, string]> = [];
  const fakeApp = {
    async stopWatch(watchId: string) {
      stopped.push(watchId);
      return { watchId };
    },
    async reconfirmWatch(watchId: string, frontier: string) {
      reconfirmed.push([watchId, frontier]);
      return { watchId, frontier };
    },
    close() {},
  } as unknown as App;
  const stop = fakeIO();
  assert.equal(
    await runCli(["watch-stop", " w1 "], { io: stop.io, createApp: async () => fakeApp }),
    0,
  );
  assert.deepEqual(stopped, ["w1"]);
  const reconfirm = fakeIO();
  assert.equal(
    await runCli(["watch-reconfirm", " w1 ", "catch_up"], {
      io: reconfirm.io,
      createApp: async () => fakeApp,
    }),
    0,
  );
  assert.deepEqual(reconfirmed.at(-1), ["w1", "catch_up"]);
});

test("cli reload-config exits nonzero when the reload is rejected", async () => {
  const rejectedApp = {
    async reloadConfig() {
      return {
        status: "rejected",
        previousGeneration: 1,
        activeGeneration: 1,
        diff: [],
        diagnostics: [
          {
            code: "config_invalid",
            fieldPath: "model_profile",
            affectedScope: "model",
            remediation: "fix config",
          },
        ],
      };
    },
    close() {},
  } as unknown as App;
  const rejected = fakeIO();
  assert.equal(
    await runCli(["reload-config"], {
      io: rejected.io,
      createApp: async () => rejectedApp,
    }),
    2,
  );
  assert.ok(rejected.out.join("").includes('"rejected"'));
  const okApp = {
    async reloadConfig() {
      return {
        status: "ok",
        previousGeneration: 1,
        activeGeneration: 2,
        diff: [],
        diagnostics: [],
      };
    },
    close() {},
  } as unknown as App;
  const ok = fakeIO();
  assert.equal(
    await runCli(["reload-config"], { io: ok.io, createApp: async () => okApp }),
    0,
  );
});

test("cli poll-once exits 4 when poll errors are recorded", async () => {
  let errors: string[] = [];
  const fakeApp = {
    async pollOnce() {
      return {
        checked: 1,
        matched: 0,
        claimed: 0,
        unevaluable: 0,
        processed: 0,
        errors,
      };
    },
    close() {},
  } as unknown as App;
  const ok = fakeIO();
  assert.equal(
    await runCli(["poll-once"], { io: ok.io, createApp: async () => fakeApp }),
    0,
  );
  errors = ["list_open_pulls:acme/widget:rate_limited"];
  const failed = fakeIO();
  const code = await runCli(["poll-once"], { io: failed.io, createApp: async () => fakeApp });
  assert.equal(code, 4);
  assert.ok(failed.out.join("").includes("list_open_pulls"));
});

test("cli publish confirmation accepts only exact affirmative answers", async () => {
  const frozen = {
    status: "frozen",
    cycle: { id: "cycle-cli", repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  };
  const confirmedAnswers: boolean[] = [];
  const fakeApp = {
    dryRun: false,
    async review() {
      return frozen;
    },
    async prepareSupervisedPublish(_cycle: unknown, draft: unknown) {
      return { draft, payloadDigest: "digest-cli" };
    },
    async publishSupervised(_pending: unknown, confirmed: boolean) {
      confirmedAnswers.push(confirmed);
      return confirmed
        ? { outcome: "posted", intentId: "i1", remoteId: "r1" }
        : { outcome: "rejected", intentId: "i1" };
    },
    close() {},
  } as unknown as App;
  for (const answer of ["yes wait, don't post", "y not now", "yes please"]) {
    const io = fakeIO();
    io.io.question = async () => answer;
    const code = await runCli(["review", "https://github.com/acme/widget/pull/7"], {
      io: io.io,
      createApp: async () => fakeApp,
    });
    assert.equal(code, 4, answer);
    assert.equal(confirmedAnswers.at(-1), false, answer);
  }
  for (const answer of ["yes", "y", "YES!"]) {
    const io = fakeIO();
    io.io.question = async () => answer;
    const code = await runCli(["review", "https://github.com/acme/widget/pull/7"], {
      io: io.io,
      createApp: async () => fakeApp,
    });
    assert.equal(code, 0, answer);
    assert.equal(confirmedAnswers.at(-1), true, answer);
  }
});

test("cli validates --log-level before creating the app", async () => {
  const fakeApp = { close() {} } as unknown as App;
  for (const args of [
    ["status", "--log-level", "verbose"],
    ["status", "--log-level=verbose"],
    ["status", "--log-level"],
    ["status", "--log-level="],
  ]) {
    const io = fakeIO();
    let created = 0;
    const code = await runCli(args, {
      io: io.io,
      createApp: async () => {
        created += 1;
        return fakeApp;
      },
    });
    assert.equal(code, 2, args.join(" "));
    assert.equal(created, 0, args.join(" "));
    assert.ok(io.err.join("").includes("invalid arguments"), args.join(" "));
  }
  for (const [args, expected] of [
    [["status", "--log-level", " DEBUG "], "debug"],
    [["status", "--log-level= warn "], "warn"],
  ] as const) {
    const io = fakeIO();
    let seen: string | undefined;
    const code = await runCli([...args], {
      io: io.io,
      createApp: async (options) => {
        seen = options.logLevel;
        return {
          status() {
            return { ok: true };
          },
          close() {},
        } as unknown as App;
      },
    });
    assert.equal(code, 0, args.join(" "));
    assert.equal(seen, expected, args.join(" "));
  }
});

test("main drains redirected TUI output before exiting 130 on SIGINT", { timeout: 8000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-main-sigint-"));
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      ...configRaw(),
      secret_stores: {
        pass: { kind: "pass", command: "/bin/echo" },
        keychain: { kind: "keychain", command: "/bin/echo" },
      },
    }),
    "utf8",
  );
  const store = new Store(join(dir, "workflow.sqlite"));
  store.acquireOwnerLease("seed", process.pid);
  const profile = { provider: "opencode-go", model: "deepseek-v4.1-flash" } as const;
  const caps = capabilitiesFor(profile);
  store.recordCapabilityProbe({
    id: "probe-main",
    provider: caps.provider,
    apiFamily: caps.apiFamily,
    endpoint: caps.endpoint,
    model: caps.model,
    effort: caps.effort,
    adapterContractVersion: caps.adapterContractVersion,
    capabilitiesJson: JSON.stringify(caps),
    outcome: "passed",
    checkedAt: Date.now(),
    harnessVersion: HARNESS_VERSION,
  });
  store.releaseOwnerLease();
  store.close();
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const child = spawn(process.execPath, ["src/main.ts", "tui", "--config", configPath, "--dry-run"], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`TUI did not start: ${stderr}`)), 4000);
      const check = (): void => {
        if (stdout.includes("❯ ")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", check);
      child.once("error", reject);
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error(`TUI exited before SIGINT: ${stdout}${stderr}`));
      });
      check();
    });
    child.kill("SIGINT");
    const code = await new Promise<number | null>((resolve) => child.once("exit", (value) => resolve(value)));
    assert.equal(code, 130, `${stdout}${stderr}`);
    assert.ok(stdout.includes("Talking Cricket 0.2.0"), stdout + stderr);
    assert.ok(stdout.includes("Ctrl+C also exits."), stdout + stderr);
    assert.ok(stdout.includes("❯ "), stdout + stderr);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("cli exposes credential-rebind, reconcile-writes and version", async () => {
  const fakeApp = {
    async rebindCredential() {
      return { principal: "1:alice" };
    },
    async reconcileWrites() {
      return ["intent-1"];
    },
    close() {},
  } as unknown as App;
  const rebind = fakeIO();
  assert.equal(
    await runCli(["credential-rebind"], { io: rebind.io, createApp: async () => fakeApp }),
    0,
  );
  assert.ok(rebind.out.join("").includes("1:alice"));
  const reconcile = fakeIO();
  assert.equal(
    await runCli(["reconcile-writes"], { io: reconcile.io, createApp: async () => fakeApp }),
    0,
  );
  assert.ok(reconcile.out.join("").includes("intent-1"));
  const version = fakeIO();
  assert.equal(await runCli(["--version"], { io: version.io }), 0);
  assert.equal(version.out.join(""), `${HARNESS_VERSION}\n`);
});
