import { createHash, randomUUID } from "node:crypto";
import { isRecord, parseStringArrayJson } from "./json.ts";
import { MAX_REVIEWER_COUNT, isValidReviewerCount, type ModelProfile } from "./config.ts";
import { coordinatorInstructions, reviewInstructions, type SkillBundle } from "./skills.ts";
import { isWatchAction, parsePrUrl, type CheckRunEvidence, type PullEvidence } from "./github.ts";
import {
  COMMENT_REQUIRED_FIELDS,
  COMMENT_TEXT_FIELDS,
  CRITICALITY_VALUES,
  isCriticality,
  isNonEmptyCommentText,
  legacyCriticality,
  type Criticality,
  type ProposedInlineComment,
  type ProposedPrComment,
} from "./findings.ts";
import {
  ProviderError,
  completeGuarded,
  emptyUsage,
  type CompletionOptions,
  type Provider,
  type ProviderResult,
  type JsonSchema,
  type TokenUsage,
} from "./providers.ts";
import { StoreError, type Store, type CycleRecord, type ReviewerReportRecord } from "./store.ts";
import { NOOP_LOGGER, type Logger } from "./log.ts";
import type { ActivityEvent } from "./activity.ts";
import { estimateTokens } from "./context.ts";

export interface ReviewFinding {
  readonly id: string;
  readonly criticality: Criticality;
  readonly title: string;
  readonly explanation: string;
  readonly implications: string;
  readonly minimalFix: string;
  readonly path?: string;
  readonly line?: number;
  readonly side?: "RIGHT" | "LEFT";
  readonly evidence: readonly string[];
}

export interface ReviewReport {
  readonly assessment: "complete" | "incomplete";
  readonly gaps: readonly string[];
  readonly findings: readonly ReviewFinding[];
}

export interface SynthesisResult {
  readonly summary: string;
  readonly inlineComments: readonly ProposedInlineComment[];
  readonly prComments: readonly ProposedPrComment[];
}

export type Verdict = "approve" | "comment";

export interface DerivedVerdict {
  readonly complete: boolean;
  readonly blocking: boolean;
  readonly verdict: Verdict;
}

export class ReviewValidationError extends Error {
  constructor(message: string) {
    super(`report_invalid: ${message}`);
    this.name = "ReviewValidationError";
  }
}

const MAX_ACTIVITY_FILE_NAMES = 20;

function textMetadata(text: string): { readonly chars: number; readonly hash: string } {
  return {
    chars: text.length,
    hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

const investigationRule =
  "Complete the investigation in this phase using the pinned evidence; never ask the developer or reader to investigate a root cause, reproduce to discover it, triage, or determine whether a suspected cause is real (concrete code instructions like 'check whether the input is empty before parsing' are valid). State the investigated conclusion and a concrete fix, or record an explicit gap rather than shifting investigation to someone else.";

function phaseDeltaHandler(
  onPhase: (phase: "thinking" | "streaming_response") => void,
): NonNullable<CompletionOptions["onDelta"]> {
  let lastPhase: "thinking" | "streaming_response" | undefined;
  return (delta) => {
    const nextPhase = delta.kind === "reasoning" ? "thinking" : "streaming_response";
    if (nextPhase === lastPhase) return;
    lastPhase = nextPhase;
    onPhase(nextPhase);
  };
}

const commentProperties = {
  criticality: { type: "string", enum: CRITICALITY_VALUES },
  title: { type: "string", minLength: 1 },
  explanation: { type: "string", minLength: 1 },
  implications: { type: "string", minLength: 1 },
  minimalFix: { type: "string", minLength: 1 },
};

const REVIEWER_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["assessment", "gaps", "findings"],
  properties: {
    assessment: { type: "string", enum: ["complete", "incomplete"] },
    gaps: { type: "array", items: { type: "string" } },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", ...COMMENT_REQUIRED_FIELDS, "evidence"],
        properties: {
          id: { type: "string", minLength: 1 },
          ...commentProperties,
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["RIGHT", "LEFT"] },
          evidence: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        },
      },
    },
  },
};

const commentSchema = {
  type: "object",
  additionalProperties: false,
  required: [...COMMENT_REQUIRED_FIELDS],
  properties: commentProperties,
};

const SYNTHESIS_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "inlineComments", "prComments"],
  properties: {
    summary: { type: "string" },
    prComments: { type: "array", items: commentSchema },
    inlineComments: {
      type: "array",
      items: {
        ...commentSchema,
        required: ["path", "line", "side", ...COMMENT_REQUIRED_FIELDS],
        properties: {
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["RIGHT", "LEFT"] },
          ...commentProperties,
        },
      },
    },
  },
};

const SATISFACTION_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["satisfied", "feedback", "reviewerRequests"],
  properties: {
    satisfied: { type: "boolean" },
    feedback: { type: "string" },
    reviewerRequests: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["slot", "request"],
        properties: {
          slot: { type: "integer", minimum: 1 },
          request: { type: "string" },
        },
      },
    },
  },
};

export interface SatisfactionDecision {
  readonly satisfied: boolean;
  readonly feedback: string;
  readonly reviewerRequests: readonly { readonly slot: number; readonly request: string }[];
}

function validateSatisfaction(raw: unknown, reviewerCount: number): SatisfactionDecision {
  if (!isRecord(raw)) throw new ReviewValidationError("satisfaction decision must be an object");
  if (typeof raw.satisfied !== "boolean") {
    throw new ReviewValidationError("satisfied must be a boolean");
  }
  if (typeof raw.feedback !== "string") {
    throw new ReviewValidationError("feedback must be a string");
  }
  const requestsRaw = raw.reviewerRequests === undefined ? [] : raw.reviewerRequests;
  if (!Array.isArray(requestsRaw)) {
    throw new ReviewValidationError("reviewerRequests must be an array");
  }
  const requests: { slot: number; request: string }[] = [];
  const seenSlots = new Set<number>();
  for (const item of requestsRaw) {
    if (!isRecord(item)) throw new ReviewValidationError("reviewer request must be an object");
    if (
      typeof item.slot !== "number" ||
      !Number.isSafeInteger(item.slot) ||
      item.slot <= 0 ||
      item.slot > reviewerCount
    ) {
      throw new ReviewValidationError("reviewer request slot must be within the reviewer count");
    }
    if (seenSlots.has(item.slot)) {
      throw new ReviewValidationError("duplicate reviewer request slot");
    }
    if (typeof item.request !== "string" || item.request.trim().length === 0) {
      throw new ReviewValidationError("reviewer request text is required");
    }
    if (item.request.trim().length > 2000) {
      throw new ReviewValidationError("reviewer request text exceeds 2000 characters");
    }
    seenSlots.add(item.slot);
    requests.push({ slot: item.slot, request: item.request.trim() });
  }
  const feedback = raw.feedback.trim();
  if (feedback.length > 20_000) {
    throw new ReviewValidationError("feedback exceeds 20000 characters");
  }
  if (raw.satisfied && (feedback.length > 0 || requests.length > 0)) {
    throw new ReviewValidationError("satisfied decision must have empty feedback and no reviewerRequests");
  }
  if (!raw.satisfied && feedback.length === 0 && requests.length === 0) {
    throw new ReviewValidationError("unsatisfied decision requires feedback or reviewerRequests");
  }
  return { satisfied: raw.satisfied, feedback, reviewerRequests: requests };
}

const delegationAction =
  "(?:investigate|triage|find\\s+out\\s+(?:whether|why)|determine\\s+(?:whether|if)|reproduce\\b)";
const delegatedInvestigationPattern = new RegExp(
  `\\bif\\s+(?:it|this|the\\s+[a-z]+)\\s+reproduces\\b|\\bplease\\s+(?:investigate|triage|find\\s+out\\s+(?:whether|why))\\b|\\b(?:reviewer|developer|reader|author|maintainer|operator|someone)\\s+(?:should|must|needs?\\s+to|need\\s+to)\\s+${delegationAction}\\b|\\byou\\s+(?:should|must|need\\s+to)\\s+(?:investigate|triage|find\\s+out\\s+(?:whether|why))|\\bask\\s+(?:the\\s+)?(?:developer|reviewer|author|reader|maintainer|operator)\\s+to\\s+${delegationAction}\\b|(?:^|[.!?]\\s+|\\n)\\s*investigate\\s+(?:why|whether|this|the)\\b`,
  "i",
);

function delegatedInvestigationField(comment: {
  readonly title?: string;
  readonly explanation?: string;
  readonly implications?: string;
  readonly minimalFix?: string;
}): string | undefined {
  return [comment.title, comment.explanation, comment.implications, comment.minimalFix].find(
    (text) => text !== undefined && delegatedInvestigationPattern.test(text),
  );
}

export function containsDelegatedInvestigation(comment: {
  readonly title?: string;
  readonly explanation?: string;
  readonly implications?: string;
  readonly minimalFix?: string;
}): boolean {
  return delegatedInvestigationField(comment) !== undefined;
}

function findDelegatedInvestigation(draft: SynthesisResult): string | undefined {
  for (const comment of [...draft.inlineComments, ...draft.prComments]) {
    const field = delegatedInvestigationField(comment);
    if (field !== undefined) return field;
  }
  return undefined;
}

function requireNonEmptyString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReviewValidationError(message);
  }
  return value;
}

const MAX_COMMENT_TITLE_LENGTH = 500;
const MAX_COMMENT_FIELD_LENGTH = 20_000;

function validateCommentFields(item: Record<string, unknown>, label: string): ProposedPrComment {
  if (!isCriticality(item.criticality)) {
    throw new ReviewValidationError(`${label} criticality is invalid`);
  }
  for (const field of COMMENT_TEXT_FIELDS) {
    if (!isNonEmptyCommentText(item[field])) {
      throw new ReviewValidationError(`${label} ${field} is required`);
    }
    const limit = field === "title" ? MAX_COMMENT_TITLE_LENGTH : MAX_COMMENT_FIELD_LENGTH;
    if ((item[field] as string).length > limit) {
      throw new ReviewValidationError(`${label} ${field} exceeds ${limit} characters`);
    }
  }
  return {
    criticality: item.criticality,
    title: item.title as string,
    explanation: item.explanation as string,
    implications: item.implications as string,
    minimalFix: item.minimalFix as string,
  };
}

export function validateReport(raw: unknown, options: { readonly allowLegacy?: boolean } = {}): ReviewReport {
  if (!isRecord(raw)) throw new ReviewValidationError("report must be an object");
  const assessment = raw.assessment;
  if (assessment !== "complete" && assessment !== "incomplete") {
    throw new ReviewValidationError("assessment must be complete or incomplete");
  }
  if (!Array.isArray(raw.gaps) || raw.gaps.some((gap) => typeof gap !== "string")) {
    throw new ReviewValidationError("gaps must be an array of strings");
  }
  const gaps = (raw.gaps as string[])
    .map((gap) => gap.trim())
    .filter((gap) => gap.length > 0);
  if (assessment === "complete" && gaps.length > 0) {
    if (options.allowLegacy !== true) {
      throw new ReviewValidationError("complete assessment must have empty gaps");
    }
    gaps.length = 0;
  }
  if (assessment === "incomplete" && gaps.length === 0) {
    throw new ReviewValidationError("incomplete assessment must name at least one gap");
  }
  if (!Array.isArray(raw.findings)) {
    throw new ReviewValidationError("findings must be an array");
  }
  const findings: ReviewFinding[] = [];
  for (const item of raw.findings) {
    if (!isRecord(item)) throw new ReviewValidationError("finding must be an object");
    const id = requireNonEmptyString(item.id, "finding id is required");
    const criticality =
      item.criticality ??
      (options.allowLegacy === true ? legacyCriticality(item.severity) : undefined);
    if (!isCriticality(criticality)) {
      throw new ReviewValidationError("finding criticality is invalid");
    }
    const legacyShape =
      options.allowLegacy === true &&
      item.criticality === undefined &&
      (item.severity !== undefined || item.body !== undefined);
    const title = requireNonEmptyString(item.title, "finding title is required");
    const explanation = requireNonEmptyString(
      item.explanation ?? (legacyShape ? item.body : undefined),
      "finding explanation is required",
    );
    const implications = requireNonEmptyString(
      item.implications ?? (legacyShape ? "Impact was not recorded by the reviewer." : undefined),
      "finding implications is required",
    );
    const minimalFix = requireNonEmptyString(
      item.minimalFix ?? (legacyShape ? "No minimal fix was recorded by the reviewer." : undefined),
      "finding minimalFix is required",
    );
    const evidence = item.evidence;
    if (
      !Array.isArray(evidence) ||
      evidence.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
      (evidence.length === 0 && options.allowLegacy !== true)
    ) {
      throw new ReviewValidationError("finding evidence must be a non-empty array of non-empty strings");
    }
    const path = item.path;
    const line = item.line;
    const side = item.side;
    if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
      throw new ReviewValidationError("finding path must be a non-empty string");
    }
    const normalizedPath = typeof path === "string" ? path.trim() : undefined;
    if (line !== undefined && (typeof line !== "number" || !Number.isInteger(line) || line <= 0)) {
      throw new ReviewValidationError("finding line must be a positive integer");
    }
    if (side !== undefined && side !== "RIGHT" && side !== "LEFT") {
      throw new ReviewValidationError("finding side must be RIGHT or LEFT");
    }
    findings.push({
      id,
      criticality,
      title,
      explanation,
      implications,
      minimalFix,
      evidence: evidence as string[],
      ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      ...(typeof line === "number" ? { line } : {}),
      ...(side === "RIGHT" || side === "LEFT" ? { side } : {}),
    });
  }
  return { assessment, gaps, findings };
}

function parseStoredReport(reportJson: string): unknown {
  try {
    return JSON.parse(reportJson);
  } catch {
    return reportJson;
  }
}

function previousReportPayload(reportJson: string | undefined): string {
  if (reportJson === undefined) return "{}";
  const parsed = parseStoredReport(reportJson);
  if (isRecord(parsed) && parsed.error !== undefined) {
    const previous =
      parsed.previous !== undefined
        ? parsed.previous
        : isRecord(parsed.raw)
          ? parsed.raw
          : undefined;
    return previous === undefined ? "{}" : JSON.stringify(previous);
  }
  return reportJson;
}

export function validateSynthesisDraft(raw: unknown): SynthesisResult {
  if (!isRecord(raw)) throw new ReviewValidationError("synthesis draft must be an object");
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
    throw new ReviewValidationError("synthesis summary must be non-empty");
  }
  if (raw.summary.length > MAX_COMMENT_FIELD_LENGTH) {
    throw new ReviewValidationError(`synthesis summary exceeds ${MAX_COMMENT_FIELD_LENGTH} characters`);
  }
  if (!Array.isArray(raw.inlineComments)) {
    throw new ReviewValidationError("inlineComments must be an array");
  }
  const inlineComments: ProposedInlineComment[] = [];
  for (const item of raw.inlineComments) {
    if (!isRecord(item)) throw new ReviewValidationError("inline comment must be an object");
    if (typeof item.path !== "string" || item.path.trim().length === 0) {
      throw new ReviewValidationError("inline comment path is required");
    }
    const path = item.path.trim();
    if (typeof item.line !== "number" || !Number.isInteger(item.line) || item.line <= 0) {
      throw new ReviewValidationError("inline comment line must be a positive integer");
    }
    if (item.side !== "RIGHT" && item.side !== "LEFT") {
      throw new ReviewValidationError("inline comment side must be RIGHT or LEFT");
    }
    inlineComments.push({
      path,
      line: item.line,
      side: item.side,
      ...validateCommentFields(item, "inline comment"),
    });
  }
  const prRaw = raw.prComments === undefined ? [] : raw.prComments;
  if (!Array.isArray(prRaw)) {
    throw new ReviewValidationError("prComments must be an array");
  }
  const prComments: ProposedPrComment[] = [];
  for (const item of prRaw) {
    if (!isRecord(item)) throw new ReviewValidationError("PR comment must be an object");
    prComments.push(validateCommentFields(item, "PR comment"));
  }
  return { summary: raw.summary.trim(), inlineComments, prComments };
}

export interface EvidenceCompleteness {
  readonly complete: boolean;
  readonly reasons: readonly string[];
}

function requiresLogEvidence(run: CheckRunEvidence): boolean {
  return (
    run.status === "completed" &&
    run.conclusion !== null &&
    run.conclusion !== "success" &&
    run.conclusion !== "cancelled" &&
    run.conclusion !== "neutral" &&
    run.conclusion !== "skipped"
  );
}

export function evaluateEvidenceCompleteness(evidence: PullEvidence): EvidenceCompleteness {
  const reasons: string[] = [];
  if (!evidence.filesComplete) reasons.push("files_incomplete");
  if (!evidence.discussionComplete) reasons.push("discussion_incomplete");
  if (evidence.ci !== undefined) {
    if (evidence.ci.status === "unavailable") {
      reasons.push(`ci_unavailable:${evidence.ci.error}`);
    } else {
      if (!evidence.ci.complete) reasons.push("ci_incomplete");
      if (!evidence.ci.statusesComplete) reasons.push("commit_statuses_incomplete");
      for (const run of evidence.ci.checkRuns) {
        if (run.status !== "completed" || run.conclusion === null) {
          reasons.push(`check_pending:${run.id}`);
        }
        if (run.annotationError !== undefined) {
          reasons.push(`annotation_error:${run.id}`);
        } else if (!run.annotationsComplete) {
          reasons.push(`annotation_incomplete:${run.id}`);
        }
        if (requiresLogEvidence(run)) {
          if (run.log.status === "unavailable") {
            reasons.push(`log_unavailable:${run.id}`);
          } else if (run.log.status === "not_attempted") {
            reasons.push(`log_not_attempted:${run.id}`);
          }
        }
      }
      for (const status of evidence.ci.statuses) {
        if (status.state === "pending") {
          reasons.push(`status_pending:${status.context}`);
        }
      }
    }
  }
  return { complete: reasons.length === 0, reasons };
}

export function deriveVerdict(
  reports: readonly ReviewReport[],
  options: {
    readonly evidenceComplete?: boolean;
    readonly permittedActions?: readonly string[];
  } = {},
): DerivedVerdict {
  const evidenceComplete = options.evidenceComplete !== false;
  const approvePermitted =
    options.permittedActions === undefined || options.permittedActions.includes("approve");
  const complete =
    evidenceComplete &&
    reports.length > 0 &&
    reports.every((report) => report.assessment === "complete");
  const blocking = reports.some((report) =>
    report.findings.some((finding) => finding.criticality === "critical"),
  );
  return {
    complete,
    blocking,
    verdict: complete && !blocking && approvePermitted ? "approve" : "comment",
  };
}

export function buildEvidenceText(evidence: PullEvidence): string {
  const lines: string[] = [];
  lines.push(`Repository: ${evidence.repoFullName}`);
  lines.push(`PR: #${evidence.number} — ${evidence.title}`);
  lines.push(`Author: ${evidence.userLogin}`);
  lines.push(`State: ${evidence.state}${evidence.draft ? " (draft)" : ""}${evidence.merged ? " (merged)" : ""}`);
  lines.push(`Head SHA: ${evidence.headSha}`);
  lines.push(`Base SHA (merge base not computed): ${evidence.mergeBaseSha}`);
  lines.push(`Comparison fingerprint: ${evidence.comparisonFingerprint}`);
  lines.push(`Files complete: ${String(evidence.filesComplete)}`);
  lines.push(`Discussion complete: ${String(evidence.discussionComplete)}`);
  lines.push(`Requested reviewers: ${evidence.requestedReviewers.join(", ") || "(none)"}`);
  lines.push(`Requested teams: ${evidence.requestedTeams.join(", ") || "(none)"}`);
  lines.push("");
  lines.push("PR description:");
  lines.push(evidence.body);
  lines.push("");
  lines.push("Changed files:");
  for (const file of evidence.files) {
    lines.push(`- ${file.filename} (${file.status}, +${file.additions}/-${file.deletions})`);
    if (file.patch !== undefined) lines.push(file.patch);
  }
  lines.push("");
  lines.push("Issue comments:");
  for (const item of evidence.issueComments) {
    lines.push(`- [${item.id}] ${item.author}: ${item.body}`);
  }
  lines.push("Review comments:");
  for (const item of evidence.reviewComments) {
    lines.push(`- [${item.id}] ${item.author}: ${item.body}`);
  }
  lines.push("Reviews:");
  for (const item of evidence.reviews) {
    lines.push(`- [${item.id}] ${item.author}: ${item.body}`);
  }
  lines.push("");
  lines.push("CI checks and commit statuses:");
  const ci = evidence.ci;
  if (ci === undefined) {
    lines.push("- CI evidence was not included.");
  } else if (ci.status === "unavailable") {
    lines.push(`- CI evidence unavailable (${ci.error}). Record this as a verification gap.`);
  } else {
    lines.push(
      `- Summary: ${ci.totalCount} check runs · ${ci.passedCount} passed · ${ci.failedCount} failed · ${ci.cancelledCount} cancelled · ${ci.pendingCount} pending · ${ci.skippedCount} skipped/neutral${ci.complete ? "" : " · listing incomplete"}${ci.statusesComplete ? "" : " · commit statuses incomplete"}`,
    );
    for (const run of ci.checkRuns) {
      const parts = [`- "${run.name}" — ${run.status}${run.conclusion === null ? "" : `/${run.conclusion}`}`];
      if (run.title !== undefined) parts.push(`title: ${run.title}`);
      if (run.summary !== undefined) parts.push(`summary: ${run.summary}`);
      if (run.text !== undefined) parts.push(`output: ${run.text}`);
      if (run.annotations.length > 0) {
        for (const annotation of run.annotations.slice(0, 10)) {
          const location = annotation.path === undefined ? "" : `${annotation.path}${annotation.startLine === undefined ? "" : `:${annotation.startLine}`} `;
          parts.push(
            `annotation[${annotation.annotationLevel ?? "unknown"}] ${location}${annotation.title ?? ""}: ${annotation.message}`,
          );
        }
        if (run.annotations.length > 10) {
          parts.push(`... (+${run.annotations.length - 10} more annotations)`);
        }
      }
      if (run.annotationError !== undefined) {
        parts.push(`annotations unavailable (${run.annotationError})`);
      } else if (!run.annotationsComplete) {
        parts.push("annotations incomplete");
      }
      if (run.log.status === "available") {
        parts.push(`log excerpt:\n${run.log.excerpt}`);
      } else if (requiresLogEvidence(run)) {
        if (run.log.status === "unavailable") {
          parts.push(`log excerpt unavailable (${run.log.error ?? "unknown error"})`);
        } else {
          parts.push("log excerpt not attempted (log budget exhausted or no job id)");
        }
      }
      parts.push(`details: ${run.detailsUrl ?? run.htmlUrl ?? "(none)"}`);
      lines.push(parts.join(" | "));
    }
    for (const status of ci.statuses) {
      lines.push(
        `- commit status ${status.context}: ${status.state}${status.description === undefined ? "" : ` — ${status.description}`}${status.targetUrl === undefined ? "" : ` (${status.targetUrl})`}`,
      );
    }
  }
  return lines.join("\n");
}

export interface ReviewGitHub {
  fetchEvidence(owner: string, repo: string, number: number): Promise<PullEvidence>;
}

export interface ReviewRunInput {
  readonly store: Store;
  readonly github: ReviewGitHub;
  readonly provider: Provider;
  readonly profile: ModelProfile;
  readonly apiKey: string;
  readonly skillBundle: SkillBundle;
  readonly reviewerCount: number;
  readonly prUrl: string;
  readonly configGeneration: number;
  readonly cycleId?: string;
  readonly watchId?: string;
  readonly activationId?: string;
  readonly permittedActions?: readonly string[];
  readonly executionEpoch?: string;
  readonly contextEpoch?: string;
  readonly contextRevision?: number;
  readonly logger?: Logger;
  readonly onActivity?: (event: ActivityEvent) => void;
}

export interface FrozenReviewResult {
  readonly summary: string;
  readonly prTitle: string;
  readonly inlineComments: readonly ProposedInlineComment[];
  readonly prComments: readonly ProposedPrComment[];
  readonly complete: boolean;
  readonly blocking: boolean;
  readonly verdict: Verdict;
  readonly evidenceIncomplete?: readonly string[];
  readonly followupRounds?: number;
}

export type ReviewFailureReason =
  | "synthesis_failed"
  | "synthesis_invalid"
  | "satisfaction_check_failed"
  | "satisfaction_invalid"
  | "review_not_satisfied"
  | "review_error";

export type ReviewRunResult =
  | {
      readonly status: "frozen";
      readonly cycle: CycleRecord;
      readonly reports: readonly ReviewerReportRecord[];
      readonly result: FrozenReviewResult;
      readonly reason?: never;
    }
  | {
      readonly status: "unconverged";
      readonly cycle: CycleRecord;
      readonly reports: readonly ReviewerReportRecord[];
      readonly reason: "missing_reviewer_reports";
      readonly result?: never;
    }
  | {
      readonly status: "failed";
      readonly cycle: CycleRecord;
      readonly reports: readonly ReviewerReportRecord[];
      readonly reason: ReviewFailureReason;
      readonly result?: never;
    };

export async function runReviewCycle(input: ReviewRunInput): Promise<ReviewRunResult> {
  if (!isValidReviewerCount(input.reviewerCount)) {
    throw new ReviewValidationError(`reviewerCount must be an integer between 1 and ${MAX_REVIEWER_COUNT}`);
  }
  const parsedUrl = parsePrUrl(input.prUrl);
  const cycleId = input.cycleId ?? randomUUID();
  const logger = (input.logger ?? NOOP_LOGGER).child({
    scope: "review",
    cycleId,
  });
  const emit = (event: ActivityEvent): void => {
    try {
      input.onActivity?.(event);
    } catch {
      // Progress listeners must never break the review.
    }
  };
  const startedAt = Date.now();
  logger.info("review.started", {
    repoFullName: parsedUrl.repoFullName,
    prNumber: parsedUrl.number,
    profile: input.profile,
    reviewerCount: input.reviewerCount,
    watchId: input.watchId,
    activationId: input.activationId,
  });
  emit({
    kind: "review.started",
    repoFullName: parsedUrl.repoFullName,
    prNumber: parsedUrl.number,
    profile: input.profile,
    reviewerCount: input.reviewerCount,
  });
  let evidence: PullEvidence;
  try {
    evidence = await input.github.fetchEvidence(parsedUrl.owner, parsedUrl.repo, parsedUrl.number);
  } catch (error) {
    logger.error("review.evidence_failed", {
      repoFullName: parsedUrl.repoFullName,
      prNumber: parsedUrl.number,
      ...(error instanceof Error ? { errorName: error.name } : {}),
      ...(typeof error === "object" && error !== null && "code" in error
        ? { errorCode: String((error as { code?: unknown }).code) }
        : {}),
    });
    emit({ kind: "review.failed" });
    throw error;
  }
  logger.debug("review.evidence_fetched", {
    repoFullName: parsedUrl.repoFullName,
    prNumber: parsedUrl.number,
    files: evidence.files.length,
    filesComplete: evidence.filesComplete,
    discussionComplete: evidence.discussionComplete,
    comparisonFingerprint: evidence.comparisonFingerprint,
  });
  emit({
    kind: "review.evidence_fetched",
    title: evidence.title,
    fileNames: evidence.files.slice(0, MAX_ACTIVITY_FILE_NAMES).map((file) => file.filename),
    files: evidence.files.length,
    filesComplete: evidence.filesComplete,
    discussionComplete: evidence.discussionComplete,
    issueComments: evidence.issueComments.length,
    reviewComments: evidence.reviewComments.length,
    reviews: evidence.reviews.length,
  });
  const executionEpoch = input.executionEpoch ?? `${cycleId}:exec:1`;
  const contextEpoch = input.contextEpoch ?? `${cycleId}:ctx:1`;
  const contextRevision = input.contextRevision ?? 0;
  const profileJson = JSON.stringify(input.profile);
  const store = input.store;
  store.createCycle({
    id: cycleId,
    repoFullName: parsedUrl.repoFullName,
    prNumber: parsedUrl.number,
    headSha: evidence.headSha,
    baseSha: evidence.baseSha,
    comparisonFingerprint: evidence.comparisonFingerprint,
    profileJson,
    configGeneration: input.configGeneration,
    executionEpoch,
    contextEpoch,
    contextRevision,
    status: "running",
    pinJson: JSON.stringify({
      repoFullName: parsedUrl.repoFullName,
      prNumber: parsedUrl.number,
      baseSha: evidence.baseSha,
      headSha: evidence.headSha,
      mergeBaseSha: evidence.mergeBaseSha,
      comparisonFingerprint: evidence.comparisonFingerprint,
    }),
    watchId: input.watchId,
    activationId: input.activationId,
  });

  try {
  const system = `${reviewInstructions(input.skillBundle)}\n\nYou are an independent reviewer. Return only JSON matching the reviewer schema. Findings must be evidence-backed. ${investigationRule} If assessment is "incomplete", gaps MUST contain at least one non-empty string naming each missing check or unavailable evidence; if assessment is "complete", gaps must be empty. Every finding must include non-empty criticality, title, explanation, implications, minimalFix and evidence.`;
  const evidenceText = buildEvidenceText(evidence);
  const estimatedInputTokens = estimateTokens(`${system}\n${evidenceText}`);
  const expectedSlots: number[] = [];
  for (let slot = 1; slot <= input.reviewerCount; slot += 1) expectedSlots.push(slot);

  const MAX_REVIEW_FOLLOWUPS = 2;

  const recordCall = (
    outcome: string,
    usage: TokenUsage,
    attemptNo: number,
    reviewerSlot?: number,
  ): void => {
    store.recordModelCall({
      cycleId,
      ...(reviewerSlot === undefined ? {} : { reviewerSlot }),
      profileJson,
      apiFamily: input.provider.capabilities.apiFamily,
      adapterContractVersion: input.provider.capabilities.adapterContractVersion,
      executionEpoch,
      contextEpoch,
      contextRevision,
      attemptNo,
      outcome,
      usageJson: JSON.stringify(usage),
    });
  };

  const providerCallFailure = (
    stage: "reviewer" | "synthesis" | "satisfaction",
    error: unknown,
    extra: Record<string, unknown> = {},
  ): ProviderResult => {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : String(error);
    logger.error("review.provider_call_threw", {
      stage,
      ...extra,
      ...(error instanceof Error ? { errorName: error.name } : {}),
      errorMessage: message,
    });
    const kind =
      error instanceof ProviderError
        ? error.code === "invalid_provider_response"
          ? ("incomplete" as const)
          : ("unsupported" as const)
        : ("transport_error" as const);
    return {
      kind,
      message: message.length > 0 ? message : "provider error",
      usage: emptyUsage(),
    };
  };

  const persistReport = (
    slot: number,
    round: number,
    status: string,
    reportJson: string,
    usageJson: string,
  ): void => {
    if (round === 0) {
      store.addReviewerReport(cycleId, slot, status, reportJson, usageJson);
      return;
    }
    try {
      store.replaceReviewerReport(cycleId, slot, status, reportJson, usageJson);
    } catch (error) {
      if (!(error instanceof StoreError) || error.code !== "store_not_found") throw error;
      store.addReviewerReport(cycleId, slot, status, reportJson, usageJson);
    }
  };

  const watchPermittedActions = (
    watchId: string | undefined,
    activationId: string | undefined,
  ): readonly string[] | undefined => {
    if (watchId === undefined) return activationId === undefined ? undefined : [];
    const watch = store.getWatch(watchId);
    if (watch === undefined || watch.state !== "active") return [];
    if (activationId === undefined) return [];
    const activation = store.getWatchActivation(activationId);
    if (
      activation === undefined ||
      activation.watchId !== watchId ||
      activation.state !== "active"
    ) {
      return [];
    }
    const parsed = parseStringArrayJson(watch.permittedActionsJson);
    return parsed?.filter(isWatchAction) ?? [];
  };

  const settleReviewerSlots = async (tasks: readonly Promise<void>[]): Promise<void> => {
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  };

  const requestReviewerFollowups = async (
    roundNumber: number,
    feedback: string,
    targets: ReadonlyMap<number, string>,
    reportBySlot: ReadonlyMap<number, ReviewerReportRecord>,
    reason?: string,
  ): Promise<void> => {
    const targetSlots = [...targets.keys()].sort((a, b) => a - b);
    emit({
      kind: "review.followup_requested",
      round: roundNumber,
      feedback,
      slots: targetSlots,
    });
    const feedbackMetadata = textMetadata(feedback);
    logger.info("review.followup_requested", {
      round: roundNumber,
      slots: targetSlots,
      ...(reason === undefined ? {} : { reason }),
      feedbackChars: feedbackMetadata.chars,
      feedbackHash: feedbackMetadata.hash,
    });
    await settleReviewerSlots(
      targetSlots.map(async (slot) => {
        try {
          await runReviewerSlot(slot, roundNumber, {
            feedback,
            request: targets.get(slot) ?? feedback,
            previousReport: previousReportPayload(reportBySlot.get(slot)?.reportJson),
          });
        } catch (error) {
          logger.warn("review.followup_failed", {
            slot,
            round: roundNumber,
            errorMessage: error instanceof Error ? error.message : "unexpected error",
          });
          throw error;
        }
      }),
    );
  };

  const runReviewerSlot = async (
    slot: number,
    round: number,
    followup?: {
      readonly feedback: string;
      readonly request: string;
      readonly previousReport: string;
    },
  ): Promise<void> => {
    const previousReportFields =
      followup === undefined ? {} : { previous: parseStoredReport(followup.previousReport) };
    emit({
      kind: "review.reviewer_started",
      slot,
      estimatedInputTokens,
      ...(round > 0 ? { round } : {}),
    });
    emit({ kind: "review.reviewer_activity", slot, phase: "preparing" });
    const reviewerSystem =
      round === 0
        ? system
        : `${system}\n\nThis is follow-up round ${round}. Revise your own previous report using the coordinator feedback. Do not assume other reviewers' reports. Return a complete JSON report matching the reviewer schema.`;
    const content =
      round === 0 || followup === undefined
        ? `Pull request evidence:\n${evidenceText}`
        : `Pull request evidence:\n${evidenceText}\n\nYour previous report (JSON):\n${followup.previousReport}\n\nCoordinator feedback:\n${followup.feedback}\n\nSpecific follow-up request:\n${followup.request}\n\nRevise your previous report and return a complete JSON report matching the reviewer schema.`;
    const request = {
      profile: input.profile,
      system: reviewerSystem,
      messages: [{ role: "user" as const, content }],
      jsonSchema: REVIEWER_JSON_SCHEMA,
    };
    const sessionId = `${cycleId}:reviewer:${slot}:round:${round}:${executionEpoch}:${contextEpoch}:${contextRevision}`;
    let result: ProviderResult;
    try {
      result = await completeGuarded(
        input.provider,
        request,
        input.apiKey,
        sessionId,
        (phase) => emit({ kind: "review.reviewer_activity", slot, phase }),
        {
          onDelta: phaseDeltaHandler((phase) =>
            emit({ kind: "review.reviewer_activity", slot, phase }),
          ),
          onCompactionUsage: (usage) => recordCall("compacted", usage, 1000 + (round + 1) * 100 + slot, slot),
        },
      );
    } catch (error) {
      result = providerCallFailure("reviewer", error, { slot, round });
    }
    if (result.kind !== "final") {
      logger.warn("review.reviewer_failed", {
        slot,
        round,
        outcome: result.kind,
        status: "status" in result ? result.status : undefined,
      });
    } else {
      logger.info("review.reviewer_returned", {
        slot,
        round,
        usageSource: result.usage.source,
        inputTokens: result.usage.input,
        outputTokens: result.usage.output,
      });
    }
    recordCall(result.kind, result.usage, round + 1, slot);
    if (result.kind !== "final") {
      persistReport(
        slot,
        round,
        "failed",
        JSON.stringify({
          error: result.kind,
          message: result.message,
          ...previousReportFields,
        }),
        JSON.stringify(result.usage),
      );
      emit({
        kind: "review.reviewer_completed",
        slot,
        total: input.reviewerCount,
        status: "failed",
        usage: result.usage,
        errorKind: result.kind,
        ...(round > 0 ? { round } : {}),
      });
      return;
    }
    emit({ kind: "review.reviewer_activity", slot, phase: "validating_report" });
    let validated: ReviewReport;
    try {
      validated = validateReport(result.parsed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "invalid report";
      logger.warn("review.report_invalid", { slot, round, errorMessage: message });
      persistReport(
        slot,
        round,
        "invalid",
        JSON.stringify({
          error: message,
          raw: result.parsed ?? null,
          ...previousReportFields,
        }),
        JSON.stringify(result.usage),
      );
      emit({
        kind: "review.reviewer_completed",
        slot,
        total: input.reviewerCount,
        status: "invalid",
        usage: result.usage,
        errorKind: "report_invalid",
        ...(round > 0 ? { round } : {}),
      });
      return;
    }
    persistReport(
      slot,
      round,
      "accepted",
      JSON.stringify(validated),
      JSON.stringify(result.usage),
    );
    const blocking = validated.findings.some((finding) => finding.criticality === "critical");
    emit({
      kind: "review.reviewer_completed",
      slot,
      total: input.reviewerCount,
      status: "accepted",
      assessment: validated.assessment,
      findings: validated.findings.length,
      gaps: validated.gaps.length,
      blocking,
      usage: result.usage,
      ...(round > 0 ? { round } : {}),
    });
  };

  await settleReviewerSlots(
    expectedSlots.map(async (slot) => {
      try {
        await runReviewerSlot(slot, 0);
      } catch (error) {
        logger.warn("review.reviewer_error", {
          slot,
          round: 0,
          errorMessage: error instanceof Error ? error.message : "unexpected error",
        });
        throw error;
      }
    }),
  );

  for (let round = 0; ; round += 1) {
    const reports = store.listReviewerReports(cycleId);
    logger.info("review.reviewers_completed", {
      round,
      expected: expectedSlots.length,
      reports: reports.map((report) => ({ slot: report.slot, status: report.status })),
    });
    const accepted = reports.filter((report) => report.status === "accepted");
    const acceptedSlots = new Set(accepted.map((report) => report.slot));
    const missingSlots = expectedSlots.filter((slot) => !acceptedSlots.has(slot));
    if (missingSlots.length > 0) {
      if (round >= MAX_REVIEW_FOLLOWUPS) {
        const resultJson = JSON.stringify({
          converged: false,
          acceptedSlots: [...acceptedSlots].sort((a, b) => a - b),
          missingSlots,
        });
        const cycle = store.updateCycleResult(cycleId, "unconverged", null, resultJson);
        logger.warn("review.unconverged", {
          round,
          acceptedSlots: [...acceptedSlots],
          missingSlots,
        });
        emit({ kind: "review.unconverged" });
        return { status: "unconverged", cycle, reports, reason: "missing_reviewer_reports" };
      }
      const reportBySlot = new Map(reports.map((record) => [record.slot, record]));
      const feedback =
        "One or more reviewer reports were missing, failed or invalid. Re-examine the pinned evidence and return a complete valid JSON report matching the reviewer schema.";
      const targets = new Map<number, string>();
      for (const slot of missingSlots) {
        const report = reportBySlot.get(slot);
        let errorMessage = report?.status ?? "missing report";
        if (report !== undefined) {
          try {
            const parsed = JSON.parse(report.reportJson) as { error?: unknown; message?: unknown };
            const parts = [parsed.error, parsed.message].filter((value): value is string => typeof value === "string");
            if (parts.length > 0) errorMessage = parts.join(": ");
          } catch {
            // Keep status as the error description.
          }
        }
        targets.set(
          slot,
          report?.status === "invalid"
            ? `Your previous report failed validation: ${errorMessage}. Return a complete corrected JSON report matching the reviewer schema; every finding must include id, criticality, title, explanation, implications, minimalFix and evidence as an array of strings, and any provided path must be a non-empty string.`
            : `Your previous review call did not produce an accepted report: ${errorMessage}. Retry the review of the pinned evidence and return a complete JSON report matching the reviewer schema.`,
        );
      }
      await requestReviewerFollowups(
        round + 1,
        feedback,
        targets,
        reportBySlot,
        "invalid_or_missing_reports",
      );
      continue;
    }

    const parsedReports = accepted.map((record) =>
      validateReport(JSON.parse(record.reportJson), { allowLegacy: true }),
    );
    const evidenceCompleteness = evaluateEvidenceCompleteness(evidence);
    const permittedActions =
      input.permittedActions ?? watchPermittedActions(input.watchId, input.activationId);
    const derived = deriveVerdict(parsedReports, {
      evidenceComplete: evidenceCompleteness.complete,
      ...(permittedActions === undefined ? {} : { permittedActions }),
    });
    const failReview = (reason: ReviewFailureReason, detail: Record<string, unknown>) => {
      const cycle = store.updateCycleResult(
        cycleId,
        "failed",
        null,
        JSON.stringify({ error: reason, ...detail }),
      );
      return { status: "failed" as const, cycle, reports, reason };
    };
    const synthesisRequest = {
      profile: input.profile,
      system: `${coordinatorInstructions(input.skillBundle)}\n\nYou are the coordinator synthesising validated independent reviewer reports for a single review cycle (round ${round}). Return only JSON matching the schema; every inline comment and PR-level comment must use the pinned evidence and include criticality, title, explanation, implications and minimalFix. Use prComments for findings without a changed-line anchor, especially CI failures not tied to a changed line. ${investigationRule}`,
      messages: [
        {
          role: "user" as const,
          content: `Evidence:\n${evidenceText}\n\nAccepted reviewer reports:\n${JSON.stringify(
            parsedReports,
            null,
            2,
          )}`,
        },
      ],
      jsonSchema: SYNTHESIS_JSON_SCHEMA,
    };
    const synthesisSessionId = `${cycleId}:synthesis:round:${round}:${executionEpoch}:${contextEpoch}:${contextRevision}`;
    emit({
      kind: "review.synthesis_started",
      reportCount: parsedReports.length,
      ...(round > 0 ? { round } : {}),
    });
    let synthesis: ProviderResult;
    try {
      synthesis = await completeGuarded(
        input.provider,
        synthesisRequest,
        input.apiKey,
        synthesisSessionId,
        (phase) => emit({ kind: "review.synthesis_activity", phase }),
        {
          onDelta: phaseDeltaHandler((phase) =>
            emit({ kind: "review.synthesis_activity", phase }),
          ),
          onCompactionUsage: (usage) => recordCall("compacted", usage, 1000 + (round + 1) * 100),
        },
      );
    } catch (error) {
      synthesis = providerCallFailure("synthesis", error, { round });
    }
    if (synthesis.kind !== "final") {
      logger.error("review.synthesis_failed", { round, outcome: synthesis.kind });
      emit({ kind: "review.failed" });
    }
    recordCall(synthesis.kind, synthesis.usage, round + 1);
    if (synthesis.kind !== "final") {
      return failReview("synthesis_failed", {
        detail: synthesis.kind,
        message: synthesis.message,
        round,
      });
    }
    let synthesisDraft: SynthesisResult;
    try {
      synthesisDraft = validateSynthesisDraft(synthesis.parsed);
    } catch (error) {
      emit({ kind: "review.failed" });
      return failReview("synthesis_invalid", {
        detail: error instanceof Error ? error.message : "invalid synthesis",
        round,
      });
    }
    emit({ kind: "review.synthesis_completed" });

    const satisfactionRequest = {
      profile: input.profile,
      system: `${coordinatorInstructions(input.skillBundle)}\n\nEvaluate whether the consolidated review below is satisfying and ready to publish. Check evidence coverage, required fields, criticality, anchoring, CI failures/root causes, investigated conclusions, and whether follow-up questions to reviewers are needed. Expect reviewers to have followed this rule: ${investigationRule} Reject any comment that delegates root-cause investigation to the developer/reader (e.g. "please investigate", "if it reproduces, investigate", "reviewer should determine whether the cause is real") or attributes a failure without investigating the available evidence; instead send targeted reviewerRequests to complete that investigation. If satisfied, return satisfied=true, empty feedback and reviewerRequests: []. If not, return satisfied=false with concise feedback and targeted reviewerRequests (slot and request) telling reviewers what to re-examine or improve. Return only JSON matching the satisfaction schema.`,
      messages: [
        {
          role: "user" as const,
          content: `Coordinator satisfaction input:\nEvidence and context:\n${evidenceText}\n\nReviewer reports on record:\n${JSON.stringify(parsedReports, null, 2)}\n\nConsolidated draft:\n${JSON.stringify(synthesisDraft, null, 2)}`,
        },
      ],
      jsonSchema: SATISFACTION_JSON_SCHEMA,
    };
    emit({ kind: "review.satisfaction_started" });
    const satisfactionSessionId = `${cycleId}:satisfaction:round:${round}:${executionEpoch}:${contextEpoch}:${contextRevision}`;
    let satisfactionResult: ProviderResult;
    try {
      satisfactionResult = await completeGuarded(
        input.provider,
        satisfactionRequest,
        input.apiKey,
        satisfactionSessionId,
        undefined,
        { onCompactionUsage: (usage) => recordCall("compacted", usage, round + 1) },
      );
    } catch (error) {
      satisfactionResult = providerCallFailure("satisfaction", error, { round });
    }
    recordCall(satisfactionResult.kind, satisfactionResult.usage, round + 1);
    if (satisfactionResult.kind !== "final") {
      logger.error("review.satisfaction_failed", { round, outcome: satisfactionResult.kind });
      emit({ kind: "review.failed" });
      return failReview("satisfaction_check_failed", {
        detail: satisfactionResult.kind,
        message: satisfactionResult.message,
        round,
      });
    }
    let decision: SatisfactionDecision;
    try {
      decision = validateSatisfaction(satisfactionResult.parsed, input.reviewerCount);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid satisfaction decision";
      logger.warn("review.satisfaction_invalid", { round, errorMessage: detail });
      emit({ kind: "review.failed" });
      return failReview("satisfaction_invalid", { detail, round });
    }
    const delegated = findDelegatedInvestigation(synthesisDraft);
    if (delegated !== undefined && decision.satisfied) {
      decision = {
        satisfied: false,
        feedback: `The draft delegates investigation instead of completing it (\"${delegated}\"). Reviewers must investigate using the pinned evidence and either state the concluded cause with a concrete fix or record an explicit gap.`,
        reviewerRequests: [],
      };
      const delegatedMetadata = textMetadata(delegated);
      logger.warn("review.satisfaction_delegated_investigation", {
        round,
        excerptChars: delegatedMetadata.chars,
        excerptHash: delegatedMetadata.hash,
      });
    }
    const checkedFeedbackMetadata = textMetadata(decision.feedback);
    logger.info("review.satisfaction_checked", {
      round,
      satisfied: decision.satisfied,
      feedbackChars: checkedFeedbackMetadata.chars,
      feedbackHash: checkedFeedbackMetadata.hash,
      requestedSlots: decision.reviewerRequests.map((request) => request.slot),
    });
    emit({ kind: "review.satisfaction_checked", satisfied: decision.satisfied });
    if (decision.satisfied) {
      const synthesisHasCritical = [...synthesisDraft.inlineComments, ...synthesisDraft.prComments].some(
        (comment) => comment.criticality === "critical",
      );
      const effectiveBlocking = derived.blocking || synthesisHasCritical;
      const effectiveVerdict: Verdict = synthesisHasCritical ? "comment" : derived.verdict;
      const result = {
        summary: synthesisDraft.summary,
        prTitle: evidence.title,
        inlineComments: synthesisDraft.inlineComments,
        prComments: synthesisDraft.prComments,
        complete: derived.complete,
        blocking: effectiveBlocking,
        verdict: effectiveVerdict,
        ...(evidenceCompleteness.reasons.length === 0
          ? {}
          : { evidenceIncomplete: evidenceCompleteness.reasons }),
        ...(round > 0 ? { followupRounds: round } : {}),
      };
      const cycle = store.updateCycleResult(
        cycleId,
        "frozen",
        effectiveVerdict,
        JSON.stringify(result),
      );
      logger.info("review.frozen", {
        verdict: effectiveVerdict,
        complete: derived.complete,
        blocking: effectiveBlocking,
        ...(evidenceCompleteness.reasons.length === 0
          ? {}
          : { evidenceIncomplete: evidenceCompleteness.reasons }),
        inlineComments: result.inlineComments.length,
        followupRounds: round,
        elapsedMs: Date.now() - startedAt,
      });
      emit({ kind: "review.frozen" });
      return { status: "frozen", cycle, reports, result };
    }
    if (round >= MAX_REVIEW_FOLLOWUPS) {
      const notSatisfiedFeedbackMetadata = textMetadata(decision.feedback);
      logger.warn("review.not_satisfied", {
        round,
        feedbackChars: notSatisfiedFeedbackMetadata.chars,
        feedbackHash: notSatisfiedFeedbackMetadata.hash,
        maxFollowups: MAX_REVIEW_FOLLOWUPS,
      });
      emit({ kind: "review.failed" });
      return failReview("review_not_satisfied", {
        feedback: decision.feedback,
        rounds: round,
      });
    }
    const feedback = decision.feedback.length > 0 ? decision.feedback : "Coordinator requested a more complete review.";
    const targets = new Map<number, string>();
    for (const request of decision.reviewerRequests) {
      targets.set(request.slot, request.request);
    }
    if (targets.size === 0) {
      for (const slot of expectedSlots) targets.set(slot, feedback);
    }
    const reportBySlot = new Map(reports.map((record) => [record.slot, record]));
    await requestReviewerFollowups(round + 1, feedback, targets, reportBySlot);
  }
  } catch (error) {
    logger.error("review.unexpected_error", {
      errorMessage: error instanceof Error ? error.message : "unexpected error",
    });
    emit({ kind: "review.failed" });
    let cycle: CycleRecord;
    try {
      cycle = store.updateCycleResult(
        cycleId,
        "failed",
        null,
        JSON.stringify({
          error: "review_error",
          detail: error instanceof Error ? error.message : "unexpected error",
        }),
      );
    } catch {
      throw error;
    }
    let reports: readonly ReviewerReportRecord[] = [];
    try {
      reports = store.listReviewerReports(cycleId);
    } catch {
      // Return whatever was already read; the cycle failure state is persisted.
    }
    return { status: "failed", cycle, reports, reason: "review_error" };
  }
}
