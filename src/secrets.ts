import { spawn } from "node:child_process";
import { CREDENTIAL_ROLES, type Config, type CredentialPointer, type CredentialRole } from "./config.ts";
import { NOOP_LOGGER, type Logger } from "./log.ts";

export const SECRET_LOOKUP_TIMEOUT_MS = 10_000;
export const SECRET_STDOUT_LIMIT_BYTES = 1024 * 1024;
const STDERR_LIMIT_BYTES = 64 * 1024;

export type SecretErrorCode =
  | "credential_unconfigured"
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
  readonly stdoutOverflow?: boolean;
}

export interface LookupRunnerOptions {
  readonly timeoutMs?: number;
  readonly env?: Record<string, string>;
}

export type LookupRunner = (
  args: readonly string[],
  options?: LookupRunnerOptions,
) => Promise<SpawnResult>;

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
}

export interface SecretStatusEntry {
  readonly role: string;
  readonly pointerLabel: string;
  readonly storeName: string;
  readonly resolved: boolean;
  readonly cacheAgeMs?: number;
  readonly lastFailure?: SecretErrorCode;
}

function minimalEnv(pointer?: CredentialPointer): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    LC_ALL: "C",
  };
  if (pointer?.kind === "pass" && pointer.storeDir !== undefined) {
    env.PASSWORD_STORE_DIR = pointer.storeDir;
  }
  return env;
}

function pointerKey(pointer: CredentialPointer): string {
  return pointer.kind === "pass"
    ? JSON.stringify(["pass", pointer.storeName, pointer.entry])
    : JSON.stringify(["keychain", pointer.storeName, pointer.service, pointer.account]);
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
  args,
  options,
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
    let stdoutOverflow = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    let child;
    try {
      child = spawn(command, rest, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: options?.env ?? minimalEnv(),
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
      let killed = false;
      if (child.pid !== undefined) {
        try {
          if (process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
          killed = true;
        } catch {
          try {
            child.kill("SIGKILL");
            killed = true;
          } catch {
            // Child already exited or kill was denied; settle below.
          }
        }
      }
      if (!killed) {
        finish({
          code: null,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut: true,
          ...(stdoutOverflow ? { stdoutOverflow: true } : {}),
        });
      }
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= SECRET_STDOUT_LIMIT_BYTES) {
        stdoutOverflow = true;
        return;
      }
      const remaining = SECRET_STDOUT_LIMIT_BYTES - stdoutBytes;
      if (chunk.length > remaining) stdoutOverflow = true;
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
        ...(stdoutOverflow ? { stdoutOverflow: true } : {}),
      });
    });
  });
};

export class SecretResolver {
  private config: Config;
  private readonly runner: LookupRunner;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly inFlight = new Map<string, Map<CredentialRole, Promise<string>>>();
  private readonly generations = new Map<string, number>();
  private readonly logger: Logger;

  constructor(config: Config, options: SecretResolverOptions = {}) {
    this.config = config;
    this.runner = options.runner ?? defaultLookupRunner;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? SECRET_LOOKUP_TIMEOUT_MS;
    this.logger = (options.logger ?? NOOP_LOGGER).child({ scope: "secrets" });
  }

  updateConfig(config: Config): void {
    const previous = this.config;
    this.config = config;
    for (const role of CREDENTIAL_ROLES) {
      const before = previous.credentials[role];
      const after = config.credentials[role];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      if (before !== undefined) this.invalidateKey(pointerKey(before));
      if (after !== undefined) this.invalidateKey(pointerKey(after));
    }
  }

  private generationFor(key: string): number {
    return this.generations.get(key) ?? 0;
  }

  private invalidateKey(key: string): void {
    this.generations.set(key, this.generationFor(key) + 1);
    this.cache.delete(key);
    this.failures.delete(key);
    this.inFlight.delete(key);
  }

  async resolve(role: CredentialRole): Promise<string> {
    const pointer = this.config.credentials[role];
    if (pointer === undefined) {
      throw new SecretError("credential_unconfigured", role, "unconfigured", "unconfigured");
    }
    const key = pointerKey(pointer);
    const existing = this.cache.get(key);
    if (existing !== undefined) {
      this.logger.debug("secret.cache_hit", { role, pointerLabel: pointer.label });
      return existing.value;
    }
    const pending = this.inFlight.get(key)?.get(role);
    if (pending !== undefined) return await pending;

    const generation = this.generationFor(key);
    const task = this.lookup(role, pointer, generation);
    let roleFlights = this.inFlight.get(key);
    if (roleFlights === undefined) {
      roleFlights = new Map<CredentialRole, Promise<string>>();
      this.inFlight.set(key, roleFlights);
    }
    roleFlights.set(role, task);
    try {
      return await task;
    } finally {
      const flights = this.inFlight.get(key);
      if (flights?.get(role) === task) {
        flights.delete(role);
        if (flights.size === 0) this.inFlight.delete(key);
      }
    }
  }

  invalidate(role?: CredentialRole): void {
    if (role === undefined) {
      const keys = new Set<string>([
        ...this.cache.keys(),
        ...this.failures.keys(),
        ...this.inFlight.keys(),
      ]);
      for (const currentRole of CREDENTIAL_ROLES) {
        const pointer = this.config.credentials[currentRole];
        if (pointer !== undefined) keys.add(pointerKey(pointer));
      }
      for (const key of keys) this.invalidateKey(key);
      return;
    }
    const pointer = this.config.credentials[role];
    if (pointer !== undefined) this.invalidateKey(pointerKey(pointer));
  }

  async reResolve(role: CredentialRole): Promise<string> {
    this.invalidate(role);
    return await this.resolve(role);
  }

  status(): readonly SecretStatusEntry[] {
    return CREDENTIAL_ROLES.map((role) => {
      const pointer = this.config.credentials[role];
      if (pointer === undefined) {
        return {
          role,
          pointerLabel: "unconfigured",
          storeName: "unconfigured",
          resolved: false,
        };
      }
      const key = pointerKey(pointer);
      const cached = this.cache.get(key);
      const failure = this.failures.get(key);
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

  private isCurrent(pointer: CredentialPointer, generation: number): boolean {
    return this.generationFor(pointerKey(pointer)) === generation;
  }

  private async lookup(
    role: CredentialRole,
    pointer: CredentialPointer,
    generation: number,
  ): Promise<string> {
    const args = commandArgs(pointer);
    let result: SpawnResult;
    try {
      result = await this.runnerWithEnv(pointer, args);
    } catch {
      return await this.fail(role, pointer, "secret_command_failed", generation);
    }
    if (result.spawnErrorCode === "ENOENT") {
      return await this.fail(role, pointer, "secret_missing_command", generation);
    }
    if (result.spawnErrorCode !== undefined) {
      return await this.fail(role, pointer, "secret_command_failed", generation);
    }
    if (result.timedOut) {
      return await this.fail(role, pointer, "secret_timeout", generation);
    }
    if (result.code !== 0) {
      return await this.fail(role, pointer, "secret_command_failed", generation);
    }
    if (
      result.stdoutOverflow === true ||
      Buffer.byteLength(result.stdout, "utf8") > SECRET_STDOUT_LIMIT_BYTES
    ) {
      return await this.fail(role, pointer, "secret_command_failed", generation);
    }
    const value = result.stdout.replace(/\r?\n$/, "");
    if (value.length === 0) {
      return await this.fail(role, pointer, "secret_empty", generation);
    }
    if (this.isCurrent(pointer, generation)) {
      const key = pointerKey(pointer);
      this.cache.set(key, {
        role,
        pointerLabel: pointer.label,
        storeName: pointer.storeName,
        value,
        resolvedAt: this.now(),
      });
      this.failures.delete(key);
    }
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
    return await this.runner(args, {
      timeoutMs: this.timeoutMs,
      env: minimalEnv(pointer),
    });
  }

  private async fail(
    role: CredentialRole,
    pointer: CredentialPointer,
    code: SecretErrorCode,
    generation: number,
  ): Promise<never> {
    if (this.isCurrent(pointer, generation)) {
      const key = pointerKey(pointer);
      this.failures.set(key, {
        code,
        pointerLabel: pointer.label,
        storeName: pointer.storeName,
      });
    }
    this.logger.warn("secret.lookup_failed", {
      role,
      pointerLabel: pointer.label,
      storeName: pointer.storeName,
      errorCode: code,
    });
    throw new SecretError(code, role, pointer.label, pointer.storeName);
  }
}
