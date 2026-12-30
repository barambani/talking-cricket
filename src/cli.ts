import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from "./config.ts";
import { App, AppError, HARNESS_VERSION, type AppOptions } from "./coordinator.ts";
import { parsePrUrl } from "./github.ts";
import { sanitizeDisplayText } from "./findings.ts";
import { parseLogLevel, type LogLevel } from "./log.ts";
import { runTui } from "./tui.ts";

export interface CliIO {
  readonly input?: NodeJS.ReadStream;
  readonly output?: NodeJS.WriteStream;
  write(text: string): void;
  writeError(text: string): void;
  question(prompt: string): Promise<string>;
}

export function createCliIO(
  inputStream: NodeJS.ReadStream,
  outputStream: NodeJS.WriteStream,
  errorStream: NodeJS.WriteStream = process.stderr,
): CliIO {
  return {
    input: inputStream,
    output: outputStream,
    write(text: string) {
      outputStream.write(text);
    },
    writeError(text: string) {
      errorStream.write(text);
    },
    async question(prompt: string): Promise<string> {
      if (inputStream.readableEnded) return "";
      const rl = createInterface({ input: inputStream, output: outputStream });
      const closed = new Promise<string>((resolve) => {
        rl.once("close", () => resolve(""));
      });
      try {
        return await Promise.race([rl.question(prompt).catch(() => ""), closed]);
      } finally {
        rl.close();
      }
    },
  };
}

function defaultIO(): CliIO {
  return createCliIO(input, output);
}

export interface CliOptions {
  readonly io?: CliIO;
  readonly createApp?: (options: AppOptions) => Promise<App>;
}

const USAGE = `Talking Cricket — conversational PR review coordinator

Usage:
  node src/main.ts [tui] [--config <path>] [--dry-run]
  node src/main.ts review <url> [--config <path>] [--dry-run]
  node src/main.ts status [--config <path>] [--dry-run]
  node src/main.ts reload-config [--config <path>] [--dry-run]
  node src/main.ts credential-rebind [--config <path>] [--dry-run]
  node src/main.ts reconcile-writes [--config <path>] [--dry-run]
  node src/main.ts watch-list [--config <path>] [--dry-run]
  node src/main.ts watch-stop <watch-id> [--config <path>] [--dry-run]
  node src/main.ts watch-reconfirm <watch-id> [new_baseline|catch_up] [--config <path>] [--dry-run]
  node src/main.ts poll-once [--config <path>] [--dry-run]
  node src/main.ts probe [--config <path>]
  node src/main.ts validate-config [--config <path>]
  node src/main.ts --help | --version

Flags:
  --config <path>   Local operator config path (default ${DEFAULT_CONFIG_PATH})
  --dry-run         Record intended GitHub writes as no-ops; fixed for this process lifetime
  --log-level       debug, info, warn or error (default env TALKING_CRICKET_LOG_LEVEL or info)
  --help, -h        Show this help and exit
  --version         Print version and exit

Logs are structured JSON lines written to talking-cricket.log beside workflow.sqlite
(default ~/.talking-cricket/agent/talking-cricket.log). Secrets are never logged.
`;

interface ParsedArgs {
  readonly command: string;
  readonly positionals: readonly string[];
  readonly configPath?: string;
  readonly dryRun: boolean;
  readonly logLevel?: LogLevel;
  readonly help: boolean;
  readonly version: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let configPath: string | undefined;
  let dryRun = false;
  let logLevel: LogLevel | undefined;
  let help = false;
  let version = false;
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--version") {
      version = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--config") {
      const value = argv[index + 1];
      if (
        value === undefined ||
        value.trim().length === 0 ||
        value.startsWith("-")
      ) {
        throw new ConfigError([]);
      }
      configPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value.trim().length === 0 || value.startsWith("-")) throw new ConfigError([]);
      configPath = value;
      continue;
    }
    if (arg === "--log-level") {
      const value = argv[index + 1];
      if (
        value === undefined ||
        !["debug", "info", "warn", "error"].includes(value.trim().toLowerCase())
      ) {
        throw new ConfigError([]);
      }
      logLevel = parseLogLevel(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--log-level=")) {
      const value = arg.slice("--log-level=".length);
      if (!["debug", "info", "warn", "error"].includes(value.trim().toLowerCase())) {
        throw new ConfigError([]);
      }
      logLevel = parseLogLevel(value);
      continue;
    }
    if (arg.startsWith("-")) throw new ConfigError([]);
    rest.push(arg);
  }
  const command = rest[0] ?? "tui";
  let positionals = rest.slice(1);
  if (
    (command === "watch-stop" || command === "watch-reconfirm") &&
    positionals[0] !== undefined
  ) {
    positionals = [positionals[0].trim(), ...positionals.slice(1)];
  }
  return {
    command,
    positionals,
    ...(configPath === undefined ? {} : { configPath }),
    dryRun,
    ...(logLevel === undefined ? {} : { logLevel }),
    help,
    version,
  };
}

function isAffirmative(text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/[.!]+$/g, "");
  return normalized === "y" || normalized === "yes";
}

const commandMaxPositionals = new Map<string, number>([
  ["tui", 0],
  ["review", 1],
  ["status", 0],
  ["reload-config", 0],
  ["credential-rebind", 0],
  ["reconcile-writes", 0],
  ["watch-list", 0],
  ["watch-stop", 1],
  ["watch-reconfirm", 2],
  ["poll-once", 0],
  ["probe", 0],
  ["validate-config", 0],
]);

function sanitizeTerminalText(value: string): string {
  return sanitizeDisplayText(value)
    .replace(/[\t\f\v\r\n\u2028\u2029]/g, " ")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");
}

function unknownCommandMessage(command: string): string {
  return `unknown command ${JSON.stringify(sanitizeTerminalText(command))}; use --help`;
}

function validateCommandArgs(parsed: ParsedArgs): string | undefined {
  if (!commandMaxPositionals.has(parsed.command)) {
    return unknownCommandMessage(parsed.command);
  }
  const maxPositionals = commandMaxPositionals.get(parsed.command) ?? 0;
  if (parsed.positionals.length > maxPositionals) {
    return `unexpected extra arguments for ${parsed.command}`;
  }
  if (parsed.command === "watch-reconfirm") {
    const watchId = parsed.positionals[0];
    if (watchId === undefined || watchId.trim().length === 0) {
      return "watch-reconfirm requires a watch id";
    }
    const frontier = parsed.positionals[1];
    if (frontier !== undefined && frontier !== "new_baseline" && frontier !== "catch_up") {
      return "watch-reconfirm frontier must be new_baseline or catch_up";
    }
  }
  if (parsed.command === "watch-stop") {
    const watchId = parsed.positionals[0];
    if (watchId === undefined || watchId.trim().length === 0) {
      return "watch-stop requires a watch id";
    }
  }
  if (parsed.command === "review") {
    const url = parsed.positionals[0];
    if (url === undefined || url.trim().length === 0) {
      return "review requires a PR URL";
    }
    try {
      parsePrUrl(url);
    } catch {
      return "review requires a valid PR URL";
    }
  }
  return undefined;
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const io = options.io ?? defaultIO();
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch {
    io.writeError("invalid arguments; use --help for usage\n");
    return 2;
  }
  if (parsed.help) {
    io.write(USAGE);
    return 0;
  }
  if (parsed.version) {
    io.write(`${HARNESS_VERSION}\n`);
    return 0;
  }
  const argError = validateCommandArgs(parsed);
  if (argError !== undefined) {
    io.writeError(`${argError}\n`);
    return 2;
  }
  if (parsed.command === "validate-config") {
    try {
      const config = await loadConfig(parsed.configPath ?? DEFAULT_CONFIG_PATH, 1);
      io.write(
        `${JSON.stringify(
          {
            ok: true,
            schemaVersion: config.schemaVersion,
            modelProfile: config.modelProfile,
            reviewerCount: config.reviewerCount,
            polling: config.polling,
            sourcePath: config.sourcePath,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    } catch (error) {
      if (error instanceof ConfigError) {
        io.write(`${JSON.stringify({ ok: false, diagnostics: error.diagnostics }, null, 2)}\n`);
        return 2;
      }
      io.writeError("validate-config failed\n");
      return 2;
    }
  }
  const createApp = options.createApp ?? App.create;
  let app: App;
  try {
    app = await createApp({
      ...(parsed.configPath === undefined ? {} : { configPath: parsed.configPath }),
      dryRun: parsed.dryRun,
      ...(parsed.command === "poll-once" ? { preserveActiveWatches: true } : {}),
      ...(parsed.logLevel === undefined ? {} : { logLevel: parsed.logLevel }),
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "owner_active") {
      io.writeError(`${JSON.stringify({ error: "owner_active", message: error.message })}\n`);
      return 3;
    }
    if (error instanceof ConfigError) {
      io.write(`${JSON.stringify({ ok: false, diagnostics: error.diagnostics }, null, 2)}\n`);
      return 2;
    }
    io.writeError(`${JSON.stringify({ error: "startup_failed", message: error instanceof Error ? error.message : String(error) })}\n`);
    return 2;
  }
  try {
    switch (parsed.command) {
      case "tui": {
        if (io.input === undefined || io.output === undefined) {
          io.writeError("tui requires input and output streams\n");
          return 2;
        }
        const exitCode = await runTui(app, { input: io.input, output: io.output });
        return exitCode;
      }
      case "review": {
        const url = parsed.positionals[0]!;
        const result = await app.review(url);
        if (result.status !== "frozen") {
          io.write(`${JSON.stringify({ status: result.status, reason: result.reason })}\n`);
          return 4;
        }
        if (app.dryRun) {
          const publication = await app.publishDryRunWithoutConfirmation(result.cycle, result.result);
          io.write(`${JSON.stringify({ status: "frozen", verdict: result.result.verdict, publication })}\n`);
          return 0;
        }
        const pending = await app.prepareSupervisedPublish(result.cycle, result.result);
        io.write(
          `${JSON.stringify(
            {
              cycleId: result.cycle.id,
              summary: pending.draft.summary,
              inlineCommentCount: pending.draft.inlineComments.length,
              prCommentCount: pending.draft.prComments.length,
              complete: pending.draft.complete,
              blocking: pending.draft.blocking,
              payloadDigest: pending.payloadDigest,
            },
            null,
            2,
          )}\n`,
        );
        const answer = await io.question("Publish this exact review? [y/N] ");
        const confirmed = isAffirmative(answer);
        const publication = await app.publishSupervised(pending, confirmed);
        io.write(`${JSON.stringify(publication)}\n`);
        return confirmed && (publication.outcome === "posted" || publication.outcome === "dry_run_noop") ? 0 : 4;
      }
      case "status":
        io.write(`${JSON.stringify(app.status(), null, 2)}\n`);
        return 0;
      case "reload-config": {
        const result = await app.reloadConfig();
        io.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.status === "ok" ? 0 : 2;
      }
      case "credential-rebind":
        io.write(`${JSON.stringify(await app.rebindCredential(), null, 2)}\n`);
        return 0;
      case "reconcile-writes":
        io.write(`${JSON.stringify({ reconciled: await app.reconcileWrites() }, null, 2)}\n`);
        return 0;
      case "watch-list":
        io.write(`${JSON.stringify(await app.listWatches(), null, 2)}\n`);
        return 0;
      case "watch-stop": {
        const watchId = parsed.positionals[0]!;
        io.write(`${JSON.stringify(await app.stopWatch(watchId), null, 2)}\n`);
        return 0;
      }
      case "watch-reconfirm": {
        const watchId = parsed.positionals[0]!;
        const selected = parsed.positionals[1];
        const frontier = selected === "catch_up" ? "catch_up" : "new_baseline";
        io.write(`${JSON.stringify(await app.reconfirmWatch(watchId, frontier), null, 2)}\n`);
        return 0;
      }
      case "poll-once": {
        const result = await app.pollOnce();
        io.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.errors.length > 0 ? 4 : 0;
      }
      case "probe": {
        const result = await app.probeProfile();
        io.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.outcome === "passed" ? 0 : 4;
      }
      default:
        io.writeError(`${unknownCommandMessage(parsed.command)}\n`);
        return 2;
    }
  } catch (error) {
    if (error instanceof AppError) {
      io.writeError(`${JSON.stringify({ error: error.code, message: error.message })}\n`);
      return error.code === "owner_active" ? 3 : 4;
    }
    io.writeError(`${JSON.stringify({ error: "command_failed", message: error instanceof Error ? error.message : String(error) })}\n`);
    return 4;
  } finally {
    app.close();
  }
}
