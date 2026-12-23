import test from "node:test";
import assert from "node:assert/strict";
import { validateConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import {
  SecretError,
  SecretResolver,
  type LookupRunner,
  type SpawnResult,
} from "../src/secrets.ts";

function config() {
  return validateConfig({
    schema_version: 1,
    model_profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
    secret_stores: {
      pass: { kind: "pass", command: "/usr/bin/pass" },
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
  assert.ok(text.includes("keychain:tc-github#token"));
  assert.ok(!text.includes("super-secret-value"));
});
