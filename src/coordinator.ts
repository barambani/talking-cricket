import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG_PATH,
  loadConfig,
  reloadConfig,
  type Config,
  type ConfigReloadResult,
  type ModelProfile,
} from "./config.ts";
import { SecretResolver } from "./secrets.ts";
import { Store } from "./store.ts";
import {
  GitHubClient,
  type PullEvidence,
  type PullSummary,
} from "./github.ts";
import {
  createProvider,
  type JsonSchema,
  type Provider,
} from "./providers.ts";
import {
  createPublishConfirmation,
  publishReview,
  reconcileIntent,
  type PublishAuthority,
  type PublisherGitHub,
  type ReviewDraft,
} from "./publisher.ts";
import { runReviewCycle, type ReviewRunResult } from "./review.ts";
import { loadSkillBundle, type SkillBundle } from "./skills.ts";
import {
  WatchManager,
  overlappingWatchIds,
  pollOnce,
  type PollGitHub,
  type PollOnceResult,
  type WatchPermittedAction,
  type WatchProposal,
  type WatchReviewRequest,
} from "./watches.ts";

export type AppErrorCode =
  | "owner_active"
  | "principal_changed"
  | "credential_unresolved"
  | "review_not_frozen"
  | "app_invalid";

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

export interface AppStatus {
  readonly ownerSession: string;
  readonly configGeneration: number;
  readonly modelProfile: ModelProfile;
  readonly dryRun: boolean;
  readonly credentialStatus: readonly unknown[];
  readonly watches: readonly unknown[];
  readonly activations: readonly unknown[];
  readonly unresolvedWriteIntents: readonly unknown[];
  readonly modelCallCount: number;
}

export class App {
  readonly configPath: string;
  readonly dryRun: boolean;
  readonly store: Store;
  readonly resolver: SecretResolver;
  readonly ownerSession: string;
  readonly now: () => number;
  private config: Config;
  private readonly providerFactory: (profile: ModelProfile, config: Config) => Provider;
  private readonly githubFactory: (token: string, config: Config) => GitHubClient & PollGitHub;
  private readonly skillRoot: string;
  private readonly fetchImpl?: typeof fetch;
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
  }) {
    this.configPath = input.config.sourcePath;
    this.dryRun = input.options.dryRun ?? false;
    this.store = input.store;
    this.resolver = input.resolver;
    this.ownerSession = input.ownerSession;
    this.config = input.config;
    this.now = input.options.now ?? Date.now;
    this.providerFactory =
      input.options.providerFactory ??
      ((profile) => createProvider(profile, input.options.fetchImpl));
    this.githubFactory =
      input.options.githubFactory ??
      ((token) =>
        new GitHubClient({
          token,
          ...(input.options.fetchImpl === undefined ? {} : { fetchImpl: input.options.fetchImpl }),
        }) as GitHubClient & PollGitHub);
    this.skillRoot = input.skillRoot;
  }

  static async create(options: AppOptions = {}): Promise<App> {
    const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
    const config = await loadConfig(configPath, 1);
    const storePath = options.storePath ?? join(dirname(loadConfigPathForStore(configPath)), "workflow.sqlite");
    const store = new Store(storePath);
    try {
      const lease = store.acquireOwnerLease(randomUUID(), process.pid);
      store.markActiveActivationsInterrupted();
      const resolver = options.secretResolver ?? new SecretResolver(config, {
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      const root = options.skillRoot ?? process.cwd();
      return new App({
        options,
        config,
        store,
        resolver,
        ownerSession: lease.ownerToken,
        skillRoot: root,
      });
    } catch (error) {
      store.close();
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
  }

  get currentConfig(): Config {
    return this.config;
  }

  private async ensureSkillBundle(): Promise<SkillBundle> {
    if (this.skillBundle === undefined) {
      this.skillBundle = await loadSkillBundle(this.skillRoot);
    }
    return this.skillBundle;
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

  private async verifyGithubPrincipal(): Promise<{ readonly principal: string; readonly login: string }> {
    const client = await this.github();
    let user;
    try {
      user = await client.getAuthenticatedUser();
    } catch (error) {
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "GitHub authentication failed",
      );
    }
    const pointerLabel = this.config.credentials.github?.label ?? "github";
    const binding = this.store.getCredentialBinding(pointerLabel, "github");
    if (binding !== undefined && binding.principal !== user.principal) {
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
    return { principal: user.principal };
  }

  async reloadConfig(path?: string): Promise<ConfigReloadResult> {
    const result = await reloadConfig(this.config, path ?? this.configPath);
    if (result.status === "ok") {
      this.config = result.config;
      this.resolver.updateConfig(result.config);
    }
    return result;
  }

  status(): AppStatus {
    return {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      modelProfile: this.config.modelProfile,
      dryRun: this.dryRun,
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

  async listWatches(): Promise<readonly unknown[]> {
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

  confirmWatchProposal(proposal: WatchProposal): unknown {
    return new WatchManager(this.store).confirmProposal(proposal, {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      profileJson: JSON.stringify(this.config.modelProfile),
      frontierChoice: "new_baseline",
    });
  }

  stopWatch(watchId: string): unknown {
    return new WatchManager(this.store).stopWatch(watchId);
  }

  reconfirmWatch(
    watchId: string,
    frontierChoice: "new_baseline" | "catch_up",
  ): unknown {
    return new WatchManager(this.store).reconfirmWatch(watchId, {
      ownerSession: this.ownerSession,
      configGeneration: this.config.generation,
      profileJson: JSON.stringify(this.config.modelProfile),
      frontierChoice,
    });
  }

  async review(url: string): Promise<ReviewRunResult> {
    await this.verifyGithubPrincipal();
    let providerKey: string;
    try {
      providerKey = await this.resolver.resolve(this.config.modelProfile.provider);
    } catch (error) {
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "provider credential unresolved",
      );
    }
    const client = await this.github();
    const skillBundle = await this.ensureSkillBundle();
    const provider = this.providerFactory(this.config.modelProfile, this.config);
    return await runReviewCycle({
      store: this.store,
      github: client,
      provider,
      profile: this.config.modelProfile,
      apiKey: providerKey,
      skillBundle,
      reviewerCount: this.config.reviewerCount,
      prUrl: url,
      configGeneration: this.config.generation,
    });
  }

  async prepareSupervisedPublish(
    cycle: NonNullable<ReturnType<Store["getCycle"]>>,
    draft: ReviewDraft,
    permittedActions: readonly string[] = ["comment", "approve"],
  ): Promise<PendingPublish> {
    const user = await this.verifyGithubPrincipal();
    const confirmation = createPublishConfirmation(this.store, {
      cycle,
      draft,
      actingPrincipal: user.principal,
      permittedActions,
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
    });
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
    permittedActions: readonly string[] = ["comment", "approve"],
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
    });
    return { outcome: result.intent.outcome, intentId: result.intent.id };
  }

  async reviewAndPublishForWatch(request: WatchReviewRequest): Promise<unknown> {
    const result = await this.review(request.prUrl);
    if (result.status !== "frozen" || result.draft === undefined) return result;
    const client = await this.github();
    const actingPrincipal = this.githubPrincipal ?? (await this.verifyGithubPrincipal()).principal;
    const publication = await publishReview({
      store: this.store,
      github: client,
      cycle: result.cycle,
      draft: result.draft,
      mode: this.dryRun ? "dry_run" : "live",
      authority: { kind: "watch", watchId: request.watchId, activationId: request.activationId },
      permittedActions: request.permittedActions,
      actingPrincipal,
      credentialPointer: this.config.credentials.github?.label ?? "github",
    });
    return { ...result, publication };
  }

  async pollOnce(): Promise<PollOnceResult> {
    await this.verifyGithubPrincipal();
    const client = await this.github();
    return await pollOnce({
      store: this.store,
      github: client,
      ownerSession: this.ownerSession,
      runReview: async (request) => await this.reviewAndPublishForWatch(request),
    });
  }

  async reconcileWrites(): Promise<readonly string[]> {
    const client = await this.github();
    const reconciled: string[] = [];
    for (const intent of this.store.listUnresolvedWriteIntents()) {
      if (intent.outcome !== "indeterminate") continue;
      const updated = await reconcileIntent({ store: this.store, github: client, intentId: intent.id });
      if (updated.outcome === "posted") reconciled.push(updated.id);
    }
    return reconciled;
  }

  async createConversation(): Promise<ConversationCoordinator> {
    let apiKey: string;
    try {
      apiKey = await this.resolver.resolve(this.config.modelProfile.provider);
    } catch (error) {
      throw new AppError(
        "credential_unresolved",
        error instanceof Error ? error.message : "coordinator credential unresolved",
      );
    }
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
  | { readonly kind: "review_pr"; readonly url: string }
  | {
      readonly kind: "watch_create";
      readonly repos: readonly string[];
      readonly permittedActions: readonly string[];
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
  | {
      readonly kind: "publish_review";
      readonly pending: PendingPublish;
      readonly previewText: string;
    }
  | { readonly kind: "watch_create"; readonly proposal: WatchProposal }
  | { readonly kind: "watch_stop"; readonly watchId: string }
  | { readonly kind: "watch_reconfirm"; readonly watchId: string; readonly frontierChoice: "new_baseline" | "catch_up" };

export interface PendingInterpretation {
  readonly decision: "confirm" | "deny" | "clarify";
  readonly reply: string;
}

export interface ConversationInterpreter {
  interpretIntent(input: {
    readonly text: string;
    readonly history: readonly string[];
  }): Promise<ConversationInterpretation>;
  interpretPending(input: {
    readonly text: string;
    readonly pendingSummary: string;
  }): Promise<PendingInterpretation>;
}

const INTENT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "actionKind"],
  properties: {
    reply: { type: "string" },
    actionKind: {
      type: "string",
      enum: [
        "none",
        "review_pr",
        "watch_create",
        "watch_stop",
        "watch_reconfirm",
        "status",
        "reload_config",
        "list_watches",
      ],
    },
    url: { type: "string" },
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

  async interpretIntent(input: {
    readonly text: string;
    readonly history: readonly string[];
  }): Promise<ConversationInterpretation> {
    const system =
      "You are the Talking Cricket coordinator. Interpret the operator's natural-English message into one of the listed actions or none. Never invent a confirmation for a pending action. For review_pr return url. For watch_create return repos, permittedActions subset of comment/approve/reply/resolve_thread, provenanceText. For watch_stop return watchId. For watch_reconfirm return watchId and frontierChoice new_baseline or catch_up. Keep reply short and conversational.";
    const result = await this.provider.complete(
      {
        profile: this.profile,
        system,
        messages: [
          ...input.history.slice(-20).map((line) => ({ role: "user" as const, content: line })),
          { role: "user", content: input.text },
        ],
        jsonSchema: INTENT_SCHEMA,
      },
      this.apiKey,
      this.sessionId,
    );
    if (result.kind !== "final") return { reply: "I could not interpret that request.", action: { kind: "none" } };
    const parsed = asRecord(result.parsed);
    const reply = typeof parsed.reply === "string" ? parsed.reply : "Understood.";
    const actionKind = parsed.actionKind;
    switch (actionKind) {
      case "review_pr":
        return { reply, action: typeof parsed.url === "string" ? { kind: "review_pr", url: parsed.url } : { kind: "none" } };
      case "watch_create":
        return {
          reply,
          action: {
            kind: "watch_create",
            repos: stringArray(parsed.repos),
            permittedActions: stringArray(parsed.permittedActions),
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
  }): Promise<PendingInterpretation> {
    const result = await this.provider.complete(
      {
        profile: this.profile,
        system:
          "You are the Talking Cricket coordinator. The application has one pending action waiting for the operator. Interpret whether the operator's natural-English answer confirms it, denies it, or is ambiguous/clarifying. Never confirm without an affirmative operator answer.",
        messages: [
          { role: "user", content: `Pending action:\n${input.pendingSummary}\n\nOperator answer:\n${input.text}` },
        ],
        jsonSchema: PENDING_SCHEMA,
      },
      this.apiKey,
      this.sessionId,
    );
    if (result.kind !== "final") return { decision: "clarify", reply: "Could you confirm or decline that action?" };
    const parsed = asRecord(result.parsed);
    const decision =
      parsed.decision === "confirm" || parsed.decision === "deny" || parsed.decision === "clarify"
        ? parsed.decision
        : "clarify";
    return {
      decision,
      reply: typeof parsed.reply === "string" && parsed.reply.length > 0 ? parsed.reply : "Please confirm or decline.",
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export class ConversationCoordinator {
  private readonly app: App;
  private readonly interpreter: ConversationInterpreter;
  private readonly history: string[] = [];
  private pending: PendingAction | undefined;

  constructor(input: {
    readonly app: App;
    readonly interpreter: ConversationInterpreter;
  }) {
    this.app = input.app;
    this.interpreter = input.interpreter;
  }

  private pendingSummary(pending: PendingAction): string {
    switch (pending.kind) {
      case "publish_review":
        return `Publish review for cycle ${pending.pending.cycleId} with ${pending.pending.draft.inlineComments.length} inline comments and ${pending.pending.draft.blocking ? "no approval" : pending.pending.draft.complete ? "approval if permitted" : "comment only"}. Exact payload digest: ${pending.pending.payloadDigest}.`;
      case "watch_create":
        return pending.proposal.confirmationText;
      case "watch_stop":
        return `Stop monitoring watch ${pending.watchId}. In-flight reviews continue; pending automatic writes are cancelled.`;
      case "watch_reconfirm":
        return `Reactivate watch ${pending.watchId} with frontier ${pending.frontierChoice}. Matching PRs will be reviewed and posted autonomously until stopped.`;
    }
  }

  async handleMessage(text: string): Promise<string> {
    this.history.push(`operator: ${text}`);
    if (this.pending !== undefined) {
      const pending = this.pending;
      const interpretation = await this.interpreter.interpretPending({
        text,
        pendingSummary: this.pendingSummary(pending),
      });
      if (interpretation.decision === "clarify") {
        this.history.push(`coordinator: ${interpretation.reply}`);
        return interpretation.reply;
      }
      this.pending = undefined;
      if (interpretation.decision === "deny") {
        if (pending.kind === "publish_review") {
          await this.app.publishSupervised(pending.pending, false);
        }
        const reply = `${interpretation.reply}\nDeclined. Nothing was changed.`;
        this.history.push(`coordinator: ${reply}`);
        return reply;
      }
      const confirmation = await this.executePending(pending);
      const reply = `${interpretation.reply}\n${confirmation}`;
      this.history.push(`coordinator: ${reply}`);
      return reply;
    }
    const interpretation = await this.interpreter.interpretIntent({ text, history: this.history });
    const actionReplies = await this.executeAction(interpretation.action, interpretation.reply);
    const reply = actionReplies;
    this.history.push(`coordinator: ${reply}`);
    return reply;
  }

  private async executePending(pending: PendingAction): Promise<string> {
    switch (pending.kind) {
      case "publish_review": {
        const result = await this.app.publishSupervised(pending.pending, true);
        if (result.outcome === "dry_run_noop") {
          return `Dry-run recorded the review as a no-op (${result.intentId ?? "recorded"}). No remote write was made.`;
        }
        if (result.outcome === "posted") {
          return `Published review ${result.remoteId ?? ""}.`;
        }
        return `Publication ended with outcome ${result.outcome}${result.reason === undefined ? "" : ` (${result.reason})`}.`;
      }
      case "watch_create": {
        const confirmed = this.app.confirmWatchProposal(pending.proposal);
        return `Monitoring watch started. ${JSON.stringify(confirmed)}`;
      }
      case "watch_stop": {
        const stopped = this.app.stopWatch(pending.watchId);
        return `Watch stopped. ${JSON.stringify(stopped)}`;
      }
      case "watch_reconfirm": {
        const confirmed = this.app.reconfirmWatch(pending.watchId, pending.frontierChoice);
        return `Watch reconfirmed and active. ${JSON.stringify(confirmed)}`;
      }
    }
  }

  private async executeAction(action: ConversationAction, reply: string): Promise<string> {
    switch (action.kind) {
      case "none":
        return reply;
      case "status":
        return `${reply}\n${JSON.stringify(this.app.status(), null, 2)}`;
      case "reload_config": {
        const result = await this.app.reloadConfig();
        return `${reply}\n${JSON.stringify(result, null, 2)}`;
      }
      case "list_watches":
        return `${reply}\n${JSON.stringify(await this.app.listWatches(), null, 2)}`;
      case "review_pr": {
        const result = await this.app.review(action.url);
        if (result.status !== "frozen" || result.draft === undefined) {
          return `${reply}\nReview ended with status ${result.status}${result.reason === undefined ? "" : ` (${result.reason})`}.`;
        }
        const overlaps = overlappingWatchIds(this.app.store, result.cycle.repoFullName);
        const overlapText =
          overlaps.length > 0
            ? `\nNote: active watches ${overlaps.join(", ")} also cover this repository.`
            : "";
        if (this.app.dryRun) {
          const publication = await this.app.publishDryRunWithoutConfirmation(
            result.cycle,
            result.draft,
            ["comment", "approve"],
          );
          return `${reply}\nReview complete. Draft summary: ${result.result?.summary ?? ""}\nDry-run recorded ${result.draft.inlineComments.length} inline comments as no-op ${publication.intentId}.${overlapText}`;
        }
        const pending = await this.app.prepareSupervisedPublish(
          result.cycle,
          result.draft,
          ["comment", "approve"],
        );
        this.pending = {
          kind: "publish_review",
          pending,
          previewText: result.result?.summary ?? "",
        };
        return `${reply}\nReview complete. Draft summary: ${pending.draft.summary}\nInline comments: ${pending.draft.inlineComments.length}\nShould I publish this exact review to ${result.cycle.repoFullName}#${result.cycle.prNumber}? Exact payload digest: ${pending.payloadDigest}.${overlapText}`;
      }
      case "watch_create": {
        const proposal = this.app.createWatchProposal({
          repos: action.repos,
          permittedActions: action.permittedActions,
          provenanceText: action.provenanceText,
        });
        this.pending = { kind: "watch_create", proposal };
        return `${reply}\n${proposal.confirmationText}\nDo you confirm starting this watch?`;
      }
      case "watch_stop":
        this.pending = { kind: "watch_stop", watchId: action.watchId };
        return `${reply}\nStop monitoring watch ${action.watchId}? In-flight reviews continue; pending automatic writes are cancelled.`;
      case "watch_reconfirm":
        this.pending = {
          kind: "watch_reconfirm",
          watchId: action.watchId,
          frontierChoice: action.frontierChoice,
        };
        return `${reply}\nReactivate watch ${action.watchId} with frontier ${action.frontierChoice}? Matching PRs will be reviewed and posted autonomously until stopped.`;
    }
  }
}
