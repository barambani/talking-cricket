import { spawn } from "node:child_process";
import type { Config, CredentialPointer, CredentialRole } from "./config.ts";
import { errorLogFields, NOOP_LOGGER, type Logger } from "./log.ts";

export const SECRET_LOOKUP_TIMEOUT_MS = 10_000;
export const SECRET_STDOUT_LIMIT_BYTES = 1024 * 1024;
const STDERR_LIMIT_BYTES = 64 * 1024;

export type SecretErrorCode =
  | "credential_unconfigured"
  | "credential_pointer_invalid"
  | "secret_empty"
  | "secret_timeout"
  | "secret_command_failed"
  | "secret_missing_command";

export class SecretError extends Error {
  readonly code: SecretErrorCode;
  readonly role: CredentialRole | string;
  readonly pointerLabel: string;
  readonly storeName: string;

  constructor(
    code: SecretErrorCode,
    role: CredentialRole | string,
    pointerLabel: string,
    storeName: string,
  ) {
    super(`${code} for ${role} (${storeName})`);
    this.name = "SecretError";
    this.code = code;
    this.role = role;
    this.pointerLabel = pointerLabel;
    this.storeName = storeName;
  }
}

export interface SpawnResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode?: string;
}

export type LookupRunner = (args: readonly string[]) => Promise<SpawnResult>;

export interface SecretResolverOptions {
  readonly runner?: LookupRunner;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

interface CacheEntry {
  readonly role: CredentialRole;
  readonly pointerLabel: string;
  readonly storeName: string;
  readonly value: string;
  readonly resolvedAt: number;
}

interface FailureEntry {
  readonly code: SecretErrorCode;
  readonly pointerLabel: string;
  readonly storeName: string;
  readonly failedAt: number;
}

export interface SecretStatusEntry {
  readonly role: string;
  readonly pointerLabel: string;
  readonly storeName: string;
  readonly resolved: boolean;
  readonly cacheAgeMs?: number;
  readonly lastFailure?: SecretErrorCode;
}

function minimalEnv(pointer: CredentialPointer): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    LC_ALL: "C",
  };
  if (pointer.kind === "pass" && pointer.storeDir !== undefined) {
    env.PASSWORD_STORE_DIR = pointer.storeDir;
  }
  return env;
}

function commandArgs(pointer: CredentialPointer): readonly string[] {
  if (pointer.kind === "pass") {
    return [pointer.command, "show", pointer.entry];
  }
  return [
    pointer.command,
    "find-generic-password",
    "-s",
    pointer.service,
    "-a",
    pointer.account,
    "-w",
  ];
}

export const defaultLookupRunner: LookupRunner = async (
  args: readonly string[],
  options?: { timeoutMs?: number; env?: Record<string, string> },
): Promise<SpawnResult> => {
  const [command, ...rest] = args;
  if (command === undefined) {
    return { code: null, stdout: "", stderr: "", timedOut: false, spawnErrorCode: "ENOENT" };
  }
  const timeoutMs = options?.timeoutMs ?? SECRET_LOOKUP_TIMEOUT_MS;
  return await new Promise<SpawnResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    let child;
    try {
      child = spawn(command, rest, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: options?.env ?? minimalEnvFromProcess(),
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        ...(code === undefined ? {} : { spawnErrorCode: code }),
      });
      return;
    }

    const finish = (result: SpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          if (process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
        }
      }
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= SECRET_STDOUT_LIMIT_BYTES) return;
      const remaining = SECRET_STDOUT_LIMIT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= STDERR_LIMIT_BYTES) return;
      const remaining = STDERR_LIMIT_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        ...(error.code === undefined ? {} : { spawnErrorCode: error.code }),
      });
    });
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
};

function minimalEnvFromProcess(): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    LC_ALL: "C",
  };
}

export class SecretResolver {
  private config: Config;
  private readonly runner: LookupRunner;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly logger: Logger;

  constructor(config: Config, options: SecretResolverOptions = {}) {
    this.config = config;
    this.runner = options.runner ?? defaultLookupRunner;
    this.now = options.now ?? Date.now;
    this.logger = (options.logger ?? NOOP_LOGGER).child({ scope: "secrets" });
  }

  updateConfig(config: Config): void {
    this.config = config;
  }

  async resolve(role: CredentialRole): Promise<string> {
    const pointer = this.config.credentials[role];
    if (pointer === undefined) {
      throw new SecretError("credential_unconfigured", role, "unconfigured", "unconfigured");
    }
    const existing = this.cache.get(pointer.label);
    if (existing !== undefined) {
      this.logger.debug("secret.cache_hit", { role, pointerLabel: pointer.label });
      return existing.value;
    }
    const pending = this.inFlight.get(pointer.label);
    if (pending !== undefined) return await pending;

    const task = this.lookup(role, pointer);
    this.inFlight.set(pointer.label, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(pointer.label);
    }
  }

  invalidate(role?: CredentialRole): void {
    if (role === undefined) {
      this.cache.clear();
      this.failures.clear();
      return;
    }
    const pointer = this.config.credentials[role];
    if (pointer !== undefined) {
      this.cache.delete(pointer.label);
      this.failures.delete(pointer.label);
    }
  }

  async reResolve(role: CredentialRole): Promise<string> {
    this.invalidate(role);
    return await this.resolve(role);
  }

  status(): readonly SecretStatusEntry[] {
    const roles: string[] = ["github", "openai", "opencode-go"];
    return roles.map((role) => {
      const pointer = this.config.credentials[role as CredentialRole];
      if (pointer === undefined) {
        return {
          role,
          pointerLabel: "unconfigured",
          storeName: "unconfigured",
          resolved: false,
        };
      }
      const cached = this.cache.get(pointer.label);
      const failure = this.failures.get(pointer.label);
      return {
        role,
        pointerLabel: pointer.label,
        storeName: pointer.storeName,
        resolved: cached !== undefined,
        ...(cached === undefined ? {} : { cacheAgeMs: this.now() - cached.resolvedAt }),
        ...(failure === undefined ? {} : { lastFailure: failure.code }),
      };
    });
  }

  private async lookup(role: CredentialRole, pointer: CredentialPointer): Promise<string> {
    const args = commandArgs(pointer);
    let result: SpawnResult;
    try {
      result = await this.runnerWithEnv(pointer, args);
    } catch {
      return await this.fail(role, pointer, "secret_command_failed");
    }
    if (result.spawnErrorCode === "ENOENT") {
      return await this.fail(role, pointer, "secret_missing_command");
    }
    if (result.spawnErrorCode !== undefined) {
      return await this.fail(role, pointer, "secret_command_failed");
    }
    if (result.timedOut) {
      return await this.fail(role, pointer, "secret_timeout");
    }
    if (result.code !== 0) {
      return await this.fail(role, pointer, "secret_command_failed");
    }
    const value = result.stdout.replace(/\r?\n$/, "");
    if (value.length === 0) {
      return await this.fail(role, pointer, "secret_empty");
    }
    this.cache.set(pointer.label, {
      role,
      pointerLabel: pointer.label,
      storeName: pointer.storeName,
      value,
      resolvedAt: this.now(),
    });
    this.failures.delete(pointer.label);
    this.logger.info("secret.resolved", {
      role,
      pointerLabel: pointer.label,
      storeName: pointer.storeName,
    });
    return value;
  }

  private async runnerWithEnv(
    pointer: CredentialPointer,
    args: readonly string[],
  ): Promise<SpawnResult> {
    if (this.runner !== defaultLookupRunner) {
      return await this.runner(args);
    }
    const defaultWithOptions = defaultLookupRunner as unknown as (
      args: readonly string[],
      options: { timeoutMs: number; env: Record<string, string> },
    ) => Promise<SpawnResult>;
    return await defaultWithOptions(args, {
      timeoutMs: SECRET_LOOKUP_TIMEOUT_MS,
      env: minimalEnv(pointer),
    });
  }

  private async fail(
    role: CredentialRole,
    pointer: CredentialPointer,
    code: SecretErrorCode,
  ): Promise<never> {
    this.failures.set(pointer.label, {
      code,
      pointerLabel: pointer.label,
      storeName: pointer.storeName,
      failedAt: this.now(),
    });
    this.logger.warn("secret.lookup_failed", {
      role,
      pointerLabel: pointer.label,
      storeName: pointer.storeName,
      errorCode: code,
    });
    throw new SecretError(code, role, pointer.label, pointer.storeName);
  }
}
