import { createHash, randomUUID } from "node:crypto";
import type { PollingConfig } from "./config.ts";
import {
  externalActivityDigest,
  matchRequestedReviewer,
  type GitHubUser,
  type PullEvidence,
  type PullSummary,
  type ReviewerMatch,
} from "./github.ts";
import type {
  Store,
  WatchActivationRecord,
  WatchRecord,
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

const allowedActions = new Set<WatchPermittedAction>([
  "comment",
  "approve",
  "reply",
  "resolve_thread",
]);
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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
  if (input.repos.length === 0 || input.repos.some((repo) => !repoPattern.test(repo))) {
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
    input.permittedActions.some((action) => !allowedActions.has(action as WatchPermittedAction))
  ) {
    throw new WatchError("watch_invalid", "permitted actions are invalid");
  }
  if (input.provenanceText.trim().length === 0) {
    throw new WatchError("watch_invalid", "provenance text is required");
  }
  const uniqueRepos = [...new Set(input.repos)];
  const uniqueActions = [...new Set(input.permittedActions)] as WatchPermittedAction[];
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

  stopWatch(watchId: string): { readonly watch: WatchRecord; readonly stoppedActivations: number } {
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
    return { watch: updated, stoppedActivations: stopped };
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
      repos: JSON.parse(watch.reposJson) as string[],
      predicate: JSON.parse(watch.predicateJson) as WatchPredicate,
      permittedActions: JSON.parse(watch.permittedActionsJson) as WatchPermittedAction[],
      provenanceText: (JSON.parse(watch.provenanceJson) as { text?: string }).text ?? "",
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
  ): Promise<{ readonly pulls: readonly PullSummary[]; readonly complete: boolean }>;
  fetchEvidence(owner: string, repo: string, number: number): Promise<PullEvidence>;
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
    const repos = JSON.parse(watch.reposJson) as string[];
    const permittedActions = JSON.parse(watch.permittedActionsJson) as WatchPermittedAction[];
    for (const repoFullName of repos) {
      const [owner, repo] = repoFullName.split("/");
      if (owner === undefined || repo === undefined) continue;
      let open;
      try {
        open = await input.github.listOpenPulls(owner, repo);
      } catch (error) {
        result.errors.push(`list_open_pulls:${repoFullName}:${errorCode(error)}`);
        continue;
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
          evidence = await input.github.fetchEvidence(owner, repo, pull.number);
        } catch (error) {
          result.errors.push(`fetch_evidence:${repoFullName}#${pull.number}:${errorCode(error)}`);
          continue;
        }
        const digest = externalActivityDigest(evidence);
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
          valueJson: JSON.stringify({ headSha: evidence.headSha, match: match.reason }),
          validatorJson: JSON.stringify({}),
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

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code: unknown }).code);
  }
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
      const repos = JSON.parse(watch.reposJson) as string[];
      return repos.includes(repoFullName);
    })
    .map((watch) => watch.id);
}
