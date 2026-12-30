import { createHash } from "node:crypto";

const formatControlPattern =
  /[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

export function sanitizeDisplayText(value: string): string {
  return value.replace(/\u0085/g, " ").replace(formatControlPattern, "");
}

export type Criticality = "critical" | "important" | "medium" | "minor" | "nitpick";

export const CRITICALITY_VALUES: readonly Criticality[] = [
  "critical",
  "important",
  "medium",
  "minor",
  "nitpick",
];

const criticalityLabels: Readonly<Record<Criticality, string>> = {
  critical: "Critical",
  important: "Important",
  medium: "Medium",
  minor: "Minor",
  nitpick: "Nice to have / nitpick",
};

const criticalitySet: ReadonlySet<string> = new Set(CRITICALITY_VALUES);

export function isCriticality(value: unknown): value is Criticality {
  return typeof value === "string" && criticalitySet.has(value);
}

const legacyCriticalityMap: Readonly<Record<string, string>> = {
  blocker: "critical",
  important: "important",
  medium: "medium",
  nice: "minor",
  nit: "nitpick",
};

export function legacyCriticality(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (!Object.hasOwn(legacyCriticalityMap, value)) return value;
  const mapped = legacyCriticalityMap[value];
  return mapped ?? value;
}

export function criticalityLabel(criticality: Criticality): string {
  return criticalityLabels[criticality];
}

export const COMMENT_REQUIRED_FIELDS = [
  "criticality",
  "title",
  "explanation",
  "implications",
  "minimalFix",
] as const;

export const COMMENT_TEXT_FIELDS = ["title", "explanation", "implications", "minimalFix"] as const;

export function isNonEmptyCommentText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface ProposedPrComment {
  readonly criticality: Criticality;
  readonly title: string;
  readonly explanation: string;
  readonly implications: string;
  readonly minimalFix: string;
}

export type ProposedInlineComment = ProposedPrComment & {
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT" | "LEFT";
};

function sanitizePostedTitle(value: string): string {
  return sanitizeDisplayText(value)
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim();
}

function sanitizePostedBody(value: string): string {
  return sanitizeDisplayText(value)
    .replace(/[\u2028\u2029]/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .split("\n")
    .map((line) => (line.trim() === "---" ? `\\${line}` : line))
    .join("\n");
}

export function renderCommentBody(comment: ProposedPrComment): string {
  return [
    `**${criticalityLabel(comment.criticality)} — ${sanitizePostedTitle(comment.title)}**`,
    "",
    "**Explanation:**",
    "",
    sanitizePostedBody(comment.explanation),
    "",
    "**If unresolved:**",
    "",
    sanitizePostedBody(comment.implications),
    "",
    "**Minimal proposed fix:**",
    "",
    sanitizePostedBody(comment.minimalFix),
  ].join("\n");
}

export function prLink(repoFullName: string, prNumber: number): string {
  return `https://github.com/${repoFullName}/pull/${prNumber}`;
}

export function inlineCommentLink(input: {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT" | "LEFT";
}): string {
  const pathHash = createHash("sha256").update(input.path).digest("hex");
  const sideMarker = input.side === "LEFT" ? "L" : "R";
  return `https://github.com/${input.repoFullName}/pull/${input.prNumber}/files#diff-${pathHash}${sideMarker}${input.line}`;
}

function sanitizeInlineMarkdownText(text: string): string {
  return sanitizeDisplayText(text)
    .replace(/[\r\n\f\v\u2028\u2029]+/g, " ")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");
}

export function markdownLink(label: string, url: string): string {
  return `[${escapeMarkdown(label)}](${url})`;
}

export function escapeMarkdown(text: string): string {
  const sanitized = sanitizeInlineMarkdownText(text);
  if (sanitized.trim() === "---") return `\\${sanitized}`;
  return sanitized
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}
