import { createHash, randomUUID } from "node:crypto";
import { isRecord, parseStringArrayJson } from "./json.ts";
import {
  externalActivityDigest,
  isValidRepoFullName,
  isWatchAction,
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
  type UserTeamsResult,
  type WatchAction,
} from "./github.ts";
import type { RequestPriority } from "./governor.ts";
import type {
  Store,
  WatchActivationRecord,
  WatchRecord,
  WriteIntentRecord,
} from "./store.ts";
import { PublisherError } from "./publisher.ts";

export type WatchPermittedAction = WatchAction;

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

export function isValidWatchRepo(value: string): boolean {
  return isValidRepoFullName(value);
}

function repoIdentity(repo: string): string {
  return repo.toLowerCase();
}

function uniqueWatchRepos(repos: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const repo of repos) {
    const key = repoIdentity(repo);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(repo);
  }
  return unique;
}

function watchReposOverlap(left: readonly string[], right: readonly string[]): boolean {
  const leftKeys = new Set(left.map(repoIdentity));
  return right.some((repo) => leftKeys.has(repoIdentity(repo)));
}

export function overlapsSessionActiveWatch(
  store: Store,
  repos: readonly string[],
  ownerSession: string,
): boolean {
  return store.listWatches().some((watch) => {
    if (watch.state !== "active") return false;
    let watchRepos: readonly string[];
    try {
      watchRepos = parseWatchRepos(watch.reposJson);
    } catch {
      return false;
    }
    if (!watchReposOverlap(watchRepos, repos)) return false;
    return store
      .listActivations(watch.id)
      .some(
        (activation) =>
          activation.state === "active" && activation.ownerSession === ownerSession,
      );
  });
}

export function isWatchPermittedAction(value: unknown): value is WatchPermittedAction {
  return isWatchAction(value);
}

function parseWatchJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new WatchError("watch_invalid", "stored watch JSON is invalid");
  }
}

function parseWatchRepos(raw: string): readonly string[] {
  const parsed = parseStringArrayJson(raw);
  if (parsed === undefined || !parsed.every(isValidWatchRepo)) {
    throw new WatchError("watch_invalid", "stored watch repos are invalid");
  }
  return uniqueWatchRepos(parsed);
}

function parseWatchActions(raw: string): readonly WatchPermittedAction[] {
  const parsed = parseStringArrayJson(raw);
  if (parsed === undefined || !parsed.every(isWatchPermittedAction)) {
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
  if (parsed.teams.length === 0) return { kind: "requested_reviewer" };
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
  if (
    input.repos.length === 0 ||
    input.repos.length > 20 ||
    input.repos.some((repo) => repo.length > 100 || !isValidWatchRepo(repo))
  ) {
    throw new WatchError("watch_invalid", "repos must contain 1-20 valid owner/repo strings of at most 100 characters");
  }
  if (input.predicate.kind !== "requested_reviewer") {
    throw new WatchError("watch_invalid", "predicate kind must be requested_reviewer");
  }
  const rawTeams: unknown = input.predicate.teams;
  if (
    rawTeams !== undefined &&
    (!Array.isArray(rawTeams) ||
      rawTeams.some((team) => typeof team !== "string" || team.trim().length === 0))
  ) {
    throw new WatchError("watch_invalid", "predicate teams must be non-empty strings");
  }
  if (
    input.permittedActions.length === 0 ||
    input.permittedActions.some((action) => !isWatchPermittedAction(action))
  ) {
    throw new WatchError("watch_invalid", "permitted actions are invalid");
  }
  if (
    !input.permittedActions.includes("comment") &&
    !input.permittedActions.includes("approve")
  ) {
    throw new WatchError(
      "watch_invalid",
      "permitted actions must include comment or approve to publish watch reviews",
    );
  }
  if (input.provenanceText.trim().length === 0 || input.provenanceText.length > 2000) {
    throw new WatchError("watch_invalid", "provenance text is required and must be at most 2000 characters");
  }
  const uniqueRepos = uniqueWatchRepos(input.repos);
  const uniqueActions = [...new Set(input.permittedActions)].filter(isWatchPermittedAction);
  const uniqueTeams =
    rawTeams === undefined
      ? undefined
      : [...new Set((rawTeams as readonly string[]).map((team) => team.trim()))];
  const normalizedTeams =
    uniqueTeams !== undefined && uniqueTeams.length > 0 ? uniqueTeams : undefined;
  return {
    repos: uniqueRepos,
    predicate:
      normalizedTeams === undefined
        ? { kind: "requested_reviewer" }
        : { kind: "requested_reviewer", teams: normalizedTeams },
    permittedActions: uniqueActions,
    provenanceText: input.provenanceText,
  };
}

export function confirmationTextFor(input: {
  readonly version?: number;
  readonly repos: readonly string[];
  readonly predicate?: WatchPredicate;
  readonly permittedActions: readonly string[];
}): string {
  const teams =
    input.predicate?.kind === "requested_reviewer" &&
    input.predicate.teams !== undefined &&
    input.predicate.teams.length > 0
      ? ` for teams ${input.predicate.teams.join(", ")}`
      : "";
  return `Watch version ${input.version ?? 1}: monitor ${input.repos.join(", ")} for PRs where a requested reviewer matches (${input.predicate?.kind ?? "requested_reviewer"}${teams}) and autonomously review and post matching PRs using these actions: ${input.permittedActions.join(", ")}. Matching PRs are reviewed and posted without further confirmation until stopped.`;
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
      confirmationText: confirmationTextFor({ ...validated, version: 1 }),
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
    return this.store.transaction(() => {
      if (overlapsSessionActiveWatch(this.store, validated.repos, input.ownerSession)) {
        throw new WatchError(
          "watch_already_active",
          "an active watch already covers the requested repository for this session",
        );
      }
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
    });
  }

  stopWatch(
    watchId: string,
  ): {
    readonly watch: WatchRecord;
    readonly stoppedActivations: number;
    readonly cancelledPendingWrites: number;
  } {
    return this.store.transaction(() => {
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
        const attempts = this.store.listWriteAttempts(intent.id);
        const attemptNo = Math.max(0, ...attempts.map((attempt) => attempt.attemptNo)) + 1;
        this.store.addWriteAttempt(
          intent.id,
          attemptNo,
          "failed",
          JSON.stringify({ reason: "watch_stopped" }),
        );
        this.store.updateWriteIntentOutcome(intent.id, "failed");
        cancelled += 1;
      }
      return { watch: updated, stoppedActivations: stopped, cancelledPendingWrites: cancelled };
    });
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
    return this.store.transaction(() => {
      const watch = this.store.getWatch(watchId);
      if (watch === undefined) throw new WatchError("watch_not_found", `watch ${watchId}`);
      if (watch.state === "active") {
        throw new WatchError("watch_already_active", "active watch must be stopped before reconfirmation");
      }
      if (watch.state !== "interrupted_pending_reconfirmation") {
        throw new WatchError(
          "watch_inactive",
          "watch must be interrupted pending reconfirmation before it can be reactivated",
        );
      }
      if (overlapsSessionActiveWatch(this.store, parseWatchRepos(watch.reposJson), input.ownerSession)) {
        throw new WatchError(
          "watch_already_active",
          "an active watch already covers the requested repository for this session",
        );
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
    });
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

export interface PollGitHub {
  getAuthenticatedUser(priority?: RequestPriority): Promise<GitHubUser>;
  listOpenPulls(
    owner: string,
    repo: string,
    prior?: StreamPrior<readonly PullSummary[]>,
    priority?: RequestPriority,
  ): Promise<OpenPullsResult>;
  fetchEvidence(
    owner: string,
    repo: string,
    number: number,
    prior?: EvidencePrior,
    options?: { readonly includeCI?: boolean; readonly priority?: RequestPriority },
  ): Promise<PullEvidence>;
  listUserTeams(): Promise<readonly string[] | UserTeamsResult>;
}

export interface WatchReviewRequest {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly watchId: string;
  readonly activationId: string;
  readonly permittedActions: readonly WatchPermittedAction[];
  readonly evidence?: PullEvidence;
}

export interface PollOnceInput {
  readonly store: Store;
  readonly github: PollGitHub;
  readonly ownerSession: string;
  readonly includeAllSessions?: boolean;
  readonly principalLogin?: string;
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
    .filter(
      (activation) =>
        input.includeAllSessions === true || activation.ownerSession === input.ownerSession,
    );
  if (activations.length === 0) return result;
  let writeIntentSnapshot: readonly WriteIntentRecord[] | undefined;
  const principalLogin =
    input.principalLogin ?? (await input.github.getAuthenticatedUser("poll")).login;
  let teams: readonly string[] | undefined;
  let teamsUnavailable = false;
  let teamsLoaded = false;
  for (const activation of activations) {
    const watch = input.store.getWatch(activation.watchId);
    if (watch === undefined || watch.state !== "active") continue;
    let repos: readonly string[];
    let permittedActions: readonly WatchPermittedAction[];
    try {
      repos = parseWatchRepos(watch.reposJson);
      permittedActions = parseWatchActions(watch.permittedActionsJson);
    } catch (error) {
      result.errors.push(`watch_invalid:${activation.watchId}:${errorCode(error)}`);
      continue;
    }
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
        try {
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
        } catch (error) {
          result.errors.push(`watermark:${repoFullName}#0:${errorCode(error)}`);
        }
      }
      if (!open.complete) result.errors.push(`incomplete_pull_list:${repoFullName}`);
      const seenPullNumbers = new Set<number>();
      for (const pull of open.pulls) {
        if (seenPullNumbers.has(pull.number)) continue;
        seenPullNumbers.add(pull.number);
        result.checked += 1;
        try {
          let match: ReviewerMatch;
          if (
            pull.requestedReviewers.some(
              (reviewer) => reviewer.toLowerCase() === principalLogin.toLowerCase(),
            )
          ) {
            match = { state: "matched", reason: "direct_request" };
          } else if (pull.requestedTeams.length === 0) {
            match = { state: "not_matched", reason: "not_requested" };
          } else {
            if (!teamsLoaded) {
              teamsLoaded = true;
              try {
                const loaded = await input.github.listUserTeams();
                if (isUserTeamsResult(loaded)) {
                  teams = loaded.teams;
                  if (!loaded.complete) teamsUnavailable = true;
                } else {
                  teams = loaded;
                }
              } catch (error) {
                teamsUnavailable = true;
                result.errors.push(`list_user_teams:${errorCode(error)}`);
              }
            }
            match = matchRequestedReviewer({
              requestedReviewers: pull.requestedReviewers,
              requestedTeams: pull.requestedTeams,
              principalLogin,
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
            evidence = await input.github.fetchEvidence(owner, repo, pull.number, prPrior, {
              priority: "poll",
              includeCI: true,
            });
          } catch (error) {
            result.errors.push(`fetch_evidence:${repoFullName}#${pull.number}:${errorCode(error)}`);
            continue;
          }
          const intents = (writeIntentSnapshot ??= input.store.listWriteIntents());
          const postedIds = postedIdsFromIntents(intents);
          const knownMarkers = new Set(
            intents
              .filter((intent) => intentTargetsPull(intent.targetJson, repoFullName, pull.number))
              .map((intent) => intent.marker)
              .filter((marker) => marker.length > 0),
          );
          const digest = externalActivityDigest(evidence, postedIds, knownMarkers);
          const eventId = createHash("sha256")
            .update(`${activation.id}:${repoFullName}#${pull.number}:${digest}`)
            .digest("hex");
          const watermarkInput = {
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
          };
          const writeWatermark = (): void => {
            input.store.transaction(() => input.store.upsertPrWatermark(watermarkInput));
          };
          let claim = input.store.claimEvent(
            activation.id,
            eventId,
            "pr_activity",
            "claimed",
          );
          if (!claim.claimed) {
            const existingClaim = input.store.getEventClaim(activation.id, eventId);
            if (existingClaim?.outcome === "processed") {
              const previous = input.store.getPrWatermark(
                activation.id,
                repoFullName,
                pull.number,
                "pr_activity",
              );
              if (previous?.event_id !== eventId) {
                try {
                  writeWatermark();
                } catch (error) {
                  result.errors.push(`watermark:${repoFullName}#${pull.number}:${errorCode(error)}`);
                }
              }
              continue;
            }
            if (existingClaim?.outcome === "claimed") {
              const previous = input.store.getPrWatermark(
                activation.id,
                repoFullName,
                pull.number,
                "pr_activity",
              );
              if (previous?.event_id === eventId) {
                input.store.transaction(() =>
                  input.store.updateEventClaimOutcome(activation.id, eventId, "processed"),
                );
                continue;
              }
              const frozenCycleId = input.store.getFrozenCycleIdForActivationPr(
                activation.id,
                repoFullName,
                pull.number,
                existingClaim.createdAt,
              );
              if (
                frozenCycleId !== undefined &&
                input.store.hasWriteIntentForCycle(frozenCycleId)
              ) {
                input.store.transaction(() => {
                  input.store.updateEventClaimOutcome(activation.id, eventId, "processed", frozenCycleId);
                  input.store.upsertPrWatermark(watermarkInput);
                });
                continue;
              }
              input.store.deleteEventClaim(activation.id, eventId);
              claim = input.store.claimEvent(activation.id, eventId, "pr_activity", "claimed");
            }
          }
          if (!claim.claimed) continue;
          result.claimed += 1;
          let reviewResult: unknown;
          try {
            reviewResult = await input.runReview({
              repoFullName,
              prNumber: pull.number,
              prUrl: `https://github.com/${repoFullName}/pull/${pull.number}`,
              watchId: watch.id,
              activationId: activation.id,
              permittedActions,
              evidence,
            });
          } catch (error) {
            if (error instanceof PublisherError && error.code !== "unresolved_write_intent") {
              try {
                input.store.updateEventClaimOutcome(activation.id, eventId, "processed");
              } catch (claimError) {
                result.errors.push(
                  `record_claim:${repoFullName}#${pull.number}:${errorCode(claimError)}`,
                );
              }
              try {
                writeWatermark();
              } catch (watermarkError) {
                result.errors.push(
                  `watermark:${repoFullName}#${pull.number}:${errorCode(watermarkError)}`,
                );
              }
              result.errors.push(
                `run_review:${repoFullName}#${pull.number}:${error.code}`,
              );
              result.processed += 1;
              continue;
            }
            input.store.deleteEventClaim(activation.id, eventId);
            result.errors.push(`run_review:${repoFullName}#${pull.number}:${errorCode(error)}`);
            continue;
          }
          const reviewStatus =
            isRecord(reviewResult) && typeof reviewResult.status === "string"
              ? reviewResult.status
              : undefined;
          const cycleId = reviewCycleId(reviewResult);
          if (reviewStatus !== "frozen" || cycleId === undefined) {
            input.store.deleteEventClaim(activation.id, eventId);
            result.errors.push(
              `run_review:${repoFullName}#${pull.number}:${
                reviewStatus !== "frozen"
                  ? (reviewStatus ?? "invalid_review_result")
                  : "invalid_review_result"
              }`,
            );
            continue;
          }
          try {
            input.store.transaction(() =>
              input.store.updateEventClaimOutcome(activation.id, eventId, "processed", cycleId),
            );
          } catch (error) {
            result.errors.push(`record_claim:${repoFullName}#${pull.number}:${errorCode(error)}`);
          }
          const publicationFailure = reviewPublicationFailure(reviewResult);
          if (publicationFailure !== undefined) {
            result.errors.push(`publish:${repoFullName}#${pull.number}:${publicationFailure}`);
          }
          try {
            writeWatermark();
          } catch (error) {
            result.errors.push(`watermark:${repoFullName}#${pull.number}:${errorCode(error)}`);
          }
          writeIntentSnapshot = undefined;
          result.processed += 1;
        } catch (error) {
          result.errors.push(`poll_pr:${repoFullName}#${pull.number}:${errorCode(error)}`);
        }
      }
    }
  }
  return result;
}

function isUserTeamsResult(
  value: readonly string[] | UserTeamsResult,
): value is UserTeamsResult {
  return !Array.isArray(value);
}

function reviewCycleId(reviewResult: unknown): string | undefined {
  if (!isRecord(reviewResult)) return undefined;
  const cycle = reviewResult.cycle;
  return isRecord(cycle) && typeof cycle.id === "string" && cycle.id.trim().length > 0
    ? cycle.id
    : undefined;
}

function reviewPublicationFailure(reviewResult: unknown): string | undefined {
  if (!isRecord(reviewResult)) return undefined;
  const publication = reviewResult.publication;
  if (!isRecord(publication)) return undefined;
  return typeof publication.reason === "string" ? publication.reason : undefined;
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

function intentTargetsPull(targetJson: string, repoFullName: string, prNumber: number): boolean {
  try {
    const parsed: unknown = JSON.parse(targetJson);
    if (!isRecord(parsed)) return false;
    const targetRepo =
      typeof parsed.repoFullName === "string"
        ? parsed.repoFullName
        : typeof parsed.owner === "string" && typeof parsed.repo === "string"
          ? `${parsed.owner}/${parsed.repo}`
          : "";
    return (
      targetRepo.toLowerCase() === repoFullName.toLowerCase() &&
      typeof parsed.number === "number" &&
      parsed.number === prNumber
    );
  } catch {
    return false;
  }
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string");
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPullSummary(value: unknown): value is PullSummary {
  return (
    isRecord(value) &&
    typeof value.owner === "string" &&
    typeof value.repo === "string" &&
    typeof value.repoFullName === "string" &&
    isFiniteNumber(value.number) &&
    typeof value.title === "string" &&
    typeof value.body === "string" &&
    typeof value.state === "string" &&
    typeof value.draft === "boolean" &&
    typeof value.merged === "boolean" &&
    typeof value.userLogin === "string" &&
    typeof value.baseSha === "string" &&
    typeof value.headSha === "string" &&
    typeof value.headRepoFullName === "string" &&
    typeof value.baseRepoFullName === "string" &&
    isStringArray(value.requestedReviewers) &&
    isStringArray(value.requestedTeams) &&
    typeof value.updatedAt === "string"
  );
}

function isPullFile(value: unknown): value is PullFile {
  return (
    isRecord(value) &&
    typeof value.filename === "string" &&
    typeof value.status === "string" &&
    isFiniteNumber(value.additions) &&
    isFiniteNumber(value.deletions) &&
    isFiniteNumber(value.changes) &&
    (value.patch === undefined || typeof value.patch === "string")
  );
}

function isDiscussionItem(value: unknown): value is DiscussionItem {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.author === "string" &&
    typeof value.body === "string" &&
    (value.createdAt === undefined || typeof value.createdAt === "string") &&
    (value.updatedAt === undefined || typeof value.updatedAt === "string") &&
    (value.inReplyToId === undefined || typeof value.inReplyToId === "string")
  );
}

function parseStreamPrior<T>(
  validators: Record<string, unknown>,
  streams: Record<string, unknown>,
  key: string,
  isValid: (value: unknown) => value is T,
): StreamPrior<readonly T[]> | undefined {
  const validator = validators[key];
  const cached = streams[key];
  if (
    !isRecord(validator) ||
    typeof validator.complete !== "boolean" ||
    !Array.isArray(cached) ||
    !cached.every(isValid)
  ) {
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
    const issueComments = parseStreamPrior<DiscussionItem>(prStreams, streams, "issueComments", isDiscussionItem);
    const reviewComments = parseStreamPrior<DiscussionItem>(prStreams, streams, "reviewComments", isDiscussionItem);
    const reviews = parseStreamPrior<DiscussionItem>(prStreams, streams, "reviews", isDiscussionItem);
    const files = parseStreamPrior<PullFile>(prStreams, streams, "files", isPullFile);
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
    if (!Array.isArray(cached) || !cached.every(isPullSummary) || !isRecord(validator)) return undefined;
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
      try {
        return watchReposOverlap(parseWatchRepos(watch.reposJson), [repoFullName]);
      } catch {
        return false;
      }
    })
    .map((watch) => watch.id);
}
