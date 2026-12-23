import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from "./config.ts";
import { App, AppError, type AppOptions } from "./coordinator.ts";
import { parseLogLevel, type LogLevel } from "./log.ts";

export interface CliIO {
  write(text: string): void;
  writeError(text: string): void;
  question(prompt: string): Promise<string>;
}

function defaultIO(): CliIO {
  return {
    write(text: string) {
      output.write(text);
    },
    writeError(text: string) {
      process.stderr.write(text);
    },
    async question(prompt: string): Promise<string> {
      const rl = createInterface({ input, output });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
  };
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
  --help            Show this help and exit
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
      if (value === undefined) throw new ConfigError([]);
      configPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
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
    rest.push(arg);
  }
  const command = rest[0] ?? "tui";
  return {
    command,
    positionals: rest.slice(1),
    ...(configPath === undefined ? {} : { configPath }),
    dryRun,
    ...(logLevel === undefined ? {} : { logLevel }),
    help,
    version,
  };
}

function isAffirmative(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized === "y" || normalized === "yes" || normalized.startsWith("yes ") || normalized.startsWith("y ");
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
    io.write("0.1.0\n");
    return 0;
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
        const conversation = await app.createConversation();
        io.write("Talking Cricket ready. Type naturally; say exit or quit to stop.\n");
        while (true) {
          const line = await io.question("> ");
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          if (trimmed === "exit" || trimmed === "quit") break;
          try {
            const reply = await conversation.handleMessage(trimmed);
            io.write(`${reply}\n`);
          } catch (error) {
            io.writeError(`${JSON.stringify({ error: "request_failed", message: error instanceof Error ? error.message : String(error) })}\n`);
          }
        }
        return 0;
      }
      case "review": {
        const url = parsed.positionals[0];
        if (url === undefined) {
          io.writeError("review requires a PR URL\n");
          return 2;
        }
        const result = await app.review(url);
        if (result.status !== "frozen" || result.draft === undefined) {
          io.write(`${JSON.stringify({ status: result.status, reason: result.reason ?? null })}\n`);
          return result.status === "frozen" ? 0 : 4;
        }
        if (app.dryRun) {
          const publication = await app.publishDryRunWithoutConfirmation(result.cycle, result.draft);
          io.write(`${JSON.stringify({ status: "frozen", verdict: result.result?.verdict, publication })}\n`);
          return 0;
        }
        const pending = await app.prepareSupervisedPublish(result.cycle, result.draft);
        io.write(
          `${JSON.stringify(
            {
              cycleId: result.cycle.id,
              summary: pending.draft.summary,
              inlineCommentCount: pending.draft.inlineComments.length,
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
      case "reload-config":
        io.write(`${JSON.stringify(await app.reloadConfig(), null, 2)}\n`);
        return 0;
      case "watch-list":
        io.write(`${JSON.stringify(await app.listWatches(), null, 2)}\n`);
        return 0;
      case "watch-stop": {
        const watchId = parsed.positionals[0];
        if (watchId === undefined) {
          io.writeError("watch-stop requires a watch id\n");
          return 2;
        }
        io.write(`${JSON.stringify(await app.stopWatch(watchId), null, 2)}\n`);
        return 0;
      }
      case "watch-reconfirm": {
        const watchId = parsed.positionals[0];
        if (watchId === undefined) {
          io.writeError("watch-reconfirm requires a watch id\n");
          return 2;
        }
        const frontier = parsed.positionals[1] === "catch_up" ? "catch_up" : "new_baseline";
        io.write(`${JSON.stringify(await app.reconfirmWatch(watchId, frontier), null, 2)}\n`);
        return 0;
      }
      case "poll-once": {
        io.write(`${JSON.stringify(await app.pollOnce(), null, 2)}\n`);
        return 0;
      }
      case "probe": {
        const result = await app.probeProfile();
        io.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.outcome === "passed" ? 0 : 4;
      }
      default:
        io.writeError(`unknown command ${parsed.command}; use --help\n`);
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
