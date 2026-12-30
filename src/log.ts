import { appendFileSync } from "node:fs";
import { sanitizeDisplayText } from "./findings.ts";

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
const controlPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const tokenSeparatorPattern = /[\s\p{Cf}\p{Cc}]/u;
const tokenPrefixPattern = /(gh[pousr]_|github_pat_|sk-)/y;
const bearerKeywordPattern = /Bearer(?=[\s\p{Cf}\p{Cc}])/giu;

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

function isTokenChar(char: string, kind: "gh" | "github_pat" | "sk"): boolean {
  if (kind === "github_pat") return /[A-Za-z0-9_]/.test(char);
  if (kind === "sk") return /[A-Za-z0-9_-]/.test(char);
  return /[A-Za-z0-9]/.test(char);
}

function isTokenSeparator(char: string): boolean {
  return tokenSeparatorPattern.test(char);
}

function isStrongSeparator(char: string): boolean {
  return char !== " " && isTokenSeparator(char);
}

function isBearerTokenChar(char: string): boolean {
  return /[A-Za-z0-9._~+=/-]/.test(char);
}

interface TokenSegmentScan {
  readonly tokenChars: number;
  readonly end: number;
}

function scanTokenSegments(
  text: string,
  start: number,
  isTokenChar: (char: string) => boolean,
  minimumFragmentChars: number,
): TokenSegmentScan {
  if (start >= text.length || !isTokenChar(text[start] ?? "")) {
    return { tokenChars: 0, end: start };
  }
  let cursor = start;
  let tokenChars = 0;
  let end = start;
  let firstFragmentEnd = start;
  while (firstFragmentEnd < text.length && isTokenChar(text[firstFragmentEnd] ?? "")) {
    firstFragmentEnd += 1;
  }
  let shortChain = firstFragmentEnd - start < minimumFragmentChars;
  let previousFragmentLength =
    firstFragmentEnd - start >= 6 && firstFragmentEnd - start <= 9
      ? firstFragmentEnd - start
      : 0;
  let previousViaStrong = false;
  while (cursor < text.length) {
    const char = text[cursor] ?? "";
    if (isTokenChar(char)) {
      tokenChars += 1;
      cursor += 1;
      end = cursor;
      continue;
    }
    if (!isTokenSeparator(char)) break;
    let separatorEnd = cursor;
    let strong = false;
    while (separatorEnd < text.length && isTokenSeparator(text[separatorEnd] ?? "")) {
      if (isStrongSeparator(text[separatorEnd] ?? "")) strong = true;
      separatorEnd += 1;
    }
    if (separatorEnd >= text.length || !isTokenChar(text[separatorEnd] ?? "")) break;
    let fragmentEnd = separatorEnd;
    while (fragmentEnd < text.length && isTokenChar(text[fragmentEnd] ?? "")) fragmentEnd += 1;
    const fragmentLength = fragmentEnd - separatorEnd;
    const shortFragmentLimit = minimumFragmentChars > 1 ? minimumFragmentChars / 2 : 0;
    const allowShortChainChunk = shortChain && fragmentLength < shortFragmentLimit;
    const allowUniformChunk =
      !previousViaStrong &&
      fragmentLength >= 6 &&
      fragmentLength <= 9 &&
      previousFragmentLength >= 6 &&
      previousFragmentLength <= 9;
    if (fragmentLength >= minimumFragmentChars) {
      shortChain = false;
    } else if (!strong && !allowShortChainChunk && !allowUniformChunk) {
      break;
    }
    previousFragmentLength =
      fragmentLength >= 6 && fragmentLength <= 9 ? fragmentLength : 0;
    previousViaStrong = strong;
    cursor = separatorEnd;
  }
  return { tokenChars, end };
}

function redactBearerSecrets(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    bearerKeywordPattern.lastIndex = index;
    const match = bearerKeywordPattern.exec(text);
    if (match === null) {
      result += text.slice(index);
      break;
    }
    const keywordStart = match.index;
    result += text.slice(index, keywordStart);
    const afterKeyword = keywordStart + match[0].length;
    let cursor = afterKeyword;
    while (cursor < text.length && isTokenSeparator(text[cursor] ?? "")) cursor += 1;
    const scan = scanTokenSegments(text, cursor, isBearerTokenChar, 10);
    if (scan.tokenChars > 0) {
      result += "Bearer [redacted]";
      index = scan.end;
      continue;
    }
    result += text.slice(keywordStart, afterKeyword);
    index = afterKeyword;
  }
  return result;
}

function redactTokenSecrets(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    tokenPrefixPattern.lastIndex = index;
    const prefix = tokenPrefixPattern.exec(text);
    if (prefix === null) {
      result += text[index] ?? "";
      index += 1;
      continue;
    }
    const matchedPrefix = prefix[1] ?? "";
    const kind = matchedPrefix === "github_pat_" ? "github_pat" : matchedPrefix === "sk-" ? "sk" : "gh";
    const previous = index > 0 ? text[index - 1] ?? "" : "";
    if (matchedPrefix === "sk-" && previous.length > 0 && /[A-Za-z0-9]/.test(previous)) {
      result += text[index] ?? "";
      index += 1;
      continue;
    }
    const minimumChars = kind === "github_pat" ? 1 : 10;
    let tokenStart = index + matchedPrefix.length;
    while (tokenStart < text.length && isStrongSeparator(text[tokenStart] ?? "")) {
      tokenStart += 1;
    }
    const scan = scanTokenSegments(
      text,
      tokenStart,
      (char) => isTokenChar(char, kind),
      minimumChars,
    );
    if (scan.tokenChars >= minimumChars) {
      result += "[redacted]";
      index = scan.end;
      continue;
    }
    result += text[index] ?? "";
    index += 1;
  }
  return result;
}

function redactSecrets(text: string): string {
  return redactTokenSecrets(redactBearerSecrets(text));
}

function sanitizeString(value: string): string {
  const cleaned = redactSecrets(sanitizeDisplayText(value))
    .replace(/[\u2028\u2029]/g, " ")
    .replace(controlPattern, "");
  return redactSecrets(cleaned).slice(0, 500);
}

function readErrorField(error: Error, key: string): unknown {
  try {
    if (!(key in error)) return undefined;
    return Reflect.get(error, key);
  } catch {
    return undefined;
  }
}

function readErrorString(error: Error, key: string, fallback: string): string {
  const value = readErrorField(error, key);
  if (typeof value === "string") return value;
  if (value === undefined) return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function stringifyForLog(value: unknown): string {
  try {
    return sanitizeString(String(value));
  } catch {
    return "[unserializable]";
  }
}

function setLogField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    const code = readErrorField(value, "code");
    return {
      name: sanitizeString(readErrorString(value, "name", "Error")),
      ...(typeof code === "string" ? { code: sanitizeString(code) } : {}),
      message: sanitizeString(readErrorString(value, "message", "")),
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
      const safeKey = sanitizeString(key);
      setLogField(
        result,
        safeKey,
        isSensitiveKey(key, entry) || isSensitiveKey(safeKey, entry)
          ? "[redacted]"
          : sanitizeValue(entry, depth + 1),
      );
    }
    return result;
  }
  return stringifyForLog(value);
}

export function errorLogFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const code = readErrorField(error, "code");
    const status = readErrorField(error, "status");
    return {
      errorName: sanitizeString(readErrorString(error, "name", "Error")),
      ...(typeof code === "string" ? { errorCode: sanitizeString(code) } : {}),
      ...(typeof status === "number" ? { errorStatus: status } : {}),
      errorMessage: sanitizeString(readErrorString(error, "message", "")),
    };
  }
  return { errorName: typeof error, errorMessage: stringifyForLog(error) };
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

  const loggerFor = (context: readonly Record<string, unknown>[]): Logger => {
    const emit = (entryLevel: LogLevel, event: string, fields?: Record<string, unknown>): void => {
      if (levelOrder[entryLevel] < minimum) return;
      try {
        const merged: Record<string, unknown> = {};
        for (const source of context) {
          for (const [key, value] of Object.entries(source)) {
            setLogField(merged, key, value);
          }
        }
        if (fields !== undefined) {
          for (const [key, value] of Object.entries(fields)) {
            setLogField(merged, key, value);
          }
        }
        setLogField(merged, "time", now().toISOString());
        setLogField(merged, "level", entryLevel);
        setLogField(merged, "event", event);
        const entry = sanitizeValue(merged, 0);
        sink(`${JSON.stringify(entry)}\n`);
      } catch {
        try {
          const fallbackTime = (() => {
            try {
              return now().toISOString();
            } catch {
              return new Date(0).toISOString();
            }
          })();
          const safeEvent = typeof event === "string" ? sanitizeString(event) : "[unserializable]";
          sink(
            `${JSON.stringify({ time: fallbackTime, level: entryLevel, event: safeEvent })}\n`,
          );
        } catch {
          // Logging must never break the operation being logged.
        }
      }
    };
    return {
      debug: (event, fields) => emit("debug", event, fields),
      info: (event, fields) => emit("info", event, fields),
      warn: (event, fields) => emit("warn", event, fields),
      error: (event, fields) => emit("error", event, fields),
      child: (fields) => loggerFor([...context, fields]),
    };
  };

  return loggerFor([base]);
}
