import { isRecord } from "./json.ts";
import { createHash, randomUUID } from "node:crypto";
import type { CycleRecord, Store, WriteIntentMode, WriteIntentRecord } from "./store.ts";
import { GitHubError, type InlineDraft, type MarkerMatch, type PullEvidence } from "./github.ts";
import { NOOP_LOGGER, type Logger } from "./log.ts";
import {
  COMMENT_TEXT_FIELDS,
  isCriticality,
  isNonEmptyCommentText,
  renderCommentBody,
  type ProposedInlineComment,
  type ProposedPrComment,
} from "./findings.ts";

export interface PublisherGitHub {
  fetchEvidence(owner: string, repo: string, number: number): Promise<PullEvidence>;
  createReview(
    owner: string,
    repo: string,
    number: number,
    input: {
      readonly commitId: string;
      readonly event: "COMMENT" | "APPROVE";
      readonly body: string;
      readonly comments: readonly InlineDraft[];
    },
  ): Promise<{ readonly id: string }>;
  createIssueComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
  ): Promise<{ readonly id: string }>;
  replyToReviewComment(
    owner: string,
    repo: string,
    number: number,
    commentId: string,
    body: string,
  ): Promise<{ readonly id: string }>;
  searchMarker(
    owner: string,
    repo: string,
    number: number,
    marker: string,
  ): Promise<readonly MarkerMatch[]>;
  resolveThread(threadNodeId: string, resolve: boolean): Promise<{ readonly id: string }>;
}

export interface ReviewDraft {
  readonly summary?: string;
  readonly inlineComments: readonly ProposedInlineComment[];
  readonly prComments: readonly ProposedPrComment[];
  readonly complete: boolean;
  readonly blocking: boolean;
}

export type PublishAuthority =
  | { readonly kind: "supervised"; readonly confirmationId?: string }
  | {
      readonly kind: "watch";
      readonly watchId: string;
      readonly activationId: string;
    };

export type PublisherErrorCode =
  | "confirmation_invalid"
  | "watch_inactive"
  | "unresolved_write_intent"
  | "invalid_payload"
  | "unsupported_action";

export class PublisherError extends Error {
  readonly code: PublisherErrorCode;

  constructor(code: PublisherErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "PublisherError";
    this.code = code;
  }
}

export interface ReviewPayload {
  readonly event: "COMMENT" | "APPROVE";
  readonly inlineComments: readonly ProposedInlineComment[];
  readonly prComments: readonly ProposedPrComment[];
}

export interface TargetRef {
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly headSha: string;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

export function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

export function markerFor(intentId: string): string {
  return `<!-- talking-cricket-intent:${intentId} -->`;
}

export function withMarker(body: string, marker: string): string {
  return body.includes(marker) ? body : `${body}\n\n${marker}`;
}

export function buildEvent(
  draft: Pick<ReviewDraft, "complete" | "blocking">,
  permittedActions: readonly string[],
): "COMMENT" | "APPROVE" {
  if (!draft.complete || draft.blocking) return "COMMENT";
  return permittedActions.includes("approve") ? "APPROVE" : "COMMENT";
}

export function reviewPayload(
  draft: ReviewDraft,
  permittedActions: readonly string[],
): ReviewPayload {
  return {
    event: buildEvent(draft, permittedActions),
    inlineComments: draft.inlineComments,
    prComments: draft.prComments,
  };
}

function invalidCommentFields(comment: unknown): boolean {
  if (!isRecord(comment) || !isCriticality(comment.criticality)) return true;
  return COMMENT_TEXT_FIELDS.some((key) => !isNonEmptyCommentText(comment[key]));
}

export function validateDraftShape(draft: ReviewDraft): void {
  if (!Array.isArray(draft.prComments)) {
    throw new PublisherError("invalid_payload", "prComments must be an array");
  }
  if (!Array.isArray(draft.inlineComments)) {
    throw new PublisherError("invalid_payload", "inlineComments must be an array");
  }
  for (const comment of draft.prComments) {
    if (invalidCommentFields(comment)) {
      throw new PublisherError(
        "invalid_payload",
        "PR comment requires criticality/title/explanation/implications/minimalFix",
      );
    }
  }
  for (const rawComment of draft.inlineComments) {
    if (
      !isRecord(rawComment) ||
      typeof rawComment.path !== "string" ||
      rawComment.path.trim().length === 0 ||
      typeof rawComment.line !== "number" ||
      !Number.isInteger(rawComment.line) ||
      rawComment.line <= 0 ||
      (rawComment.side !== "RIGHT" && rawComment.side !== "LEFT") ||
      invalidCommentFields(rawComment)
    ) {
      throw new PublisherError(
        "invalid_payload",
        "inline comment requires path/line/side and criticality/title/explanation/implications/minimalFix",
      );
    }
  }
}

function targetForCycle(cycle: CycleRecord): TargetRef {
  const [owner, repo] = cycle.repoFullName.split("/");
  if (owner === undefined || repo === undefined) {
    throw new PublisherError("invalid_payload", "cycle repository must be owner/repo");
  }
  return {
    owner,
    repo,
    repoFullName: cycle.repoFullName,
    number: cycle.prNumber,
    headSha: cycle.headSha,
  };
}

export function cyclePinDigest(cycle: CycleRecord): string {
  return createHash("sha256").update(cycle.pinJson).digest("hex");
}

export function createPublishConfirmation(
  store: Store,
  input: {
    readonly cycle: CycleRecord;
    readonly draft: ReviewDraft;
    readonly actingPrincipal: string;
    readonly permittedActions: readonly string[];
    readonly id?: string;
  },
): { readonly id: string; readonly payloadDigest: string; readonly pinDigest: string } {
  validateDraftShape(input.draft);
  const payload = reviewPayload(input.draft, input.permittedActions);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  const id = input.id ?? randomUUID();
  store.createConfirmation({
    id,
    kind: "publish_review",
    subjectJson: JSON.stringify({ cycleId: input.cycle.id, repoFullName: input.cycle.repoFullName, prNumber: input.cycle.prNumber }),
    version: 1,
    payloadDigest: digest,
    pinDigest,
    scopeJson: JSON.stringify({ permittedActions: input.permittedActions }),
    actingPrincipal: input.actingPrincipal,
  });
  return { id, payloadDigest: digest, pinDigest };
}

export interface SimpleActionPayload {
  readonly kind: "pr_comment" | "reply_comment";
  readonly body: string;
  readonly commentId: string | null;
}

export interface ThreadActionPayload {
  readonly threadNodeId: string;
  readonly resolve: boolean;
}

export function simpleActionPayload(input: {
  readonly kind: "pr_comment" | "reply_comment";
  readonly body: string;
  readonly commentId?: string;
}): SimpleActionPayload {
  return { kind: input.kind, body: input.body, commentId: input.commentId ?? null };
}

export function threadActionPayload(input: {
  readonly threadNodeId: string;
  readonly resolve: boolean;
}): ThreadActionPayload {
  return { threadNodeId: input.threadNodeId, resolve: input.resolve };
}

export function createSimpleActionConfirmation(
  store: Store,
  input: {
    readonly cycle: CycleRecord;
    readonly kind: "pr_comment" | "reply_comment";
    readonly body: string;
    readonly commentId?: string;
    readonly actingPrincipal: string;
    readonly id?: string;
  },
): { readonly id: string; readonly payloadDigest: string; readonly pinDigest: string } {
  if (input.body.trim().length === 0) throw new PublisherError("invalid_payload", "comment body is empty");
  if (input.kind === "reply_comment" && (input.commentId === undefined || input.commentId.trim().length === 0)) {
    throw new PublisherError("invalid_payload", "reply requires commentId");
  }
  const payload = simpleActionPayload(input);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  const id = input.id ?? randomUUID();
  store.createConfirmation({
    id,
    kind: "publish_review",
    subjectJson: JSON.stringify({ cycleId: input.cycle.id, action: input.kind }),
    version: 1,
    payloadDigest: digest,
    pinDigest,
    scopeJson: JSON.stringify({ kind: input.kind, commentId: input.commentId ?? null }),
    actingPrincipal: input.actingPrincipal,
  });
  return { id, payloadDigest: digest, pinDigest };
}

export function createThreadActionConfirmation(
  store: Store,
  input: {
    readonly cycle: CycleRecord;
    readonly threadNodeId: string;
    readonly resolve: boolean;
    readonly actingPrincipal: string;
    readonly id?: string;
  },
): { readonly id: string; readonly payloadDigest: string; readonly pinDigest: string } {
  if (input.threadNodeId.trim().length === 0) {
    throw new PublisherError("invalid_payload", "threadNodeId is required");
  }
  const payload = threadActionPayload(input);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  const id = input.id ?? randomUUID();
  store.createConfirmation({
    id,
    kind: "publish_review",
    subjectJson: JSON.stringify({ cycleId: input.cycle.id, action: "thread" }),
    version: 1,
    payloadDigest: digest,
    pinDigest,
    scopeJson: JSON.stringify({ threadNodeId: input.threadNodeId, resolve: input.resolve }),
    actingPrincipal: input.actingPrincipal,
  });
  return { id, payloadDigest: digest, pinDigest };
}

function notePublisherAuthFailure(store: Store, intent: WriteIntentRecord): void {
  const binding = store.getCredentialBinding(intent.credentialPointer, "github");
  if (binding !== undefined) {
    store.setCredentialBindingState(intent.credentialPointer, "github", "invalid");
  }
  store.invalidatePendingConfirmations();
}

function assertConfirmation(
  store: Store,
  input: {
    readonly confirmationId: string | undefined;
    readonly cycle: CycleRecord;
    readonly payloadDigest: string;
    readonly pinDigest: string;
    readonly actingPrincipal: string;
  },
): void {
  if (input.confirmationId === undefined) {
    throw new PublisherError("confirmation_invalid", "live publish requires a pending confirmation");
  }
  const confirmation = store.getConfirmation(input.confirmationId);
  if (
    confirmation === undefined ||
    confirmation.status !== "pending" ||
    confirmation.kind !== "publish_review" ||
    confirmation.payloadDigest !== input.payloadDigest ||
    confirmation.pinDigest !== input.pinDigest ||
    confirmation.actingPrincipal !== input.actingPrincipal
  ) {
    throw new PublisherError("confirmation_invalid", "confirmation is missing, stale or mismatched");
  }
  try {
    const subject = JSON.parse(confirmation.subjectJson) as { cycleId?: string };
    if (subject.cycleId !== input.cycle.id) {
      throw new PublisherError("confirmation_invalid", "confirmation targets a different cycle");
    }
  } catch (error) {
    if (error instanceof PublisherError) throw error;
    throw new PublisherError("confirmation_invalid", "confirmation subject is unreadable");
  }
  if (!store.consumeConfirmation(input.confirmationId)) {
    throw new PublisherError("confirmation_invalid", "confirmation was already consumed");
  }
}

function assertWatchAuthority(store: Store, authority: PublishAuthority): void {
  if (authority.kind !== "watch") return;
  const watch = store.getWatch(authority.watchId);
  const activation = store.getWatchActivation(authority.activationId);
  if (
    watch === undefined ||
    watch.state !== "active" ||
    activation === undefined ||
    activation.watchId !== watch.id ||
    activation.state !== "active"
  ) {
    throw new PublisherError("watch_inactive", "watch or activation is not active");
  }
}

function unresolvedConflict(
  store: Store,
  target: TargetRef,
  intentId: string,
): WriteIntentRecord | undefined {
  for (const intent of store.listUnresolvedWriteIntents()) {
    if (intent.id === intentId || intent.outcome !== "indeterminate") continue;
    try {
      const parsed = JSON.parse(intent.targetJson) as Partial<TargetRef>;
      if (
        parsed.owner === target.owner &&
        parsed.repo === target.repo &&
        parsed.number === target.number
      ) {
        return intent;
      }
    } catch {
      // Ignore unreadable historical target; it cannot prove a match.
    }
  }
  return undefined;
}

export function validLineNumbers(patch: string, side: "LEFT" | "RIGHT"): ReadonlySet<number> {
  const lines = new Set<number>();
  let oldLine = 0;
  let newLine = 0;
  const headerPattern = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  for (const line of patch.split("\n")) {
    const header = headerPattern.exec(line);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) {
      if (side === "RIGHT") lines.add(newLine);
      newLine += 1;
      continue;
    }
    if (line.startsWith("-")) {
      if (side === "LEFT") lines.add(oldLine);
      oldLine += 1;
      continue;
    }
    if (side === "RIGHT") lines.add(newLine);
    else lines.add(oldLine);
    oldLine += 1;
    newLine += 1;
  }
  return lines;
}

export function validateInlineAnchors(
  comments: readonly { readonly path: string; readonly line: number; readonly side: "RIGHT" | "LEFT" }[],
  evidence: PullEvidence,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (comments.length === 0) return { ok: true };
  if (!evidence.filesComplete) return { ok: false, reason: "files_incomplete" };
  const files = new Map(evidence.files.map((file) => [file.filename, file]));
  for (const comment of comments) {
    const file = files.get(comment.path);
    if (file === undefined || file.patch === undefined) {
      return { ok: false, reason: `missing_anchor:${comment.path}:${comment.line}` };
    }
    const valid = validLineNumbers(file.patch, comment.side);
    if (!valid.has(comment.line)) {
      return { ok: false, reason: `invalid_anchor:${comment.path}:${comment.line}` };
    }
  }
  return { ok: true };
}

function recordFailedIntent(
  store: Store,
  intentId: string,
  reason: string,
  attemptNo: number,
): WriteIntentRecord {
  const current = store.getWriteIntent(intentId);
  const nextAttempt =
    attemptNo ?? (current === undefined ? 1 : 1);
  store.addWriteAttempt(intentId, nextAttempt, "failed", JSON.stringify({ reason }));
  return store.updateWriteIntentOutcome(intentId, "failed");
}

export async function publishReview(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly draft: ReviewDraft;
  readonly mode: WriteIntentMode;
  readonly authority: PublishAuthority;
  readonly permittedActions: readonly string[];
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly intentId?: string;
  readonly logger?: Logger;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  validateDraftShape(input.draft);
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const target = targetForCycle(input.cycle);
  const payload = reviewPayload(input.draft, input.permittedActions);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  if (input.mode === "dry_run" && input.authority.kind === "watch") {
    assertWatchAuthority(input.store, input.authority);
  }
  if (input.mode === "live") {
    if (input.authority.kind === "supervised") {
      assertConfirmation(input.store, {
        confirmationId: input.authority.confirmationId,
        cycle: input.cycle,
        payloadDigest: digest,
        pinDigest,
        actingPrincipal: input.actingPrincipal,
      });
    } else {
      assertWatchAuthority(input.store, input.authority);
    }
  }
  const intentId = input.intentId ?? randomUUID();
  if (input.mode === "live") {
    const conflict = unresolvedConflict(input.store, target, intentId);
    if (conflict !== undefined) {
      throw new PublisherError("unresolved_write_intent", `unresolved write intent ${conflict.id} blocks this PR`);
    }
  }
  const marker = markerFor(intentId);
  const intent = input.store.createWriteIntent({
    id: intentId,
    cycleId: input.cycle.id,
    kind: payload.event === "APPROVE" ? "review_submit_approve" : "review_submit_comment",
    targetJson: JSON.stringify(target),
    payloadJson: JSON.stringify(payload),
    bodyDigest: digest,
    marker,
    mode: input.mode,
    authorisingOriginJson: stableStringify(input.authority),
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
  });
  logger.info("publish.intent_created", {
    intentId: intent.id,
    cycleId: input.cycle.id,
    kind: intent.kind,
    mode: input.mode,
    event: payload.event,
    inlineComments: payload.inlineComments.length,
  });
  if (input.mode === "dry_run") {
    logger.info("publish.dry_run_noop", { intentId: intent.id, kind: intent.kind });
    return { intent };
  }
  return await dispatchReviewIntent({ ...input, target, payload, marker, intent });
}

async function dispatchReviewIntent(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly draft: ReviewDraft;
  readonly target: TargetRef;
  readonly payload: ReviewPayload;
  readonly marker: string;
  readonly intent: WriteIntentRecord;
  readonly logger?: Logger;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  let evidence: PullEvidence;
  try {
    evidence = await input.github.fetchEvidence(
      input.target.owner,
      input.target.repo,
      input.target.number,
    );
  } catch (error) {
    const reason = error instanceof GitHubError ? error.code : "github_error";
    logger.warn("publish.validation_failed", { intentId: input.intent.id, reason });
    return { intent: recordFailedIntent(input.store, input.intent.id, reason, 1), reason };
  }
  if (evidence.comparisonFingerprint !== input.cycle.comparisonFingerprint) {
    const reason = "review_stale_at_post";
    logger.warn("publish.validation_failed", { intentId: input.intent.id, reason });
    return { intent: recordFailedIntent(input.store, input.intent.id, reason, 1), reason };
  }
  const anchorCheck = validateInlineAnchors(input.draft.inlineComments, evidence);
  if (!anchorCheck.ok) {
    const reason = "anchor_invalid_at_post";
    logger.warn("publish.validation_failed", {
      intentId: input.intent.id,
      reason,
      detail: anchorCheck.reason,
    });
    input.store.addWriteAttempt(input.intent.id, 1, "failed", JSON.stringify({ reason, detail: anchorCheck.reason }));
    return { intent: input.store.updateWriteIntentOutcome(input.intent.id, "failed"), reason };
  }
  try {
    const prBodies = input.payload.prComments.map((comment) => renderCommentBody(comment));
    const body =
      prBodies.length === 0
        ? input.marker
        : withMarker(prBodies.join("\n\n---\n\n"), input.marker);
    const result = await input.github.createReview(
      input.target.owner,
      input.target.repo,
      input.target.number,
      {
        commitId: input.cycle.headSha,
        event: input.payload.event,
        body,
        comments: input.payload.inlineComments.map((comment) => ({
          path: comment.path,
          line: comment.line,
          side: comment.side,
          body: withMarker(renderCommentBody(comment), input.marker),
        })),
      },
    );
    input.store.addWriteAttempt(input.intent.id, 1, "posted", JSON.stringify({ remoteId: result.id }));
    const intent = input.store.updateWriteIntentOutcome(input.intent.id, "posted", result.id);
    logger.info("publish.posted", {
      intentId: input.intent.id,
      kind: intent.kind,
      remoteId: result.id,
    });
    return { intent, remoteId: result.id };
  } catch (error) {
    if (error instanceof GitHubError) {
      if (error.code === "network_unknown" || error.code === "rate_limited" || error.code === "governor_blocked") {
        logger.warn("publish.indeterminate", { intentId: input.intent.id, reason: error.code, status: error.status });
        input.store.addWriteAttempt(
          input.intent.id,
          1,
          "indeterminate",
          JSON.stringify({ code: error.code, status: error.status ?? null }),
        );
        return { intent: input.store.updateWriteIntentOutcome(input.intent.id, "indeterminate"), reason: error.code };
      }
      if (error.code === "unauthenticated") notePublisherAuthFailure(input.store, input.intent);
      logger.warn("publish.failed", { intentId: input.intent.id, reason: error.code, status: error.status });
      input.store.addWriteAttempt(
        input.intent.id,
        1,
        "failed",
        JSON.stringify({ code: error.code, status: error.status ?? null }),
      );
      return { intent: input.store.updateWriteIntentOutcome(input.intent.id, "failed"), reason: error.code };
    }
    input.store.addWriteAttempt(
      input.intent.id,
      1,
      "indeterminate",
      JSON.stringify({ code: "unknown_error" }),
    );
    return { intent: input.store.updateWriteIntentOutcome(input.intent.id, "indeterminate"), reason: "unknown_error" };
  }
}

export async function publishSimpleAction(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly mode: WriteIntentMode;
  readonly authority: PublishAuthority;
  readonly permittedActions: readonly string[];
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly kind: "pr_comment" | "reply_comment";
  readonly body: string;
  readonly commentId?: string;
  readonly intentId?: string;
  readonly logger?: Logger;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const target = targetForCycle(input.cycle);
  if (input.body.trim().length === 0) throw new PublisherError("invalid_payload", "comment body is empty");
  if (input.kind === "reply_comment" && (input.commentId === undefined || input.commentId.trim().length === 0)) {
    throw new PublisherError("invalid_payload", "reply requires commentId");
  }
  const allowed =
    input.kind === "pr_comment"
      ? input.permittedActions.includes("comment") || input.permittedActions.includes("approve")
      : input.permittedActions.includes("reply") || input.permittedActions.includes("comment") || input.permittedActions.includes("approve");
  if (!allowed) throw new PublisherError("unsupported_action", `${input.kind} is not permitted`);
  const payload = simpleActionPayload(input);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  if (input.mode === "live" && input.authority.kind === "supervised") {
    assertConfirmation(input.store, {
      confirmationId: input.authority.confirmationId,
      cycle: input.cycle,
      payloadDigest: digest,
      pinDigest,
      actingPrincipal: input.actingPrincipal,
    });
  } else if (input.authority.kind === "watch") {
    assertWatchAuthority(input.store, input.authority);
  }
  const intentId = input.intentId ?? randomUUID();
  const marker = markerFor(intentId);
  const intent = input.store.createWriteIntent({
    id: intentId,
    cycleId: input.cycle.id,
    kind: input.kind,
    targetJson: JSON.stringify(target),
    payloadJson: JSON.stringify(payload),
    bodyDigest: digest,
    marker,
    mode: input.mode,
    authorisingOriginJson: stableStringify(input.authority),
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
  });
  logger.info("publish.intent_created", {
    intentId: intent.id,
    cycleId: input.cycle.id,
    kind: intent.kind,
    mode: input.mode,
  });
  if (input.mode === "dry_run") {
    logger.info("publish.dry_run_noop", { intentId: intent.id, kind: intent.kind });
    return { intent };
  }
  const conflict = unresolvedConflict(input.store, target, intentId);
  if (conflict !== undefined) {
    throw new PublisherError("unresolved_write_intent", `unresolved write intent ${conflict.id} blocks this PR`);
  }
  const freshness = await validateLiveFreshness({
    store: input.store,
    github: input.github,
    cycle: input.cycle,
    target,
    intentId,
    logger,
  });
  if (!freshness.ok) return { intent: freshness.intent, reason: freshness.reason };
  try {
    const result =
      input.kind === "pr_comment"
        ? await input.github.createIssueComment(
            target.owner,
            target.repo,
            target.number,
            withMarker(input.body, marker),
          )
        : await input.github.replyToReviewComment(
            target.owner,
            target.repo,
            target.number,
            input.commentId as string,
            withMarker(input.body, marker),
          );
    input.store.addWriteAttempt(intentId, 1, "posted", JSON.stringify({ remoteId: result.id }));
    logger.info("publish.posted", { intentId, kind: intent.kind, remoteId: result.id });
    return {
      intent: input.store.updateWriteIntentOutcome(intentId, "posted", result.id),
      remoteId: result.id,
    };
  } catch (error) {
    return await recordActionFailure(input.store, intent, error, logger);
  }
}

export async function publishThreadAction(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly mode: WriteIntentMode;
  readonly authority: PublishAuthority;
  readonly permittedActions: readonly string[];
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly threadNodeId: string;
  readonly resolve: boolean;
  readonly intentId?: string;
  readonly logger?: Logger;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const target = targetForCycle(input.cycle);
  if (!input.permittedActions.includes("resolve_thread")) {
    throw new PublisherError("unsupported_action", "thread action is not permitted");
  }
  if (input.threadNodeId.trim().length === 0) {
    throw new PublisherError("invalid_payload", "threadNodeId is required");
  }
  const payload = threadActionPayload({
    threadNodeId: input.threadNodeId,
    resolve: input.resolve,
  });
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  if (input.mode === "live" && input.authority.kind === "supervised") {
    assertConfirmation(input.store, {
      confirmationId: input.authority.confirmationId,
      cycle: input.cycle,
      payloadDigest: digest,
      pinDigest,
      actingPrincipal: input.actingPrincipal,
    });
  } else if (input.authority.kind === "watch") {
    assertWatchAuthority(input.store, input.authority);
  }
  const intentId = input.intentId ?? randomUUID();
  const marker = markerFor(intentId);
  const intent = input.store.createWriteIntent({
    id: intentId,
    cycleId: input.cycle.id,
    kind: input.resolve ? "resolve_thread" : "unresolve_thread",
    targetJson: JSON.stringify({ ...target, threadNodeId: input.threadNodeId }),
    payloadJson: JSON.stringify(payload),
    bodyDigest: digest,
    marker,
    mode: input.mode,
    authorisingOriginJson: stableStringify(input.authority),
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
  });
  logger.info("publish.intent_created", {
    intentId: intent.id,
    cycleId: input.cycle.id,
    kind: intent.kind,
    mode: input.mode,
  });
  if (input.mode === "dry_run") {
    logger.info("publish.dry_run_noop", { intentId: intent.id, kind: intent.kind });
    return { intent };
  }
  const conflict = unresolvedConflict(input.store, target, intentId);
  if (conflict !== undefined) {
    throw new PublisherError("unresolved_write_intent", `unresolved write intent ${conflict.id} blocks this PR`);
  }
  const freshness = await validateLiveFreshness({
    store: input.store,
    github: input.github,
    cycle: input.cycle,
    target,
    intentId,
    logger,
  });
  if (!freshness.ok) return { intent: freshness.intent, reason: freshness.reason };
  try {
    const result = await input.github.resolveThread(input.threadNodeId, input.resolve);
    input.store.addWriteAttempt(intentId, 1, "posted", JSON.stringify({ remoteId: result.id }));
    logger.info("publish.posted", { intentId, kind: intent.kind, remoteId: result.id });
    return {
      intent: input.store.updateWriteIntentOutcome(intentId, "posted", result.id),
      remoteId: result.id,
    };
  } catch (error) {
    return await recordActionFailure(input.store, intent, error, logger);
  }
}

async function validateLiveFreshness(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly target: TargetRef;
  readonly intentId: string;
  readonly logger?: Logger;
}): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly intent: WriteIntentRecord; readonly reason: string }
> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  let evidence: PullEvidence;
  try {
    evidence = await input.github.fetchEvidence(
      input.target.owner,
      input.target.repo,
      input.target.number,
    );
  } catch (error) {
    const reason = error instanceof GitHubError ? error.code : "github_error";
    logger.warn("publish.validation_failed", { intentId: input.intentId, reason });
    input.store.addWriteAttempt(input.intentId, 1, "failed", JSON.stringify({ reason }));
    return {
      ok: false,
      intent: input.store.updateWriteIntentOutcome(input.intentId, "failed"),
      reason,
    };
  }
  if (evidence.comparisonFingerprint !== input.cycle.comparisonFingerprint) {
    const reason = "review_stale_at_post";
    logger.warn("publish.validation_failed", { intentId: input.intentId, reason });
    input.store.addWriteAttempt(input.intentId, 1, "failed", JSON.stringify({ reason }));
    return {
      ok: false,
      intent: input.store.updateWriteIntentOutcome(input.intentId, "failed"),
      reason,
    };
  }
  return { ok: true };
}

async function recordActionFailure(
  store: Store,
  intent: WriteIntentRecord,
  error: unknown,
  logger: Logger,
): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string }> {
  if (error instanceof GitHubError) {
    if (error.code === "unauthenticated") notePublisherAuthFailure(store, intent);
    if (error.code === "network_unknown" || error.code === "rate_limited" || error.code === "governor_blocked") {
      logger.warn("publish.indeterminate", { intentId: intent.id, reason: error.code, status: error.status });
      store.addWriteAttempt(intent.id, 1, "indeterminate", JSON.stringify({ code: error.code }));
      return { intent: store.updateWriteIntentOutcome(intent.id, "indeterminate"), reason: error.code };
    }
    logger.warn("publish.failed", { intentId: intent.id, reason: error.code, status: error.status });
    store.addWriteAttempt(
      intent.id,
      1,
      "failed",
      JSON.stringify({ code: error.code, status: error.status ?? null }),
    );
    return { intent: store.updateWriteIntentOutcome(intent.id, "failed"), reason: error.code };
  }
  logger.warn("publish.indeterminate", { intentId: intent.id, reason: "unknown_error" });
  store.addWriteAttempt(intent.id, 1, "indeterminate", JSON.stringify({ code: "unknown_error" }));
  return { intent: store.updateWriteIntentOutcome(intent.id, "indeterminate"), reason: "unknown_error" };
}

export async function reconcileIntent(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly intentId: string;
  readonly logger?: Logger;
}): Promise<WriteIntentRecord> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const intent = input.store.getWriteIntent(input.intentId);
  if (intent === undefined) throw new PublisherError("invalid_payload", "write intent not found");
  if (intent.outcome !== "indeterminate") return intent;
  const target = JSON.parse(intent.targetJson) as TargetRef;
  const matches = await input.github.searchMarker(
    target.owner,
    target.repo,
    target.number,
    intent.marker,
  );
  logger.debug("publish.reconcile_checked", {
    intentId: intent.id,
    markerMatches: matches.length,
  });
  if (matches.length === 0) return intent;
  if (matches.length > 1) {
    input.store.addWriteAttempt(intent.id, 2, "indeterminate", JSON.stringify({ reason: "marker_conflict", count: matches.length }));
    return intent;
  }
  const match = matches[0];
  if (match === undefined) return intent;
  input.store.addWriteAttempt(intent.id, 2, "posted", JSON.stringify({ reconciled: true, remoteId: match.id }));
  const reconciled = input.store.updateWriteIntentOutcome(intent.id, "posted", match.id);
  logger.info("publish.reconciled", { intentId: intent.id, remoteId: match.id });
  return reconciled;
}
