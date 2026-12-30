import { isRecord, parseStringArrayJson, stableStringify } from "./json.ts";
import { createHash, randomUUID } from "node:crypto";
import type { CycleRecord, Store, WriteIntentMode, WriteIntentRecord } from "./store.ts";
import {
  GitHubError,
  intentMarkerText,
  isValidCommentId,
  isValidIntentId,
  isValidIntentMarker,
  isValidRepoFullName,
  isValidRepoSegment,
  isWatchAction,
  type EvidencePrior,
  type InlineDraft,
  type MarkerMatch,
  type PullEvidence,
} from "./github.ts";
import type { RequestPriority } from "./governor.ts";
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
  fetchEvidence(
    owner: string,
    repo: string,
    number: number,
    prior?: EvidencePrior,
    options?: { readonly priority?: RequestPriority },
  ): Promise<PullEvidence>;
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

export function markerFor(intentId: string): string {
  if (!isValidIntentId(intentId)) {
    throw new PublisherError(
      "invalid_payload",
      "intentId must contain only letters, digits, '_' or '-'",
    );
  }
  return intentMarkerText(intentId);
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

export function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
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

function assertFrozenCycle(cycle: CycleRecord): void {
  if (cycle.status !== "frozen") {
    throw new PublisherError("invalid_payload", "cycle must be frozen before publication");
  }
}

function targetForCycle(cycle: CycleRecord): TargetRef {
  const parts = cycle.repoFullName.split("/");
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    !isValidRepoSegment(owner) ||
    !isValidRepoSegment(repo)
  ) {
    throw new PublisherError("invalid_payload", "cycle repository must be owner/repo");
  }
  if (!Number.isSafeInteger(cycle.prNumber) || cycle.prNumber <= 0) {
    throw new PublisherError("invalid_payload", "cycle PR number must be a positive integer");
  }
  if (typeof cycle.headSha !== "string" || cycle.headSha.trim().length === 0) {
    throw new PublisherError("invalid_payload", "cycle head SHA is required");
  }
  return {
    owner,
    repo,
    repoFullName: cycle.repoFullName,
    number: cycle.prNumber,
    headSha: cycle.headSha,
  };
}

function parseTargetRef(raw: string): TargetRef & Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PublisherError("invalid_payload", "stored target JSON is invalid");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.owner !== "string" ||
    !isValidRepoSegment(parsed.owner) ||
    typeof parsed.repo !== "string" ||
    !isValidRepoSegment(parsed.repo) ||
    typeof parsed.repoFullName !== "string" ||
    parsed.repoFullName !== `${parsed.owner}/${parsed.repo}` ||
    typeof parsed.number !== "number" ||
    !Number.isSafeInteger(parsed.number) ||
    parsed.number <= 0 ||
    typeof parsed.headSha !== "string"
  ) {
    throw new PublisherError("invalid_payload", "stored target JSON is invalid");
  }
  return parsed as TargetRef & Record<string, unknown>;
}

function validateReplyCommentId(
  kind: "pr_comment" | "reply_comment",
  commentId: string | undefined,
): void {
  if (kind !== "reply_comment") return;
  if (commentId === undefined || commentId.trim().length === 0) {
    throw new PublisherError("invalid_payload", "reply requires commentId");
  }
  if (!isValidCommentId(commentId)) {
    throw new PublisherError("invalid_payload", "reply commentId must be a positive integer");
  }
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
  assertFrozenCycle(input.cycle);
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
  assertFrozenCycle(input.cycle);
  if (input.body.trim().length === 0) throw new PublisherError("invalid_payload", "comment body is empty");
  validateReplyCommentId(input.kind, input.commentId);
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
  assertFrozenCycle(input.cycle);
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

interface ConfirmationBinding {
  readonly action?: string;
  readonly scope: Record<string, unknown>;
  readonly reviewTarget?: { readonly repoFullName: string; readonly prNumber: number };
}

function validateConfirmation(
  store: Store,
  input: {
    readonly confirmationId: string | undefined;
    readonly cycle: CycleRecord;
    readonly payloadDigest: string;
    readonly pinDigest: string;
    readonly actingPrincipal: string;
    readonly binding: ConfirmationBinding;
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
    confirmation.version !== 1 ||
    confirmation.payloadDigest !== input.payloadDigest ||
    confirmation.pinDigest !== input.pinDigest ||
    confirmation.actingPrincipal !== input.actingPrincipal
  ) {
    throw new PublisherError("confirmation_invalid", "confirmation is missing, stale or mismatched");
  }
  let subject: unknown;
  let scope: unknown;
  try {
    subject = JSON.parse(confirmation.subjectJson);
    scope = JSON.parse(confirmation.scopeJson);
  } catch {
    throw new PublisherError("confirmation_invalid", "confirmation metadata is unreadable");
  }
  if (!isRecord(subject) || subject.cycleId !== input.cycle.id) {
    throw new PublisherError("confirmation_invalid", "confirmation targets a different cycle");
  }
  const subjectAction = typeof subject.action === "string" ? subject.action : undefined;
  if (subjectAction !== input.binding.action) {
    throw new PublisherError("confirmation_invalid", "confirmation action does not match");
  }
  const reviewTarget = input.binding.reviewTarget;
  if (
    reviewTarget !== undefined &&
    (subject.repoFullName !== reviewTarget.repoFullName ||
      subject.prNumber !== reviewTarget.prNumber)
  ) {
    throw new PublisherError("confirmation_invalid", "confirmation targets a different pull request");
  }
  if (!isRecord(scope) || stableStringify(scope) !== stableStringify(input.binding.scope)) {
    throw new PublisherError("confirmation_invalid", "confirmation scope does not match");
  }
}

function consumeConfirmation(
  store: Store,
  input: {
    readonly confirmationId: string | undefined;
    readonly cycle: CycleRecord;
    readonly payloadDigest: string;
    readonly pinDigest: string;
    readonly actingPrincipal: string;
    readonly binding: ConfirmationBinding;
  },
): void {
  validateConfirmation(store, input);
  if (input.confirmationId === undefined || !store.consumeConfirmation(input.confirmationId)) {
    throw new PublisherError("confirmation_invalid", "confirmation was already consumed");
  }
}

function createPublishIntent(input: {
  readonly store: Store;
  readonly mode: WriteIntentMode;
  readonly authority: PublishAuthority;
  readonly cycle: CycleRecord;
  readonly permittedActions: readonly string[];
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly target: TargetRef;
  readonly payloadDigest: string;
  readonly pinDigest: string;
  readonly binding: ConfirmationBinding;
  readonly kind: string;
  readonly targetJson: string;
  readonly payloadJson: string;
  readonly intentId?: string;
  readonly logger: Logger;
  readonly logFields?: Record<string, unknown>;
}): { readonly intent: WriteIntentRecord; readonly marker: string } {
  const confirmationInput = {
    confirmationId:
      input.authority.kind === "supervised" ? input.authority.confirmationId : undefined,
    cycle: input.cycle,
    payloadDigest: input.payloadDigest,
    pinDigest: input.pinDigest,
    actingPrincipal: input.actingPrincipal,
    binding: input.binding,
  };
  if (input.authority.kind === "watch") {
    assertWatchAuthority(input.store, input.authority, input.target, input.permittedActions);
  } else if (input.mode === "live") {
    validateConfirmation(input.store, confirmationInput);
  }
  const intentId = input.intentId ?? randomUUID();
  if (input.mode === "live") {
    const conflict = unresolvedConflict(input.store, input.target, intentId);
    if (conflict !== undefined) {
      throw new PublisherError(
        "unresolved_write_intent",
        `unresolved write intent ${conflict.id} blocks this PR`,
      );
    }
  }
  const marker = markerFor(intentId);
  const intent = input.store.transaction(() => {
    if (input.mode === "live" && input.authority.kind === "supervised") {
      consumeConfirmation(input.store, confirmationInput);
    }
    return input.store.createWriteIntent({
      id: intentId,
      cycleId: input.cycle.id,
      kind: input.kind,
      targetJson: input.targetJson,
      payloadJson: input.payloadJson,
      bodyDigest: input.payloadDigest,
      marker,
      mode: input.mode,
      authorisingOriginJson: stableStringify(input.authority),
      actingPrincipal: input.actingPrincipal,
      credentialPointer: input.credentialPointer,
    });
  });
  input.logger.info("publish.intent_created", {
    intentId: intent.id,
    cycleId: input.cycle.id,
    kind: intent.kind,
    mode: input.mode,
    ...(input.logFields ?? {}),
  });
  if (input.mode === "dry_run") {
    input.logger.info("publish.dry_run_noop", { intentId: intent.id, kind: intent.kind });
  }
  return { intent, marker };
}

function assertWatchAuthority(
  store: Store,
  authority: PublishAuthority,
  target: TargetRef,
  permittedActions: readonly string[],
): void {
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
  const storedRepos = parseStringArrayJson(watch.reposJson);
  const storedActions = parseStringArrayJson(watch.permittedActionsJson);
  if (
    storedRepos === undefined ||
    storedRepos.length === 0 ||
    storedRepos.some((repo) => !isValidRepoFullName(repo)) ||
    storedActions === undefined ||
    storedActions.length === 0 ||
    storedActions.some((action) => !isWatchAction(action))
  ) {
    throw new PublisherError("watch_inactive", "stored watch authority is invalid");
  }
  const targetRepo = target.repoFullName.toLowerCase();
  if (!storedRepos.some((repo) => repo.toLowerCase() === targetRepo)) {
    throw new PublisherError("watch_inactive", "target repository is outside watch scope");
  }
  const storedActionSet = new Set(storedActions);
  if (permittedActions.some((action) => !storedActionSet.has(action))) {
    throw new PublisherError("unsupported_action", "requested action is not permitted by watch");
  }
}

function unresolvedConflict(
  store: Store,
  target: TargetRef,
  intentId: string,
): WriteIntentRecord | undefined {
  for (const intent of store.listUnresolvedWriteIntents()) {
    if (intent.id === intentId) continue;
    if (intent.outcome !== "indeterminate" && intent.outcome !== "not_dispatched") continue;
    try {
      const parsed = JSON.parse(intent.targetJson) as Partial<TargetRef>;
      if (
        typeof parsed.owner === "string" &&
        typeof parsed.repo === "string" &&
        parsed.owner.toLowerCase() === target.owner.toLowerCase() &&
        parsed.repo.toLowerCase() === target.repo.toLowerCase() &&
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
  let inHunk = false;
  const headerPattern = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  for (const line of patch.split("\n")) {
    const header = headerPattern.exec(line);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.length === 0) continue;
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

function nextAttemptNo(store: Store, intentId: string, minimum = 1): number {
  const attempts = store.listWriteAttempts(intentId);
  return Math.max(minimum, Math.max(0, ...attempts.map((attempt) => attempt.attemptNo)) + 1);
}

function failIntentOnce(
  store: Store,
  intentId: string,
  attemptNo: number,
  detailJson: string,
): WriteIntentRecord {
  return store.transaction(() => {
    const current = store.getWriteIntent(intentId);
    if (current === undefined) throw new PublisherError("invalid_payload", "write intent not found");
    if (current.outcome !== "not_dispatched") return current;
    store.addWriteAttempt(intentId, nextAttemptNo(store, intentId, attemptNo), "failed", detailJson);
    return store.updateWriteIntentOutcome(intentId, "failed");
  });
}

function markDispatchStarted(
  store: Store,
  intentId: string,
): { readonly intent: WriteIntentRecord; readonly transitioned: boolean } {
  return store.transaction(() => {
    const current = store.getWriteIntent(intentId);
    if (current === undefined) throw new PublisherError("invalid_payload", "write intent not found");
    if (current.outcome !== "not_dispatched") return { intent: current, transitioned: false };
    return {
      intent: store.updateWriteIntentOutcome(intentId, "indeterminate"),
      transitioned: true,
    };
  });
}

function recordIntentAttempt(
  store: Store,
  intentId: string,
  outcome: "posted" | "failed" | "indeterminate",
  attemptOutcome: string,
  detail: Record<string, unknown>,
  remoteId?: string,
): WriteIntentRecord {
  return store.transaction(() => {
    const attemptNo = nextAttemptNo(store, intentId);
    store.addWriteAttempt(intentId, attemptNo, attemptOutcome, JSON.stringify(detail));
    return store.updateWriteIntentOutcome(intentId, outcome, remoteId);
  });
}

function blockScopeOnPermissionDenied(
  store: Store,
  repoFullName: string,
  action: string,
  credentialPointer: string,
): void {
  store.recordBlockedWriteScope({
    repoFullName,
    action,
    reason: "permission_denied",
    credentialPointer,
  });
}

function blockedScopeReason(store: Store, repoFullName: string): string | undefined {
  return store.getBlockedWriteScope(repoFullName) === undefined ? undefined : "permission_denied";
}

function assertDraftMatchesFrozenResult(cycle: CycleRecord, draft: ReviewDraft): void {
  if (cycle.resultJson === null) {
    throw new PublisherError("invalid_payload", "frozen cycle result is missing");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cycle.resultJson);
  } catch {
    throw new PublisherError("invalid_payload", "frozen cycle result JSON is invalid");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.complete !== "boolean" ||
    typeof parsed.blocking !== "boolean" ||
    !Array.isArray(parsed.inlineComments) ||
    !Array.isArray(parsed.prComments)
  ) {
    throw new PublisherError("invalid_payload", "frozen cycle result is invalid");
  }
  const frozen = {
    complete: parsed.complete,
    blocking: parsed.blocking,
    inlineComments: parsed.inlineComments,
    prComments: parsed.prComments,
  };
  const candidate = {
    complete: draft.complete,
    blocking: draft.blocking,
    inlineComments: draft.inlineComments,
    prComments: draft.prComments,
  };
  if (stableStringify(frozen) !== stableStringify(candidate)) {
    throw new PublisherError("invalid_payload", "draft does not match frozen cycle result");
  }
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
  assertFrozenCycle(input.cycle);
  validateDraftShape(input.draft);
  assertDraftMatchesFrozenResult(input.cycle, input.draft);
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const target = targetForCycle(input.cycle);
  const payload = reviewPayload(input.draft, input.permittedActions);
  if (
    payload.event === "COMMENT" &&
    !input.permittedActions.includes("comment") &&
    !input.permittedActions.includes("approve")
  ) {
    throw new PublisherError("unsupported_action", "review comment is not permitted");
  }
  if (payload.event === "APPROVE" && !input.permittedActions.includes("approve")) {
    throw new PublisherError("unsupported_action", "review approval is not permitted");
  }
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  const { intent, marker } = createPublishIntent({
    store: input.store,
    mode: input.mode,
    authority: input.authority,
    cycle: input.cycle,
    permittedActions: input.permittedActions,
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
    target,
    payloadDigest: digest,
    pinDigest,
    binding: {
      scope: { permittedActions: [...input.permittedActions] },
      reviewTarget: { repoFullName: input.cycle.repoFullName, prNumber: input.cycle.prNumber },
    },
    kind: payload.event === "APPROVE" ? "review_submit_approve" : "review_submit_comment",
    targetJson: JSON.stringify(target),
    payloadJson: JSON.stringify(payload),
    ...(input.intentId === undefined ? {} : { intentId: input.intentId }),
    logger,
    logFields: {
      event: payload.event,
      inlineComments: payload.inlineComments.length,
    },
  });
  if (input.mode === "dry_run") return { intent };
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
  readonly authority: PublishAuthority;
  readonly permittedActions: readonly string[];
  readonly logger?: Logger;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const prBodies = input.payload.prComments.map((comment) => renderCommentBody(comment));
  const body =
    prBodies.length === 0
      ? input.marker
      : withMarker(prBodies.join("\n\n---\n\n"), input.marker);
  return await dispatchLiveIntent({
    store: input.store,
    github: input.github,
    cycle: input.cycle,
    target: input.target,
    intent: input.intent,
    authority: input.authority,
    permittedActions: input.permittedActions,
    logger,
    reviewDraft: input.draft,
    dispatch: () =>
      input.github.createReview(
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
      ),
  });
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
  assertFrozenCycle(input.cycle);
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const target = targetForCycle(input.cycle);
  if (input.body.trim().length === 0) throw new PublisherError("invalid_payload", "comment body is empty");
  validateReplyCommentId(input.kind, input.commentId);
  const allowed =
    input.kind === "pr_comment"
      ? input.permittedActions.includes("comment")
      : input.permittedActions.includes("reply");
  if (!allowed) throw new PublisherError("unsupported_action", `${input.kind} is not permitted`);
  const payload = simpleActionPayload(input);
  const digest = payloadDigest(payload);
  const pinDigest = cyclePinDigest(input.cycle);
  const { intent, marker } = createPublishIntent({
    store: input.store,
    mode: input.mode,
    authority: input.authority,
    cycle: input.cycle,
    permittedActions: input.permittedActions,
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
    target,
    payloadDigest: digest,
    pinDigest,
    binding: {
      action: input.kind,
      scope: { kind: input.kind, commentId: input.commentId ?? null },
    },
    kind: input.kind,
    targetJson: JSON.stringify(target),
    payloadJson: JSON.stringify(payload),
    ...(input.intentId === undefined ? {} : { intentId: input.intentId }),
    logger,
  });
  if (input.mode === "dry_run") return { intent };
  return await dispatchLiveIntent({
    store: input.store,
    github: input.github,
    cycle: input.cycle,
    target,
    intent,
    authority: input.authority,
    permittedActions: input.permittedActions,
    logger,
    dispatch: () =>
      input.kind === "pr_comment"
        ? input.github.createIssueComment(
            target.owner,
            target.repo,
            target.number,
            withMarker(input.body, marker),
          )
        : input.github.replyToReviewComment(
            target.owner,
            target.repo,
            target.number,
            input.commentId as string,
            withMarker(input.body, marker),
          ),
  });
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
  assertFrozenCycle(input.cycle);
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
  const { intent } = createPublishIntent({
    store: input.store,
    mode: input.mode,
    authority: input.authority,
    cycle: input.cycle,
    permittedActions: input.permittedActions,
    actingPrincipal: input.actingPrincipal,
    credentialPointer: input.credentialPointer,
    target,
    payloadDigest: digest,
    pinDigest,
    binding: {
      action: "thread",
      scope: { threadNodeId: input.threadNodeId, resolve: input.resolve },
    },
    kind: input.resolve ? "resolve_thread" : "unresolve_thread",
    targetJson: JSON.stringify({ ...target, threadNodeId: input.threadNodeId }),
    payloadJson: JSON.stringify(payload),
    ...(input.intentId === undefined ? {} : { intentId: input.intentId }),
    logger,
  });
  if (input.mode === "dry_run") return { intent };
  return await dispatchLiveIntent({
    store: input.store,
    github: input.github,
    cycle: input.cycle,
    target,
    intent,
    authority: input.authority,
    permittedActions: input.permittedActions,
    logger,
    dispatch: () => input.github.resolveThread(input.threadNodeId, input.resolve),
  });
}

async function dispatchLiveIntent(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly cycle: CycleRecord;
  readonly target: TargetRef;
  readonly intent: WriteIntentRecord;
  readonly authority: PublishAuthority;
  readonly permittedActions: readonly string[];
  readonly logger: Logger;
  readonly reviewDraft?: ReviewDraft;
  readonly dispatch: () => Promise<{ readonly id: string }>;
}): Promise<{ readonly intent: WriteIntentRecord; readonly reason?: string; readonly remoteId?: string }> {
  const { store, github, cycle, target, intent, authority, logger } = input;
  const blocked = blockedScopeReason(store, target.repoFullName);
  if (blocked !== undefined) {
    logger.warn("publish.blocked_scope", {
      intentId: intent.id,
      repoFullName: target.repoFullName,
      reason: blocked,
    });
    return {
      intent: failIntentOnce(
        store,
        intent.id,
        1,
        JSON.stringify({ reason: blocked, scope: "repo" }),
      ),
      reason: blocked,
    };
  }
  let evidence: PullEvidence;
  try {
    evidence = await github.fetchEvidence(target.owner, target.repo, target.number, undefined, {
      priority: "review",
    });
  } catch (error) {
    const reason = error instanceof GitHubError ? error.code : "github_error";
    logger.warn("publish.validation_failed", { intentId: intent.id, reason });
    return {
      intent: failIntentOnce(store, intent.id, 1, JSON.stringify({ reason })),
      reason,
    };
  }
  if (evidence.comparisonFingerprint !== cycle.comparisonFingerprint) {
    const reason = "review_stale_at_post";
    logger.warn("publish.validation_failed", { intentId: intent.id, reason });
    return {
      intent: failIntentOnce(store, intent.id, 1, JSON.stringify({ reason })),
      reason,
    };
  }
  if (input.reviewDraft !== undefined) {
    const anchorCheck = validateInlineAnchors(input.reviewDraft.inlineComments, evidence);
    if (!anchorCheck.ok) {
      const reason = "anchor_invalid_at_post";
      logger.warn("publish.validation_failed", {
        intentId: intent.id,
        reason,
        detail: anchorCheck.reason,
      });
      return {
        intent: failIntentOnce(
          store,
          intent.id,
          1,
          JSON.stringify({ reason, detail: anchorCheck.reason }),
        ),
        reason,
      };
    }
  }
  if (authority.kind === "watch") {
    try {
      assertWatchAuthority(store, authority, target, input.permittedActions);
    } catch (error) {
      if (error instanceof PublisherError && error.code === "watch_inactive") {
        logger.warn("publish.validation_failed", {
          intentId: intent.id,
          reason: "watch_inactive",
        });
        return {
          intent: failIntentOnce(
            store,
            intent.id,
            1,
            JSON.stringify({ reason: "watch_inactive" }),
          ),
          reason: "watch_inactive",
        };
      }
      throw error;
    }
  }
  const blockedAfterFetch = blockedScopeReason(store, target.repoFullName);
  if (blockedAfterFetch !== undefined) {
    logger.warn("publish.blocked_scope", {
      intentId: intent.id,
      repoFullName: target.repoFullName,
      reason: blockedAfterFetch,
    });
    return {
      intent: failIntentOnce(
        store,
        intent.id,
        1,
        JSON.stringify({ reason: blockedAfterFetch, scope: "repo" }),
      ),
      reason: blockedAfterFetch,
    };
  }
  const started = markDispatchStarted(store, intent.id);
  if (!started.transitioned) {
    logger.warn("publish.intent_closed", {
      intentId: intent.id,
      outcome: started.intent.outcome,
    });
    return { intent: started.intent, reason: "intent_closed" };
  }
  let result: { readonly id: string };
  try {
    result = await input.dispatch();
  } catch (error) {
    return await recordWriteFailure(store, intent, error, logger, target.repoFullName);
  }
  const remoteId = usableWriteId(result?.id);
  if (remoteId === undefined) {
    return await recordWriteFailure(
      store,
      intent,
      new GitHubError("network_unknown", "GitHub write response did not include an id"),
      logger,
      target.repoFullName,
    );
  }
  const posted = recordIntentAttempt(
    store,
    intent.id,
    "posted",
    "posted",
    { remoteId },
    remoteId,
  );
  logger.info("publish.posted", {
    intentId: intent.id,
    kind: posted.kind,
    remoteId,
  });
  return { intent: posted, remoteId };
}

async function recordWriteFailure(
  store: Store,
  intent: WriteIntentRecord,
  error: unknown,
  logger: Logger,
  repoFullName: string,
): Promise<{ readonly intent: WriteIntentRecord; readonly reason: string }> {
  if (error instanceof GitHubError) {
    if (error.code === "permission_denied") {
      blockScopeOnPermissionDenied(store, repoFullName, intent.kind, intent.credentialPointer);
    }
    if (error.code === "network_unknown") {
      logger.warn("publish.indeterminate", {
        intentId: intent.id,
        reason: error.code,
        status: error.status,
      });
      return {
        intent: recordIntentAttempt(
          store,
          intent.id,
          "indeterminate",
          "indeterminate",
          { code: error.code, status: error.status ?? null },
        ),
        reason: error.code,
      };
    }
    logger.warn("publish.failed", {
      intentId: intent.id,
      reason: error.code,
      status: error.status,
    });
    return {
      intent: recordIntentAttempt(
        store,
        intent.id,
        "failed",
        "failed",
        { code: error.code, status: error.status ?? null },
      ),
      reason: error.code,
    };
  }
  logger.warn("publish.indeterminate", { intentId: intent.id, reason: "unknown_error" });
  return {
    intent: recordIntentAttempt(
      store,
      intent.id,
      "indeterminate",
      "indeterminate",
      { code: "unknown_error" },
    ),
    reason: "unknown_error",
  };
}

function usableWriteId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function recordedRemoteId(safeDetailJson: string): string | undefined {
  try {
    const detail: unknown = JSON.parse(safeDetailJson);
    if (isRecord(detail) && typeof detail.remoteId === "string" && detail.remoteId.length > 0) {
      return detail.remoteId;
    }
  } catch {
    // Ignore unreadable historical attempt detail.
  }
  return undefined;
}

function reconcileThreadWatchFailure(
  store: Store,
  intent: WriteIntentRecord,
  target: TargetRef,
): string | undefined {
  let origin: unknown;
  try {
    origin = JSON.parse(intent.authorisingOriginJson);
  } catch {
    throw new PublisherError("invalid_payload", "stored authorising origin JSON is invalid");
  }
  if (!isRecord(origin)) {
    throw new PublisherError("invalid_payload", "stored authorising origin is invalid");
  }
  if (origin.kind === "supervised") return undefined;
  if (origin.kind !== "watch") {
    throw new PublisherError("invalid_payload", "stored authorising origin kind is invalid");
  }
  if (typeof origin.watchId !== "string" || typeof origin.activationId !== "string") {
    return "watch_inactive";
  }
  try {
    assertWatchAuthority(
      store,
      { kind: "watch", watchId: origin.watchId, activationId: origin.activationId },
      target,
      ["resolve_thread"],
    );
  } catch (error) {
    if (error instanceof PublisherError) return error.code;
    throw error;
  }
  return undefined;
}

/**
 * Reconciles a live write intent against GitHub after a crash or indeterminate
 * failure. Non-thread intents left `indeterminate` with no matching marker stay
 * unresolved by design (fail-closed): dispatch may have started before the
 * marker was visible, so clearing them automatically could duplicate a write.
 * They continue to block writes for that PR until an operator confirms the
 * remote PR has no marked write and clears the intent manually in local SQLite
 * (for example set `write_intents.outcome = 'failed'` with a current
 * `updated_at` where `outcome = 'indeterminate'`, and append a `write_attempts`
 * row recording `manual_recovery` if an audit trail is needed).
 */
export async function reconcileIntent(input: {
  readonly store: Store;
  readonly github: PublisherGitHub;
  readonly intentId: string;
  readonly logger?: Logger;
}): Promise<WriteIntentRecord> {
  const logger = (input.logger ?? NOOP_LOGGER).child({ scope: "publisher" });
  const intent = input.store.getWriteIntent(input.intentId);
  if (intent === undefined) throw new PublisherError("invalid_payload", "write intent not found");
  if (intent.mode !== "live") return intent;
  const attempts = input.store.listWriteAttempts(intent.id);
  if (intent.outcome !== "indeterminate" && intent.outcome !== "not_dispatched") return intent;
  const target = parseTargetRef(intent.targetJson);
  const latestAttempt = attempts[attempts.length - 1];
  if (latestAttempt !== undefined && latestAttempt.outcome === "posted") {
    const remoteId = recordedRemoteId(latestAttempt.safeDetailJson);
    if (remoteId !== undefined) {
      const recovered = input.store.transaction(() =>
        input.store.updateWriteIntentOutcome(intent.id, "posted", remoteId),
      );
      logger.info("publish.reconciled", { intentId: intent.id, remoteId });
      return recovered;
    }
  }
  if (attempts.length > 0 && attempts.every((attempt) => attempt.outcome === "failed")) {
    return input.store.transaction(() =>
      input.store.updateWriteIntentOutcome(intent.id, "failed"),
    );
  }
  if (intent.kind === "resolve_thread" || intent.kind === "unresolve_thread") {
    const threadNodeId = typeof target.threadNodeId === "string" ? target.threadNodeId : "";
    let payload: unknown;
    try {
      payload = JSON.parse(intent.payloadJson);
    } catch {
      throw new PublisherError("invalid_payload", "stored thread payload JSON is invalid");
    }
    if (
      threadNodeId.length === 0 ||
      threadNodeId.trim().length === 0 ||
      !isRecord(payload) ||
      typeof payload.resolve !== "boolean" ||
      payload.resolve !== (intent.kind === "resolve_thread") ||
      typeof payload.threadNodeId !== "string" ||
      payload.threadNodeId !== threadNodeId
    ) {
      throw new PublisherError("invalid_payload", "stored thread intent payload is invalid");
    }
    const blocked = blockedScopeReason(input.store, target.repoFullName);
    if (blocked !== undefined) {
      logger.warn("publish.blocked_scope", {
        intentId: intent.id,
        repoFullName: target.repoFullName,
        reason: blocked,
      });
      return recordIntentAttempt(
        input.store,
        intent.id,
        "failed",
        "failed",
        { reason: blocked, scope: "repo" },
      );
    }
    const watchFailure = reconcileThreadWatchFailure(input.store, intent, target);
    if (watchFailure !== undefined) {
      logger.warn("publish.validation_failed", {
        intentId: intent.id,
        reason: watchFailure,
      });
      return recordIntentAttempt(
        input.store,
        intent.id,
        "failed",
        "failed",
        { reason: watchFailure, scope: "watch" },
      );
    }
    const started = markDispatchStarted(input.store, intent.id);
    if (started.intent.outcome !== "indeterminate") return started.intent;
    let result: { readonly id: string };
    try {
      result = await input.github.resolveThread(threadNodeId, payload.resolve);
    } catch (error) {
      const failure = await recordWriteFailure(
        input.store,
        intent,
        error,
        logger,
        target.repoFullName,
      );
      if (error instanceof GitHubError && error.code === "unauthenticated") throw error;
      return failure.intent;
    }
    const remoteId = usableWriteId(result?.id);
    if (remoteId === undefined) {
      return (
        await recordWriteFailure(
          input.store,
          intent,
          new GitHubError("network_unknown", "GitHub write response did not include an id"),
          logger,
          target.repoFullName,
        )
      ).intent;
    }
    const reconciled = recordIntentAttempt(
      input.store,
      intent.id,
      "posted",
      "posted",
      { reconciled: true, remoteId },
      remoteId,
    );
    logger.info("publish.reconciled", { intentId: intent.id, remoteId });
    return reconciled;
  }
  let expectedType: "review" | "issue_comment" | "review_comment";
  if (intent.kind === "review_submit_approve" || intent.kind === "review_submit_comment") {
    expectedType = "review";
  } else if (intent.kind === "pr_comment") {
    expectedType = "issue_comment";
  } else if (intent.kind === "reply_comment") {
    expectedType = "review_comment";
  } else {
    throw new PublisherError("invalid_payload", `unsupported write intent kind ${intent.kind}`);
  }
  if (!isValidIntentMarker(intent.marker)) {
    throw new PublisherError("invalid_payload", "stored intent marker is invalid");
  }
  const matches = await input.github.searchMarker(
    target.owner,
    target.repo,
    target.number,
    intent.marker,
  );
  const relevant = matches.filter((match) => match.type === expectedType);
  logger.debug("publish.reconcile_checked", {
    intentId: intent.id,
    markerMatches: relevant.length,
  });
  if (relevant.length === 0) {
    // Indeterminate non-thread intents with no marker stay unresolved
    // (fail-closed); see the reconcileIntent documentation for manual recovery.
    if (intent.outcome === "not_dispatched") {
      return input.store.transaction(() => {
        input.store.addWriteAttempt(
          intent.id,
          nextAttemptNo(input.store, intent.id),
          "failed",
          JSON.stringify({ reason: "marker_not_found" }),
        );
        return input.store.updateWriteIntentOutcome(intent.id, "failed");
      });
    }
    return intent;
  }
  if (relevant.length > 1) {
    const alreadyRecorded = attempts.some(
      (attempt) =>
        attempt.outcome === "indeterminate" &&
        attempt.safeDetailJson.includes('"marker_conflict"'),
    );
    return input.store.transaction(() => {
      if (!alreadyRecorded) {
        input.store.addWriteAttempt(
          intent.id,
          nextAttemptNo(input.store, intent.id),
          "indeterminate",
          JSON.stringify({ reason: "marker_conflict", count: relevant.length }),
        );
      }
      return intent.outcome === "not_dispatched"
        ? input.store.updateWriteIntentOutcome(intent.id, "indeterminate")
        : intent;
    });
  }
  const match = relevant[0];
  if (match === undefined) return intent;
  const reconciled = recordIntentAttempt(
    input.store,
    intent.id,
    "posted",
    "posted",
    { reconciled: true, remoteId: match.id },
    match.id,
  );
  logger.info("publish.reconciled", { intentId: intent.id, remoteId: match.id });
  return reconciled;
}
