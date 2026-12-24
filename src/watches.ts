import { createHash, randomUUID } from "node:crypto";
import { isRecord } from "./json.ts";
import type { PollingConfig } from "./config.ts";
import {
  externalActivityDigest,
  isValidRepoSegment,
  matchRequestedReviewer,
  type DiscussionItem,
  type EvidencePrior,
  type GitHubUser,
  type OpenPullsResult,
  type PostedIds,
  type PullEvidence,
  type PullFile,
  type PullSummary,
  type ReviewerMatch,
  type StreamPrior,
} from "./github.ts";
import type {
  Store,
  WatchActivationRecord,
  WatchRecord,
  WriteIntentRecord,
} from "./store.ts";

export type WatchPermittedAction = "comment" | "approve" | "reply" | "resolve_thread";

export interface WatchPredicate {
  readonly kind: "requested_reviewer";
  readonly teams?: readonly string[];
}

export interface WatchProposal {
  readonly id: string;
  readonly version: number;
  readonly repos: readonly string[];
  readonly predicate: WatchPredicate;
  readonly permittedActions: readonly WatchPermittedAction[];
  readonly provenanceText: string;
  readonly confirmationText: string;
}

export interface WatchDefinition {
  readonly id: string;
  readonly version: number;
  readonly repos: readonly string[];
  readonly predicate: WatchPredicate;
  readonly permittedActions: readonly WatchPermittedAction[];
  readonly provenanceText: string;
  readonly state: string;
}

export interface ConfirmedWatch {
  readonly watch: WatchRecord;
  readonly activation: WatchActivationRecord;
}

export type WatchErrorCode =
  | "watch_invalid"
  | "watch_not_found"
  | "watch_already_active"
  | "watch_inactive";

export class WatchError extends Error {
  readonly code: WatchErrorCode;

  constructor(code: WatchErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "WatchError";
    this.code = code;
  }
}

const allowedActions: ReadonlySet<string> = new Set([
  "comment",
  "approve",
  "reply",
  "resolve_thread",
]);
function isValidWatchRepo(value: string): boolean {
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => isValidRepoSegment(part));
}

export function isWatchPermittedAction(value: unknown): value is WatchPermittedAction {
  return typeof value === "string" && allowedActions.has(value);
}

function parseWatchJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new WatchError("watch_invalid", "stored watch JSON is invalid");
  }
}

function parseWatchRepos(raw: string): readonly string[] {
  const parsed: unknown = parseWatchJson(raw);
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string" && isValidWatchRepo(item))) {
    throw new WatchError("watch_invalid", "stored watch repos are invalid");
  }
  return parsed;
}

function parseWatchActions(raw: string): readonly WatchPermittedAction[] {
  const parsed: unknown = parseWatchJson(raw);
  if (!Array.isArray(parsed)) throw new WatchError("watch_invalid", "stored permitted actions are invalid");
  if (!parsed.every(isWatchPermittedAction)) {
    throw new WatchError("watch_invalid", "stored permitted actions are invalid");
  }
  return parsed as WatchPermittedAction[];
}

function parseWatchPredicate(raw: string): WatchPredicate {
  const parsed: unknown = parseWatchJson(raw);
  if (!isRecord(parsed) || parsed.kind !== "requested_reviewer") {
    throw new WatchError("watch_invalid", "stored watch predicate is invalid");
  }
  if (parsed.teams === undefined) return { kind: "requested_reviewer" };
  if (!Array.isArray(parsed.teams) || !parsed.teams.every((team): team is string => typeof team === "string")) {
    throw new WatchError("watch_invalid", "stored watch teams are invalid");
  }
  return { kind: "requested_reviewer", teams: parsed.teams };
}

function parseWatchProvenance(raw: string): string {
  const parsed: unknown = parseWatchJson(raw);
  if (!isRecord(parsed)) throw new WatchError("watch_invalid", "stored watch provenance is invalid");
  return typeof parsed.text === "string" ? parsed.text : "";
}

function validateProposal(input: {
  readonly repos: readonly string[];
  readonly predicate: WatchPredicate;
  readonly permittedActions: readonly string[];
  readonly provenanceText: string;
}): {
  readonly repos: readonly string[];
  readonly predicate: WatchPredicate;
  readonly permittedActions: readonly WatchPermittedAction[];
  readonly provenanceText: string;
} {
  if (input.repos.length === 0 || input.repos.some((repo) => !isValidWatchRepo(repo))) {
    throw new WatchError("watch_invalid", "repos must be non-empty owner/repo strings");
  }
  if (input.predicate.kind !== "requested_reviewer") {
    throw new WatchError("watch_invalid", "predicate kind must be requested_reviewer");
  }
  if (
    input.predicate.teams !== undefined &&
    input.predicate.teams.some((team) => team.trim().length === 0)
  ) {
    throw new WatchError("watch_invalid", "predicate teams must be non-empty strings");
  }
  if (
    input.permittedActions.length === 0 ||
    input.permittedActions.some((action) => !isWatchPermittedAction(action))
  ) {
    throw new WatchError("watch_invalid", "permitted actions are invalid");
  }
  if (input.provenanceText.trim().length === 0) {
    throw new WatchError("watch_invalid", "provenance text is required");
  }
  const uniqueRepos = [...new Set(input.repos)];
  const uniqueActions = [...new Set(input.permittedActions)].filter(isWatchPermittedAction);
  return {
    repos: uniqueRepos,
    predicate: input.predicate,
    permittedActions: uniqueActions,
    provenanceText: input.provenanceText,
  };
}

export function confirmationTextFor(input: {
  readonly repos: readonly string[];
  readonly permittedActions: readonly string[];
}): string {
  return `Monitor ${input.repos.join(", ")} and autonomously review and post matching PRs using these actions: ${input.permittedActions.join(", ")}. Matching PRs are reviewed and posted without further confirmation until stopped.`;
}

export class WatchManager {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  createProposal(input: {
    readonly repos: readonly string[];
    readonly predicate: WatchPredicate;
    readonly permittedActions: readonly string[];
    readonly provenanceText: string;
  }): WatchProposal {
    const validated = validateProposal(input);
    return {
      id: randomUUID(),
      version: 1,
      ...validated,
      confirmationText: confirmationTextFor(validated),
    };
  }

  confirmProposal(
    proposal: WatchProposal,
    input: {
      readonly ownerSession: string;
      readonly configGeneration: number;
      readonly profileJson: string;
      readonly frontierChoice?: "new_baseline" | "catch_up";
    },
  ): ConfirmedWatch {
    const validated = validateProposal(proposal);
    const state = "active";
    const watch = this.store.createWatch({
      id: proposal.id,
      version: proposal.version,
      reposJson: JSON.stringify(validated.repos),
      predicateJson: JSON.stringify(validated.predicate),
      permittedActionsJson: JSON.stringify(validated.permittedActions),
      provenanceJson: JSON.stringify({ text: validated.provenanceText }),
      state,
    });
    const activation = this.store.createWatchActivation({
      id: randomUUID(),
      watchId: watch.id,
      watchVersion: watch.version,
      ownerSession: input.ownerSession,
      configGeneration: input.configGeneration,
      profileJson: input.profileJson,
      frontierJson: JSON.stringify({ choice: input.frontierChoice ?? "new_baseline" }),
      state: "active",
    });
    return { watch, activation };
  }

  stopWatch(
    watchId: string,
  ): {
    readonly watch: WatchRecord;
    readonly stoppedActivations: number;
    readonly cancelledPendingWrites: number;
  } {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new WatchError("watch_not_found", `watch ${watchId}`);
    let stopped = 0;
    for (const activation of this.store.listActivations(watchId)) {
      if (activation.state === "active" || activation.state === "interrupted_pending_reconfirmation") {
        this.store.updateWatchActivation(activation.id, "stopped", "operator_stop");
        stopped += 1;
      }
    }
    const updated = this.store.updateWatchState(watchId, "stopped");
    let cancelled = 0;
    for (const intent of this.store.listWriteIntents()) {
      if (intent.mode !== "live" || intent.outcome !== "not_dispatched") continue;
      if (!isPendingWatchIntent(intent, watchId)) continue;
      this.store.addWriteAttempt(
        intent.id,
        1,
        "failed",
        JSON.stringify({ reason: "watch_stopped" }),
      );
      this.store.updateWriteIntentOutcome(intent.id, "failed");
      cancelled += 1;
    }
    return { watch: updated, stoppedActivations: stopped, cancelledPendingWrites: cancelled };
  }

  reconfirmWatch(
    watchId: string,
    input: {
      readonly ownerSession: string;
      readonly configGeneration: number;
      readonly profileJson: string;
      readonly frontierChoice: "new_baseline" | "catch_up";
    },
  ): ConfirmedWatch {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new WatchError("watch_not_found", `watch ${watchId}`);
    if (watch.state === "active") {
      throw new WatchError("watch_already_active", "active watch must be stopped before reconfirmation");
    }
    const activation = this.store.createWatchActivation({
      id: randomUUID(),
      watchId: watch.id,
      watchVersion: watch.version,
      ownerSession: input.ownerSession,
      configGeneration: input.configGeneration,
      profileJson: input.profileJson,
      frontierJson: JSON.stringify({ choice: input.frontierChoice }),
      state: "active",
    });
    const updated = this.store.updateWatchState(watch.id, "active");
    return { watch: updated, activation };
  }

  markRestart(): number {
    return this.store.markActiveActivationsInterrupted();
  }

  list(): readonly WatchDefinition[] {
    return this.store.listWatches().map((watch) => ({
      id: watch.id,
      version: watch.version,
      repos: parseWatchRepos(watch.reposJson),
      predicate: parseWatchPredicate(watch.predicateJson),
      permittedActions: parseWatchActions(watch.permittedActionsJson),
      provenanceText: parseWatchProvenance(watch.provenanceJson),
      state: watch.state,
    }));
  }
}

export function nextIntervalSeconds(
  currentSeconds: number,
  event: "activity" | "idle" | "failure",
  config: PollingConfig,
): number {
  if (event === "activity") return config.activeSeconds;
  if (currentSeconds <= config.activeSeconds) return config.baseSeconds;
  return Math.min(config.maxIdleSeconds, Math.max(config.baseSeconds, currentSeconds * 2));
}

export class PollingScheduler {
  private readonly config: PollingConfig;
  private readonly now: () => number;
  private readonly states = new Map<
    string,
    { intervalSeconds: number; nextAt: number; failures: number; lastActivityAt: number | null }
  >();

  constructor(config: PollingConfig, now: () => number = Date.now) {
    this.config = config;
    this.now = now;
  }

  register(key: string): void {
    if (!this.states.has(key)) {
      this.states.set(key, {
        intervalSeconds: this.config.baseSeconds,
        nextAt: this.now() + this.config.baseSeconds * 1000,
        failures: 0,
        lastActivityAt: null,
      });
    }
  }

  recordEvent(key: string, event: "activity" | "idle" | "failure"): void {
    const state = this.states.get(key);
    if (state === undefined) {
      this.register(key);
      this.recordEvent(key, event);
      return;
    }
    state.intervalSeconds = nextIntervalSeconds(state.intervalSeconds, event, this.config);
    state.failures = event === "failure" ? state.failures + 1 : 0;
    if (event === "activity") state.lastActivityAt = this.now();
    state.nextAt = this.now() + state.intervalSeconds * 1000;
  }

  intervalFor(key: string): number {
    return this.states.get(key)?.intervalSeconds ?? this.config.baseSeconds;
  }

  nextPollAt(key: string): number | undefined {
    return this.states.get(key)?.nextAt;
  }
}

export interface PollGitHub {
  getAuthenticatedUser(): Promise<GitHubUser>;
  listOpenPulls(
    owner: string,
    repo: string,
    prior?: StreamPrior<readonly PullSummary[]>,
  ): Promise<OpenPullsResult>;
  fetchEvidence(
    owner: string,
    repo: string,
    number: number,
    prior?: EvidencePrior,
  ): Promise<PullEvidence>;
  listUserTeams(): Promise<readonly string[]>;
}

export interface WatchReviewRequest {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly watchId: string;
  readonly activationId: string;
  readonly permittedActions: readonly WatchPermittedAction[];
}

export interface PollOnceInput {
  readonly store: Store;
  readonly github: PollGitHub;
  readonly ownerSession: string;
  readonly runReview: (request: WatchReviewRequest) => Promise<unknown>;
}

export interface PollOnceResult {
  readonly checked: number;
  readonly matched: number;
  readonly claimed: number;
  readonly unevaluable: number;
  readonly processed: number;
  readonly errors: readonly string[];
}

export async function pollOnce(input: PollOnceInput): Promise<PollOnceResult> {
  const result = {
    checked: 0,
    matched: 0,
    claimed: 0,
    unevaluable: 0,
    processed: 0,
    errors: [] as string[],
  };
  const activations = input.store
    .listActiveActivations()
    .filter((activation) => activation.ownerSession === input.ownerSession);
  if (activations.length === 0) return result;
  const principal = await input.github.getAuthenticatedUser();
  let teams: readonly string[] | undefined;
  let teamsUnavailable = false;
  let teamsLoaded = false;
  for (const activation of activations) {
    const watch = input.store.getWatch(activation.watchId);
    if (watch === undefined || watch.state !== "active") continue;
    const repos = parseWatchRepos(watch.reposJson);
    const permittedActions = parseWatchActions(watch.permittedActionsJson);
    for (const repoFullName of repos) {
      const [owner, repo] = repoFullName.split("/");
      if (owner === undefined || repo === undefined) continue;
      const priorRow = input.store.getPrWatermark(activation.id, repoFullName, 0, "open_pulls");
      const prior = parseOpenPullsPrior(priorRow);
      let open;
      try {
        open = await input.github.listOpenPulls(owner, repo, prior);
      } catch (error) {
        result.errors.push(`list_open_pulls:${repoFullName}:${errorCode(error)}`);
        continue;
      }
      if (!open.notModified) {
        input.store.upsertPrWatermark({
          activationId: activation.id,
          repoFullName,
          prNumber: 0,
          stream: "open_pulls",
          eventId: createHash("sha256").update(JSON.stringify(open.validator)).digest("hex"),
          digest: createHash("sha256").update(JSON.stringify(open.pulls)).digest("hex"),
          valueJson: JSON.stringify(open.pulls),
          validatorJson: JSON.stringify(open.validator),
          completeness: open.complete ? "complete" : "incomplete",
          coverageBoundary: open.validator.coverageBoundary,
        });
      }
      if (!open.complete) result.errors.push(`incomplete_pull_list:${repoFullName}`);
      for (const pull of open.pulls) {
        result.checked += 1;
        let match: ReviewerMatch;
        if (pull.requestedReviewers.includes(principal.login)) {
          match = { state: "matched", reason: "direct_request" };
        } else if (pull.requestedTeams.length === 0) {
          match = { state: "not_matched", reason: "not_requested" };
        } else {
          if (!teamsLoaded) {
            teamsLoaded = true;
            try {
              teams = await input.github.listUserTeams();
            } catch {
              teamsUnavailable = true;
            }
          }
          match = matchRequestedReviewer({
            requestedReviewers: pull.requestedReviewers,
            requestedTeams: pull.requestedTeams,
            principalLogin: principal.login,
            ...(teams === undefined ? {} : { userTeams: teams }),
            ...(teamsUnavailable ? { teamsUnavailable: true } : {}),
          });
        }
        if (match.state === "unevaluable") {
          result.unevaluable += 1;
          continue;
        }
        if (match.state !== "matched") continue;
        result.matched += 1;
        let evidence: PullEvidence;
        try {
          const prPrior = parseEvidencePrior(
            input.store.getPrWatermark(activation.id, repoFullName, pull.number, "pr_activity"),
          );
          evidence = await input.github.fetchEvidence(owner, repo, pull.number, prPrior);
        } catch (error) {
          result.errors.push(`fetch_evidence:${repoFullName}#${pull.number}:${errorCode(error)}`);
          continue;
        }
        const postedIds = postedIdsFromIntents(input.store.listWriteIntents());
        const digest = externalActivityDigest(evidence, postedIds);
        const eventId = createHash("sha256")
          .update(`${activation.id}:${repoFullName}#${pull.number}:${digest}`)
          .digest("hex");
        const claim = input.store.claimEvent(
          activation.id,
          eventId,
          "pr_activity",
          "claimed",
        );
        if (!claim.claimed) continue;
        result.claimed += 1;
        input.store.upsertPrWatermark({
          activationId: activation.id,
          repoFullName,
          prNumber: pull.number,
          stream: "pr_activity",
          eventId,
          digest,
          valueJson: JSON.stringify({
            headSha: evidence.headSha,
            match: match.reason,
            streams: {
              issueComments: evidence.issueComments,
              reviewComments: evidence.reviewComments,
              reviews: evidence.reviews,
              files: evidence.files,
            },
          }),
          validatorJson: JSON.stringify({ prStreams: evidence.validators ?? {}, openPulls: open.validator }),
          completeness: evidence.filesComplete && evidence.discussionComplete ? "complete" : "incomplete",
          coverageBoundary: `files:${evidence.files.length}:comments:${evidence.issueComments.length + evidence.reviewComments.length + evidence.reviews.length}`,
        });
        try {
          await input.runReview({
            repoFullName,
            prNumber: pull.number,
            prUrl: `https://github.com/${repoFullName}/pull/${pull.number}`,
            watchId: watch.id,
            activationId: activation.id,
            permittedActions,
          });
          result.processed += 1;
        } catch (error) {
          result.errors.push(`run_review:${repoFullName}#${pull.number}:${errorCode(error)}`);
        }
      }
    }
  }
  return result;
}

function isPendingWatchIntent(intent: WriteIntentRecord, watchId: string): boolean {
  try {
    const origin: unknown = parseWatchJson(intent.authorisingOriginJson);
    return isRecord(origin) && origin.kind === "watch" && origin.watchId === watchId;
  } catch {
    return false;
  }
}

function postedIdsFromIntents(intents: readonly WriteIntentRecord[]): PostedIds {
  const reviews = new Set<string>();
  const issueComments = new Set<string>();
  const reviewComments = new Set<string>();
  for (const intent of intents) {
    if (intent.outcome !== "posted" || intent.remoteId === null) continue;
    if (intent.kind === "review_submit_approve" || intent.kind === "review_submit_comment") {
      reviews.add(intent.remoteId);
    } else if (intent.kind === "pr_comment") {
      issueComments.add(intent.remoteId);
    } else if (intent.kind === "reply_comment") {
      reviewComments.add(intent.remoteId);
    }
  }
  return { reviews, issueComments, reviewComments };
}

function parseStreamPrior<T>(
  validators: Record<string, unknown>,
  streams: Record<string, unknown>,
  key: string,
): StreamPrior<readonly T[]> | undefined {
  const validator = validators[key];
  const cached = streams[key];
  if (!isRecord(validator) || typeof validator.complete !== "boolean" || !Array.isArray(cached)) {
    return undefined;
  }
  return {
    complete: validator.complete,
    ...(typeof validator.etag === "string" ? { etag: validator.etag } : {}),
    ...(typeof validator.lastModified === "string" ? { lastModified: validator.lastModified } : {}),
    ...(typeof validator.coverageBoundary === "string"
      ? { coverageBoundary: validator.coverageBoundary }
      : {}),
    cached: cached as readonly T[],
  };
}

function parseEvidencePrior(
  row: Record<string, unknown> | undefined,
): EvidencePrior | undefined {
  if (row === undefined) return undefined;
  try {
    const value: unknown = parseWatchJson(String(row.value_json ?? "null"));
    const validator: unknown = parseWatchJson(String(row.validator_json ?? "null"));
    if (!isRecord(value) || !isRecord(validator)) return undefined;
    const streams = value.streams;
    const prStreams = validator.prStreams;
    if (!isRecord(streams) || !isRecord(prStreams)) return undefined;
    const issueComments = parseStreamPrior<DiscussionItem>(prStreams, streams, "issueComments");
    const reviewComments = parseStreamPrior<DiscussionItem>(prStreams, streams, "reviewComments");
    const reviews = parseStreamPrior<DiscussionItem>(prStreams, streams, "reviews");
    const files = parseStreamPrior<PullFile>(prStreams, streams, "files");
    return {
      ...(issueComments === undefined ? {} : { issueComments }),
      ...(reviewComments === undefined ? {} : { reviewComments }),
      ...(reviews === undefined ? {} : { reviews }),
      ...(files === undefined ? {} : { files }),
    };
  } catch {
    return undefined;
  }
}

function parseOpenPullsPrior(
  row: Record<string, unknown> | undefined,
): StreamPrior<readonly PullSummary[]> | undefined {
  if (row === undefined) return undefined;
  try {
    const cached: unknown = parseWatchJson(String(row.value_json ?? "null"));
    const validator: unknown = parseWatchJson(String(row.validator_json ?? "null"));
    if (!Array.isArray(cached) || !isRecord(validator)) return undefined;
    const record = validator;
    if (typeof record.complete !== "boolean") return undefined;
    return {
      complete: record.complete,
      ...(typeof record.etag === "string" ? { etag: record.etag } : {}),
      ...(typeof record.lastModified === "string" ? { lastModified: record.lastModified } : {}),
      ...(typeof record.coverageBoundary === "string" ? { coverageBoundary: record.coverageBoundary } : {}),
      cached: cached as readonly PullSummary[],
    };
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string {
  if (isRecord(error) && "code" in error) return String(error.code);
  return "error";
}

export function overlappingWatchIds(
  store: Store,
  repoFullName: string,
): readonly string[] {
  return store
    .listWatches()
    .filter((watch) => {
      if (watch.state !== "active") return false;
      return parseWatchRepos(watch.reposJson).includes(repoFullName);
    })
    .map((watch) => watch.id);
}
