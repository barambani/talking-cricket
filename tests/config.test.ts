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
import { stableStringify } from "../src/json.ts";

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
  assert.equal(config.credentials.github?.label, "keychain:keychain#tc-github#token");
  assert.equal(config.credentials.openai?.label, "pass:pass#talking-cricket/openai");
});

test("validateConfig rejects dry_run in config with one typed diagnostic", () => {
  const raw = baseRaw();
  raw.dry_run = true;
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.diagnostics.length, 1);
      assert.equal(error.diagnostics[0]?.code, "dry_run_not_allowed");
      assert.equal(error.diagnostics[0]?.fieldPath, "dry_run");
      assert.ok(
        !error.diagnostics.some(
          (entry) => entry.code === "config_invalid" && entry.fieldPath === "config.dry_run",
        ),
      );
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

test("validateConfig rejects empty or whitespace pass store_dir", () => {
  for (const storeDir of ["", "   "]) {
    const raw = baseRaw();
    raw.secret_stores = {
      pass: { kind: "pass", command: "/usr/bin/pass", store_dir: storeDir },
      keychain: { kind: "keychain", command: "/usr/bin/security" },
    };
    assert.throws(
      () => validateConfig(raw),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(
          error.diagnostics.some(
            (entry) =>
              entry.code === "store_invalid" &&
              entry.fieldPath === "secret_stores.pass.store_dir",
          ),
          JSON.stringify(error.diagnostics),
        );
        return true;
      },
      JSON.stringify(storeDir),
    );
  }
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


test("config accepts any positive safe-integer reviewer_count and rejects invalid values", () => {
  for (const reviewerCount of [17, 1000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(
      validateConfig({ ...baseRaw(), reviewer_count: reviewerCount }, "/tmp/config.json", 1).reviewerCount,
      reviewerCount,
    );
  }
  for (const reviewerCount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => validateConfig({ ...baseRaw(), reviewer_count: reviewerCount }, "/tmp/config.json", 1),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "config_invalid" && entry.fieldPath === "reviewer_count",
        ),
    );
  }
});


test("config rejects explicit null reviewer_count instead of defaulting", () => {
  assert.throws(
    () => validateConfig({ ...baseRaw(), reviewer_count: null }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some((entry) => entry.code === "config_invalid" && entry.fieldPath === "reviewer_count"),
  );
});


test("config rejects prototype-like secret store names and unknown inherited store references", () => {
  for (const name of ["__proto__", "prototype", "constructor"]) {
    const raw = baseRaw();
    const stores = JSON.parse(
      `{"pass":{"kind":"pass","command":"/usr/bin/pass"},"keychain":{"kind":"keychain","command":"/usr/bin/security"},"${name}":{"kind":"pass","command":"/usr/bin/pass"}}`,
    ) as Record<string, unknown>;
    raw.secret_stores = stores;
    assert.throws(
      () => validateConfig(raw),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "store_invalid" && entry.fieldPath === `secret_stores.${name}`,
        ),
      name,
    );
  }
  const raw = baseRaw();
  raw.credentials = {
    github: { store: "toString", service: "tc-github", account: "token" },
    "opencode-go": { store: "pass", entry: "talking-cricket/opencode-go" },
  };
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some(
        (entry) => entry.code === "pointer_invalid" && entry.fieldPath === "credentials.github.store",
      ),
  );
});

test("diffConfig ignores object key reordering in stores and credentials", () => {
  const firstRaw = baseRaw();
  const secondRaw = {
    schema_version: 1,
    model_profile: { model: "deepseek-v4.1-flash", provider: "opencode-go" },
    secret_stores: {
      keychain: { command: "/usr/bin/security", kind: "keychain" },
      pass: { command: "/usr/bin/pass", kind: "pass" },
    },
    credentials: {
      "opencode-go": { entry: "talking-cricket/opencode-go", store: "pass" },
      github: { account: "token", service: "tc-github", store: "keychain" },
    },
  };
  const first = validateConfig(firstRaw, "/tmp/config.json", 1);
  const second = validateConfig(secondRaw, "/tmp/config.json", 2);
  assert.deepEqual(diffConfig(first, second), []);
});


test("config and publisher share one canonical JSON serializer", () => {
  const value = { b: 1, a: { d: 2, c: [3, { z: true, y: false }] } };
  assert.equal(stableStringify(value), '{"a":{"c":[3,{"y":false,"z":true}],"d":2},"b":1}');
});

test("keychain pointer labels stay unambiguous when service or account contain separators", () => {
  const raw = baseRaw();
  raw.model_profile = { provider: "openai", model: "gpt-6.3-astra" };
  raw.credentials = {
    github: { store: "keychain", service: "a", account: "b#c" },
    openai: { store: "keychain", service: "a#b", account: "c" },
  };
  const config = validateConfig(raw);
  assert.notEqual(config.credentials.github?.label, config.credentials.openai?.label);
});

test("validateConfig rejects empty or unsafe secret store names", () => {
  for (const name of ["", "bad name", "bad\nname", "bad/name", "bad:name"]) {
    const raw = baseRaw();
    const stores: Record<string, unknown> = {
      pass: { kind: "pass", command: "/usr/bin/pass" },
      keychain: { kind: "keychain", command: "/usr/bin/security" },
    };
    stores[name] = { kind: "pass", command: "/usr/bin/pass" };
    raw.secret_stores = stores;
    assert.throws(
      () => validateConfig(raw),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "store_invalid" && entry.fieldPath.startsWith("secret_stores."),
        ),
      JSON.stringify(name),
    );
  }
});


test("config rejects explicit null polling bounds and github.teams", () => {
  for (const raw of [
    { ...baseRaw(), polling: { base_seconds: null } },
    { ...baseRaw(), github: { teams: null } },
  ]) {
    assert.throws(
      () => validateConfig(raw),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.length > 0,
    );
  }
});

test("config rejects polling bounds that violate active <= base <= max_idle", () => {
  for (const [polling, fieldPath] of [
    [{ base_seconds: 60, active_seconds: 61, max_idle_seconds: 3600 }, "polling.active_seconds"],
    [{ base_seconds: 300, active_seconds: 60, max_idle_seconds: 299 }, "polling.max_idle_seconds"],
  ] as const) {
    assert.throws(
      () => validateConfig({ ...baseRaw(), polling }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "polling_invalid" && entry.fieldPath === fieldPath,
        ),
      JSON.stringify(polling),
    );
  }
});

test("config reports missing or invalid model_profile with profile_invalid", () => {
  const missing = baseRaw();
  delete missing.model_profile;
  assert.throws(
    () => validateConfig(missing),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some(
        (entry) => entry.code === "profile_invalid" && entry.fieldPath === "model_profile",
      ),
  );
  assert.throws(
    () =>
      validateConfig({
        ...baseRaw(),
        model_profile: { provider: "bogus", model: "" },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some(
        (entry) =>
          entry.code === "profile_invalid" && entry.fieldPath === "model_profile.provider",
      ) &&
      error.diagnostics.some(
        (entry) => entry.code === "profile_invalid" && entry.fieldPath === "model_profile.model",
      ),
  );
});

test("config rejects unsupported schema_version and unknown nested keys", () => {
  assert.throws(
    () => validateConfig({ ...baseRaw(), schema_version: 2 }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some(
        (entry) => entry.code === "config_invalid" && entry.fieldPath === "schema_version",
      ),
  );
  const raw = baseRaw();
  raw.model_profile = { ...(raw.model_profile as Record<string, unknown>), extra_profile: true };
  raw.secret_stores = {
    ...(raw.secret_stores as Record<string, unknown>),
    pass: { kind: "pass", command: "/usr/bin/pass", extra_store: true },
  };
  assert.throws(
    () => validateConfig(raw),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      const paths = error.diagnostics.map((entry) => entry.fieldPath);
      assert.ok(paths.includes("model_profile.extra_profile"));
      assert.ok(paths.includes("secret_stores.pass.extra_store"));
      return true;
    },
  );
});

test("config rejects invalid github.teams entries", () => {
  for (const teams of [[""], ["  "], [42], "security"]) {
    assert.throws(
      () => validateConfig({ ...baseRaw(), github: { teams } }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "config_invalid" && entry.fieldPath === "github.teams",
        ),
      JSON.stringify(teams),
    );
  }
});

test("loadConfig reports config_unreadable for a missing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-config-missing-"));
  try {
    await assert.rejects(
      async () => await loadConfig(join(dir, "missing.json")),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.diagnostics.some(
          (entry) => entry.code === "config_unreadable" && entry.fieldPath === "config",
        ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("config rejects unsupported provider/model pairs as profile_invalid", () => {
  assert.throws(
    () => validateConfig({ ...baseRaw(), model_profile: { provider: "openai", model: "gpt-5" } }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.diagnostics.some(
        (entry) => entry.code === "profile_invalid" && entry.fieldPath === "model_profile.model",
      ),
  );
});

test("diffConfig ignores reserved polling changes", () => {
  const first = validateConfig({ ...baseRaw(), polling: { base_seconds: 300, active_seconds: 60, max_idle_seconds: 3600 } });
  const second = validateConfig({ ...baseRaw(), polling: { base_seconds: 600, active_seconds: 120, max_idle_seconds: 7200 } });
  assert.deepEqual(diffConfig(first, second), []);
});


test("diffConfig ignores reserved github.teams-only changes", () => {
  const first = validateConfig({ ...baseRaw(), github: { teams: [] } });
  const second = validateConfig({ ...baseRaw(), github: { teams: ["core"] } });
  assert.deepEqual(diffConfig(first, second), []);
});
