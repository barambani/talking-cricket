import { appendFileSync } from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly sink?: (line: string) => void;
  readonly filePath?: string;
  readonly base?: Record<string, unknown>;
  readonly now?: () => Date;
}

const levelOrder: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const sensitiveKeyPattern =
  /secret|password|authorization|api[_-]?key|private|credential/i;

const tokenUsageKeyPattern =
  /^(?:(?:input|output|prompt|completion|total|reasoning|cached)[_-]?tokens?|token[_-]?(?:count|limit|estimate))$/i;

function isSensitiveKey(key: string, value: unknown): boolean {
  if (sensitiveKeyPattern.test(key)) return true;
  if (!key.toLowerCase().includes("token")) return false;
  if ((typeof value === "number" || value === null) && tokenUsageKeyPattern.test(key)) return false;
  return true;
}
const bearerPattern = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const tokenPattern =
  /\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{10,})\b/g;
const controlPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function parseLogLevel(value: string | undefined): LogLevel {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error") {
    return normalized;
  }
  return "info";
}

export function logLevelFromEnv(env: NodeJS.ProcessEnv = process.env): LogLevel {
  return parseLogLevel(env.TALKING_CRICKET_LOG_LEVEL);
}

function sanitizeString(value: string): string {
  const cleaned = value.replace(controlPattern, "").slice(0, 500);
  return cleaned.replace(bearerPattern, "Bearer [redacted]").replace(tokenPattern, "[redacted]");
}

function readErrorField(error: Error, key: string): unknown {
  if (!(key in error)) return undefined;
  const value: unknown = Reflect.get(error, key);
  return value;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    const code = readErrorField(value, "code");
    return {
      name: value.name,
      ...(typeof code === "string" ? { code } : {}),
      message: sanitizeString(value.message),
    };
  }
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
    if (value.length > 20) items.push(`[+${value.length - 20} more]`);
    return items;
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = isSensitiveKey(key, entry)
        ? "[redacted]"
        : sanitizeValue(entry, depth + 1);
    }
    return result;
  }
  return String(value);
}

export function errorLogFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const code = readErrorField(error, "code");
    const status = readErrorField(error, "status");
    return {
      errorName: error.name,
      ...(typeof code === "string" ? { errorCode: code } : {}),
      ...(typeof status === "number" ? { errorStatus: status } : {}),
      errorMessage: sanitizeString(error.message),
    };
  }
  return { errorName: typeof error, errorMessage: sanitizeString(String(error)) };
}

export const NOOP_LOGGER: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return NOOP_LOGGER;
  },
};

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  const minimum = levelOrder[level];
  const now = options.now ?? (() => new Date());
  const base = options.base ?? {};
  const sink =
    options.sink ??
    (options.filePath === undefined
      ? (line: string) => {
          process.stderr.write(line);
        }
      : (line: string) => {
          try {
            appendFileSync(options.filePath as string, line, "utf8");
          } catch {
            process.stderr.write(line);
          }
        });

  const loggerFor = (context: Record<string, unknown>): Logger => {
    const emit = (entryLevel: LogLevel, event: string, fields?: Record<string, unknown>): void => {
      if (levelOrder[entryLevel] < minimum) return;
      const entry = sanitizeValue(
        {
          time: now().toISOString(),
          level: entryLevel,
          event,
          ...context,
          ...(fields ?? {}),
        },
        0,
      );
      try {
        sink(`${JSON.stringify(entry)}\n`);
      } catch {
        // Logging must never break the operation being logged.
      }
    };
    return {
      debug: (event, fields) => emit("debug", event, fields),
      info: (event, fields) => emit("info", event, fields),
      warn: (event, fields) => emit("warn", event, fields),
      error: (event, fields) => emit("error", event, fields),
      child: (fields) => loggerFor({ ...context, ...fields }),
    };
  };

  return loggerFor(base);
}
