import { createHash } from "node:crypto";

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
  return legacyCriticalityMap[value] ?? value;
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

export function renderCommentBody(comment: ProposedPrComment): string {
  return [
    `**${criticalityLabel(comment.criticality)} — ${comment.title}**`,
    "",
    "**Explanation:**",
    "",
    comment.explanation,
    "",
    "**If unresolved:**",
    "",
    comment.implications,
    "",
    "**Minimal proposed fix:**",
    "",
    comment.minimalFix,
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

export function markdownLink(label: string, url: string): string {
  const escaped = label.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
  return `[${escaped}](${url})`;
}
