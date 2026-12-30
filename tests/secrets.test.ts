import test from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { validateConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import {
  SECRET_LOOKUP_TIMEOUT_MS,
  SECRET_STDOUT_LIMIT_BYTES,
  SecretError,
  SecretResolver,
  defaultLookupRunner,
  type LookupRunner,
  type LookupRunnerOptions,
  type SpawnResult,
} from "../src/secrets.ts";

function config(passCommand = "/usr/bin/pass") {
  return validateConfig({
    schema_version: 1,
    model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    secret_stores: {
      pass: { kind: "pass", command: passCommand },
      keychain: { kind: "keychain", command: "/usr/bin/security" },
    },
    credentials: {
      github: { store: "keychain", service: "tc-github", account: "token" },
      openai: { store: "pass", entry: "talking-cricket/openai" },
      "opencode-go": { store: "pass", entry: "talking-cricket/opencode-go" },
    },
  });
}

function fakeRunner(
  handler: (args: readonly string[]) => Promise<SpawnResult> | SpawnResult,
): { runner: LookupRunner; calls: readonly string[][] } {
  const calls: string[][] = [];
  const runner: LookupRunner = async (args) => {
    calls.push([...args]);
    return await handler(args);
  };
  return { runner, calls };
}

test("resolver uses fixed pass and keychain argv, caches, and never puts secrets in status", async () => {
  let clock = 1000;
  const { runner, calls } = fakeRunner((args) => {
    if (args[0] === "/usr/bin/pass") {
      return { code: 0, stdout: "sk-pass-secret\n", stderr: "", timedOut: false };
    }
    return { code: 0, stdout: "ghp-secret\n", stderr: "", timedOut: false };
  });
  const resolver = new SecretResolver(config(), { runner, now: () => clock });
  assert.equal(await resolver.resolve("opencode-go"), "sk-pass-secret");
  assert.equal(await resolver.resolve("github"), "ghp-secret");
  clock = 1500;
  assert.equal(await resolver.resolve("opencode-go"), "sk-pass-secret");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["/usr/bin/pass", "show", "talking-cricket/opencode-go"]);
  assert.deepEqual(calls[1], [
    "/usr/bin/security",
    "find-generic-password",
    "-s",
    "tc-github",
    "-a",
    "token",
    "-w",
  ]);
  const status = resolver.status();
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes("sk-pass-secret"));
  assert.ok(!serialized.includes("ghp-secret"));
  const opencode = status.find((entry) => entry.role === "opencode-go");
  assert.equal(opencode?.resolved, true);
  assert.equal(opencode?.cacheAgeMs, 500);
});

test("resolver reResolve refreshes cache and reports failures without secrets", async () => {
  let count = 0;
  const { runner, calls } = fakeRunner(() => {
    count += 1;
    return { code: 0, stdout: `token-${count}\n`, stderr: "", timedOut: false };
  });
  const resolver = new SecretResolver(config(), { runner });
  assert.equal(await resolver.resolve("github"), "token-1");
  assert.equal(await resolver.reResolve("github"), "token-2");
  assert.equal(calls.length, 2);
  assert.equal(await resolver.resolve("github"), "token-2");
  assert.equal(calls.length, 2);
});

test("resolver classifies empty, timeout and command failures", async () => {
  const cases: ReadonlyArray<[SpawnResult, string]> = [
    [{ code: 0, stdout: "\n", stderr: "", timedOut: false }, "secret_empty"],
    [{ code: null, stdout: "", stderr: "", timedOut: true }, "secret_timeout"],
    [{ code: 1, stdout: "token", stderr: "entry not found", timedOut: false }, "secret_command_failed"],
    [
      { code: null, stdout: "", stderr: "", timedOut: false, spawnErrorCode: "ENOENT" },
      "secret_missing_command",
    ],
  ];
  for (const [result, expectedCode] of cases) {
    const { runner } = fakeRunner(() => result);
    const resolver = new SecretResolver(config(), { runner });
    await assert.rejects(
      async () => await resolver.resolve("github"),
      (error: unknown) => {
        assert.ok(error instanceof SecretError);
        assert.equal(error.code, expectedCode);
        assert.ok(!error.message.includes("token"));
        return true;
      },
    );
    const status = resolver.status().find((entry) => entry.role === "github");
    assert.equal(status?.resolved, false);
    assert.equal(status?.lastFailure, expectedCode);
  }
});

test("resolver rejects unconfigured role with typed error", async () => {
  const resolver = new SecretResolver(config(), {
    runner: async () => ({ code: 0, stdout: "x", stderr: "", timedOut: false }),
  });
  await assert.rejects(
    async () => await new SecretResolver(validateConfig({
      schema_version: 1,
      model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      secret_stores: { pass: { kind: "pass", command: "pass" } },
      credentials: {
        github: { store: "pass", entry: "tc/github" },
        openai: { store: "pass", entry: "tc/openai" },
      },
    })).resolve("opencode-go"),
    (error: unknown) => {
      assert.ok(error instanceof SecretError);
      assert.equal(error.code, "credential_unconfigured");
      return true;
    },
  );
  void resolver;
});

test("secret resolver logs pointer health without secret values", async () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => lines.push(line),
  });
  const resolver = new SecretResolver(config(), {
    logger,
    runner: async () => ({
      code: 0,
      stdout: "super-secret-value\n",
      stderr: "",
      timedOut: false,
    }),
  });
  assert.equal(await resolver.resolve("github"), "super-secret-value");
  assert.equal(await resolver.resolve("github"), "super-secret-value");
  const text = lines.join("");
  assert.ok(text.includes("secret.resolved"));
  assert.ok(text.includes("keychain:keychain#tc-github#token"));
  assert.ok(!text.includes("super-secret-value"));
});


test("resolver status lists the shared credential roles", () => {
  const resolver = new SecretResolver(config(), {
    runner: async () => ({ code: 0, stdout: "x", stderr: "", timedOut: false }),
  });
  assert.deepEqual(
    resolver.status().map((entry) => entry.role),
    ["github", "openai", "opencode-go"],
  );
});

test("updateConfig drops cached secrets when a pointer command changes", async () => {
  let count = 0;
  const { runner, calls } = fakeRunner(() => {
    count += 1;
    return { code: 0, stdout: `token-${count}\n`, stderr: "", timedOut: false };
  });
  const resolver = new SecretResolver(config(), { runner });
  assert.equal(await resolver.resolve("openai"), "token-1");
  resolver.updateConfig(config("/opt/pass"));
  assert.equal(await resolver.resolve("openai"), "token-2");
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.[0], "/opt/pass");
});

test("invalidate during an in-flight lookup prevents stale cache repopulation", async () => {
  let started = 0;
  let resolveFirst: ((result: SpawnResult) => void) | undefined;
  const runner: LookupRunner = async () => {
    started += 1;
    if (started === 1) {
      return await new Promise<SpawnResult>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return { code: 0, stdout: "new-token\n", stderr: "", timedOut: false };
  };
  const resolver = new SecretResolver(config(), { runner });
  const first = resolver.resolve("github");
  while (started === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  resolver.invalidate("github");
  assert.equal(await resolver.resolve("github"), "new-token");
  resolveFirst?.({ code: 0, stdout: "stale-token\n", stderr: "", timedOut: false });
  assert.equal(await first, "stale-token");
  assert.equal(await resolver.resolve("github"), "new-token");
  assert.equal(started, 2);
});


test("secret cache and in-flight keys include store name for identical entries", async () => {
  const resolverConfig = validateConfig({
    schema_version: 1,
    model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    secret_stores: {
      work: { kind: "pass", command: "/usr/bin/pass", store_dir: "/tmp/work-store" },
      home: { kind: "pass", command: "/usr/bin/pass" },
    },
    credentials: {
      github: { store: "work", entry: "tc/token" },
      openai: { store: "home", entry: "tc/token" },
    },
  });
  let count = 0;
  const seen: Array<{ readonly args: readonly string[]; readonly options?: LookupRunnerOptions }> = [];
  const runner: LookupRunner = async (args, options) => {
    count += 1;
    seen.push({ args, options });
    return { code: 0, stdout: `tok-${count}\n`, stderr: "", timedOut: false };
  };
  const resolver = new SecretResolver(resolverConfig, { runner });
  assert.equal(await resolver.resolve("github"), "tok-1");
  assert.equal(await resolver.resolve("openai"), "tok-2");
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.options?.timeoutMs, SECRET_LOOKUP_TIMEOUT_MS);
  assert.equal(seen[0]?.options?.env?.PASSWORD_STORE_DIR, "/tmp/work-store");
  assert.equal(seen[1]?.options?.env?.PASSWORD_STORE_DIR, undefined);
  assert.equal(resolver.status().filter((entry) => entry.resolved).length, 2);
});

test("in-flight secret failures keep the requesting role when roles share a pointer", async () => {
  const shared = validateConfig({
    schema_version: 1,
    model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    secret_stores: { pass: { kind: "pass", command: "/usr/bin/pass" } },
    credentials: {
      github: { store: "pass", entry: "talking-cricket/shared" },
      openai: { store: "pass", entry: "talking-cricket/shared" },
    },
  });
  const lines: string[] = [];
  const resolver = new SecretResolver(shared, {
    logger: createLogger({ level: "debug", sink: (line) => lines.push(line) }),
    runner: async () => ({
      code: 1,
      stdout: "",
      stderr: "missing",
      timedOut: false,
    }),
  });
  const [github, openai] = await Promise.allSettled([
    resolver.resolve("github"),
    resolver.resolve("openai"),
  ]);
  assert.equal(github.status, "rejected");
  assert.equal(openai.status, "rejected");
  if (github.status === "rejected") {
    assert.ok(github.reason instanceof SecretError);
    assert.equal(github.reason.role, "github");
    assert.equal(github.reason.code, "secret_command_failed");
  }
  if (openai.status === "rejected") {
    assert.ok(openai.reason instanceof SecretError);
    assert.equal(openai.reason.role, "openai");
    assert.equal(openai.reason.code, "secret_command_failed");
  }
  const failedLogs = lines.filter((line) => line.includes("secret.lookup_failed"));
  assert.equal(failedLogs.length, 2);
  assert.ok(failedLogs.some((line) => line.includes('"role":"github"')));
  assert.ok(failedLogs.some((line) => line.includes('"role":"openai"')));
});

test("resolver honors configured lookup timeout", async () => {
  const seen: LookupRunnerOptions[] = [];
  const resolver = new SecretResolver(config(), {
    timeoutMs: 1234,
    runner: async (_args, options) => {
      seen.push(options ?? {});
      return { code: 0, stdout: "tok\n", stderr: "", timedOut: false };
    },
  });
  assert.equal(await resolver.resolve("github"), "tok");
  assert.equal(seen[0]?.timeoutMs, 1234);
});

test("oversized secret stdout is rejected with a typed error", async () => {
  const resolver = new SecretResolver(config(), {
    runner: async () => ({
      code: 0,
      stdout: "x".repeat(SECRET_STDOUT_LIMIT_BYTES + 1),
      stderr: "",
      timedOut: false,
    }),
  });
  await assert.rejects(
    async () => await resolver.resolve("github"),
    (error: unknown) =>
      error instanceof SecretError && error.code === "secret_command_failed",
  );
  const status = resolver.status().find((entry) => entry.role === "github");
  assert.equal(status?.resolved, false);
  assert.equal(status?.lastFailure, "secret_command_failed");
});

test("default lookup runner flags oversized stdout while bounding buffering", async () => {
  const result = await defaultLookupRunner(
    [
      process.execPath,
      "-e",
      `process.stdout.write("x".repeat(${SECRET_STDOUT_LIMIT_BYTES + 1}))`,
    ],
    { timeoutMs: 5_000 },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdoutOverflow, true);
  assert.equal(Buffer.byteLength(result.stdout, "utf8"), SECRET_STDOUT_LIMIT_BYTES);
});

test("default lookup runner kills a timed-out child process group and settles", async () => {
  const result = await defaultLookupRunner(
    [
      process.execPath,
      "-e",
      "process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);",
    ],
    { timeoutMs: 200 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  const childPid = Number(result.stdout);
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  let alive = true;
  for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
    try {
      process.kill(childPid, 0);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false);
});

test("default lookup runner settles a timed-out lookup even when kill attempts fail", async () => {
  const originalProcessKill = process.kill;
  const originalChildKill = ChildProcess.prototype.kill;
  let result: SpawnResult | undefined;
  try {
    process.kill = (() => {
      throw new Error("kill denied");
    }) as typeof process.kill;
    ChildProcess.prototype.kill = (() => {
      throw new Error("kill denied");
    }) as typeof ChildProcess.prototype.kill;
    result = await defaultLookupRunner(
      [
        process.execPath,
        "-e",
        "process.stdout.write(String(process.pid)); setTimeout(() => process.exit(0), 1500); setInterval(() => {}, 1000);",
      ],
      { timeoutMs: 300 },
    );
  } finally {
    process.kill = originalProcessKill;
    ChildProcess.prototype.kill = originalChildKill;
  }
  const childPid = Number(result?.stdout);
  if (Number.isInteger(childPid) && childPid > 0) {
    try {
      process.kill(childPid, "SIGKILL");
    } catch {
      // Child exited on its own before cleanup.
    }
  }
  assert.ok(result !== undefined);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
});

test("resolver keeps keychain pointers with ambiguous separators in separate cache entries", async () => {
  const colliding = validateConfig({
    schema_version: 1,
    model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    secret_stores: { keychain: { kind: "keychain", command: "/usr/bin/security" } },
    credentials: {
      github: { store: "keychain", service: "a", account: "b#c" },
      openai: { store: "keychain", service: "a#b", account: "c" },
    },
  });
  const seen: string[][] = [];
  const resolver = new SecretResolver(colliding, {
    runner: async (args) => {
      seen.push([...args]);
      return {
        code: 0,
        stdout: args[3] === "a" ? "github-secret\n" : "openai-secret\n",
        stderr: "",
        timedOut: false,
      };
    },
  });
  assert.equal(await resolver.resolve("github"), "github-secret");
  assert.equal(await resolver.resolve("openai"), "openai-secret");
  assert.equal(seen.length, 2);
  assert.notEqual(
    colliding.credentials.github?.label,
    colliding.credentials.openai?.label,
  );
});
