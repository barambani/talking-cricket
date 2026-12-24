import { randomUUID } from "node:crypto";
import { asRecord } from "./json.ts";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG_PATH,
  MAX_REVIEWER_COUNT,
  isValidReviewerCount,
  loadConfig,
  reloadConfig,
  type Config,
  type ConfigReloadResult,
  type ModelProfile,
} from "./config.ts";
import { SecretResolver, type SecretStatusEntry } from "./secrets.ts";
import {
  Store,
  type ConfirmationKind,
  type WatchActivationRecord,
  type WatchRecord,
  type WriteIntentRecord,
} from "./store.ts";
import {
  GitHubClient,
  GitHubError,
  parsePrUrl,
  parseRepoUrl,
  type PullSummary,
} from "./github.ts";
import {
  completeGuarded,
  createProvider,
  probeProvider,
  capabilitiesFor,
  type JsonSchema,
  type Provider,
} from "./providers.ts";
import {
  createPublishConfirmation,
  createSimpleActionConfirmation,
  createThreadActionConfirmation,
  payloadDigest,
  publishReview,
  publishSimpleAction as publishSimpleActionCall,
  publishThreadAction as publishThreadActionCall,
  reconcileIntent,
  stableStringify,
  type ReviewDraft,
} from "./publisher.ts";
import { runReviewCycle, type ReviewRunResult } from "./review.ts";
import type { ActivityEvent, ActivityListener } from "./activity.ts";
import {
  CRITICALITY_VALUES,
  criticalityLabel,
  inlineCommentLink,
  isCriticality,
  legacyCriticality,
  markdownLink,
  prLink,
  type ProposedPrComment,
} from "./findings.ts";
import {
  createLogger,
  errorLogFields,
  logLevelFromEnv,
  type Logger,
  type LogLevel,
} from "./log.ts";
import { loadSkillBundle, type SkillBundle } from "./skills.ts";
import {
  WatchManager,
  isWatchPermittedAction,
  overlappingWatchIds,
  pollOnce,
  type ConfirmedWatch,
  type PollGitHub,
  type PollOnceResult,
  type WatchDefinition,
  type WatchPermittedAction,
  type WatchProposal,
  type WatchReviewRequest,
} from "./watches.ts";

export type AppErrorCode =
  | "owner_active"
  | "principal_changed"
  | "credential_unresolved"
  | "review_not_frozen"
  | "capability_unsupported"
  | "app_invalid";

export const HARNESS_VERSION = "0.1.0";
export const PROBE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const ALL_REVIEW_ACTIONS = ["comment", "approve", "reply", "resolve_thread"] as const;

export class AppError extends Error {
  readonly code: AppErrorCode;

  constructor(code: AppErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AppError";
    this.code = code;
  }
}

export interface AppOptions {
  readonly configPath?: string;
  readonly dryRun?: boolean;
  readonly storePath?: string;
  readonly providerFactory?: (profile: ModelProfile, config: Config) => Provider;
  readonly githubFactory?: (token: string, config: Config) => GitHubClient & PollGitHub;
  readonly secretResolver?: SecretResolver;
  readonly fetchImpl?: typeof fetch;
  readonly skillRoot?: string;
  readonly now?: () => number;
  readonly logger?: Logger;
  readonly logLevel?: LogLevel;
  readonly logPath?: string;
}

export interface PendingPublish {
  readonly cycleId: string;
  readonly confirmationId: string;
  readonly payloadDigest: string;
  readonly pinDigest: string;
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly permittedActions: readonly string[];
  readonly draft: ReviewDraft;
  readonly cycle: NonNullable<ReturnType<Store["getCycle"]>>;
}

interface PendingSimpleActionBase {
  readonly cycle: NonNullable<ReturnType<Store["getCycle"]>>;
  readonly body: string;
  readonly confirmationId: string;
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly permittedActions: readonly string[];
}

export type PendingSimpleAction =
  | (PendingSimpleActionBase & { readonly kind: "pr_comment" })
  | (PendingSimpleActionBase & { readonly kind: "reply_comment"; readonly commentId: string });

export interface PendingThreadAction {
  readonly cycle: NonNullable<ReturnType<Store["getCycle"]>>;
  readonly threadNodeId: string;
  readonly resolve: boolean;
  readonly confirmationId: string;
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly permittedActions: readonly string[];
}

export interface AppStatus {
  readonly ownerSession: string;
  readonly configGeneration: number;
  readonly modelProfile: ModelProfile;
  readonly dryRun: boolean;
  readonly logPath?: string;
  readonly credentialStatus: readonly SecretStatusEntry[];
  readonly watches: readonly Pick<WatchRecord, "id" | "version" | "state">[];
  readonly activations: readonly Pick<
    WatchActivationRecord,
    "id" | "watchId" | "state" | "stopReason" | "frontierJson"
  >[];
  readonly unresolvedWriteIntents: readonly Pick<
    WriteIntentRecord,
    "id" | "outcome" | "kind" | "mode"
  >[];
  readonly modelCallCount: number;
}

export class App {
  readonly configPath: string;
  readonly dryRun: boolean;
  readonly store: Store;
  readonly resolver: SecretResolver;
  readonly ownerSession: string;
  readonly now: () => number;
  readonly logger: Logger;
  private readonly logPath: string | undefined;
  private readonly activityListeners = new Set<ActivityListener>();
  private config: Config;
  private readonly providerFactory: (profile: ModelProfile, config: Config) => Provider;
  private readonly githubFactory: (token: string, config: Config) => GitHubClient & PollGitHub;
  private readonly skillRoot: string;
  private skillBundle: SkillBundle | undefined;
  private githubClient: (GitHubClient & PollGitHub) | undefined;
  private githubPrincipal: string | undefined;

  private constructor(input: {
    readonly options: AppOptions;
    readonly config: Config;
    readonly store: Store;
    readonly resolver: SecretResolver;
    readonly ownerSession: string;
    readonly skillRoot: string;
    readonly logger: Logger;
    readonly logPath: string | undefined;
  }) {
    this.configPath = input.config.sourcePath;
    this.dryRun = input.options.dryRun ?? false;
    this.store = input.store;
    this.resolver = input.resolver;
    this.ownerSession = input.ownerSession;
    this.config = input.config;
    this.now = input.options.now ?? Date.now;
    this.logger = input.logger.child({ scope: "app", ownerSession: input.ownerSession });
    this.logPath = input.logPath;
    this.providerFactory =
      input.options.providerFactory ??
      ((profile) => createProvider(profile, input.options.fetchImpl));
    this.githubFactory =
      input.options.githubFactory ??
      ((token) =>
        new GitHubClient({
          token,
          ...(input.options.fetchImpl === undefined ? {} : { fetchImpl: input.options.fetchImpl }),
          logger: input.logger,
        }) as GitHubClient & PollGitHub);
    this.skillRoot = input.skillRoot;
  }

  static async create(options: AppOptions = {}): Promise<App> {
    const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
    const storePath =
      options.storePath ?? join(dirname(loadConfigPathForStore(configPath)), "workflow.sqlite");
    const logPath =
      options.logPath ?? (options.logger === undefined ? join(dirname(storePath), "talking-cricket.log") : undefined);
    const logger =
      options.logger ??
      createLogger({
        level: options.logLevel ?? logLevelFromEnv(),
        ...(logPath === undefined ? {} : { filePath: logPath }),
      });
    logger.info("app.starting", {
      configPath,
      storePath,
      logPath,
      dryRun: options.dryRun ?? false,
    });
    let config: Config;
    try {
      config = await loadConfig(configPath, 1);
    } catch (error) {
      logger.error("config.load_failed", {
        configPath,
        ...errorLogFields(error),
        ...(error instanceof Error && "diagnostics" in error
          ? {
              diagnostics: (error as { diagnostics?: readonly { code: string; fieldPath: string }[] }).diagnostics?.map(
                (diagnostic) => ({ code: diagnostic.code, fieldPath: diagnostic.fieldPath }),
              ),
            }
          : {}),
      });
      throw error;
    }
    const store = new Store(storePath);
    try {
      const lease = store.acquireOwnerLease(randomUUID(), process.pid);
      const interrupted = store.markActiveActivationsInterrupted();
      const resolver =
        options.secretResolver ??
        new SecretResolver(config, {
          ...(options.now === undefined ? {} : { now: options.now }),
          logger,
        });
      const root = options.skillRoot ?? process.cwd();
      const app = new App({
        options,
        config,
        store,
        resolver,
        ownerSession: lease.ownerToken,
        skillRoot: root,
        logger,
        logPath,
      });
      logger.info("app.started", {
        configGeneration: config.generation,
        modelProfile: config.modelProfile,
        reviewerCount: config.reviewerCount,
        interruptedActivations: interrupted,
        dryRun: options.dryRun ?? false,
      });
      return app;
    } catch (error) {
      store.close();
      logger.error("app.start_failed", { ...errorLogFields(error) });
      if (error instanceof Error && error.name === "StoreError" && "code" in error) {
        const code = (error as { code: string }).code;
        if (code === "owner_active") {
          throw new AppError("owner_active", "another owner holds this workspace lease");
        }
      }
      throw error;
    }
  }

  close(): void {
    try {
      this.store.releaseOwnerLease();
    } catch {
      // Lease may already be gone; closing the DB is still required.
    }
    this.store.close();
    this.logger.debug("app.closed");
  }

  get currentConfig(): Config {
    return this.config;
  }

  subscribeActivity(listener: ActivityListener): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  private emitActivity(event: ActivityEvent): void {
    this.logger.debug("activity.event", { kind: event.kind });
    for (const listener of this.activityListeners) {
      try {
        listener(event);
      } catch {
        // UI listeners must never break operations.
      }
    }
  }

  private async ensureSkillBundle(): Promise<SkillBundle> {
    if (this.skillBundle === undefined) {
      this.skillBundle = await loadSkillBundle(this.skillRoot);
    }
    return this.skillBundle;
  }

  private async resolveModelKey(): Promise<string> {
    try {
      return await this.resolver.resolve(this.config.modelProfile.provider);
    } catch (error) {
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "provider credential unresolved",
      );
    }
  }

  private ensureCapabilityProbe(): void {
    const caps = capabilitiesFor(this.config.modelProfile);
    const probe = this.store.getLatestCapabilityProbe(
      caps.provider,
      caps.apiFamily,
      caps.endpoint,
      caps.model,
      caps.effort,
      caps.adapterContractVersion,
    );
    const now = this.now();
    const age = probe === undefined ? null : now - probe.checkedAt;
    if (
      probe === undefined ||
      probe.outcome !== "passed" ||
      probe.capabilitiesJson !== JSON.stringify(caps) ||
      age === null ||
      age > PROBE_MAX_AGE_MS
    ) {
      throw new AppError(
        "capability_unsupported",
        `no fresh passing capability probe for ${caps.provider}/${caps.model}; run the probe command first`,
      );
    }
  }

  async probeProfile(): Promise<{
    readonly outcome: "passed" | "failed";
    readonly detail: string;
    readonly profile: ModelProfile;
    readonly checkedAt: number;
  }> {
    const providerKey = await this.resolveModelKey();
    const provider = this.providerFactory(this.config.modelProfile, this.config);
    const caps = provider.capabilities;
    const result = await probeProvider(provider, providerKey, `capability-probe:${randomUUID()}`);
    const checkedAt = this.now();
    this.store.recordCapabilityProbe({
      id: randomUUID(),
      provider: caps.provider,
      apiFamily: caps.apiFamily,
      endpoint: caps.endpoint,
      model: caps.model,
      effort: caps.effort,
      adapterContractVersion: caps.adapterContractVersion,
      capabilitiesJson: JSON.stringify(caps),
      outcome: result.outcome,
      checkedAt,
      harnessVersion: HARNESS_VERSION,
    });
    if (result.outcome === "passed") {
      this.logger.info("probe.passed", {
        profile: this.config.modelProfile,
        checkedAt,
        capabilities: caps.adapterContractVersion,
      });
    } else {
      this.logger.error("probe.failed", {
        profile: this.config.modelProfile,
        detail: result.detail,
        checkedAt,
      });
    }
    return {
      outcome: result.outcome,
      detail: result.detail,
      profile: this.config.modelProfile,
      checkedAt,
    };
  }

  private async github(): Promise<GitHubClient & PollGitHub> {
    if (this.githubClient !== undefined) return this.githubClient;
    let token: string;
    try {
      token = await this.resolver.resolve("github");
    } catch (error) {
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "GitHub credential unresolved",
      );
    }
    const client = this.githubFactory(token, this.config);
    this.githubClient = client;
    return client;
  }

  private handleAuthFailure(): void {
    const pointerLabel = this.config.credentials.github?.label ?? "github";
    const binding = this.store.getCredentialBinding(pointerLabel, "github");
    if (binding !== undefined) {
      this.store.setCredentialBindingState(pointerLabel, "github", "invalid");
    }
    this.resolver.invalidate("github");
    this.store.invalidatePendingConfirmations();
    this.store.markActiveActivationsInterrupted();
    this.logger.warn("github.auth_failed", { pointerLabel, action: "credential_invalidated" });
  }

  private async verifyGithubPrincipal(): Promise<{ readonly principal: string; readonly login: string }> {
    const pointerLabel = this.config.credentials.github?.label ?? "github";
    const binding = this.store.getCredentialBinding(pointerLabel, "github");
    if (binding !== undefined && binding.state === "invalid") {
      throw new AppError(
        "credential_unresolved",
        `credential binding ${pointerLabel} is invalid; explicit rebind required`,
      );
    }
    const client = await this.github();
    let user;
    try {
      user = await client.getAuthenticatedUser();
    } catch (error) {
      if (error instanceof GitHubError && error.code === "unauthenticated") {
        this.handleAuthFailure();
      }
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "GitHub authentication failed",
      );
    }
    if (binding !== undefined && binding.principal !== user.principal) {
      this.store.setCredentialBindingState(pointerLabel, "github", "invalid");
      this.store.invalidatePendingConfirmations();
      this.store.markActiveActivationsInterrupted();
      this.logger.warn("github.principal_changed", {
        pointerLabel,
        expectedPrincipal: binding.principal,
        actualPrincipal: user.principal,
      });
      throw new AppError(
        "principal_changed",
        `credential pointer ${pointerLabel} now resolves to ${user.principal}, expected ${binding.principal}; explicit rebind required`,
      );
    }
    if (binding === undefined || binding.state !== "verified" || binding.principal !== user.principal) {
      this.store.upsertCredentialBinding({
        pointerLabel,
        provider: "github",
        principal: user.principal,
        verifiedAt: this.now(),
        state: "verified",
      });
    }
    this.githubPrincipal = user.principal;
    this.logger.debug("github.principal_verified", { principal: user.principal });
    return { principal: user.principal, login: user.login };
  }

  async rebindCredential(): Promise<{ readonly principal: string }> {
    const client = await this.github();
    const user = await client.getAuthenticatedUser();
    const pointerLabel = this.config.credentials.github?.label ?? "github";
    this.store.upsertCredentialBinding({
      pointerLabel,
      provider: "github",
      principal: user.principal,
      verifiedAt: this.now(),
      state: "verified",
    });
    this.store.invalidatePendingConfirmations();
    this.store.markActiveActivationsInterrupted();
    this.resolver.invalidate("github");
    this.logger.info("github.credential_rebound", { pointerLabel, principal: user.principal });
    return { principal: user.principal };
  }

  async reloadConfig(path?: string): Promise<ConfigReloadResult> {
    const result = await reloadConfig(this.config, path ?? this.configPath);
    if (result.status === "ok") {
      this.config = result.config;
      this.resolver.updateConfig(result.config);
      this.logger.info("config.reloaded", {
        previousGeneration: result.previousGeneration,
        activeGeneration: result.activeGeneration,
        changed: result.diff,
      });
    } else {
      this.logger.warn("config.reload_rejected", {
        activeGeneration: result.activeGeneration,
        diagnostics: result.diagnostics.map((diagnostic) => ({
          code: diagnostic.code,
          fieldPath: diagnostic.fieldPath,
        })),
      });
    }
    return result;
  }

  status(): AppStatus {
    return {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      modelProfile: this.config.modelProfile,
      dryRun: this.dryRun,
      ...(this.logPath === undefined ? {} : { logPath: this.logPath }),
      credentialStatus: this.resolver.status(),
      watches: this.store.listWatches().map((watch) => ({
        id: watch.id,
        version: watch.version,
        state: watch.state,
      })),
      activations: this.store.listActivations().map((activation) => ({
        id: activation.id,
        watchId: activation.watchId,
        state: activation.state,
        stopReason: activation.stopReason,
        frontierJson: activation.frontierJson,
      })),
      unresolvedWriteIntents: this.store.listUnresolvedWriteIntents().map((intent) => ({
        id: intent.id,
        outcome: intent.outcome,
        kind: intent.kind,
        mode: intent.mode,
      })),
      modelCallCount: this.store.listModelCalls().length,
    };
  }

  async listWatches(): Promise<readonly WatchDefinition[]> {
    return new WatchManager(this.store).list();
  }

  createWatchProposal(input: {
    readonly repos: readonly string[];
    readonly permittedActions: readonly string[];
    readonly provenanceText: string;
  }): WatchProposal {
    return new WatchManager(this.store).createProposal({
      repos: input.repos,
      predicate: { kind: "requested_reviewer" },
      permittedActions: input.permittedActions,
      provenanceText: input.provenanceText,
    });
  }

  private watchCreateSubject(proposal: WatchProposal): unknown {
    return {
      kind: "watch_create",
      proposal: {
        id: proposal.id,
        version: proposal.version,
        repos: proposal.repos,
        predicate: proposal.predicate,
        permittedActions: proposal.permittedActions,
        provenanceText: proposal.provenanceText,
        confirmationText: proposal.confirmationText,
      },
    };
  }

  private async createWatchConfirmation(
    kind: ConfirmationKind,
    subject: unknown,
    scope: unknown,
  ): Promise<{ readonly confirmationId: string; readonly actingPrincipal: string }> {
    const user = await this.verifyGithubPrincipal();
    const id = randomUUID();
    const subjectJson = stableStringify(subject);
    this.store.createConfirmation({
      id,
      kind,
      subjectJson,
      version: 1,
      payloadDigest: payloadDigest(subject),
      pinDigest: "watch",
      scopeJson: stableStringify(scope),
      actingPrincipal: user.principal,
    });
    this.logger.info("watch.confirmation_pending", { kind, confirmationId: id });
    return { confirmationId: id, actingPrincipal: user.principal };
  }

  private consumeWatchConfirmation(
    confirmationId: string,
    kind: ConfirmationKind,
    subject: unknown,
  ): void {
    const confirmation = this.store.getConfirmation(confirmationId);
    const expectedDigest = payloadDigest(subject);
    if (
      confirmation === undefined ||
      confirmation.status !== "pending" ||
      confirmation.kind !== kind ||
      confirmation.subjectJson !== stableStringify(subject) ||
      confirmation.payloadDigest !== expectedDigest
    ) {
      throw new AppError("app_invalid", "watch confirmation is missing, stale or mismatched");
    }
    if (!this.store.consumeConfirmation(confirmationId)) {
      throw new AppError("app_invalid", "watch confirmation was already consumed");
    }
  }

  async prepareWatchCreate(
    proposal: WatchProposal,
  ): Promise<{ readonly confirmationId: string; readonly actingPrincipal: string }> {
    return await this.createWatchConfirmation(
      "watch_create",
      this.watchCreateSubject(proposal),
      { repos: proposal.repos, permittedActions: proposal.permittedActions },
    );
  }

  async prepareWatchStop(
    watchId: string,
  ): Promise<{ readonly confirmationId: string; readonly actingPrincipal: string }> {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new AppError("app_invalid", `watch ${watchId} not found`);
    return await this.createWatchConfirmation(
      "watch_stop",
      { kind: "watch_stop", watchId, version: watch.version },
      { watchId },
    );
  }

  async prepareWatchReconfirm(
    watchId: string,
    frontierChoice: "new_baseline" | "catch_up",
  ): Promise<{ readonly confirmationId: string; readonly actingPrincipal: string }> {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new AppError("app_invalid", `watch ${watchId} not found`);
    return await this.createWatchConfirmation(
      "watch_reconfirm",
      { kind: "watch_reconfirm", watchId, version: watch.version, frontierChoice },
      { watchId, frontierChoice },
    );
  }

  invalidateConfirmation(confirmationId: string): void {
    this.store.invalidateConfirmation(confirmationId);
  }

  async confirmWatchProposal(proposal: WatchProposal, confirmationId?: string): Promise<ConfirmedWatch> {
    const subject = this.watchCreateSubject(proposal);
    const id = confirmationId ?? (await this.prepareWatchCreate(proposal)).confirmationId;
    this.consumeWatchConfirmation(id, "watch_create", subject);
    const confirmed = new WatchManager(this.store).confirmProposal(proposal, {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      profileJson: JSON.stringify(this.config.modelProfile),
      frontierChoice: "new_baseline",
    });
    this.logger.info("watch.confirmed", {
      watchId: confirmed.watch.id,
      activationId: confirmed.activation.id,
      repos: proposal.repos,
      permittedActions: proposal.permittedActions,
      confirmationId: id,
    });
    return confirmed;
  }

  async stopWatch(watchId: string, confirmationId?: string): Promise<ReturnType<WatchManager["stopWatch"]>> {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new AppError("app_invalid", `watch ${watchId} not found`);
    const subject = { kind: "watch_stop", watchId, version: watch.version };
    const id = confirmationId ?? (await this.prepareWatchStop(watchId)).confirmationId;
    this.consumeWatchConfirmation(id, "watch_stop", subject);
    const stopped = new WatchManager(this.store).stopWatch(watchId);
    this.logger.info("watch.stopped", {
      watchId,
      stoppedActivations: stopped.stoppedActivations,
      cancelledPendingWrites: stopped.cancelledPendingWrites,
      confirmationId: id,
    });
    return stopped;
  }

  async reconfirmWatch(
    watchId: string,
    frontierChoice: "new_baseline" | "catch_up",
    confirmationId?: string,
  ): Promise<ConfirmedWatch> {
    const watch = this.store.getWatch(watchId);
    if (watch === undefined) throw new AppError("app_invalid", `watch ${watchId} not found`);
    const subject = { kind: "watch_reconfirm", watchId, version: watch.version, frontierChoice };
    const id =
      confirmationId ?? (await this.prepareWatchReconfirm(watchId, frontierChoice)).confirmationId;
    this.consumeWatchConfirmation(id, "watch_reconfirm", subject);
    const reconfirmed = new WatchManager(this.store).reconfirmWatch(watchId, {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      profileJson: JSON.stringify(this.config.modelProfile),
      frontierChoice,
    });
    this.logger.info("watch.reconfirmed", {
      watchId,
      activationId: reconfirmed.activation.id,
      frontierChoice,
      confirmationId: id,
    });
    return reconfirmed;
  }

  async prepareThreadAction(
    cycleId: string,
    threadNodeId: string,
    resolve: boolean,
    permittedActions: readonly string[] = ALL_REVIEW_ACTIONS,
  ): Promise<PendingThreadAction> {
    const cycle = this.store.getCycle(cycleId);
    if (cycle === undefined) throw new AppError("app_invalid", `cycle ${cycleId} not found`);
    const user = await this.verifyGithubPrincipal();
    const confirmation = createThreadActionConfirmation(this.store, {
      cycle,
      threadNodeId,
      resolve,
      actingPrincipal: user.principal,
    });
    this.logger.info("publish.thread_confirmation_prepared", {
      cycleId,
      threadNodeId,
      resolve,
      confirmationId: confirmation.id,
    });
    return {
      cycle,
      threadNodeId,
      resolve,
      confirmationId: confirmation.id,
      actingPrincipal: user.principal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
      permittedActions: [...permittedActions],
    };
  }

  async prepareSimpleAction(
    cycleId: string,
    kind: "pr_comment",
    body: string,
    commentId?: undefined,
    permittedActions?: readonly string[],
  ): Promise<Extract<PendingSimpleAction, { kind: "pr_comment" }>>;
  async prepareSimpleAction(
    cycleId: string,
    kind: "reply_comment",
    body: string,
    commentId: string,
    permittedActions?: readonly string[],
  ): Promise<Extract<PendingSimpleAction, { kind: "reply_comment" }>>;
  async prepareSimpleAction(
    cycleId: string,
    kind: "pr_comment" | "reply_comment",
    body: string,
    commentId?: string,
    permittedActions: readonly string[] = ALL_REVIEW_ACTIONS,
  ): Promise<PendingSimpleAction> {
    if (kind === "reply_comment" && (commentId === undefined || commentId.length === 0)) {
      throw new AppError("app_invalid", "reply_comment requires a commentId");
    }
    const cycle = this.store.getCycle(cycleId);
    if (cycle === undefined) throw new AppError("app_invalid", `cycle ${cycleId} not found`);
    const user = await this.verifyGithubPrincipal();
    const confirmation = createSimpleActionConfirmation(this.store, {
      cycle,
      kind,
      body,
      ...(commentId === undefined ? {} : { commentId }),
      actingPrincipal: user.principal,
    });
    this.logger.info("publish.simple_confirmation_prepared", {
      cycleId,
      kind,
      confirmationId: confirmation.id,
    });
    const base = {
      cycle,
      body,
      confirmationId: confirmation.id,
      actingPrincipal: user.principal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
      permittedActions: [...permittedActions],
    };
    if (kind === "pr_comment") return { ...base, kind };
    return { ...base, kind, commentId: commentId ?? "" };
  }

  async publishSimpleAction(
    pending: PendingSimpleAction,
    confirmed: boolean,
  ): Promise<{ readonly outcome: string; readonly reason?: string; readonly intentId?: string; readonly remoteId?: string }> {
    if (!confirmed) {
      this.store.invalidateConfirmation(pending.confirmationId);
      return { outcome: "rejected" };
    }
    const client = await this.github();
    this.logger.info("publish.simple_confirmed", {
      cycleId: pending.cycle.id,
      kind: pending.kind,
      confirmationId: pending.confirmationId,
    });
    const result = await publishSimpleActionCall({
      store: this.store,
      github: client,
      cycle: pending.cycle,
      mode: this.dryRun ? "dry_run" : "live",
      authority: { kind: "supervised", confirmationId: pending.confirmationId },
      permittedActions: pending.permittedActions,
      actingPrincipal: pending.actingPrincipal,
      credentialPointer: pending.credentialPointer,
      kind: pending.kind,
      body: pending.body,
      ...(pending.kind === "reply_comment" ? { commentId: pending.commentId } : {}),
      logger: this.logger,
    });
    if (result.reason === "unauthenticated") this.handleAuthFailure();
    return {
      outcome: result.intent.outcome,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      intentId: result.intent.id,
      ...(result.remoteId === undefined ? {} : { remoteId: result.remoteId }),
    };
  }

  async publishThreadAction(
    pending: PendingThreadAction,
    confirmed: boolean,
  ): Promise<{ readonly outcome: string; readonly reason?: string; readonly intentId?: string; readonly remoteId?: string }> {
    if (!confirmed) {
      this.store.invalidateConfirmation(pending.confirmationId);
      return { outcome: "rejected" };
    }
    const client = await this.github();
    this.logger.info("publish.thread_confirmed", {
      cycleId: pending.cycle.id,
      threadNodeId: pending.threadNodeId,
      resolve: pending.resolve,
      confirmationId: pending.confirmationId,
    });
    const result = await publishThreadActionCall({
      store: this.store,
      github: client,
      cycle: pending.cycle,
      mode: this.dryRun ? "dry_run" : "live",
      authority: { kind: "supervised", confirmationId: pending.confirmationId },
      permittedActions: pending.permittedActions,
      actingPrincipal: pending.actingPrincipal,
      credentialPointer: pending.credentialPointer,
      threadNodeId: pending.threadNodeId,
      resolve: pending.resolve,
      logger: this.logger,
    });
    if (result.reason === "unauthenticated") this.handleAuthFailure();
    return {
      outcome: result.intent.outcome,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      intentId: result.intent.id,
      ...(result.remoteId === undefined ? {} : { remoteId: result.remoteId }),
    };
  }

  async review(
    url: string,
    options: { readonly reviewerCount?: number } = {},
  ): Promise<ReviewRunResult> {
    const reviewerCount = options.reviewerCount ?? this.config.reviewerCount;
    if (!isValidReviewerCount(reviewerCount)) {
      throw new AppError(
        "app_invalid",
        `reviewerCount must be an integer between 1 and ${MAX_REVIEWER_COUNT}`,
      );
    }
    this.ensureCapabilityProbe();
    this.logger.info("review.requested", {
      prUrl: url.split("?")[0],
      reviewerCount,
      defaultReviewerCount: this.config.reviewerCount,
    });
    await this.verifyGithubPrincipal();
    const providerKey = await this.resolveModelKey();
    const client = await this.github();
    const skillBundle = await this.ensureSkillBundle();
    const provider = this.providerFactory(this.config.modelProfile, this.config);
    try {
      const result = await runReviewCycle({
        store: this.store,
        github: {
          fetchEvidence: (owner, repo, number) =>
            client.fetchEvidence(owner, repo, number, undefined, { includeCI: true }),
        },
        provider,
        profile: this.config.modelProfile,
        apiKey: providerKey,
        skillBundle,
        reviewerCount,
        prUrl: url,
        configGeneration: this.config.generation,
        logger: this.logger,
        onActivity: (event) => this.emitActivity(event),
      });
      this.logger.info("review.finished", {
        status: result.status,
        cycleId: result.cycle.id,
        verdict: result.cycle.verdict,
        reason: result.reason,
      });
      return result;
    } catch (error) {
      if (error instanceof GitHubError && error.code === "unauthenticated") {
        this.handleAuthFailure();
        throw new AppError("credential_unresolved", "GitHub credential rejected; explicit rebind required");
      }
      throw error;
    }
  }

  async listOpenPrs(repoUrl: string): Promise<{
    readonly repoFullName: string;
    readonly pulls: readonly PullSummary[];
    readonly complete: boolean;
  }> {
    this.ensureCapabilityProbe();
    const parsed = parseRepoUrl(repoUrl);
    await this.verifyGithubPrincipal();
    const client = await this.github();
    try {
      const result = await client.listOpenPulls(parsed.owner, parsed.repo);
      this.logger.info("repo.open_prs_listed", {
        repoFullName: parsed.repoFullName,
        openPrs: result.pulls.length,
        complete: result.complete,
        notModified: result.notModified,
      });
      return {
        repoFullName: parsed.repoFullName,
        pulls: result.pulls,
        complete: result.complete,
      };
    } catch (error) {
      if (error instanceof GitHubError && error.code === "unauthenticated") {
        this.handleAuthFailure();
        throw new AppError("credential_unresolved", "GitHub credential rejected; explicit rebind required");
      }
      throw error;
    }
  }

  async prepareSupervisedPublish(
    cycle: NonNullable<ReturnType<Store["getCycle"]>>,
    draft: ReviewDraft,
    permittedActions: readonly string[] = ALL_REVIEW_ACTIONS,
  ): Promise<PendingPublish> {
    const user = await this.verifyGithubPrincipal();
    const confirmation = createPublishConfirmation(this.store, {
      cycle,
      draft,
      actingPrincipal: user.principal,
      permittedActions,
    });
    this.logger.info("publish.confirmation_prepared", {
      cycleId: cycle.id,
      confirmationId: confirmation.id,
      permittedActions,
      inlineComments: draft.inlineComments.length,
    });
    return {
      cycleId: cycle.id,
      confirmationId: confirmation.id,
      payloadDigest: confirmation.payloadDigest,
      pinDigest: confirmation.pinDigest,
      actingPrincipal: user.principal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
      permittedActions,
      draft,
      cycle,
    };
  }

  async publishSupervised(
    pending: PendingPublish,
    confirmed: boolean,
  ): Promise<{ readonly outcome: string; readonly reason?: string; readonly intentId?: string; readonly remoteId?: string }> {
    if (!confirmed) {
      this.store.invalidateConfirmation(pending.confirmationId);
      return { outcome: "rejected" };
    }
    const client = await this.github();
    this.logger.info("publish.supervised_confirmed", {
      cycleId: pending.cycleId,
      confirmationId: pending.confirmationId,
    });
    const result = await publishReview({
      store: this.store,
      github: client,
      cycle: pending.cycle,
      draft: pending.draft,
      mode: this.dryRun ? "dry_run" : "live",
      authority: { kind: "supervised", confirmationId: pending.confirmationId },
      permittedActions: pending.permittedActions,
      actingPrincipal: pending.actingPrincipal,
      credentialPointer: pending.credentialPointer,
      logger: this.logger,
    });
    if (result.reason === "unauthenticated") this.handleAuthFailure();
    return {
      outcome: result.intent.outcome,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      intentId: result.intent.id,
      ...(result.remoteId === undefined ? {} : { remoteId: result.remoteId }),
    };
  }

  async publishDryRunWithoutConfirmation(
    cycle: NonNullable<ReturnType<Store["getCycle"]>>,
    draft: ReviewDraft,
    permittedActions: readonly string[] = ALL_REVIEW_ACTIONS,
  ): Promise<{ readonly outcome: string; readonly intentId: string }> {
    const user = await this.verifyGithubPrincipal();
    const client = await this.github();
    const result = await publishReview({
      store: this.store,
      github: client,
      cycle,
      draft,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions,
      actingPrincipal: user.principal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
      logger: this.logger,
    });
    return { outcome: result.intent.outcome, intentId: result.intent.id };
  }

  async reviewAndPublishForWatch(request: WatchReviewRequest): Promise<unknown> {
    const result = await this.review(request.prUrl);
    if (result.status !== "frozen") return result;
    const client = await this.github();
    const actingPrincipal = this.githubPrincipal ?? (await this.verifyGithubPrincipal()).principal;
    const publication = await publishReview({
      store: this.store,
      github: client,
      cycle: result.cycle,
      draft: result.result,
      mode: this.dryRun ? "dry_run" : "live",
      authority: { kind: "watch", watchId: request.watchId, activationId: request.activationId },
      permittedActions: request.permittedActions,
      actingPrincipal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
      logger: this.logger,
    });
    return { ...result, publication };
  }

  async pollOnce(): Promise<PollOnceResult> {
    this.ensureCapabilityProbe();
    await this.verifyGithubPrincipal();
    const client = await this.github();
    try {
      const result = await pollOnce({
        store: this.store,
        github: client,
        ownerSession: this.ownerSession,
        runReview: async (request) => await this.reviewAndPublishForWatch(request),
      });
      this.logger.info("poll.finished", {
        checked: result.checked,
        matched: result.matched,
        claimed: result.claimed,
        unevaluable: result.unevaluable,
        processed: result.processed,
        errorCount: result.errors.length,
      });
      if (result.errors.length > 0) {
        this.logger.warn("poll.errors", { errors: result.errors });
      }
      return result;
    } catch (error) {
      if (error instanceof GitHubError && error.code === "unauthenticated") {
        this.handleAuthFailure();
        throw new AppError("credential_unresolved", "GitHub credential rejected; explicit rebind required");
      }
      throw error;
    }
  }

  async reconcileWrites(): Promise<readonly string[]> {
    const client = await this.github();
    const reconciled: string[] = [];
    for (const intent of this.store.listUnresolvedWriteIntents()) {
      if (intent.outcome !== "indeterminate") continue;
      try {
        const updated = await reconcileIntent({
          store: this.store,
          github: client,
          intentId: intent.id,
          logger: this.logger,
        });
        if (updated.outcome === "posted") reconciled.push(updated.id);
      } catch (error) {
        if (error instanceof GitHubError && error.code === "unauthenticated") {
          this.handleAuthFailure();
          throw new AppError("credential_unresolved", "GitHub credential rejected; explicit rebind required");
        }
        throw error;
      }
    }
    if (reconciled.length > 0) {
      this.logger.info("publish.reconciled_batch", { intentIds: reconciled });
    }
    return reconciled;
  }

  async createConversation(): Promise<ConversationCoordinator> {
    this.ensureCapabilityProbe();
    const apiKey = await this.resolveModelKey();
    const provider = this.providerFactory(this.config.modelProfile, this.config);
    return new ConversationCoordinator({
      app: this,
      interpreter: new DefaultConversationInterpreter({
        provider,
        profile: this.config.modelProfile,
        apiKey,
      }),
    });
  }
}

function loadConfigPathForStore(configPath: string): string {
  return configPath === DEFAULT_CONFIG_PATH ? join(dirname(configPath), "config.json") : configPath;
}

export type ConversationAction =
  | { readonly kind: "none" }
  | { readonly kind: "review_pr"; readonly url: string; readonly reviewerCount?: number }
  | { readonly kind: "review_open_prs"; readonly url: string; readonly reviewerCount?: number }
  | { readonly kind: "review_details" }
  | {
      readonly kind: "watch_create";
      readonly repos: readonly string[];
      readonly permittedActions: readonly WatchPermittedAction[];
      readonly provenanceText: string;
    }
  | { readonly kind: "watch_stop"; readonly watchId: string }
  | { readonly kind: "watch_reconfirm"; readonly watchId: string; readonly frontierChoice: "new_baseline" | "catch_up" }
  | { readonly kind: "status" }
  | { readonly kind: "reload_config" }
  | { readonly kind: "list_watches" };

export interface ConversationInterpretation {
  readonly reply: string;
  readonly action: ConversationAction;
}

export type PendingAction =
  | { readonly kind: "publish_review"; readonly pending: PendingPublish }
  | { readonly kind: "watch_create"; readonly proposal: WatchProposal; readonly confirmationId: string }
  | { readonly kind: "watch_stop"; readonly watchId: string; readonly confirmationId: string }
  | {
      readonly kind: "watch_reconfirm";
      readonly watchId: string;
      readonly frontierChoice: "new_baseline" | "catch_up";
      readonly confirmationId: string;
    };

export interface PendingInterpretation {
  readonly decision: "confirm" | "deny" | "clarify";
  readonly reply: string;
}

export interface ConversationInterpreter {
  interpretIntent(input: {
    readonly text: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<ConversationInterpretation>;
  interpretPending(input: {
    readonly text: string;
    readonly pendingSummary: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<PendingInterpretation>;
}

const ACTION_KIND_VALUES = [
  "none",
  "review_pr",
  "review_open_prs",
  "review_details",
  "watch_create",
  "watch_stop",
  "watch_reconfirm",
  "status",
  "reload_config",
  "list_watches",
] as const;
const ACTION_KIND_SET: ReadonlySet<string> = new Set(ACTION_KIND_VALUES);

const INTENT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "actionKind"],
  properties: {
    reply: { type: "string" },
    actionKind: { type: "string", enum: ACTION_KIND_VALUES },
    url: { type: "string" },
    reviewerCount: { type: "integer", minimum: 1, maximum: MAX_REVIEWER_COUNT },
    repos: { type: "array", items: { type: "string" } },
    permittedActions: { type: "array", items: { type: "string" } },
    provenanceText: { type: "string" },
    watchId: { type: "string" },
    frontierChoice: { type: "string", enum: ["new_baseline", "catch_up"] },
  },
};

const PENDING_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "reply"],
  properties: {
    decision: { type: "string", enum: ["confirm", "deny", "clarify"] },
    reply: { type: "string" },
  },
};

const numberWords: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
};

function extractReviewerCountFromText(text: string): number | undefined {
  const pattern =
    /(?:\b(?:with|using|use))\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen)\s+(?:reviewers?|reviewing\s+agents?|agents?|sub-?agents?|lanes?)\b/i;
  const match = pattern.exec(text);
  if (match === null) return undefined;
  const raw = match[1]?.toLowerCase();
  if (raw === undefined) return undefined;
  const count = /^\d+$/.test(raw) ? Number(raw) : numberWords[raw];
  return isValidReviewerCount(count) ? count : undefined;
}

function inferReviewAction(
  text: string,
  reviewerCount: number | undefined,
): ConversationAction | undefined {
  if (!/^(?:please\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+)?(?:re-?review|review)\b/i.test(text.trim())) {
    return undefined;
  }
  const match = /https:\/\/github\.com\/[^\s<>()"'`]+/.exec(text);
  if (match === null) return undefined;
  const raw = match[0].replace(/[.,;:!?]+$/g, "");
  try {
    const pr = parsePrUrl(raw);
    return {
      kind: "review_pr",
      url: pr.canonicalUrl,
      ...(reviewerCount === undefined ? {} : { reviewerCount }),
    };
  } catch {
    // Not a pull-request URL; try a repository URL.
  }
  try {
    const repo = parseRepoUrl(raw);
    return {
      kind: "review_open_prs",
      url: repo.canonicalUrl,
      ...(reviewerCount === undefined ? {} : { reviewerCount }),
    };
  } catch {
    return undefined;
  }
}

function normalizeQuickReply(text: string): string {
  return text.trim().toLowerCase().replace(/[.!?]+$/g, "").replace(/\s+/g, " ");
}

const quickPublishVerb = "(?:post|publish|send|submit)";
const quickObject = "(?:it|them|this|these|that|now|the\\s+(?:proposed\\s+)?(?:review|comments?))";
const quickPublishCommand = new RegExp(
  `^(?:please\\s+)?${quickPublishVerb}(?:\\s+${quickObject})*$`,
);
const quickSuffix = `(?:[, ]+${quickPublishVerb}(?:\\s+${quickObject})*)?`;
const quickAffirmative = new RegExp(
  `^(?:yes|y|yeah|yep|ok|okay|sure|confirm|confirmed|go|go ahead|do it|proceed|ship it|sounds good|go for it)${quickSuffix}$`,
);
const quickNegative = new RegExp(
  `^(?:no|nope|cancel|decline|reject|skip|abort|not now|keep it local|keep them local|do not|don't)${quickSuffix}$`,
);

export function isPublicationRequest(text: string): boolean {
  return quickPublishCommand.test(normalizeQuickReply(text));
}

function interpretQuickPending(text: string, pendingSummary: string): "confirm" | "deny" | undefined {
  const normalized = normalizeQuickReply(text);
  if (quickNegative.test(normalized)) return "deny";
  if (
    quickAffirmative.test(normalized) ||
    (/^Publish (?:the proposed )?review\b/i.test(pendingSummary) && quickPublishCommand.test(normalized))
  ) {
    return "confirm";
  }
  return undefined;
}

export class DefaultConversationInterpreter implements ConversationInterpreter {
  private readonly provider: Provider;
  private readonly profile: ModelProfile;
  private readonly apiKey: string;
  private readonly sessionId = `conversation:${randomUUID()}`;

  constructor(input: {
    readonly provider: Provider;
    readonly profile: ModelProfile;
    readonly apiKey: string;
  }) {
    this.provider = input.provider;
    this.profile = input.profile;
    this.apiKey = input.apiKey;
  }

  private historyMessages(
    history: readonly string[],
  ): { readonly role: "user" | "assistant"; readonly content: string }[] {
    const messages: { readonly role: "user" | "assistant"; readonly content: string }[] = [];
    for (const line of history) {
      if (line.startsWith("operator: ")) {
        messages.push({ role: "user", content: line.slice("operator: ".length) });
      } else if (line.startsWith("coordinator: ")) {
        messages.push({ role: "assistant", content: line.slice("coordinator: ".length) });
      } else {
        messages.push({ role: "user", content: line });
      }
    }
    return messages;
  }

  async interpretIntent(input: {
    readonly text: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<ConversationInterpretation> {
    const system =
      "You are the Talking Cricket coordinator. Interpret the operator's natural-English message into one of the listed actions or none. Never invent a confirmation for a pending action. For review_pr use only a single pull-request URL. For review_open_prs use a repository URL or owner/repo when the operator asks to review all open PRs in that repository; return url. If the operator explicitly requests a number of reviewers for the review or each review, return reviewerCount as that positive integer. Counts may be phrased as reviewers, agents, reviewing agents, subagents or lanes (for example 'with 5 reviewers' or 'with 5 agents'). Omit reviewerCount when the operator did not specify one so the configured default is used. When the operator asks for review details, coverage gaps, unverified checks, reviewer counts, findings summary or why a review is limited, use review_details. For watch_create return repos, permittedActions subset of comment/approve/reply/resolve_thread, provenanceText. For watch_stop return watchId. For watch_reconfirm return watchId and frontierChoice new_baseline or catch_up. Keep reply short and conversational. Use the full conversation history and application state to resolve follow-ups, pronouns and corrections; do not require exact command words.";
    const textReviewerCount = extractReviewerCountFromText(input.text);
    const result = await completeGuarded(
      this.provider,
      {
        profile: this.profile,
        system: `${system}${input.appContext === undefined ? "" : `\n\nApplication state:\n${input.appContext}`}`,
        messages: [
          ...this.historyMessages(input.history),
          { role: "user", content: input.text },
        ],
        jsonSchema: INTENT_SCHEMA,
      },
      this.apiKey,
      this.sessionId,
    );
    if (result.kind !== "final") {
      const inferred = inferReviewAction(input.text, textReviewerCount);
      return inferred === undefined
        ? { reply: "I could not interpret that request.", action: { kind: "none" } }
        : { reply: "Reviewing.", action: inferred };
    }
    const parsed = asRecord(result.parsed);
    const reply = typeof parsed.reply === "string" ? parsed.reply : "Understood.";
    const parsedReviewerCount = isValidReviewerCount(parsed.reviewerCount)
      ? parsed.reviewerCount
      : undefined;
    const reviewerCount = textReviewerCount ?? parsedReviewerCount;
    let parsedUrl =
      typeof parsed.url === "string" && parsed.url.trim().length > 0
        ? parsed.url.trim()
        : undefined;
    let actionKind =
      typeof parsed.actionKind === "string" && ACTION_KIND_SET.has(parsed.actionKind)
        ? parsed.actionKind
        : undefined;
    if (actionKind === undefined || actionKind === "none") {
      const inferred = inferReviewAction(input.text, reviewerCount);
      if (inferred !== undefined) return { reply, action: inferred };
      actionKind = "none";
    }
    if (parsedUrl !== undefined) {
      if (actionKind === "review_pr" && !parsedUrl.includes("/pull/")) {
        actionKind = "review_open_prs";
      } else if (actionKind === "review_open_prs" && parsedUrl.includes("/pull/")) {
        actionKind = "review_pr";
      }
      if (actionKind === "review_open_prs") {
        try {
          parsedUrl = parseRepoUrl(parsedUrl).canonicalUrl;
        } catch {
          // Preserve the original URL so execution reports its normal invalid_url error.
        }
      } else if (actionKind === "review_pr") {
        try {
          parsedUrl = parsePrUrl(parsedUrl).canonicalUrl;
        } catch {
          // Preserve the original URL so execution reports its normal invalid_url error.
        }
      }
    }
    if (
      (actionKind === "review_pr" || actionKind === "review_open_prs") &&
      parsedUrl === undefined
    ) {
      const inferred = inferReviewAction(input.text, reviewerCount);
      if (inferred !== undefined) return { reply, action: inferred };
    }
    switch (actionKind) {
      case "review_pr":
        return parsedUrl === undefined
          ? { reply, action: { kind: "none" } }
          : {
              reply,
              action: {
                kind: "review_pr",
                url: parsedUrl,
                ...(reviewerCount === undefined ? {} : { reviewerCount }),
              },
            };
      case "review_open_prs":
        return parsedUrl === undefined
          ? { reply, action: { kind: "none" } }
          : {
              reply,
              action: {
                kind: "review_open_prs",
                url: parsedUrl,
                ...(reviewerCount === undefined ? {} : { reviewerCount }),
              },
            };
      case "review_details":
        return { reply, action: { kind: "review_details" } };
      case "watch_create":
        return {
          reply,
          action: {
            kind: "watch_create",
            repos: stringArray(parsed.repos),
            permittedActions: stringArray(parsed.permittedActions).filter(isWatchPermittedAction),
            provenanceText: typeof parsed.provenanceText === "string" ? parsed.provenanceText : input.text,
          },
        };
      case "watch_stop":
        return { reply, action: typeof parsed.watchId === "string" ? { kind: "watch_stop", watchId: parsed.watchId } : { kind: "none" } };
      case "watch_reconfirm":
        return {
          reply,
          action:
            typeof parsed.watchId === "string" && (parsed.frontierChoice === "new_baseline" || parsed.frontierChoice === "catch_up")
              ? { kind: "watch_reconfirm", watchId: parsed.watchId, frontierChoice: parsed.frontierChoice }
              : { kind: "none" },
        };
      case "status":
        return { reply, action: { kind: "status" } };
      case "reload_config":
        return { reply, action: { kind: "reload_config" } };
      case "list_watches":
        return { reply, action: { kind: "list_watches" } };
      default:
        return { reply, action: { kind: "none" } };
    }
  }

  async interpretPending(input: {
    readonly text: string;
    readonly pendingSummary: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<PendingInterpretation> {
    const quick = interpretQuickPending(input.text, input.pendingSummary);
    if (quick === "deny") return { decision: "deny", reply: "Declined." };
    const result = await completeGuarded(
      this.provider,
      {
        profile: this.profile,
        system:
          "You are the Talking Cricket coordinator. You proposed the pending action shown below and the operator is replying to it. Interpret the operator's natural-English answer as confirm, deny or ambiguous/clarify using the full conversation history, the application state and the pending action context. Resolve short or indirect replies (for example agreeing to or declining a proposed publication) from the conversation; do not require exact command words. Never confirm without an affirmative operator answer. Return JSON with decision confirm, deny or clarify and a short reply.",
        messages: [
          ...this.historyMessages(input.history),
          {
            role: "user",
            content: `Application state:\n${input.appContext ?? "(unknown)"}\n\nPending action:\n${input.pendingSummary}\n\nOperator answer:\n${input.text}`,
          },
        ],
        jsonSchema: PENDING_SCHEMA,
      },
      this.apiKey,
      this.sessionId,
    );
    let clarifyReply = "Could you confirm or decline that action?";
    if (result.kind === "final") {
      const parsed = asRecord(result.parsed);
      const rawDecision = parsed.decision;
      if (rawDecision === "confirm" || rawDecision === "deny") {
        const reply =
          typeof parsed.reply === "string" && parsed.reply.length > 0
            ? parsed.reply
            : rawDecision === "confirm"
              ? "Confirmed."
              : "Declined.";
        return { decision: rawDecision, reply };
      }
      if (rawDecision === "clarify") {
        return {
          decision: "clarify",
          reply:
            typeof parsed.reply === "string" && parsed.reply.length > 0
              ? parsed.reply
              : clarifyReply,
        };
      }
    }
    if (quick === "confirm") return { decision: "confirm", reply: "Confirmed." };
    return { decision: "clarify", reply: clarifyReply };
  }
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export class ConversationCoordinator {
  private readonly app: App;
  private readonly interpreter: ConversationInterpreter;
  private readonly history: string[] = [];
  private lastReviewDetails: string[] = [];
  private pending: PendingAction | undefined;
  private readonly pendingQueue: Array<{
    readonly pending: PendingAction;
    readonly question: string;
  }> = [];

  constructor(input: {
    readonly app: App;
    readonly interpreter: ConversationInterpreter;
  }) {
    this.app = input.app;
    this.interpreter = input.interpreter;
  }

  private appContext(): string {
    return `Mode: ${this.app.dryRun ? "dry-run (no GitHub writes are possible; publications are recorded as no-ops only)" : "live (GitHub publications are possible after operator confirmation or watch authority)"}`;
  }

  private pendingSummary(pending: PendingAction): string {
    switch (pending.kind) {
      case "publish_review":
        return `Publish the proposed review for ${pending.pending.cycle.repoFullName}#${pending.pending.cycle.prNumber} with ${pending.pending.draft.inlineComments.length} inline comments and ${pending.pending.draft.prComments.length} PR-level comments (${pending.pending.draft.blocking ? "no approval" : pending.pending.draft.complete ? "approval if permitted" : "comment only"}). Exact payload digest: ${pending.pending.payloadDigest}.`;
      case "watch_create":
        return pending.proposal.confirmationText;
      case "watch_stop":
        return `Stop monitoring watch ${pending.watchId}. In-flight reviews continue; pending automatic writes are cancelled.`;
      case "watch_reconfirm":
        return `Reactivate watch ${pending.watchId} with frontier ${pending.frontierChoice}. Matching PRs will be reviewed and posted autonomously until stopped.`;
    }
  }

  private clearPendingState(extra?: PendingAction): void {
    const invalidate = (pending: PendingAction | undefined): void => {
      if (pending === undefined) return;
      this.app.invalidateConfirmation(
        pending.kind === "publish_review"
          ? pending.pending.confirmationId
          : pending.confirmationId,
      );
    };
    invalidate(extra);
    invalidate(this.pending);
    for (const queued of this.pendingQueue) invalidate(queued.pending);
    this.pending = undefined;
    this.pendingQueue.length = 0;
  }

  private popQueuedPending(): string | undefined {
    const next = this.pendingQueue.shift();
    if (next === undefined) return undefined;
    this.pending = next.pending;
    return next.question;
  }

  async handleMessage(text: string): Promise<string> {
    this.history.push(`operator: ${text}`);
    if (this.pending !== undefined) {
      const pending = this.pending;
      const interpretation = await this.interpreter.interpretPending({
        text,
        pendingSummary: this.pendingSummary(pending),
        history: this.history.slice(0, -1),
        appContext: this.appContext(),
      });
      if (interpretation.decision === "clarify") {
        this.history.push(`coordinator: ${interpretation.reply}`);
        return interpretation.reply;
      }
      this.pending = undefined;
      if (interpretation.decision === "deny") {
        if (pending.kind === "publish_review") {
          await this.app.publishSupervised(pending.pending, false);
        } else {
          this.app.invalidateConfirmation(pending.confirmationId);
        }
        const reply = joinBlocks(
          interpretation.reply,
          "Nothing was changed.",
          this.popQueuedPending(),
        );
        this.history.push(`coordinator: ${reply}`);
        return reply;
      }
      let confirmation: string;
      try {
        confirmation = await this.executePending(pending);
      } catch (error) {
        this.clearPendingState(pending);
        throw error;
      }
      const reply = joinBlocks(interpretation.reply, confirmation, this.popQueuedPending());
      this.history.push(`coordinator: ${reply}`);
      return reply;
    }
    const interpretation = await this.interpreter.interpretIntent({
      text,
      history: this.history.slice(0, -1),
      appContext: this.appContext(),
    });
    let reply = await this.executeAction(interpretation.action, interpretation.reply);
    if (this.pending === undefined && interpretation.action.kind === "none" && isPublicationRequest(text)) {
      reply = this.app.dryRun
        ? "This session is running in dry-run mode; nothing can be posted. Restart without dry-run, run the review again, and confirm publication."
        : "There is no pending review publication to confirm. Run a review first; I will show the proposed comments and ask before posting.";
    }
    this.history.push(`coordinator: ${reply}`);
    return reply;
  }

  private async executePending(pending: PendingAction): Promise<string> {
    switch (pending.kind) {
      case "publish_review": {
        const result = await this.app.publishSupervised(pending.pending, true);
        if (result.outcome === "dry_run_noop") {
          return [
            "Dry-run no-op recorded.",
            `  • Intent: ${result.intentId ?? "recorded"}`,
            "  • No GitHub write was made.",
          ].join("\n");
        }
        if (result.outcome === "posted") {
          return `Published review ${result.remoteId ?? ""}.`.trim();
        }
        return `Publication failed (${result.reason ?? result.outcome}).`;
      }
      case "watch_create": {
        const confirmed = await this.app.confirmWatchProposal(pending.proposal, pending.confirmationId);
        const actions = pending.proposal.permittedActions;
        return [
          "Monitoring watch started.",
          `  • Watch: ${confirmed.watch.id} (v${confirmed.watch.version})`,
          `  • Repositories: ${pending.proposal.repos.join(", ")}`,
          `  • Permitted actions: ${actions.join(", ") || "none"}`,
          `  • Activation: ${confirmed.activation.id} · ${confirmed.activation.state}`,
        ].join("\n");
      }
      case "watch_stop": {
        const stopped = await this.app.stopWatch(pending.watchId, pending.confirmationId);
        return [
          "Monitoring watch stopped.",
          `  • Watch: ${pending.watchId} · ${stopped.watch.state}`,
          `  • Activations stopped: ${stopped.stoppedActivations}`,
          `  • Pending automatic writes cancelled: ${stopped.cancelledPendingWrites}`,
        ].join("\n");
      }
      case "watch_reconfirm": {
        const confirmed = await this.app.reconfirmWatch(
          pending.watchId,
          pending.frontierChoice,
          pending.confirmationId,
        );
        return [
          "Monitoring watch reactivated.",
          `  • Watch: ${pending.watchId} · ${confirmed.watch.state}`,
          `  • Activation: ${confirmed.activation.id} · ${confirmed.activation.state}`,
          `  • Frontier: ${pending.frontierChoice}`,
        ].join("\n");
      }
    }
  }

  private async buildReviewOutcome(
    url: string,
    titleOverride?: string,
    reviewerCount?: number,
  ): Promise<{
    readonly text: string;
    readonly details: string;
    readonly pending?: PendingAction;
    readonly question?: string;
  }> {
    const result = await this.app.review(
      url,
      reviewerCount === undefined ? {} : { reviewerCount },
    );
    if (result.status !== "frozen") {
      const header = formatPullHeader(result.cycle);
      const text = [
        header,
        `Review ${result.status === "unconverged" ? "did not converge" : "failed"}`,
        `  • Status: ${result.status}`,
        `  • Reason: ${result.reason}`,
        "",
        explainReviewOutcome(result),
      ].join("\n");
      return { text, details: text };
    }
    const details = formatReviewDetails(result);
    const overlaps = overlappingWatchIds(this.app.store, result.cycle.repoFullName);
    const overlapNote =
      overlaps.length > 0
        ? `Note: active watch${overlaps.length === 1 ? "" : "es"} ${overlaps.join(", ")} also cover${overlaps.length === 1 ? "s" : ""} this repository.`
        : "";
    const commentsBlock =
      joinBlocks(formatPullHeader(result.cycle, titleOverride ?? result.result.prTitle), formatProposedComments(result)) +
      (overlapNote ? `\n\n${overlapNote}` : "");
    if (this.app.dryRun) {
      const publication = await this.app.publishDryRunWithoutConfirmation(
        result.cycle,
        result.result,
        [...ALL_REVIEW_ACTIONS],
      );
      const dryDetails = `${details}\n\nDry-run publication: ${publication.outcome} · intent ${publication.intentId}`;
      return { text: commentsBlock, details: dryDetails };
    }
    const pendingPublication = await this.app.prepareSupervisedPublish(
      result.cycle,
      result.result,
      [...ALL_REVIEW_ACTIONS],
    );
    const pending: PendingAction = { kind: "publish_review", pending: pendingPublication };
    return {
      text: commentsBlock,
      details,
      pending,
      question: formatPublishQuestion(result, pendingPublication),
    };
  }

  private async executeReviewOpenPrs(
    repoUrl: string,
    reviewerCount?: number,
  ): Promise<string> {
    if (reviewerCount !== undefined && !isValidReviewerCount(reviewerCount)) {
      throw new AppError(
        "app_invalid",
        `reviewerCount must be an integer between 1 and ${MAX_REVIEWER_COUNT}`,
      );
    }
    const listing = await this.app.listOpenPrs(repoUrl);
    this.lastReviewDetails = [];
    if (listing.pulls.length === 0) {
      return `No open pull requests found in ${listing.repoFullName}.${listing.complete ? "" : " Pull listing was incomplete."}`;
    }
    const pulls = [...listing.pulls].sort((a, b) => a.number - b.number);
    const sections: string[] = [];
    if (!listing.complete) {
      sections.push(
        `Pull listing for ${listing.repoFullName} was incomplete; only the returned ${pulls.length} open PR${pulls.length === 1 ? " was" : "s were"} reviewed.`,
      );
    }
    let firstQuestion: string | undefined;
    let queuedCount = 0;
    for (const pull of pulls) {
      const prUrl = `https://github.com/${listing.repoFullName}/pull/${pull.number}`;
      try {
        const outcome = await this.buildReviewOutcome(
          prUrl,
          pull.title,
          reviewerCount,
        );
        this.lastReviewDetails.push(outcome.details);
        sections.push(outcome.text);
        if (outcome.pending !== undefined && outcome.question !== undefined) {
          if (this.pending === undefined && firstQuestion === undefined) {
            this.pending = outcome.pending;
            firstQuestion = outcome.question;
          } else {
            this.pendingQueue.push({ pending: outcome.pending, question: outcome.question });
            queuedCount += 1;
          }
        }
      } catch (error) {
        if (
          error instanceof AppError ||
          (error instanceof GitHubError &&
            (error.code === "unauthenticated" ||
              error.code === "rate_limited" ||
              error.code === "governor_blocked" ||
              error.code === "permission_denied"))
        ) {
          this.clearPendingState();
          throw error;
        }
        const header = `PR #${pull.number} · ${markdownLink(pull.title, prLink(listing.repoFullName, pull.number))}`;
        const errorText = `${header}\nReview could not start: ${error instanceof Error ? error.message : String(error)}`;
        sections.push(errorText);
        this.lastReviewDetails.push(errorText);
      }
    }
    if (firstQuestion !== undefined) sections.push(firstQuestion);
    if (queuedCount > 0) {
      sections.push(
        `${queuedCount} more review confirmation${queuedCount === 1 ? "" : "s"} queued; I will ask after this one.`,
      );
    }
    return sections.join("\n\n---\n\n");
  }

  private async executeAction(action: ConversationAction, reply: string): Promise<string> {
    switch (action.kind) {
      case "none":
        return reply;
      case "status":
        return joinBlocks(reply, formatStatus(this.app.status()));
      case "reload_config": {
        const result = await this.app.reloadConfig();
        if (result.status === "ok") {
          const changed = result.diff.length === 0 ? "no visible field changes" : result.diff.join(", ");
          return joinBlocks(
            reply,
            [
              "Configuration reloaded.",
              `  • Generation: ${result.previousGeneration} → ${result.activeGeneration}`,
              `  • Changed: ${changed}`,
            ].join("\n"),
          );
        }
        const issues = result.diagnostics
          .map((diagnostic) => `  • ${diagnostic.code} at ${diagnostic.fieldPath}`)
          .join("\n");
        return joinBlocks(
          reply,
          [
            "Configuration reload rejected; previous config is still active.",
            `  • Active generation: ${result.activeGeneration}`,
            issues,
          ]
            .filter((line) => line.length > 0)
            .join("\n"),
        );
      }
      case "review_details":
        return joinBlocks(
          reply,
          this.lastReviewDetails.length > 0
            ? this.lastReviewDetails.join("\n\n---\n\n")
            : "No review details are available yet.",
        );
      case "list_watches": {
        const watches = await this.app.listWatches();
        if (watches.length === 0) return joinBlocks(reply, "No monitoring watches configured.");
        const lines = [`Watches (${watches.length}):`];
        for (const watch of watches) {
          lines.push(
            `  • ${watch.id} · ${watch.state} · ${watch.repos.join(", ")} · ${watch.permittedActions.join("/")}`,
          );
        }
        return joinBlocks(reply, lines.join("\n"));
      }
      case "review_pr": {
        try {
          const outcome = await this.buildReviewOutcome(
            action.url,
            undefined,
            action.reviewerCount,
          );
          this.lastReviewDetails = [outcome.details];
          if (outcome.pending !== undefined) {
            this.pending = outcome.pending;
          }
          return joinBlocks(outcome.text, outcome.question);
        } catch (error) {
          if (error instanceof GitHubError && error.code === "invalid_url") {
            try {
              parseRepoUrl(action.url);
            } catch {
              throw error;
            }
            return await this.executeReviewOpenPrs(action.url, action.reviewerCount);
          }
          throw error;
        }
      }
      case "review_open_prs":
        return await this.executeReviewOpenPrs(action.url, action.reviewerCount);
      case "watch_create": {
        const proposal = this.app.createWatchProposal({
          repos: action.repos,
          permittedActions: action.permittedActions,
          provenanceText: action.provenanceText,
        });
        const prepared = await this.app.prepareWatchCreate(proposal);
        this.pending = {
          kind: "watch_create",
          proposal,
          confirmationId: prepared.confirmationId,
        };
        return joinBlocks(
          reply,
          [
            "Watch proposal:",
            `  • Repositories: ${proposal.repos.join(", ")}`,
            `  • Permitted actions: ${proposal.permittedActions.join(", ")}`,
            "  • Matching PRs will be reviewed and posted autonomously without further confirmation until stopped.",
            "",
            "Do you confirm starting this watch? Reply yes to start or no to cancel.",
          ].join("\n"),
        );
      }
      case "watch_stop": {
        const prepared = await this.app.prepareWatchStop(action.watchId);
        this.pending = {
          kind: "watch_stop",
          watchId: action.watchId,
          confirmationId: prepared.confirmationId,
        };
        return joinBlocks(
          reply,
          [
            `Stop monitoring watch ${action.watchId}?`,
            "  • In-flight reviews continue; pending automatic writes will be cancelled.",
            "",
            "Reply yes to stop or no to keep it running.",
          ].join("\n"),
        );
      }
      case "watch_reconfirm": {
        const prepared = await this.app.prepareWatchReconfirm(
          action.watchId,
          action.frontierChoice,
        );
        this.pending = {
          kind: "watch_reconfirm",
          watchId: action.watchId,
          frontierChoice: action.frontierChoice,
          confirmationId: prepared.confirmationId,
        };
        return joinBlocks(
          reply,
          [
            `Reactivate watch ${action.watchId}?`,
            `  • Frontier: ${action.frontierChoice}`,
            "  • Matching PRs will be reviewed and posted autonomously until stopped.",
            "",
            "Reply yes to reactivate or no to cancel.",
          ].join("\n"),
        );
      }
    }
  }

}


type NonFrozenReviewResult = Exclude<ReviewRunResult, { readonly status: "frozen" }>;

function describeProviderOutcome(outcome: unknown): string {
  switch (outcome) {
    case "transport_error":
      return "the model provider connection or response stream failed before a complete answer arrived";
    case "incomplete":
      return "the model provider returned an incomplete response";
    case "refusal":
      return "the model provider refused the request";
    case "capacity_rejected":
      return "the model provider rejected the request because the context or output capacity was exceeded";
    case "unsupported":
      return "the configured profile or request is not supported by the provider";
    default:
      return "the model provider did not return a usable final response";
  }
}

function parseResultJson(value: string | null): Record<string, unknown> {
  if (value === null) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function explainReviewOutcome(result: NonFrozenReviewResult): string {
  const detail = parseResultJson(result.cycle.resultJson);
  const lines: string[] = ["What this means:"];
  if (result.status === "unconverged") {
    const accepted = result.reports.filter((report) => report.status === "accepted").length;
    const missingDetail = Array.isArray(detail.missingSlots)
      ? detail.missingSlots.filter((slot): slot is number => typeof slot === "number")
      : [];
    const missingText =
      missingDetail.length > 0
        ? ` Missing/failed/invalid reviewer slots: ${missingDetail.join(", ")}.`
        : "";
    lines.push(
      "  • The review did not converge: at least one reviewer slot still lacked an accepted report after the allowed follow-up rounds.",
    );
    lines.push(
      `  • Accepted reviewer reports: ${accepted} of ${result.reports.length}.${missingText}`,
    );
    lines.push(
      "  • No consolidated draft was frozen and no proposed comments were posted. Reviewer reports and attempts remain recorded for review details and logs.",
    );
    lines.push("");
    lines.push("What to do next:");
    lines.push(
      "  • Retry the review. If it keeps failing, check provider availability and the reviewer validation errors in review details or the log.",
    );
    return lines.join("\n");
  }

  const providerDetail = detail.detail;
  const feedback = typeof detail.feedback === "string" && detail.feedback.trim().length > 0 ? detail.feedback.trim() : undefined;
  const rounds = typeof detail.rounds === "number" ? detail.rounds : undefined;
  lines.push("  • A failed status means the review cycle stopped before producing a publishable frozen draft; no proposed comments were posted.");
  switch (result.reason) {
    case "synthesis_failed":
      lines.push(
        `  • The reviewer reports were accepted, but the coordinator's synthesis model call failed: ${describeProviderOutcome(providerDetail)}.`,
      );
      lines.push(
        "  • No consolidated draft was produced. Accepted reports and attempt details remain recorded.",
      );
      lines.push("");
      lines.push("What to do next:");
      lines.push(
        "  • Retry the review. If synthesis keeps failing, check provider connectivity, rate limits and capacity for the configured model.",
      );
      break;
    case "synthesis_invalid":
      lines.push(
        `  • The coordinator's synthesis model returned a response that failed validation${typeof providerDetail === "string" && providerDetail.length > 0 ? `: ${providerDetail}` : "."}`,
      );
      lines.push(
        "  • The invalid synthesis was rejected before freezing, so no proposed comments were posted.",
      );
      lines.push("");
      lines.push("What to do next:");
      lines.push(
        "  • Retry the review. If it repeats, inspect the validation detail in review details or the log.",
      );
      break;
    case "satisfaction_check_failed":
      lines.push(
        `  • The coordinator's satisfaction check did not return a usable final decision: ${describeProviderOutcome(providerDetail)}.`,
      );
      lines.push(
        "  • The satisfaction check is the final quality gate before freezing a draft; because it could not complete, the draft was not frozen or published.",
      );
      lines.push(
        "  • Reviewer and synthesis work remain recorded, but no proposed comments were posted.",
      );
      lines.push("");
      lines.push("What to do next:");
      lines.push(
        "  • Retry the review. If this keeps happening, check provider availability, rate limits or logs for the failed satisfaction call.",
      );
      break;
    case "satisfaction_invalid":
      lines.push(
        `  • The coordinator's satisfaction check returned a final response that failed validation${typeof providerDetail === "string" && providerDetail.length > 0 ? `: ${providerDetail}` : "."}`,
      );
      lines.push(
        "  • The draft was not frozen or published; the invalid decision was rejected at validation.",
      );
      lines.push("");
      lines.push("What to do next:");
      lines.push(
        "  • Retry the review. If it repeats, inspect the validation detail in review details or the log.",
      );
      break;
    case "review_not_satisfied":
      lines.push(
        `  • The coordinator ran the allowed follow-up rounds${rounds === undefined ? "" : ` (${rounds})`} but still judged the draft not satisfactory.`,
      );
      if (feedback !== undefined) lines.push(`  • Coordinator feedback: ${feedback}`);
      lines.push(
        "  • No draft was frozen and no proposed comments were posted; the reviewer/report history remains recorded.",
      );
      lines.push("");
      lines.push("What to do next:");
      lines.push(
        "  • Retry after reviewing the feedback, or inspect review details and logs for the unresolved quality gap.",
      );
      break;
  }
  return lines.join("\n");
}

function joinBlocks(...blocks: readonly (string | undefined)[]): string {
  return blocks
    .map((block) => block?.trim() ?? "")
    .filter((block) => block.length > 0)
    .join("\n\n");
}


function summarizeReports(reports: ReviewRunResult["reports"]): {
  readonly accepted: number;
  readonly failed: number;
  readonly findings: Readonly<Record<string, number>>;
  readonly gaps: readonly string[];
} {
  const findings: Record<string, number> = {};
  const gaps: string[] = [];
  let accepted = 0;
  let failed = 0;
  for (const record of reports) {
    if (record.status !== "accepted") {
      failed += 1;
      continue;
    }
    accepted += 1;
    try {
      const parsed = JSON.parse(record.reportJson) as {
        readonly findings?: ReadonlyArray<{
          readonly criticality?: string;
          readonly severity?: string;
        }>;
        readonly gaps?: readonly string[];
      };
      for (const finding of parsed.findings ?? []) {
        const raw = finding.criticality ?? legacyCriticality(finding.severity);
        const criticality = isCriticality(raw) ? raw : "unknown";
        findings[criticality] = (findings[criticality] ?? 0) + 1;
      }
      for (const gap of parsed.gaps ?? []) gaps.push(gap);
    } catch {
      // Ignore unreadable historical report text in display only.
    }
  }
  return { accepted, failed, findings, gaps };
}

function formatPullHeader(
  cycle: { readonly repoFullName: string; readonly prNumber: number },
  title?: string,
): string {
  const url = prLink(cycle.repoFullName, cycle.prNumber);
  const titleText = title?.trim() ?? "";
  if (titleText.length === 0) return markdownLink(`PR #${cycle.prNumber}`, url);
  return `PR #${cycle.prNumber} · ${markdownLink(titleText, url)}`;
}

type FrozenReviewRunResult = Extract<ReviewRunResult, { readonly status: "frozen" }>;

function formatReviewDetails(result: FrozenReviewRunResult): string {
  const stats = summarizeReports(result.reports);
  const lines: string[] = [];
  lines.push(`Review details — ${formatPullHeader(result.cycle, result.result.prTitle)}`);
  lines.push(
    `  Reviewers: ${stats.accepted}/${result.reports.length} completed${stats.failed > 0 ? ` · ${stats.failed} failed/invalid` : ""}`,
  );
  const findingParts = Object.entries(stats.findings)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => CRITICALITY_VALUES.findIndex((entry) => entry === a) - CRITICALITY_VALUES.findIndex((entry) => entry === b))
    .map(([criticality, count]) => {
      const label = isCriticality(criticality)
        ? criticalityLabel(criticality).toLowerCase()
        : "unknown";
      return `${count} ${label}`;
    });
  lines.push(`  Findings: ${findingParts.length > 0 ? findingParts.join(" · ") : "none"}`);
  lines.push(`  Blocking findings: ${result.result.blocking ? "present" : "none"}`);
  if (result.result.complete) {
    lines.push("  Coverage: complete");
  } else {
    const gapCount = stats.gaps.length;
    lines.push(
      `  Coverage: limited — ${gapCount} check${gapCount === 1 ? "" : "s"} could not be verified`,
    );
  }
  if (stats.gaps.length > 0) {
    lines.push("  Checks that could not be verified:");
    for (const gap of stats.gaps.slice(0, 5)) lines.push(`    • ${gap}`);
    if (stats.gaps.length > 5) lines.push(`    • +${stats.gaps.length - 5} more`);
  }
  lines.push("");
  lines.push("  Draft summary");
  for (const line of result.result.summary.split(/\n+/)) {
    lines.push(`    ${line}`);
  }
  return lines.join("\n");
}

function formatProposedComment(
  index: number,
  linkLabel: string,
  url: string,
  comment: ProposedPrComment,
): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push(`${index + 1}. ${criticalityLabel(comment.criticality)} — ${markdownLink(linkLabel, url)} · ${comment.title}`);
  lines.push("");
  lines.push("Explanation:");
  for (const paragraph of comment.explanation.split(/\n+/)) lines.push(paragraph);
  lines.push("");
  lines.push("If unresolved:");
  for (const paragraph of comment.implications.split(/\n+/)) lines.push(paragraph);
  lines.push("");
  lines.push("Minimal proposed fix:");
  for (const paragraph of comment.minimalFix.split(/\n+/)) lines.push(paragraph);
  return lines;
}

export function formatProposedComments(result: FrozenReviewRunResult): string {
  const inline = result.result.inlineComments;
  const prComments = result.result.prComments;
  const lines: string[] = [];
  if (inline.length > 0) {
    lines.push(`Proposed inline comments (${inline.length})`);
    inline.forEach((comment, index) => {
      const link = inlineCommentLink({
        repoFullName: result.cycle.repoFullName,
        prNumber: result.cycle.prNumber,
        path: comment.path,
        line: comment.line,
        side: comment.side,
      });
      const label = `${comment.path}:${comment.line}${comment.side === "LEFT" ? " (old side)" : ""}`;
      lines.push(...formatProposedComment(index, label, link, comment));
    });
  }
  if (prComments.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Proposed PR-level comments (${prComments.length})`);
    const link = prLink(result.cycle.repoFullName, result.cycle.prNumber);
    const label = `PR #${result.cycle.prNumber}`;
    prComments.forEach((comment, index) => {
      lines.push(...formatProposedComment(index, label, link, comment));
    });
  }
  return lines.join("\n");
}

function formatPublishQuestion(
  result: ReviewRunResult,
  pending: PendingPublish,
): string {
  const inlineCount = pending.draft.inlineComments.length;
  const prCount = pending.draft.prComments.length;
  const total = inlineCount + prCount;
  const parts: string[] = [];
  if (inlineCount > 0) parts.push(`${inlineCount} proposed inline comment${inlineCount === 1 ? "" : "s"}`);
  if (prCount > 0) parts.push(`${prCount} proposed PR-level comment${prCount === 1 ? "" : "s"}`);
  return `Should I publish ${total === 0 ? "this review" : parts.join(" and ")} to ${result.cycle.repoFullName}#${result.cycle.prNumber}? Reply yes to publish or no to keep ${total <= 1 ? "it" : "them"} local.`;
}

function formatStatus(status: AppStatus): string {
  const credentialText = status.credentialStatus
    .map((entry) => {
      if (entry.storeName === "unconfigured") return `${entry.role} unconfigured`;
      return entry.resolved === true
        ? `${entry.role} ready`
        : `${entry.role} unresolved${entry.lastFailure ? ` (${entry.lastFailure})` : ""}`;
    })
    .join(" · ");
  const watches = status.watches;
  const activeWatches = watches.filter((watch) => watch.state === "active").length;
  return [
    "Status",
    `  • Config: generation ${status.configGeneration} · ${status.modelProfile.provider}/${status.modelProfile.model} · ${status.dryRun ? "DRY-RUN" : "LIVE"}`,
    `  • Credentials: ${credentialText}`,
    `  • Watches: ${activeWatches} active / ${watches.length} total`,
    `  • Unresolved writes: ${status.unresolvedWriteIntents.length}`,
    `  • Model calls recorded: ${status.modelCallCount}`,
    ...(status.logPath === undefined ? [] : [`  • Log: ${status.logPath}`]),
  ].join("\n");
}
