import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { App } from "./coordinator.ts";
import type { ActivityEvent, ReviewerPhase } from "./activity.ts";
import type { TokenUsage } from "./providers.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function visibleLength(text: string): number {
  return stripVTControlCharacters(text).length;
}
const COLORS = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[38;5;244m",
  red: "\x1b[38;5;203m",
  green: "\x1b[38;5;114m",
  yellow: "\x1b[38;5;221m",
  cyan: "\x1b[38;5;80m",
  coordinator: "\x1b[38;5;68m",
  boldCyan: "\x1b[1;38;5;80m",
  boldYellow: "\x1b[1;38;5;221m",
  boldRed: "\x1b[1;38;5;203m",
  boldGreen: "\x1b[1;38;5;114m",
  boldCoordinator: "\x1b[1;38;5;68m",
  boldDeepGreen: "\x1b[1;38;5;35m",
  underlineBlue: "\x1b[4;38;5;75m",
} as const;

interface TuiOptions {
  readonly input?: NodeJS.ReadStream;
  readonly output?: NodeJS.WriteStream;
  readonly color?: boolean;
}

interface ActiveLane {
  readonly phase: ReviewerPhase;
  readonly startedAt: number;
  readonly round?: number;
  readonly promptTokens?: number;
}

interface ActiveReview {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly total: number;
  readonly startedAt: number;
  stage: "evidence" | "reviewers" | "synthesis" | "satisfaction" | "final";
  satisfactionStartedAt?: number;
  readonly lanes: Map<number, ActiveLane>;
  synthesis?: {
    readonly phase: ReviewerPhase;
    readonly startedAt: number;
    readonly reportCount: number;
  };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const rest = totalSeconds % 60;
  return `${minutes}m ${rest}s`;
}

function formatCount(value: number | null): string {
  if (value === null) return "?";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatUsage(usage: TokenUsage | undefined): string | undefined {
  if (usage === undefined) return undefined;
  if (usage.source === "unavailable") return "tokens unavailable";
  const parts: string[] = [];
  if (usage.input !== null) parts.push(`in ${formatCount(usage.input)}`);
  if (usage.output !== null) parts.push(`out ${formatCount(usage.output)}`);
  if (usage.reasoning !== null && usage.reasoning > 0) {
    parts.push(`reasoning tokens ${formatCount(usage.reasoning)}`);
  }
  if (parts.length === 0) return "tokens partial";
  return `${usage.source === "partial" ? "partial tokens " : "tokens "}${parts.join(" / ")}`;
}

function phaseLabel(phase: ReviewerPhase): string {
  switch (phase) {
    case "preparing":
      return "assembling evidence context";
    case "checking_capacity":
      return "checking context budget";
    case "compacting":
      return "compacting context";
    case "calling_model":
      return "preparing review request";
    case "thinking":
      return "analyzing diff and discussion";
    case "streaming_response":
      return "drafting structured review";
    case "validating_report":
      return "validating reviewer report";
  }
}

function nextHyperlinkUrl(text: string, current: string | undefined): string | undefined {
  let active = current;
  for (const match of text.matchAll(/\x1b\]8;;([^\x07]*)\x07/g)) {
    active = match[1] === "" ? undefined : match[1];
  }
  return active;
}

function splitLongToken(
  token: string,
  width: number,
  initialUrl: string | undefined,
): { readonly chunks: readonly string[]; readonly activeUrl: string | undefined } {
  const escapePattern = /^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/;
  const chunks: string[] = [];
  let active = initialUrl;
  let current =
    initialUrl === undefined || token.startsWith("\x1b]8;;") ? "" : `\x1b]8;;${initialUrl}\x07`;
  let visible = 0;
  let index = 0;
  while (index < token.length) {
    const rest = token.slice(index);
    const escape = escapePattern.exec(rest);
    if (escape !== null) {
      const sequence = escape[0];
      if (sequence.startsWith("\x1b]8;;")) {
        const payload = sequence.endsWith("\x1b\\")
          ? sequence.slice(5, -2)
          : sequence.slice(5, -1);
        active = payload === "" ? undefined : payload;
      }
      current += sequence;
      index += sequence.length;
      continue;
    }
    const char = String.fromCodePoint(token.codePointAt(index) ?? 32);
    index += char.length;
    if (visible >= width) {
      chunks.push(active === undefined ? current : `${current}\x1b]8;;\x07`);
      current = active === undefined ? "" : `\x1b]8;;${active}\x07`;
      visible = 0;
    }
    current += char;
    visible += 1;
  }
  if (current.length > 0) chunks.push(current);
  return { chunks, activeUrl: active };
}

function wrapLine(line: string, width: number): string[] {
  if (visibleLength(line) <= width) return [line];
  const match = /^(\s*)(.*)$/.exec(line);
  const indent = match?.[1] ?? "";
  const content = match?.[2] ?? line;
  if (content.trim().length === 0) return [""];
  const continuationIndent = content.startsWith("• ") ? `${indent}  ` : indent;
  const words = content.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  let prefix = indent;
  let activeUrl: string | undefined;
  const closeActive = (): string => (activeUrl === undefined ? "" : "\x1b]8;;\x07");
  const openActive = (): string => (activeUrl === undefined ? "" : `\x1b]8;;${activeUrl}\x07`);
  for (const word of words) {
    const available = Math.max(20, width - visibleLength(prefix));
    if (visibleLength(word) > available) {
      if (visibleLength(current) > 0) {
        lines.push(`${prefix}${current}${closeActive()}`);
        prefix = continuationIndent;
        current = "";
      }
      const split = splitLongToken(word, available, activeUrl);
      for (let index = 0; index < split.chunks.length; index += 1) {
        const chunk = split.chunks[index] ?? "";
        if (index < split.chunks.length - 1) lines.push(`${prefix}${chunk}`);
        else current = chunk;
      }
      activeUrl = split.activeUrl;
      continue;
    }
    const nextActive = nextHyperlinkUrl(word, activeUrl);
    if (visibleLength(current) === 0) {
      current = word;
      activeUrl = nextActive;
    } else if (visibleLength(current) + 1 + visibleLength(word) <= available) {
      current += ` ${word}`;
      activeUrl = nextActive;
    } else {
      lines.push(`${prefix}${current}${closeActive()}`);
      prefix = continuationIndent;
      current = `${openActive()}${word}`;
      activeUrl = nextActive;
    }
  }
  if (visibleLength(current) > 0) lines.push(`${prefix}${current}${closeActive()}`);
  return lines;
}

class TuiRenderer {
  private readonly output: NodeJS.WriteStream;
  private readonly interactive: boolean;
  private readonly useColor: boolean;
  private readonly width: number;
  private statusProvider?: () => readonly string[];
  private lastStatusLines = 0;
  private timer: NodeJS.Timeout | undefined;
  private frame = 0;

  constructor(output: NodeJS.WriteStream, interactive: boolean, color: boolean) {
    this.output = output;
    this.interactive = interactive;
    this.useColor = color;
    this.width = Math.max(40, (output.columns ?? 120) - 2);
  }

  private paint(code: keyof typeof COLORS, text: string): string {
    if (!this.useColor) return text;
    return `${COLORS[code]}${text}${COLORS.reset}`;
  }

  spinner(): string {
    return SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "⠋";
  }

  setStatusProvider(provider: () => readonly string[]): void {
    this.statusProvider = provider;
    if (this.interactive && this.timer === undefined) {
      this.timer = setInterval(() => {
        this.frame += 1;
        this.refresh();
      }, 100);
      this.timer.unref?.();
    }
    this.refresh();
  }

  private clearStatus(): void {
    if (!this.interactive || this.lastStatusLines === 0) return;
    this.output.write(`\r\x1b[${this.lastStatusLines}A\x1b[J`);
    this.lastStatusLines = 0;
  }

  refresh(): void {
    if (!this.interactive) return;
    this.clearStatus();
    const lines = this.statusProvider?.() ?? [];
    if (lines.length === 0) return;
    const wrapped = lines.flatMap((line) => wrapLine(line, this.width));
    this.output.write(`${wrapped.join("\n")}\n`);
    this.lastStatusLines = wrapped.length;
  }

  private renderMarkdownLinks(line: string, style?: keyof typeof COLORS): string {
    return line.replace(
      /\[((?:\\.|[^\]\\])+)\]\((https?:\/\/[^)]+)\)/g,
      (_match, rawLabel: string, url: string) => {
        const label = rawLabel.replace(/\\([[\]\\])/g, "$1");
        if (this.interactive && this.useColor) {
          const restore = style === undefined ? COLORS.reset : `${COLORS.reset}${COLORS[style]}`;
          return `${COLORS.underlineBlue}\x1b]8;;${url}\x07${label}\x1b]8;;\x07${restore}`;
        }
        return `${label} (${url})`;
      },
    );
  }

  writeFormatted(
    text: string,
    defaultStyle?: "green" | "red" | "yellow" | "cyan" | "coordinator",
  ): void {
    this.clearStatus();
    const outputLines: string[] = [];
    const appendStyled = (sourceLine: string, style: keyof typeof COLORS): void => {
      const rendered = this.renderMarkdownLinks(sourceLine, style);
      outputLines.push(...wrapLine(rendered, this.width).map((line) => this.paint(style, line)));
    };
    for (const rawSourceLine of text.replace(/\r\n/g, "\n").split("\n")) {
      const sourceLine = stripVTControlCharacters(rawSourceLine);
      const trimmedRaw = sourceLine.trim();
      if (trimmedRaw.length === 0) {
        outputLines.push("");
        continue;
      }
      if (trimmedRaw === "---") {
        outputLines.push(this.paint("dim", "─".repeat(this.width)));
        continue;
      }
      if (/^PR #\d+ · /.test(trimmedRaw) || /^#\d+ · /.test(trimmedRaw)) {
        appendStyled(sourceLine, "boldCyan");
        continue;
      }
      if (/^Proposed (inline|PR-level) comments/.test(trimmedRaw)) {
        appendStyled(sourceLine, "boldDeepGreen");
        continue;
      }
      if (/^\d+\. (Critical|Important|Medium|Minor|Nice to have)/.test(trimmedRaw)) {
        const style: keyof typeof COLORS = trimmedRaw.includes(". Critical")
          ? "boldRed"
          : trimmedRaw.includes(". Important")
            ? "boldYellow"
            : trimmedRaw.includes(". Medium")
              ? "boldCyan"
              : trimmedRaw.includes(". Minor")
                ? "boldGreen"
                : "dim";
        appendStyled(sourceLine, style);
        continue;
      }
      if (/^(Explanation|If unresolved|Minimal proposed fix):$/.test(trimmedRaw)) {
        appendStyled(sourceLine, "dim");
        continue;
      }
      const trimmed = sourceLine.trimStart();
      const genericStyle: keyof typeof COLORS | undefined =
        trimmed.startsWith("Should I publish") || trimmed.startsWith("Do you confirm")
          ? "bold"
          : /^(Published review|Configuration reloaded|Monitoring watch)/.test(trimmed)
            ? "green"
            : /^(Publication failed|Configuration reload rejected|Review did not converge|Review failed)/.test(trimmed)
              ? "red"
              : defaultStyle;
      const renderedLine = this.renderMarkdownLinks(sourceLine, genericStyle);
      const wrapped = wrapLine(renderedLine, this.width);
      for (const line of wrapped) {
        outputLines.push(genericStyle === undefined ? line : this.paint(genericStyle, line));
      }
    }
    this.output.write(`${outputLines.join("\n")}\n`);
    this.refresh();
  }

  printCoordinator(label: string, text: string, variant: "block" | "line" | "note"): void {
    this.clearStatus();
    if (variant === "note") {
      const note = text.length > 0 ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
      this.output.write(`${this.paint("coordinator", `Coordinator · ${note}`)}\n`);
      this.refresh();
      return;
    }
    if (variant === "block") {
      const rule = this.paint("coordinator", "─".repeat(this.width));
      this.output.write(`\n${rule}\n${this.paint("boldCoordinator", label)}\n${rule}\n\n`);
    } else {
      this.output.write(`\n${this.paint("boldCoordinator", label)}\n`);
    }
    this.writeFormatted(text, "coordinator");
  }

  printBanner(app: App): void {
    const status = app.status();
    const mode = status.dryRun ? "DRY-RUN" : "LIVE";
    const lines = [
      this.paint("bold", "Talking Cricket 0.1.0"),
      this.paint("dim", "─".repeat(Math.min(this.width, 56))),
      `${this.paint("cyan", "Model")}  ${status.modelProfile.provider}/${status.modelProfile.model}`,
      `${this.paint("cyan", "Mode")}   ${mode} · config generation ${status.configGeneration}`,
      ...(status.logPath === undefined ? [] : [`${this.paint("cyan", "Logs")}   ${status.logPath}`]),
      "",
      this.paint("dim", 'Talk naturally. Type exit or quit to leave; Ctrl+C also exits.'),
    ];
    this.output.write(`${lines.join("\n")}\n\n`);
  }

  promptText(): string {
    return this.paint("cyan", "❯ ");
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.clearStatus();
  }
}

export async function runTui(app: App, options: TuiOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const interactive = Boolean(input.isTTY && output.isTTY);
  const renderer = new TuiRenderer(output, interactive, options.color ?? interactive);
  renderer.printBanner(app);
  const conversation = await app.createConversation();

  let activeReview: ActiveReview | undefined;
  let reviewCount = 0;
  let busy = false;
  let busyText = "Coordinator is thinking…";
  let exiting = false;
  let inputClosed = false;

  const statusLines = (): readonly string[] => {
    if (activeReview !== undefined) {
      const lines: string[] = [];
      const reviewElapsed = formatDuration(Date.now() - activeReview.startedAt);
      if (activeReview.stage === "evidence") {
        lines.push(
          `${renderer.spinner()} Fetching PR evidence for ${activeReview.repoFullName}#${activeReview.prNumber} · ${reviewElapsed}`,
        );
        return lines;
      }
      if (activeReview.stage === "reviewers") {
        if (activeReview.lanes.size === 0) {
          lines.push(`${renderer.spinner()} Waiting for reviewer results · ${reviewElapsed}`);
        }
        for (const [slot, lane] of [...activeReview.lanes.entries()].sort((a, b) => a[0] - b[0])) {
          const details: string[] = [phaseLabel(lane.phase)];
          if (lane.phase === "calling_model" && lane.promptTokens !== undefined) {
            details.push(`context ~${formatCount(lane.promptTokens)} tokens`);
          }
          const roundLabel = lane.round === undefined ? "" : ` follow-up ${lane.round}`;
          lines.push(
            `${renderer.spinner()} Reviewer ${slot}/${activeReview.total}${roundLabel} · ${details.join(" · ")} · ${formatDuration(Date.now() - lane.startedAt)}`,
          );
        }
        return lines;
      }
      if (activeReview.stage === "synthesis") {
        const synth = activeReview.synthesis;
        const phase =
          synth?.phase === "thinking"
            ? "reviewing all findings"
            : synth?.phase === "streaming_response"
              ? "drafting consolidated review"
              : phaseLabel(synth?.phase ?? "preparing");
        lines.push(
          `${renderer.spinner()} Synthesising ${synth?.reportCount ?? 0} reviewer report${(synth?.reportCount ?? 0) === 1 ? "" : "s"} · ${phase} · ${formatDuration(Date.now() - (synth?.startedAt ?? activeReview.startedAt))}`,
        );
        return lines;
      }
      if (activeReview.stage === "satisfaction") {
        lines.push(
          `${renderer.spinner()} Checking consolidated review quality · ${formatDuration(Date.now() - (activeReview.satisfactionStartedAt ?? activeReview.startedAt))}`,
        );
        return lines;
      }
      lines.push(`${renderer.spinner()} Preparing review response…`);
      return lines;
    }
    if (busy) return [`${renderer.spinner()} ${busyText}`];
    return [];
  };
  renderer.setStatusProvider(statusLines);

  const unsubscribe = app.subscribeActivity((event: ActivityEvent) => {
    switch (event.kind) {
      case "review.started": {
        if (reviewCount > 0) renderer.writeFormatted("");
        reviewCount += 1;
        activeReview = {
          repoFullName: event.repoFullName,
          prNumber: event.prNumber,
          total: event.reviewerCount,
          startedAt: Date.now(),
          stage: "evidence",
          lanes: new Map(),
        };
        renderer.writeFormatted(
          `Reviewing ${event.repoFullName}#${event.prNumber} · ${event.reviewerCount} reviewer${event.reviewerCount === 1 ? "" : "s"} · ${event.profile.provider}/${event.profile.model}`,
          "cyan",
        );
        break;
      }
      case "review.evidence_fetched": {
        if (activeReview !== undefined) activeReview.stage = "reviewers";
        const completeness = event.filesComplete && event.discussionComplete ? "" : " · evidence gaps";
        const shownFiles =
          event.fileNames.length === 0
            ? ""
            : ` (${event.fileNames.slice(0, 2).join(", ")}${event.fileNames.length > 2 ? `, +${event.fileNames.length - 2} more` : ""})`;
        const shortTitle = event.title.length > 64 ? `${event.title.slice(0, 61)}…` : event.title;
        renderer.writeFormatted(
          `Evidence ${shortTitle ? `“${shortTitle}” · ` : ""}${event.files} file${event.files === 1 ? "" : "s"}${shownFiles} · ${event.issueComments + event.reviewComments} comment${event.issueComments + event.reviewComments === 1 ? "" : "s"} · ${event.reviews} review${event.reviews === 1 ? "" : "s"}${completeness}`,
        );
        break;
      }
      case "review.reviewer_started": {
        if (activeReview !== undefined) {
          activeReview.stage = "reviewers";
          activeReview.lanes.set(event.slot, {
            phase: "preparing",
            startedAt: Date.now(),
            ...(event.round === undefined ? {} : { round: event.round }),
            ...(event.estimatedInputTokens === undefined
              ? {}
              : { promptTokens: event.estimatedInputTokens }),
          });
          renderer.refresh();
        }
        break;
      }
      case "review.reviewer_activity": {
        if (activeReview !== undefined) {
          const lane = activeReview.lanes.get(event.slot);
          if (lane !== undefined) {
            activeReview.lanes.set(event.slot, { ...lane, phase: event.phase });
          }
          renderer.refresh();
        }
        break;
      }
      case "review.reviewer_completed": {
        const lane = activeReview?.lanes.get(event.slot);
        const elapsed = lane === undefined ? "" : ` · ${formatDuration(Date.now() - lane.startedAt)}`;
        activeReview?.lanes.delete(event.slot);
        const roundLabel = event.round === undefined ? "" : ` follow-up ${event.round}`;
        const details: string[] = [`Reviewer ${event.slot}/${event.total}${roundLabel}`];
        if (event.status === "accepted") {
          details.push("completed");
          details.push(`${event.findings} finding${event.findings === 1 ? "" : "s"}`);
          if (event.blocking) details.push("blocking");
          if (event.assessment === "incomplete") {
            details.push(
              `coverage limited${event.gaps > 0 ? ` (${event.gaps} open check${event.gaps === 1 ? "" : "s"})` : ""}`,
            );
          }
        } else if (event.status === "invalid") {
          details.push("invalid report");
        } else {
          details.push(`failed (${event.errorKind})`);
        }
        const usage = formatUsage(event.usage);
        if (usage !== undefined) details.push(usage);
        renderer.writeFormatted(
          `${details.join(" · ")}${elapsed}`,
          event.status === "accepted" ? "green" : event.status === "invalid" ? "yellow" : "red",
        );
        renderer.refresh();
        break;
      }
      case "review.synthesis_started": {
        if (activeReview !== undefined) {
          activeReview.stage = "synthesis";
          activeReview.synthesis = {
            phase: "preparing",
            startedAt: Date.now(),
            reportCount: event.reportCount,
          };
        }
        renderer.writeFormatted(
          `Consolidating ${event.reportCount} reviewer report${event.reportCount === 1 ? "" : "s"}${event.round !== undefined ? ` (round ${event.round})` : ""}…`,
        );
        break;
      }
      case "review.synthesis_activity": {
        if (activeReview?.synthesis !== undefined) {
          activeReview.synthesis = { ...activeReview.synthesis, phase: event.phase };
        }
        renderer.refresh();
        break;
      }
      case "review.synthesis_completed": {
        renderer.refresh();
        break;
      }
      case "review.satisfaction_started": {
        if (activeReview !== undefined) {
          activeReview.stage = "satisfaction";
          activeReview.satisfactionStartedAt = Date.now();
        }
        renderer.refresh();
        break;
      }
      case "review.satisfaction_checked": {
        if (event.satisfied) {
          if (activeReview !== undefined) activeReview.stage = "final";
          renderer.printCoordinator("Coordinator", "Consolidation complete.", "note");
        } else {
          renderer.refresh();
        }
        break;
      }
      case "review.followup_requested": {
        renderer.printCoordinator(
          `Coordinator · follow-up round ${event.round}`,
          `Requesting revisions from reviewer${event.slots.length === 1 ? "" : "s"}: ${event.slots.join(", ")}\n${event.feedback}`,
          "line",
        );
        break;
      }
      case "review.frozen": {
        if (activeReview !== undefined) activeReview.stage = "final";
        renderer.refresh();
        break;
      }
      case "review.unconverged":
      case "review.failed": {
        renderer.refresh();
        break;
      }
    }
  });

  const rl = createInterface({
    input,
    output,
    terminal: interactive,
    historySize: 100,
  });

  const showPrompt = (): void => {
    if (exiting || inputClosed) return;
    rl.setPrompt(renderer.promptText());
    rl.prompt();
  };

  const processLine = async (text: string): Promise<void> => {
    if (!inputClosed) rl.pause();
    busy = true;
    busyText = "Coordinator is reading your request…";
    renderer.refresh();
    try {
      const reply = await conversation.handleMessage(text);
      busy = false;
      activeReview = undefined;
      renderer.refresh();
      renderer.printCoordinator("Coordinator", reply, "block");
    } catch (error) {
      busy = false;
      activeReview = undefined;
      renderer.refresh();
      const message = error instanceof Error ? error.message : String(error);
      renderer.writeFormatted(`Request failed: ${message}`, "red");
    } finally {
      if (!exiting && !inputClosed) {
        rl.resume();
        showPrompt();
      }
    }
  };

  rl.on("close", () => {
    inputClosed = true;
  });
  rl.on("SIGINT", () => {
    exiting = true;
    rl.close();
  });

  showPrompt();
  try {
    for await (const line of rl) {
      const text = line.trim();
      if (text.length === 0) {
        showPrompt();
        continue;
      }
      if (text === "exit" || text === "quit") {
        exiting = true;
        rl.close();
        break;
      }
      await processLine(text);
    }
  } finally {
    unsubscribe();
    renderer.dispose();
  }
}
