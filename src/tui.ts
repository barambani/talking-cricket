import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { HARNESS_VERSION, type App } from "./coordinator.ts";
import type { ActivityEvent, ReviewerPhase } from "./activity.ts";
import { escapeMarkdown, sanitizeDisplayText } from "./findings.ts";
import type { TokenUsage } from "./providers.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
      (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
      (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
      (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
      (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
      (codePoint >= 0xa960 && codePoint <= 0xa97f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xd7b0 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x16fe0 && codePoint <= 0x16ff1) ||
      (codePoint >= 0x17000 && codePoint <= 0x18d08) ||
      (codePoint >= 0x1b000 && codePoint <= 0x1b2fb) ||
      (codePoint >= 0x1f000 && codePoint <= 0x1f2ff) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
      (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
      (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x1fa70 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

const markPattern = /^\p{M}$/u;
const emojiPresentationPattern = /^\p{Emoji_Presentation}$/u;
const extendedPictographicPattern = /^\p{Extended_Pictographic}$/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment);
}

function graphemeWidth(grapheme: string): number {
  const codePoints = [...grapheme].map((char) => char.codePointAt(0) ?? 0);
  if (codePoints.length === 0) return 0;
  if (codePoints.every((codePoint) => codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0))) {
    return 0;
  }
  const base = codePoints[0] ?? 0;
  if (base === 0) return 0;
  const regionalIndicators = codePoints.filter(
    (codePoint) => codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff,
  ).length;
  if (regionalIndicators > 0) return Math.ceil(regionalIndicators / 2) * 2;
  const hasJoiner = codePoints.includes(0x200d);
  const hasEmojiPresentation =
    codePoints.includes(0xfe0f) ||
    codePoints.some((codePoint) =>
      emojiPresentationPattern.test(String.fromCodePoint(codePoint)),
    );
  const hasPictographic = codePoints.some((codePoint) =>
    extendedPictographicPattern.test(String.fromCodePoint(codePoint)),
  );
  if (hasJoiner || codePoints.includes(0x20e3)) return 2;
  if (hasEmojiPresentation && hasPictographic) return 2;
  if (
    base === 0x200b ||
    base === 0x200c ||
    base === 0xfeff ||
    (base >= 0xfe00 && base <= 0xfe0f) ||
    (base >= 0x1f3fb && base <= 0x1f3ff)
  ) {
    return 0;
  }
  if (markPattern.test(String.fromCodePoint(base))) return 0;
  if (emojiPresentationPattern.test(String.fromCodePoint(base))) return 2;
  return isWideCodePoint(base) ? 2 : 1;
}

function visibleLength(text: string): number {
  let width = 0;
  for (const grapheme of graphemes(stripVTControlCharacters(text))) {
    width += graphemeWidth(grapheme);
  }
  return width;
}

function sanitizeSourceLine(line: string): string {
  return stripVTControlCharacters(sanitizeDisplayText(line))
    .replace(/[\t\f\v\u2028\u2029]/g, " ")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function unescapeMarkdown(text: string): string {
  return text.replace(/\\([[\]\\])/g, "$1");
}

function matchMarkdownLink(
  line: string,
  start: number,
): { readonly label: string; readonly url: string; readonly end: number } | undefined {
  let index = start + 1;
  let rawLabel = "";
  while (index < line.length) {
    const char = line[index] ?? "";
    if (char === "\\") {
      const next = line[index + 1];
      if (next === undefined) return undefined;
      rawLabel += char + next;
      index += 2;
      continue;
    }
    if (char === "]") break;
    rawLabel += char;
    index += 1;
  }
  if (rawLabel.length === 0 || line[index] !== "]" || line[index + 1] !== "(") {
    return undefined;
  }
  const urlStart = index + 2;
  const close = line.indexOf(")", urlStart);
  if (close < 0) return undefined;
  const url = line.slice(urlStart, close);
  if (!/^https?:\/\/[^)]+$/.test(url)) return undefined;
  return { label: unescapeMarkdown(rawLabel), url, end: close + 1 };
}

function oneLine(value: string): string {
  return sanitizeDisplayText(value)
    .replace(/\r\n?/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
const COLORS = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[38;5;244m",
  red: "\x1b[38;5;203m",
  green: "\x1b[38;5;114m",
  yellow: "\x1b[38;5;221m",
  running: "\x1b[38;5;178m",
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
  stage: "evidence" | "reviewers" | "synthesis" | "satisfaction" | "final" | "failed" | "unconverged";
  satisfactionStartedAt?: number;
  readonly lanes: Map<number, ActiveLane>;
  synthesis?: {
    readonly phase: ReviewerPhase;
    readonly startedAt: number;
    readonly reportCount: number;
  };
}

export function formatDuration(ms: number): string {
  const rounded = Math.max(0, Math.round(ms));
  if (rounded < 1000) return `${rounded}ms`;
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
  if (parts.length === 0 && usage.total !== null) parts.push(`total ${formatCount(usage.total)}`);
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

function linkOpen(url: string): string {
  return `${COLORS.underlineBlue}\x1b]8;;${url}\x07`;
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
    initialUrl === undefined || token.startsWith("\x1b]8;;") ? "" : linkOpen(initialUrl);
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
    const nextEscape = token.indexOf("\x1b", index);
    const plainEnd = nextEscape < 0 ? token.length : nextEscape;
    if (plainEnd === index) {
      current += token[index] ?? "";
      index += 1;
      continue;
    }
    for (const grapheme of graphemes(token.slice(index, plainEnd))) {
      const widthValue = graphemeWidth(grapheme);
      if (visible > 0 && visible + widthValue > width) {
        chunks.push(active === undefined ? current : `${current}\x1b]8;;\x07`);
        current = active === undefined ? "" : linkOpen(active);
        visible = 0;
      }
      current += grapheme;
      visible += widthValue;
    }
    index = plainEnd;
  }
  if (current.length > 0) chunks.push(current);
  return { chunks, activeUrl: active };
}

function prefixWithinWidth(prefix: string, width: number): string {
  const maxPrefixWidth = Math.max(0, width - 2);
  if (visibleLength(prefix) <= maxPrefixWidth) return prefix;
  return " ".repeat(maxPrefixWidth);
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
  let hasCurrent = false;
  let prefix = prefixWithinWidth(indent, width);
  let activeUrl: string | undefined;
  const closeActive = (): string => (activeUrl === undefined ? "" : "\x1b]8;;\x07");
  const openActive = (): string => (activeUrl === undefined ? "" : linkOpen(activeUrl));
  const flushCurrent = (): void => {
    lines.push(`${prefix}${current}${closeActive()}`);
    prefix = prefixWithinWidth(continuationIndent, width);
    current = "";
    hasCurrent = false;
  };
  for (const word of words) {
    const available = Math.max(1, width - visibleLength(prefix));
    if (visibleLength(word) > available) {
      if (hasCurrent && visibleLength(current) > 0) {
        flushCurrent();
      }
      const token = hasCurrent ? `${current}${word}` : word;
      hasCurrent = false;
      current = "";
      const splitAvailable = Math.max(1, width - visibleLength(prefix));
      const split = splitLongToken(token, splitAvailable, activeUrl);
      for (let index = 0; index < split.chunks.length; index += 1) {
        const chunk = split.chunks[index] ?? "";
        if (index < split.chunks.length - 1) lines.push(`${prefix}${chunk}`);
        else {
          current = chunk;
          hasCurrent = true;
        }
      }
      activeUrl = split.activeUrl;
      continue;
    }
    const nextActive = nextHyperlinkUrl(word, activeUrl);
    if (!hasCurrent) {
      current = word;
      activeUrl = nextActive;
      hasCurrent = true;
    } else if (visibleLength(current) + 1 + visibleLength(word) <= available) {
      current += ` ${word}`;
      activeUrl = nextActive;
    } else {
      flushCurrent();
      const continuationAvailable = Math.max(1, width - visibleLength(prefix));
      if (visibleLength(word) > continuationAvailable) {
        const split = splitLongToken(word, continuationAvailable, activeUrl);
        for (let index = 0; index < split.chunks.length; index += 1) {
          const chunk = split.chunks[index] ?? "";
          if (index < split.chunks.length - 1) lines.push(`${prefix}${chunk}`);
          else {
            current = chunk;
            hasCurrent = true;
          }
        }
        activeUrl = split.activeUrl;
      } else {
        current = `${openActive()}${word}`;
        activeUrl = nextActive;
        hasCurrent = true;
      }
    }
  }
  if (hasCurrent && visibleLength(current) > 0) lines.push(`${prefix}${current}${closeActive()}`);
  return lines;
}

class TuiRenderer {
  private readonly output: NodeJS.WriteStream;
  private readonly interactive: boolean;
  private readonly useColor: boolean;
  private statusProvider?: () => readonly string[];
  private lastStatusLines = 0;
  private timer: NodeJS.Timeout | undefined;
  private frame = 0;

  constructor(output: NodeJS.WriteStream, interactive: boolean, color: boolean) {
    this.output = output;
    this.interactive = interactive;
    this.useColor = color;
  }

  private get width(): number {
    return Math.max(1, (this.output.columns ?? 120) - 2);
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
    const wrapped = lines.flatMap((line) =>
      wrapLine(line, this.width).map((wrappedLine) => this.paint("running", wrappedLine)),
    );
    this.output.write(`${wrapped.join("\n")}\n`);
    this.lastStatusLines = wrapped.length;
  }

  private renderMarkdownLinks(line: string, style?: keyof typeof COLORS): string {
    const parts: string[] = [];
    let plain = "";
    const flushPlain = (): void => {
      if (plain.length === 0) return;
      parts.push(unescapeMarkdown(plain));
      plain = "";
    };
    let index = 0;
    while (index < line.length) {
      const char = line[index] ?? "";
      if (char === "\\" && index + 1 < line.length) {
        plain += char + (line[index + 1] ?? "");
        index += 2;
        continue;
      }
      if (char === "[") {
        const link = matchMarkdownLink(line, index);
        if (link !== undefined) {
          flushPlain();
          if (this.interactive && this.useColor) {
            const restore = style === undefined ? COLORS.reset : `${COLORS.reset}${COLORS[style]}`;
            parts.push(
              `${COLORS.underlineBlue}\x1b]8;;${link.url}\x07${link.label}\x1b]8;;\x07${restore}`,
            );
          } else {
            parts.push(`${link.label} (${link.url})`);
          }
          index = link.end;
          continue;
        }
      }
      plain += char;
      index += 1;
    }
    flushPlain();
    return parts.join("");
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
      const sourceLine = sanitizeSourceLine(rawSourceLine);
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
      const cleaned = oneLine(text);
      const note = cleaned.length > 0 ? `${cleaned.charAt(0).toLowerCase()}${cleaned.slice(1)}` : cleaned;
      this.output.write(`${this.paint("coordinator", `Coordinator · ${note}`)}\n`);
      this.refresh();
      return;
    }
    if (variant === "block") {
      const rule = this.paint("coordinator", "─".repeat(this.width));
      this.output.write(`\n${rule}\n${this.paint("boldCoordinator", oneLine(label))}\n${rule}\n\n`);
    } else {
      this.output.write(`\n${this.paint("boldCoordinator", oneLine(label))}\n`);
    }
    this.writeFormatted(text, "coordinator");
  }

  printBanner(app: App): void {
    const status = app.status();
    const mode = status.dryRun ? "DRY-RUN" : "LIVE";
    const lines = [
      this.paint("bold", `Talking Cricket ${HARNESS_VERSION}`),
      this.paint("dim", "─".repeat(Math.min(this.width, 56))),
      `${this.paint("cyan", "Model")}  ${oneLine(status.modelProfile.provider)}/${oneLine(status.modelProfile.model)}`,
      `${this.paint("cyan", "Mode")}   ${mode} · config generation ${status.configGeneration}`,
      ...(status.logPath === undefined ? [] : [`${this.paint("cyan", "Logs")}   ${oneLine(status.logPath)}`]),
      "",
      this.paint("dim", 'Talk naturally. Type exit or quit to leave; Ctrl+C also exits.'),
    ];
    this.output.write(`${lines.join("\n")}\n\n`);
  }

  promptText(): string {
    return this.paint("cyan", "❯ ");
  }

  clearPromptLine(): void {
    if (!this.interactive) return;
    this.output.write("\r\x1b[2K");
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.clearStatus();
  }
}

export async function runTui(app: App, options: TuiOptions = {}): Promise<number> {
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
  let exitCode = 0;
  let resolveInterrupt: (code: number) => void = () => {};
  const interruptPromise = new Promise<number>((resolve) => {
    resolveInterrupt = resolve;
  });

  const statusLines = (): readonly string[] => {
    if (activeReview !== undefined) {
      const lines: string[] = [];
      const reviewElapsed = formatDuration(Date.now() - activeReview.startedAt);
      if (activeReview.stage === "evidence") {
        lines.push(
          `${renderer.spinner()} Fetching PR evidence for ${oneLine(activeReview.repoFullName)}#${activeReview.prNumber} · ${reviewElapsed}`,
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
      if (activeReview.stage === "failed" || activeReview.stage === "unconverged") {
        lines.push(
          `${renderer.spinner()} Review ${activeReview.stage === "failed" ? "failed" : "did not converge"} · ${formatDuration(Date.now() - activeReview.startedAt)}`,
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
          escapeMarkdown(
            `Reviewing ${oneLine(event.repoFullName)}#${event.prNumber} · ${event.reviewerCount} reviewer${event.reviewerCount === 1 ? "" : "s"} · ${oneLine(event.profile.provider)}/${oneLine(event.profile.model)}`,
          ),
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
            : ` (${event.fileNames.slice(0, 2).map(oneLine).join(", ")}${event.fileNames.length > 2 ? `, +${event.fileNames.length - 2} more` : ""})`;
        const cleanTitle = oneLine(event.title);
        const shortTitle = cleanTitle.length > 64 ? `${cleanTitle.slice(0, 61)}…` : cleanTitle;
        renderer.writeFormatted(
          escapeMarkdown(
            `Evidence ${shortTitle ? `“${shortTitle}” · ` : ""}${event.files} file${event.files === 1 ? "" : "s"}${shownFiles} · ${event.issueComments + event.reviewComments} comment${event.issueComments + event.reviewComments === 1 ? "" : "s"} · ${event.reviews} review${event.reviews === 1 ? "" : "s"}${completeness}`,
          ),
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
          details.push(`failed (${oneLine(event.errorKind)})`);
        }
        const usage = formatUsage(event.usage);
        if (usage !== undefined) details.push(usage);
        renderer.writeFormatted(
          escapeMarkdown(`${details.join(" · ")}${elapsed}`),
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
          escapeMarkdown(
            `Consolidating ${event.reportCount} reviewer report${event.reportCount === 1 ? "" : "s"}${event.round !== undefined ? ` (round ${event.round})` : ""}…`,
          ),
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
          `Requesting revisions from reviewer${event.slots.length === 1 ? "" : "s"}: ${event.slots.join(", ")}\n${escapeMarkdown(oneLine(event.feedback))}`,
          "line",
        );
        break;
      }
      case "review.frozen": {
        if (activeReview !== undefined) activeReview.stage = "final";
        renderer.refresh();
        break;
      }
      case "review.unconverged": {
        if (activeReview !== undefined) activeReview.stage = "unconverged";
        renderer.refresh();
        break;
      }
      case "review.failed": {
        if (activeReview !== undefined) activeReview.stage = "failed";
        renderer.refresh();
        break;
      }
    }
  });

  const readlineOutput = new PassThrough();
  (readlineOutput as unknown as { isTTY: boolean }).isTTY = interactive;
  Object.defineProperty(readlineOutput, "columns", { get: () => output.columns });
  Object.defineProperty(readlineOutput, "rows", { get: () => output.rows });
  readlineOutput.setEncoding("utf8");
  let readlineOutputMuted = false;
  let bufferedReadlineOutput = "";
  readlineOutput.on("data", (chunk: string) => {
    if (readlineOutputMuted) bufferedReadlineOutput += chunk;
    else output.write(chunk);
  });
  const rl = createInterface({
    input,
    output: readlineOutput as unknown as NodeJS.WriteStream,
    terminal: interactive,
    historySize: 100,
  });

  const showPrompt = (): void => {
    if (exiting || inputClosed) return;
    rl.setPrompt(renderer.promptText());
    rl.prompt();
  };

  const processLine = async (text: string): Promise<void> => {
    readlineOutputMuted = true;
    renderer.clearPromptLine();
    busy = true;
    busyText = "Coordinator is reading your request…";
    renderer.refresh();
    try {
      const reply = await conversation.handleMessage(text);
      if (exiting) return;
      busy = false;
      activeReview = undefined;
      renderer.refresh();
      renderer.printCoordinator("Coordinator", reply, "block");
    } catch (error) {
      if (exiting) return;
      busy = false;
      activeReview = undefined;
      renderer.refresh();
      const message = oneLine(error instanceof Error ? error.message : String(error));
      renderer.writeFormatted(`Request failed: ${escapeMarkdown(message)}`, "red");
    } finally {
      readlineOutputMuted = false;
      if (!exiting && !inputClosed) {
        if (bufferedReadlineOutput.length > 0) {
          const buffered = bufferedReadlineOutput;
          bufferedReadlineOutput = "";
          output.write(buffered);
        }
        showPrompt();
      } else {
        bufferedReadlineOutput = "";
      }
    }
  };

  const interrupt = (): void => {
    if (exiting) return;
    exiting = true;
    exitCode = 130;
    rl.close();
    resolveInterrupt(130);
  };

  rl.on("close", () => {
    inputClosed = true;
  });
  rl.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);

  showPrompt();
  try {
    const loop = (async (): Promise<number> => {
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
        if (exiting) break;
      }
      return exitCode;
    })();
    return await Promise.race([loop, interruptPromise]);
  } finally {
    process.off("SIGINT", interrupt);
    try {
      if (typeof conversation.close === "function") conversation.close();
    } catch {
      // Shutdown is best-effort: cleanup and the exit code must still complete.
    } finally {
      try {
        unsubscribe();
      } finally {
        renderer.dispose();
      }
    }
  }
}
