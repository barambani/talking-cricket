import { isRecord, stableStringify } from "./json.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const SCHEMA_VERSION = 1 as const;
export const MAX_REVIEWER_COUNT = 16;

export function isValidReviewerCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_REVIEWER_COUNT
  );
}
export const DEFAULT_CONFIG_PATH = join(homedir(), ".talking-cricket", "agent", "config.json");

export type ProviderId = "openai" | "opencode-go";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type CredentialRole = "github" | ProviderId;
export const CREDENTIAL_ROLES: readonly CredentialRole[] = ["github", "openai", "opencode-go"];

export interface ModelProfile {
  readonly provider: ProviderId;
  readonly model: string;
  readonly effort?: Effort;
}

export type SecretStore =
  | { readonly kind: "pass"; readonly command: string; readonly storeDir?: string }
  | { readonly kind: "keychain"; readonly command: string };

export interface PollingConfig {
  readonly baseSeconds: number;
  readonly activeSeconds: number;
  readonly maxIdleSeconds: number;
}

export interface GithubSettings {
  readonly teams: readonly string[];
}

export type CredentialPointer =
  | {
      readonly kind: "pass";
      readonly storeName: string;
      readonly command: string;
      readonly storeDir?: string;
      readonly entry: string;
      readonly label: string;
    }
  | {
      readonly kind: "keychain";
      readonly storeName: string;
      readonly command: string;
      readonly service: string;
      readonly account: string;
      readonly label: string;
    };

export interface Config {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly modelProfile: ModelProfile;
  readonly secretStores: Readonly<Record<string, SecretStore>>;
  readonly credentials: Readonly<Partial<Record<CredentialRole, CredentialPointer>>>;
  readonly reviewerCount: number;
  readonly polling: PollingConfig;
  readonly github: GithubSettings;
  readonly sourcePath: string;
  readonly generation: number;
}

export interface ConfigDiagnostic {
  readonly code:
    | "config_invalid"
    | "config_unreadable"
    | "pointer_invalid"
    | "profile_invalid"
    | "store_invalid"
    | "polling_invalid"
    | "dry_run_not_allowed";
  readonly fieldPath: string;
  readonly affectedScope: string;
  readonly remediation: string;
}

export class ConfigError extends Error {
  readonly diagnostics: readonly ConfigDiagnostic[];

  constructor(diagnostics: readonly ConfigDiagnostic[]) {
    super(diagnostics.map((d) => `${d.code} at ${d.fieldPath}: ${d.remediation}`).join("; "));
    this.name = "ConfigError";
    this.diagnostics = diagnostics;
  }
}

export type ConfigReloadResult =
  | {
      readonly status: "ok";
      readonly previousGeneration: number;
      readonly activeGeneration: number;
      readonly diff: readonly string[];
      readonly config: Config;
      readonly diagnostics: readonly [];
    }
  | {
      readonly status: "rejected";
      readonly previousGeneration: number;
      readonly activeGeneration: number;
      readonly diff: readonly [];
      readonly config: Config;
      readonly diagnostics: readonly ConfigDiagnostic[];
    };

const TOP_LEVEL_KEYS = new Set([
  "schema_version",
  "model_profile",
  "secret_stores",
  "credentials",
  "reviewer_count",
  "polling",
  "github",
  "dry_run",
]);
const PROFILE_KEYS = new Set(["provider", "model", "effort"]);
const STORE_KEYS = new Set(["kind", "command", "store_dir"]);
const POINTER_PASS_KEYS = new Set(["store", "entry"]);
const POINTER_KEYCHAIN_KEYS = new Set(["store", "service", "account"]);
const POLLING_KEYS = new Set(["base_seconds", "active_seconds", "max_idle_seconds"]);
const GITHUB_KEYS = new Set(["teams"]);
const credentialRoles = new Set<CredentialRole>(CREDENTIAL_ROLES);
const reservedStoreNames = new Set(["__proto__", "prototype", "constructor"]);
const providers = new Set<ProviderId>(["openai", "opencode-go"]);
const efforts = new Set<Effort>(["low", "medium", "high", "xhigh", "max"]);
const unsafeControl = /[\u0000-\u001f\u007f]/;
const supportedModelPairs: Readonly<Record<ProviderId, ReadonlySet<string>>> = {
  openai: new Set(["gpt-6.3-astra"]),
  "opencode-go": new Set(["deepseek-v4.1-flash"]),
};
const passEntryPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const keychainTextPattern = /^[^\s].*$/;
const secretStoreNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const safePointerLabelChar = /^[A-Za-z0-9._/@-]$/;

function encodePointerLabelField(value: string): string {
  let encoded = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const char = String.fromCharCode(code);
    if (safePointerLabelChar.test(char)) encoded += char;
    else encoded += `%${code.toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return encoded;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function diagnostic(
  code: ConfigDiagnostic["code"],
  fieldPath: string,
  remediation: string,
  affectedScope = "config",
): ConfigDiagnostic {
  return { code, fieldPath, affectedScope, remediation };
}

function checkUnknownKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  diagnostics: ConfigDiagnostic[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      diagnostics.push(
        diagnostic("config_invalid", `${prefix}.${key}`, `Remove unknown field "${key}".`),
      );
    }
  }
}

export function validatePassEntry(entry: string): boolean {
  return (
    entry.length > 0 &&
    entry.length <= 512 &&
    !unsafeControl.test(entry) &&
    passEntryPattern.test(entry) &&
    !entry.includes("..") &&
    !entry.startsWith("-") &&
    !entry.startsWith("/")
  );
}

export function validateKeychainField(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    !unsafeControl.test(value) &&
    !value.startsWith("-") &&
    keychainTextPattern.test(value)
  );
}

function parseSecretStores(
  raw: unknown,
  diagnostics: ConfigDiagnostic[],
): Record<string, SecretStore> {
  if (!isRecord(raw)) {
    diagnostics.push(
      diagnostic("store_invalid", "secret_stores", "Provide an object of named secret stores."),
    );
    return {};
  }
  const stores: Record<string, SecretStore> = Object.create(null) as Record<string, SecretStore>;
  for (const [name, value] of Object.entries(raw)) {
    const path = `secret_stores.${name}`;
    if (reservedStoreNames.has(name)) {
      diagnostics.push(
        diagnostic("store_invalid", path, `Store name "${name}" is reserved.`),
      );
      continue;
    }
    if (
      name.length === 0 ||
      name.length > 128 ||
      !secretStoreNamePattern.test(name)
    ) {
      diagnostics.push(
        diagnostic(
          "store_invalid",
          path,
          "Store name must be a non-empty identifier using letters, digits, '.', '_' or '-'.",
        ),
      );
      continue;
    }
    if (!isRecord(value)) {
      diagnostics.push(diagnostic("store_invalid", path, "Store declaration must be an object."));
      continue;
    }
    checkUnknownKeys(value, STORE_KEYS, path, diagnostics);
    const kind = value.kind;
    if (kind !== "pass" && kind !== "keychain") {
      diagnostics.push(
        diagnostic("store_invalid", `${path}.kind`, 'Store kind must be "pass" or "keychain".'),
      );
      continue;
    }
    const defaultCommand = kind === "pass" ? "pass" : "/usr/bin/security";
    const command = value.command === undefined ? defaultCommand : value.command;
    if (typeof command !== "string" || command.trim().length === 0 || unsafeControl.test(command)) {
      diagnostics.push(
        diagnostic("store_invalid", `${path}.command`, "Provide a non-empty lookup command."),
      );
      continue;
    }
    if (kind === "pass") {
      const storeDir = value.store_dir;
      if (
        storeDir !== undefined &&
        (typeof storeDir !== "string" ||
          storeDir.trim().length === 0 ||
          unsafeControl.test(storeDir))
      ) {
        diagnostics.push(
          diagnostic("store_invalid", `${path}.store_dir`, "store_dir must be a valid path string."),
        );
        continue;
      }
      stores[name] =
        storeDir === undefined
          ? { kind: "pass", command }
          : { kind: "pass", command, storeDir };
    } else {
      if (value.store_dir !== undefined) {
        diagnostics.push(
          diagnostic("store_invalid", `${path}.store_dir`, "store_dir is only valid for pass stores."),
        );
        continue;
      }
      stores[name] = { kind: "keychain", command };
    }
  }
  return stores;
}

function parseCredentials(
  raw: unknown,
  stores: Readonly<Record<string, SecretStore>>,
  diagnostics: ConfigDiagnostic[],
): Partial<Record<CredentialRole, CredentialPointer>> {
  if (!isRecord(raw)) {
    diagnostics.push(
      diagnostic("pointer_invalid", "credentials", "Provide a credentials object keyed by role."),
    );
    return {};
  }
  const credentials: Partial<Record<CredentialRole, CredentialPointer>> = {};
  for (const [role, value] of Object.entries(raw)) {
    const path = `credentials.${role}`;
    if (!credentialRoles.has(role as CredentialRole)) {
      diagnostics.push(
        diagnostic(
          "pointer_invalid",
          path,
          'Credential roles are "github", "openai" and "opencode-go".',
        ),
      );
      continue;
    }
    if (!isRecord(value)) {
      diagnostics.push(diagnostic("pointer_invalid", path, "Credential pointer must be an object."));
      continue;
    }
    const storeName = value.store;
    if (typeof storeName !== "string" || !Object.hasOwn(stores, storeName)) {
      diagnostics.push(
        diagnostic("pointer_invalid", `${path}.store`, "Reference a declared secret store."),
      );
      continue;
    }
    const store = stores[storeName];
    if (store === undefined) continue;
    if (store.kind === "pass") {
      checkUnknownKeys(value, POINTER_PASS_KEYS, path, diagnostics);
      const entry = value.entry;
      if (typeof entry !== "string" || !validatePassEntry(entry)) {
        diagnostics.push(
          diagnostic(
            "pointer_invalid",
            `${path}.entry`,
            "pass entry must be a relative safe path without traversal, control characters, leading '-' or leading '/'.",
          ),
        );
        continue;
      }
      credentials[role as CredentialRole] = {
        kind: "pass",
        storeName,
        command: store.command,
        ...(store.storeDir === undefined ? {} : { storeDir: store.storeDir }),
        entry,
        label: `pass:${encodePointerLabelField(storeName)}#${encodePointerLabelField(entry)}`,
      };
    } else {
      checkUnknownKeys(value, POINTER_KEYCHAIN_KEYS, path, diagnostics);
      const service = value.service;
      const account = value.account;
      if (typeof service !== "string" || !validateKeychainField(service)) {
        diagnostics.push(
          diagnostic(
            "pointer_invalid",
            `${path}.service`,
            "Keychain service must be a non-empty safe string without control characters or leading '-'.",
          ),
        );
        continue;
      }
      if (typeof account !== "string" || !validateKeychainField(account)) {
        diagnostics.push(
          diagnostic(
            "pointer_invalid",
            `${path}.account`,
            "Keychain account must be a non-empty safe string without control characters or leading '-'.",
          ),
        );
        continue;
      }
      credentials[role as CredentialRole] = {
        kind: "keychain",
        storeName,
        command: store.command,
        service,
        account,
        label: `keychain:${encodePointerLabelField(storeName)}#${encodePointerLabelField(service)}#${encodePointerLabelField(account)}`,
      };
    }
  }
  return credentials;
}

function parsePolling(raw: unknown, diagnostics: ConfigDiagnostic[]): PollingConfig {
  const defaults: PollingConfig = {
    baseSeconds: 300,
    activeSeconds: 60,
    maxIdleSeconds: 3600,
  };
  if (raw === undefined) return defaults;
  if (!isRecord(raw)) {
    diagnostics.push(diagnostic("polling_invalid", "polling", "polling must be an object."));
    return defaults;
  }
  checkUnknownKeys(raw, POLLING_KEYS, "polling", diagnostics);
  const base = raw.base_seconds === undefined ? defaults.baseSeconds : raw.base_seconds;
  const active = raw.active_seconds === undefined ? defaults.activeSeconds : raw.active_seconds;
  const maxIdle = raw.max_idle_seconds === undefined ? defaults.maxIdleSeconds : raw.max_idle_seconds;
  if (!isPositiveInteger(base)) {
    diagnostics.push(
      diagnostic("polling_invalid", "polling.base_seconds", "Provide a positive integer."),
    );
  }
  if (!isPositiveInteger(active)) {
    diagnostics.push(
      diagnostic("polling_invalid", "polling.active_seconds", "Provide a positive integer."),
    );
  }
  if (!isPositiveInteger(maxIdle)) {
    diagnostics.push(
      diagnostic("polling_invalid", "polling.max_idle_seconds", "Provide a positive integer."),
    );
  }
  if (isPositiveInteger(base) && isPositiveInteger(active) && active > base) {
    diagnostics.push(
      diagnostic(
        "polling_invalid",
        "polling.active_seconds",
        "active_seconds must be less than or equal to base_seconds.",
      ),
    );
  }
  if (isPositiveInteger(base) && isPositiveInteger(maxIdle) && base > maxIdle) {
    diagnostics.push(
      diagnostic(
        "polling_invalid",
        "polling.max_idle_seconds",
        "max_idle_seconds must be greater than or equal to base_seconds.",
      ),
    );
  }
  if (!isPositiveInteger(base) || !isPositiveInteger(active) || !isPositiveInteger(maxIdle)) {
    return defaults;
  }
  return { baseSeconds: base, activeSeconds: active, maxIdleSeconds: maxIdle };
}

function parseGithub(raw: unknown, diagnostics: ConfigDiagnostic[]): GithubSettings {
  if (raw === undefined) return { teams: [] };
  if (!isRecord(raw)) {
    diagnostics.push(diagnostic("config_invalid", "github", "github must be an object."));
    return { teams: [] };
  }
  checkUnknownKeys(raw, GITHUB_KEYS, "github", diagnostics);
  const teams = raw.teams === undefined ? [] : raw.teams;
  if (!Array.isArray(teams) || teams.some((team) => typeof team !== "string" || team.trim() === "")) {
    diagnostics.push(
      diagnostic("config_invalid", "github.teams", "teams must be an array of non-empty strings."),
    );
    return { teams: [] };
  }
  return { teams: teams.map((team) => team.trim()) };
}

/**
 * Validate raw parsed JSON as a config document and normalize defaults.
 * Throws ConfigError with typed diagnostics when invalid.
 */
export function validateConfig(
  raw: unknown,
  sourcePath = DEFAULT_CONFIG_PATH,
  generation = 1,
): Config {
  const diagnostics: ConfigDiagnostic[] = [];
  if (!isRecord(raw)) {
    throw new ConfigError([
      diagnostic("config_invalid", "config", "Config root must be a JSON object."),
    ]);
  }
  if ("dry_run" in raw) {
    diagnostics.push(
      diagnostic(
        "dry_run_not_allowed",
        "dry_run",
        "Remove dry_run from config; use the --dry-run launch flag.",
      ),
    );
  }
  checkUnknownKeys(raw, TOP_LEVEL_KEYS, "config", diagnostics);
  if (raw.schema_version !== SCHEMA_VERSION) {
    diagnostics.push(
      diagnostic(
        "config_invalid",
        "schema_version",
        `schema_version must be ${SCHEMA_VERSION}.`,
      ),
    );
  }

  let modelProfile: ModelProfile | undefined;
  if (!isRecord(raw.model_profile)) {
    diagnostics.push(
      diagnostic("profile_invalid", "model_profile", "Provide a model_profile object."),
    );
  } else {
    const profileRaw = raw.model_profile;
    checkUnknownKeys(profileRaw, PROFILE_KEYS, "model_profile", diagnostics);
    const provider = profileRaw.provider;
    const model = profileRaw.model;
    const effort = profileRaw.effort;
    if (typeof provider !== "string" || !providers.has(provider as ProviderId)) {
      diagnostics.push(
        diagnostic(
          "profile_invalid",
          "model_profile.provider",
          'provider must be "openai" or "opencode-go".',
        ),
      );
    }
    if (typeof model !== "string" || model.trim().length === 0 || unsafeControl.test(model)) {
      diagnostics.push(
        diagnostic("profile_invalid", "model_profile.model", "Provide a non-empty model identifier."),
      );
    }
    if (effort !== undefined && (typeof effort !== "string" || !efforts.has(effort as Effort))) {
      diagnostics.push(
        diagnostic(
          "profile_invalid",
          "model_profile.effort",
          "effort must be low, medium, high, xhigh or max when supplied.",
        ),
      );
    }
    if (provider === "opencode-go" && effort !== undefined) {
      diagnostics.push(
        diagnostic(
          "profile_invalid",
          "model_profile.effort",
          "Omit effort for the opencode-go profile.",
        ),
      );
    }
    if (
      typeof provider === "string" &&
      providers.has(provider as ProviderId) &&
      typeof model === "string" &&
      model.trim().length > 0
    ) {
      const normalizedModel = model.trim();
      if (!supportedModelPairs[provider as ProviderId].has(normalizedModel)) {
        diagnostics.push(
          diagnostic(
            "profile_invalid",
            "model_profile.model",
            `Unsupported model ${normalizedModel}; supported pairs are openai/gpt-6.3-astra and opencode-go/deepseek-v4.1-flash.`,
          ),
        );
      } else if (provider === "openai") {
        modelProfile = {
          provider: "openai",
          model: normalizedModel,
          effort: (effort as Effort | undefined) ?? "low",
        };
      } else {
        modelProfile = { provider: "opencode-go", model: normalizedModel };
      }
    }
  }

  const secretStores = parseSecretStores(raw.secret_stores, diagnostics);
  const credentials = parseCredentials(raw.credentials, secretStores, diagnostics);
  const reviewerCount = raw.reviewer_count === undefined ? 3 : raw.reviewer_count;
  if (!isValidReviewerCount(reviewerCount)) {
    diagnostics.push(
      diagnostic(
        "config_invalid",
        "reviewer_count",
        `reviewer_count must be a positive integer no greater than ${MAX_REVIEWER_COUNT}.`,
      ),
    );
  }
  const polling = parsePolling(raw.polling, diagnostics);
  const github = parseGithub(raw.github, diagnostics);

  if (modelProfile !== undefined) {
    if (credentials.github === undefined) {
      diagnostics.push(
        diagnostic(
          "pointer_invalid",
          "credentials.github",
          "A github credential pointer is required.",
        ),
      );
    }
    if (credentials[modelProfile.provider] === undefined) {
      diagnostics.push(
        diagnostic(
          "pointer_invalid",
          `credentials.${modelProfile.provider}`,
          `A credential pointer for active provider "${modelProfile.provider}" is required.`,
        ),
      );
    }
  }

  if (diagnostics.length > 0 || modelProfile === undefined) {
    throw new ConfigError(
      diagnostics.length > 0
        ? diagnostics
        : [diagnostic("config_invalid", "config", "Config validation failed.")],
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    modelProfile,
    secretStores,
    credentials,
    reviewerCount: reviewerCount as number,
    polling,
    github,
    sourcePath,
    generation,
  };
}

export async function loadConfig(
  path: string = DEFAULT_CONFIG_PATH,
  generation = 1,
): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new ConfigError([
      diagnostic("config_unreadable", "config", `Cannot read config file at ${path}.`),
    ]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError([
      diagnostic("config_invalid", "config", "Config file must contain valid JSON."),
    ]);
  }
  return validateConfig(raw, path, generation);
}

export function diffConfig(previous: Config, next: Config): readonly string[] {
  const changes: string[] = [];
  if (previous.schemaVersion !== next.schemaVersion) changes.push("schema_version");
  if (stableStringify(previous.modelProfile) !== stableStringify(next.modelProfile)) {
    changes.push("model_profile");
  }
  if (stableStringify(previous.secretStores) !== stableStringify(next.secretStores)) {
    changes.push("secret_stores");
  }
  if (stableStringify(previous.credentials) !== stableStringify(next.credentials)) {
    changes.push("credentials");
  }
  if (previous.reviewerCount !== next.reviewerCount) changes.push("reviewer_count");
  return changes;
}

export async function reloadConfig(current: Config, path?: string): Promise<ConfigReloadResult> {
  const targetPath = path ?? current.sourcePath;
  let next: Config;
  try {
    next = await loadConfig(targetPath, current.generation + 1);
  } catch (error) {
    const diagnostics =
      error instanceof ConfigError
        ? error.diagnostics
        : [
            diagnostic(
              "config_invalid",
              "config",
              "Config reload failed with an unexpected error.",
            ),
          ];
    return {
      status: "rejected",
      previousGeneration: current.generation,
      activeGeneration: current.generation,
      diff: [],
      config: current,
      diagnostics,
    };
  }
  return {
    status: "ok",
    previousGeneration: current.generation,
    activeGeneration: next.generation,
    diff: diffConfig(current, next),
    config: next,
    diagnostics: [],
  };
}
