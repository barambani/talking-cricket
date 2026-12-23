import { randomUUID } from "node:crypto";
import type { ModelProfile } from "./config.ts";
import { reviewInstructions, type SkillBundle } from "./skills.ts";
import { parsePrUrl, type InlineDraft, type PullEvidence } from "./github.ts";
import { completeGuarded, type Provider, type JsonSchema } from "./providers.ts";
import type { Store, CycleRecord, ReviewerReportRecord } from "./store.ts";
import type { ReviewDraft } from "./publisher.ts";
import { NOOP_LOGGER, type Logger } from "./log.ts";

export type FindingSeverity = "blocker" | "important" | "medium" | "nice" | "nit";

export interface ReviewFinding {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly body: string;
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
  readonly inlineComments: readonly InlineDraft[];
}

export type Verdict = "approve" | "comment";

export interface DerivedVerdict {
  readonly complete: boolean;
  readonly blocking: boolean;
  readonly verdict: Verdict;
}

export class ReviewValidationError extends Error {
  readonly code = "report_invalid" as const;

  constructor(message: string) {
    super(`report_invalid: ${message}`);
    this.name = "ReviewValidationError";
  }
}

const severities = new Set<FindingSeverity>(["blocker", "important", "medium", "nice", "nit"]);

export const REVIEWER_JSON_SCHEMA: JsonSchema = {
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
        required: ["id", "severity", "title", "body", "evidence"],
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["blocker", "important", "medium", "nice", "nit"] },
          title: { type: "string" },
          body: { type: "string" },
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["RIGHT", "LEFT"] },
          evidence: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

export const SYNTHESIS_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "inlineComments"],
  properties: {
    summary: { type: "string" },
    inlineComments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "side", "body"],
        properties: {
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["RIGHT", "LEFT"] },
          body: { type: "string" },
        },
      },
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateReport(raw: unknown): ReviewReport {
  if (!isRecord(raw)) throw new ReviewValidationError("report must be an object");
  const assessment = raw.assessment;
  if (assessment !== "complete" && assessment !== "incomplete") {
    throw new ReviewValidationError("assessment must be complete or incomplete");
  }
  if (!Array.isArray(raw.gaps) || raw.gaps.some((gap) => typeof gap !== "string")) {
    throw new ReviewValidationError("gaps must be an array of strings");
  }
  const gaps = raw.gaps as string[];
  if (assessment === "incomplete" && gaps.every((gap) => gap.trim().length === 0)) {
    throw new ReviewValidationError("incomplete assessment requires explicit gaps");
  }
  if (!Array.isArray(raw.findings)) {
    throw new ReviewValidationError("findings must be an array");
  }
  const findings: ReviewFinding[] = [];
  for (const item of raw.findings) {
    if (!isRecord(item)) throw new ReviewValidationError("finding must be an object");
    const id = item.id;
    const severity = item.severity;
    const title = item.title;
    const body = item.body;
    const evidence = item.evidence;
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new ReviewValidationError("finding id is required");
    }
    if (typeof severity !== "string" || !severities.has(severity as FindingSeverity)) {
      throw new ReviewValidationError("finding severity is invalid");
    }
    if (typeof title !== "string" || typeof body !== "string") {
      throw new ReviewValidationError("finding title and body must be strings");
    }
    if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) {
      throw new ReviewValidationError("finding evidence must be an array of strings");
    }
    const path = item.path;
    const line = item.line;
    const side = item.side;
    if (path !== undefined && (typeof path !== "string" || path.length === 0)) {
      throw new ReviewValidationError("finding path must be a non-empty string");
    }
    if (line !== undefined && (typeof line !== "number" || !Number.isInteger(line) || line <= 0)) {
      throw new ReviewValidationError("finding line must be a positive integer");
    }
    if (side !== undefined && side !== "RIGHT" && side !== "LEFT") {
      throw new ReviewValidationError("finding side must be RIGHT or LEFT");
    }
    findings.push({
      id,
      severity: severity as FindingSeverity,
      title,
      body,
      evidence: evidence as string[],
      ...(typeof path === "string" ? { path } : {}),
      ...(typeof line === "number" ? { line } : {}),
      ...(side === "RIGHT" || side === "LEFT" ? { side } : {}),
    });
  }
  return { assessment, gaps, findings };
}

export function validateSynthesisDraft(raw: unknown): SynthesisResult {
  if (!isRecord(raw)) throw new ReviewValidationError("synthesis draft must be an object");
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
    throw new ReviewValidationError("synthesis summary must be non-empty");
  }
  if (!Array.isArray(raw.inlineComments)) {
    throw new ReviewValidationError("inlineComments must be an array");
  }
  const inlineComments: InlineDraft[] = [];
  for (const item of raw.inlineComments) {
    if (!isRecord(item)) throw new ReviewValidationError("inline comment must be an object");
    if (typeof item.path !== "string" || item.path.trim().length === 0) {
      throw new ReviewValidationError("inline comment path is required");
    }
    if (typeof item.line !== "number" || !Number.isInteger(item.line) || item.line <= 0) {
      throw new ReviewValidationError("inline comment line must be a positive integer");
    }
    if (item.side !== "RIGHT" && item.side !== "LEFT") {
      throw new ReviewValidationError("inline comment side must be RIGHT or LEFT");
    }
    if (typeof item.body !== "string" || item.body.trim().length === 0) {
      throw new ReviewValidationError("inline comment body is required");
    }
    inlineComments.push({
      path: item.path,
      line: item.line,
      side: item.side,
      body: item.body,
    });
  }
  return { summary: raw.summary, inlineComments };
}

export function deriveVerdict(reports: readonly ReviewReport[]): DerivedVerdict {
  const complete = reports.every((report) => report.assessment === "complete");
  const blocking = reports.some((report) =>
    report.findings.some((finding) => finding.severity === "blocker"),
  );
  return {
    complete,
    blocking,
    verdict: complete && !blocking ? "approve" : "comment",
  };
}

export function buildEvidenceText(evidence: PullEvidence): string {
  const lines: string[] = [];
  lines.push(`Repository: ${evidence.repoFullName}`);
  lines.push(`PR: #${evidence.number} — ${evidence.title}`);
  lines.push(`Author: ${evidence.userLogin}`);
  lines.push(`State: ${evidence.state}${evidence.draft ? " (draft)" : ""}${evidence.merged ? " (merged)" : ""}`);
  lines.push(`Base SHA: ${evidence.baseSha}`);
  lines.push(`Head SHA: ${evidence.headSha}`);
  lines.push(`Merge base SHA: ${evidence.mergeBaseSha}`);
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
  readonly executionEpoch?: string;
  readonly contextEpoch?: string;
  readonly contextRevision?: number;
  readonly logger?: Logger;
}

export interface ReviewRunResult {
  readonly status: "frozen" | "unconverged" | "failed";
  readonly cycle: CycleRecord;
  readonly reports: readonly ReviewerReportRecord[];
  readonly draft?: ReviewDraft;
  readonly result?: {
    readonly summary: string;
    readonly inlineComments: readonly InlineDraft[];
    readonly complete: boolean;
    readonly blocking: boolean;
    readonly verdict: Verdict;
  };
  readonly reason?: string;
}

export async function runReviewCycle(input: ReviewRunInput): Promise<ReviewRunResult> {
  const parsedUrl = parsePrUrl(input.prUrl);
  const cycleId = input.cycleId ?? randomUUID();
  const logger = (input.logger ?? NOOP_LOGGER).child({
    scope: "review",
    cycleId,
  });
  logger.info("review.started", {
    repoFullName: parsedUrl.repoFullName,
    prNumber: parsedUrl.number,
    profile: input.profile,
    reviewerCount: input.reviewerCount,
    watchId: input.watchId,
    activationId: input.activationId,
  });
  let evidence: PullEvidence;
  try {
    evidence = await input.github.fetchEvidence(parsedUrl.owner, parsedUrl.repo, parsedUrl.number);
  } catch (error) {
    logger.error("review.evidence_failed", {
      repoFullName: parsedUrl.repoFullName,
      prNumber: parsedUrl.number,
      ...(error instanceof Error ? { errorName: error.name } : {}),
      ...("code" in (error as object) ? { errorCode: String((error as { code?: unknown }).code) } : {}),
    });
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

  const system = `${reviewInstructions(input.skillBundle)}\n\nYou are an independent reviewer. Return only JSON matching the reviewer schema. Findings must be evidence-backed; list gaps when the assessment is incomplete.`;
  const evidenceText = buildEvidenceText(evidence);
  const expectedSlots: number[] = [];
  for (let slot = 1; slot <= input.reviewerCount; slot += 1) expectedSlots.push(slot);

  for (const slot of expectedSlots) {
    const request = {
      profile: input.profile,
      system,
      messages: [{ role: "user" as const, content: `Pull request evidence:\n${evidenceText}` }],
      jsonSchema: REVIEWER_JSON_SCHEMA,
    };
    const sessionId = `${cycleId}:reviewer:${slot}:${executionEpoch}:${contextEpoch}:${contextRevision}`;
    const result = await completeGuarded(input.provider, request, input.apiKey, sessionId);
    if (result.kind !== "final") {
      logger.warn("review.reviewer_failed", {
        slot,
        outcome: result.kind,
        status: "status" in result ? result.status : undefined,
      });
    } else {
      logger.info("review.reviewer_returned", {
        slot,
        usageSource: result.usage.source,
        inputTokens: result.usage.input,
        outputTokens: result.usage.output,
      });
    }
    store.recordModelCall({
      cycleId,
      reviewerSlot: slot,
      profileJson,
      apiFamily: input.provider.capabilities.apiFamily,
      adapterContractVersion: input.provider.capabilities.adapterContractVersion,
      executionEpoch,
      contextEpoch,
      contextRevision,
      attemptNo: 1,
      outcome: result.kind,
      usageJson: JSON.stringify(result.usage),
    });
    if (result.kind !== "final") {
      store.addReviewerReport(
        cycleId,
        slot,
        "failed",
        JSON.stringify({ error: result.kind, message: result.message }),
        JSON.stringify(result.usage),
      );
      continue;
    }
    try {
      const validated = validateReport(result.parsed);
      store.addReviewerReport(
        cycleId,
        slot,
        "accepted",
        JSON.stringify(validated),
        JSON.stringify(result.usage),
      );
    } catch (error) {
      store.addReviewerReport(
        cycleId,
        slot,
        "invalid",
        JSON.stringify({ error: error instanceof Error ? error.message : "invalid report" }),
        JSON.stringify(result.usage),
      );
    }
  }

  const reports = store.listReviewerReports(cycleId);
  logger.info("review.reviewers_completed", {
    expected: expectedSlots.length,
    reports: reports.map((report) => ({ slot: report.slot, status: report.status })),
  });
  const accepted = reports.filter((report) => report.status === "accepted");
  const acceptedSlots = new Set(accepted.map((report) => report.slot));
  const missingSlots = expectedSlots.filter((slot) => !acceptedSlots.has(slot));
  if (missingSlots.length > 0) {
    const resultJson = JSON.stringify({
      converged: false,
      acceptedSlots: [...acceptedSlots].sort((a, b) => a - b),
      missingSlots,
    });
    const cycle = store.updateCycleResult(cycleId, "unconverged", null, resultJson);
    logger.warn("review.unconverged", {
      acceptedSlots: [...acceptedSlots],
      missingSlots,
    });
    return { status: "unconverged", cycle, reports, reason: "missing_reviewer_reports" };
  }

  const parsedReports = accepted.map((record) => validateReport(JSON.parse(record.reportJson)));
  const derived = deriveVerdict(parsedReports);
  const synthesisRequest = {
    profile: input.profile,
    system:
      "You are the coordinator synthesising validated independent reviewer reports. Do not invent findings. Produce a concise review summary and inline comments anchored to changed lines. Return only JSON matching the schema.",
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
  const synthesisSessionId = `${cycleId}:synthesis:${executionEpoch}:${contextEpoch}:${contextRevision}`;
  const synthesis = await completeGuarded(input.provider, synthesisRequest, input.apiKey, synthesisSessionId);
  if (synthesis.kind !== "final") {
    logger.error("review.synthesis_failed", { outcome: synthesis.kind });
  }
  store.recordModelCall({
    cycleId,
    profileJson,
    apiFamily: input.provider.capabilities.apiFamily,
    adapterContractVersion: input.provider.capabilities.adapterContractVersion,
    executionEpoch,
    contextEpoch,
    contextRevision,
    attemptNo: 1,
    outcome: synthesis.kind,
    usageJson: JSON.stringify(synthesis.usage),
  });
  if (synthesis.kind !== "final") {
    const cycle = store.updateCycleResult(
      cycleId,
      "failed",
      null,
      JSON.stringify({ error: "synthesis_failed", detail: synthesis.kind }),
    );
    return { status: "failed", cycle, reports, reason: "synthesis_failed" };
  }
  let synthesisDraft: SynthesisResult;
  try {
    synthesisDraft = validateSynthesisDraft(synthesis.parsed);
  } catch (error) {
    const cycle = store.updateCycleResult(
      cycleId,
      "failed",
      null,
      JSON.stringify({
        error: "synthesis_invalid",
        detail: error instanceof Error ? error.message : "invalid synthesis",
      }),
    );
    return { status: "failed", cycle, reports, reason: "synthesis_invalid" };
  }
  const result = {
    summary: synthesisDraft.summary,
    inlineComments: synthesisDraft.inlineComments,
    complete: derived.complete,
    blocking: derived.blocking,
    verdict: derived.verdict,
  };
  const cycle = store.updateCycleResult(
    cycleId,
    "frozen",
    derived.verdict,
    JSON.stringify(result),
  );
  logger.info("review.frozen", {
    verdict: derived.verdict,
    complete: derived.complete,
    blocking: derived.blocking,
    inlineComments: result.inlineComments.length,
  });
  return {
    status: "frozen",
    cycle,
    reports,
    result,
    draft: {
      summary: result.summary,
      inlineComments: result.inlineComments,
      complete: result.complete,
      blocking: result.blocking,
    },
  };
}
