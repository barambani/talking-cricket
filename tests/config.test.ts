import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  diffConfig,
  loadConfig,
  reloadConfig,
  validateConfig,
  type Config,
} from "../src/config.ts";

function baseRaw(): Record<string, unknown> {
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

test("validateConfig applies defaults and normalizes openai effort", () => {
  const raw = baseRaw();
  raw.model_profile = { provider: "openai", model: "gpt-6.3-astra" };
  raw.credentials = {
    github: { store: "keychain", service: "tc-github", account: "token" },
    openai: { store: "pass", entry: "talking-cricket/openai" },
  };
  const config = validateConfig(raw, "/tmp/config.json", 2);
  assert.equal(config.schemaVersion, 1);
  assert.deepEqual(config.modelProfile, {
    provider: "openai",
    model: "gpt-6.3-astra",
    effort: "low",
  });
  assert.equal(config.reviewerCount, 3);
  assert.deepEqual(config.polling, {
    baseSeconds: 300,
    activeSeconds: 60,
    maxIdleSeconds: 3600,
  });
  assert.deepEqual(config.github.teams, []);
  assert.equal(config.generation, 2);
  assert.equal(config.credentials.github?.label, "keychain:tc-github#token");
  assert.equal(config.credentials.openai?.label, "pass:talking-cricket/openai");
});

test("validateConfig rejects dry_run in config with typed diagnostic", () => {
  const raw = baseRaw();
  raw.dry_run = true;
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.diagnostics[0]?.code, "dry_run_not_allowed");
      assert.equal(error.diagnostics[0]?.fieldPath, "dry_run");
      return true;
    },
  );
});

test("validateConfig rejects unknown fields and invalid pointers", () => {
  const raw = baseRaw();
  raw.extra = true;
  raw.credentials = {
    github: { store: "keychain", service: "-bad", account: "token" },
    "opencode-go": { store: "pass", entry: "../escape" },
  };
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      const codes = error.diagnostics.map((d) => d.code);
      assert.ok(codes.includes("config_invalid"));
      assert.ok(codes.includes("pointer_invalid"));
      const paths = error.diagnostics.map((d) => d.fieldPath);
      assert.ok(paths.includes("credentials.github.service"));
      assert.ok(paths.includes("credentials.opencode-go.entry"));
      return true;
    },
  );
});

test("validateConfig allows unused provider credentials to be absent", () => {
  const raw = baseRaw();
  delete (raw.credentials as Record<string, unknown>).openai;
  const config = validateConfig(raw);
  assert.equal(config.credentials.openai, undefined);
});

test("validateConfig rejects effort on opencode-go profile", () => {
  const raw = baseRaw();
  raw.model_profile = { provider: "opencode-go", model: "deepseek-v4.1-flash", effort: "low" };
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.diagnostics[0]?.code, "profile_invalid");
      assert.equal(error.diagnostics[0]?.fieldPath, "model_profile.effort");
      return true;
    },
  );
});

test("loadConfig and reloadConfig preserve old generation on rejected reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-config-"));
  const file = join(dir, "config.json");
  try {
    await writeFile(file, JSON.stringify(baseRaw()), "utf8");
    const initial = await loadConfig(file, 1);
    assert.equal(initial.generation, 1);
    assert.equal(initial.sourcePath, file);

    const changed = baseRaw();
    changed.reviewer_count = 5;
    await writeFile(file, JSON.stringify(changed), "utf8");
    const ok = await reloadConfig(initial);
    assert.equal(ok.status, "ok");
    assert.equal(ok.activeGeneration, 2);
    assert.deepEqual(ok.diff, ["reviewer_count"]);
    assert.equal(ok.config.reviewerCount, 5);

    await writeFile(file, "{not json", "utf8");
    const rejected = await reloadConfig(ok.config);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.activeGeneration, 2);
    assert.equal(rejected.config.reviewerCount, 5);
    assert.ok(rejected.diagnostics.length > 0);
    assert.equal(rejected.diff.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("diffConfig reports nested fields and generation does not affect diff", () => {
  const first: Config = validateConfig(baseRaw(), "a", 1);
  const second: Config = validateConfig(baseRaw(), "a", 2);
  assert.deepEqual(diffConfig(first, second), []);
});


test("config rejects reviewer_count above the supported maximum", () => {
  assert.throws(
    () => validateConfig({ ...baseRaw(), reviewer_count: 17 }, "/tmp/config.json", 1),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some((entry) => entry.code === "config_invalid" && entry.fieldPath === "reviewer_count"),
  );
});


test("config rejects explicit null reviewer_count instead of defaulting", () => {
  assert.throws(
    () => validateConfig({ ...baseRaw(), reviewer_count: null }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some((entry) => entry.code === "config_invalid" && entry.fieldPath === "reviewer_count"),
  );
});
