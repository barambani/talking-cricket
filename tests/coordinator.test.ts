import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type Config } from "../src/config.ts";
import { SecretResolver } from "../src/secrets.ts";
import type { Logger } from "../src/log.ts";
import { Store } from "../src/store.ts";
import { GitHubError, comparisonFingerprintFrom, externalActivityDigest, type PullEvidence, type PullSummary } from "../src/github.ts";
import { WatchError } from "../src/watches.ts";
import { FakeProvider, capabilitiesFor, reportedUsage, type Provider } from "../src/providers.ts";
import { runTui } from "../src/tui.ts";
import {
  App,
  AppError,
  ConversationCoordinator,
  DefaultConversationInterpreter,
  explainReviewOutcome,
  formatProposedComments,
  formatReviewDetails,
  HARNESS_VERSION,
  isPublicationRequest,
  type ConversationInterpretation,
  type ConversationInterpreter,
  type PendingInterpretation,
} from "../src/coordinator.ts";

function rawConfig(): Record<string, unknown> {
  return {
    schema_version: 1,
    model_profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    secret_stores: {
      pass: { kind: "pass", command: "/usr/bin/pass" },
      keychain: { kind: "keychain", command: "/usr/bin/security" },
    },
    credentials: {
      github: { store: "keychain", service: "tc-github", account: "token" },
      "opencode-go": { store: "pass", entry: "talking-cricket/opencode-go" },
    },
    reviewer_count: 1,
  };
}

function makeInterpreter(provider: Provider): DefaultConversationInterpreter {
  return new DefaultConversationInterpreter({
    provider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
}

function makePull(number: number, title: string): PullSummary {
  return {
    owner: "acme",
    repo: "widget",
    repoFullName: "acme/widget",
    number,
    title,
    body: "body",
    state: "open",
    draft: false,
    merged: false,
    userLogin: "author",
    baseSha: "base",
    headSha: "head",
    headRepoFullName: "acme/widget",
    baseRepoFullName: "acme/widget",
    requestedReviewers: ["alice"],
    requestedTeams: [],
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function makeResolver(config: Config): SecretResolver {
  return new SecretResolver(config, {
    runner: async (args) => ({
      code: 0,
      stdout: args[0] === "/usr/bin/security" ? "gh-token\n" : "model-token\n",
      stderr: "",
      timedOut: false,
    }),
  });
}

function recordPassingProbe(app: App, profile: Config["modelProfile"]): void {
  const caps = capabilitiesFor(profile);
  app.store.recordCapabilityProbe({
    id: `probe-${profile.provider}-${profile.model}`,
    provider: caps.provider,
    apiFamily: caps.apiFamily,
    endpoint: caps.endpoint,
    model: caps.model,
    effort: caps.effort,
    adapterContractVersion: caps.adapterContractVersion,
    capabilitiesJson: JSON.stringify(caps),
    outcome: "passed",
    checkedAt: Date.now(),
    harnessVersion: HARNESS_VERSION,
  });
}

function makeEvidence(): PullEvidence {
  const files = [
    {
      filename: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -1 +1,2 @@\n line\n+added",
    },
  ];
  return {
    owner: "acme",
    repo: "widget",
    repoFullName: "acme/widget",
    number: 7,
    title: "Fix",
    body: "body",
    state: "open",
    draft: false,
    merged: false,
    userLogin: "author",
    baseSha: "base",
    headSha: "head",
    mergeBaseSha: "base",
    headRepoFullName: "acme/widget",
    baseRepoFullName: "acme/widget",
    requestedReviewers: ["alice"],
    requestedTeams: [],
    files,
    filesComplete: true,
    issueComments: [],
    reviewComments: [],
    reviews: [],
    discussionComplete: true,
    comparisonFingerprint: comparisonFingerprintFrom({ baseSha: "base", headSha: "head", files }),
    fetchedAt: 1,
  };
}

class FakeGitHub {
  principal = { id: 1, login: "alice", principal: "1:alice" };
  failAuth = false;
  userError: GitHubError | undefined;
  failOpenPulls = false;
  failFetchEvidence = false;
  failCreateReview = false;
  createReviewError: GitHubError | undefined;
  authCalls = 0;
  reviewCalls: Array<{ event: string; body: string; comments: number }> = [];
  openPulls: readonly PullSummary[] = [];
  openPullsComplete = true;
  openPullsPriorities: Array<string | undefined> = [];
  markerMatches: Array<{ type: "review" | "issue_comment" | "review_comment"; id: string; body: string }> = [];

  async getAuthenticatedUser() {
    this.authCalls += 1;
    if (this.userError !== undefined) throw this.userError;
    if (this.failAuth) throw new GitHubError("unauthenticated", "bad token", { status: 401 });
    return this.principal;
  }
  async fetchEvidence() {
    if (this.failFetchEvidence) {
      throw new GitHubError("unauthenticated", "bad token", { status: 401 });
    }
    return makeEvidence();
  }
  async listOpenPulls(_owner: string, _repo: string, _prior?: unknown, priority?: string) {
    this.openPullsPriorities.push(priority);
    if (this.failOpenPulls) {
      throw new GitHubError("unauthenticated", "bad token", { status: 401 });
    }
    return {
      pulls: this.openPulls,
      complete: this.openPullsComplete,
      notModified: false,
      validator: { complete: true, etag: "etag-open", coverageBoundary: `pulls:${this.openPulls.length}` },
    };
  }
  async listUserTeams() {
    return [];
  }
  async createReview(_owner: string, _repo: string, _number: number, input: { event: string; body: string; comments: readonly unknown[] }) {
    if (this.createReviewError !== undefined) throw this.createReviewError;
    if (this.failCreateReview) {
      throw new GitHubError("unauthenticated", "bad token", { status: 401 });
    }
    this.reviewCalls.push({ event: input.event, body: input.body, comments: input.comments.length });
    return { id: "review-1" };
  }
  async createIssueComment() {
    return { id: "comment-1" };
  }
  async replyToReviewComment() {
    return { id: "reply-1" };
  }
  async searchMarker() {
    return this.markerMatches;
  }
  async resolveThread(threadNodeId: string, _resolve: boolean) {
    return { id: threadNodeId };
  }
}

function makeProviderFactory(): () => FakeProvider {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      const text = request.messages.map((message) => message.content).join("\n");
      if (request.system.includes("Evaluate whether the consolidated review")) {
        return {
          kind: "final",
          text: "{}",
          parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
          usage: reportedUsage(5, 2, 0, 7),
        };
      }
      if (request.system.includes("Return the JSON object {\"ok\": true}.")) {
        return {
          kind: "final",
          text: "{\"ok\":true}",
          parsed: { ok: true },
          usage: reportedUsage(1, 1, 0, 2),
        };
      }
      if (text.includes("Accepted reviewer reports:")) {
        return {
          kind: "final",
          text: "{}",
          parsed: {
            summary: "Looks good.",
            inlineComments: [
              {
                path: "src/a.ts",
                line: 2,
                side: "RIGHT",
                criticality: "minor",
                title: "Check this",
                explanation: "The added line needs attention.",
                implications: "A defect remains if unresolved.",
                minimalFix: "Apply the minimal correction.",
              },
            ],
          },
          usage: reportedUsage(20, 10, 0, 30),
        };
      }
      if (text.includes("Pull request evidence:")) {
        return {
          kind: "final",
          text: "{}",
          parsed: { assessment: "complete", gaps: [], findings: [] },
          usage: reportedUsage(10, 5, 0, 15),
        };
      }
      return { kind: "final", text: "{}", parsed: {}, usage: reportedUsage(1, 1, 0, 2) };
    },
  );
  return () => provider;
}

async function withApp(
  fn: (context: {
    app: App;
    github: FakeGitHub;
    dir: string;
    configPath: string;
  }) => Promise<void>,
  dryRun = false,
  autoProbe = true,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tc-coordinator-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const github = new FakeGitHub();
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    dryRun,
    secretResolver: makeResolver(config),
    providerFactory: makeProviderFactory(),
    githubFactory: () => github as never,
    skillRoot: process.cwd(),
  });
  try {
    if (autoProbe) {
      const probe = await app.probeProfile();
      assert.equal(probe.outcome, "passed");
    }
    await fn({ app, github, dir, configPath });
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

class FakeInterpreter implements ConversationInterpreter {
  intentQueue: ConversationInterpretation[] = [];
  pendingQueue: PendingInterpretation[] = [];
  lastPendingSummary = "";
  lastIntentContext = "";
  lastPendingContext = "";
  intentCalls = 0;

  async interpretIntent(input: {
    readonly text: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<ConversationInterpretation> {
    this.intentCalls += 1;
    this.lastIntentContext = input.appContext ?? "";
    return this.intentQueue.shift() ?? { reply: "ok", action: { kind: "none" } };
  }

  async interpretPending(input: {
    readonly text: string;
    readonly pendingSummary: string;
    readonly history: readonly string[];
    readonly appContext?: string;
  }): Promise<PendingInterpretation> {
    this.lastPendingSummary = input.pendingSummary;
    this.lastPendingContext = input.appContext ?? "";
    return this.pendingQueue.shift() ?? { decision: "clarify", reply: "Please confirm." };
  }
}

test("app owns lease, exposes safe status, reloads config and blocks second owner", async () => {
  await withApp(async ({ app, configPath }) => {
    const status = app.status();
    assert.equal(status.configGeneration, 1);
    assert.equal(status.dryRun, false);
    assert.equal(status.ownerSession.length > 0, true);
    assert.ok(!JSON.stringify(app.resolver.status()).includes("token\n"));

    const secondConfig = validateConfig(rawConfig(), configPath, 2);
    const second = await App.create({
      configPath,
      storePath: configPath.replace("config.json", "workflow.sqlite"),
      secretResolver: makeResolver(secondConfig),
      providerFactory: makeProviderFactory(),
      githubFactory: () => new FakeGitHub() as never,
    }).catch((error: unknown) => error);
    assert.ok(second instanceof AppError);
    assert.equal(second.code, "owner_active");

    const reloaded = await app.reloadConfig();
    assert.equal(reloaded.status, "ok");
    assert.equal(reloaded.activeGeneration, 2);
    assert.deepEqual(reloaded.diff, []);
  });
});

test("reloadConfig with an override path keeps that path for later reloads", async () => {
  await withApp(async ({ app, dir }) => {
    const alternatePath = join(dir, "alternate-config.json");
    await writeFile(alternatePath, JSON.stringify(rawConfig()), "utf8");
    const first = await app.reloadConfig(alternatePath);
    assert.equal(first.status, "ok");
    assert.equal(first.activeGeneration, 2);
    assert.equal(app.configPath, alternatePath);
    const second = await app.reloadConfig();
    assert.equal(second.status, "ok");
    assert.equal(second.activeGeneration, 3);
    assert.equal(second.status === "ok" ? second.config.sourcePath : "", alternatePath);
  });
});

test("profile admission requires a fresh passing capability probe", async () => {
  await withApp(async ({ app }) => {
    await assert.rejects(
      async () => await app.review("https://github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof AppError && error.code === "capability_unsupported",
    );
    const passed = await app.probeProfile();
    assert.equal(passed.outcome, "passed");
    const result = await app.review("https://github.com/acme/widget/pull/7");
    assert.equal(result.status, "frozen");

    const caps = capabilitiesFor(app.currentConfig.modelProfile);
    app.store.recordCapabilityProbe({
      id: "failed-newer-probe",
      provider: caps.provider,
      apiFamily: caps.apiFamily,
      endpoint: caps.endpoint,
      model: caps.model,
      effort: caps.effort,
      adapterContractVersion: caps.adapterContractVersion,
      capabilitiesJson: JSON.stringify(caps),
      outcome: "failed",
      checkedAt: Date.now() + 1000,
      harnessVersion: HARNESS_VERSION,
    });
    await assert.rejects(
      async () => await app.review("https://github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof AppError && error.code === "capability_unsupported",
    );
  }, false, false);
});

test("dry-run conversation review records no-op without a publish confirmation", async () => {
  await withApp(async ({ app, github }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      { reply: "Reviewing.", action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" } },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("please review this pr https://github.com/acme/widget/pull/7");
    assert.ok(reply.includes("Proposed inline comments (1)"));
    assert.ok(reply.includes("Explanation:"));
    assert.ok(reply.includes("If unresolved:"));
    assert.ok(reply.includes("Minimal proposed fix:"));
    assert.ok(!reply.includes("Dry-run"));
    assert.ok(!reply.includes("Reviewers:"));
    assert.equal(github.reviewCalls.length, 0);
    const intents = app.store.listWriteIntents();
    assert.equal(intents.some((intent) => intent.mode === "dry_run" && intent.outcome === "dry_run_noop"), true);

    interpreter.intentQueue = [{ reply: "Details.", action: { kind: "review_details" } }];
    const details = await conversation.handleMessage("why was coverage limited?");
    assert.ok(details.includes("Review details — PR #7"));
    assert.ok(details.includes("Reviewers: 1/1 completed"));
    assert.ok(details.includes("Draft summary"));
    assert.ok(details.includes("Dry-run publication: dry_run_noop · intent "));
  }, true);
});

test("live supervised conversation asks in English, confirms exact payload and posts approve", async () => {
  await withApp(async ({ app, github }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      { reply: "Reviewing.", action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" } },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Confirmed." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const first = await conversation.handleMessage("review this pr https://github.com/acme/widget/pull/7");
    assert.ok(first.includes("Should I publish 1 proposed inline comment to acme/widget#7"));
    assert.equal(github.reviewCalls.length, 0);
    const second = await conversation.handleMessage("yes, publish it");
    assert.ok(interpreter.lastPendingSummary.includes("Exact payload digest"));
    assert.ok(second.includes("Published review review-1"));
    assert.ok(first.includes("PR #7 · [Fix](https://github.com/acme/widget/pull/7)"));
    assert.ok(first.includes("Proposed inline comments (1)"));
    assert.ok(
      first.includes(
        `1. Minor — [src/a.ts:2](https://github.com/acme/widget/pull/7/files#diff-${createHash("sha256").update("src/a.ts").digest("hex")}R2) · Check this`,
      ),
    );
    assert.ok(first.includes("Explanation:"));
    assert.ok(first.includes("If unresolved:"));
    assert.ok(first.includes("Minimal proposed fix:"));
    assert.ok(!first.includes("Reviewers:"));
    assert.ok(!first.includes("Coverage:"));
    assert.ok(!first.includes("Draft summary"));
    assert.equal(github.reviewCalls.length, 1);
    assert.equal(github.reviewCalls[0]?.event, "APPROVE");
    assert.ok(github.reviewCalls[0]?.body.includes("talking-cricket-intent:"));
    const intents = app.store.listUnresolvedWriteIntents();
    assert.equal(intents.length, 0);
  });
});

test("conversation creates, stops and restarts watches; chat stop uses pending confirmation", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Proposing watch.",
        action: {
          kind: "watch_create",
          repos: ["acme/widget"],
          permittedActions: ["comment", "approve"],
          provenanceText: "monitor acme/widget",
        },
      },
      { reply: "Stopping.", action: { kind: "watch_stop", watchId: "placeholder" } },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Starting." },
      { decision: "confirm", reply: "Stopping." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const proposed = await conversation.handleMessage("monitor acme/widget and review matching PRs");
    assert.ok(proposed.includes("Do you confirm starting this watch"));
    await conversation.handleMessage("yes start it");
    const watches = await app.listWatches();
    assert.equal(watches.length, 1);
    assert.equal(watches[0]?.state, "active");
    interpreter.intentQueue[0] = {
      reply: "Stopping.",
      action: { kind: "watch_stop", watchId: watches[0]?.id ?? "" },
    };
    const stopAsk = await conversation.handleMessage("stop the watch");
    assert.ok(stopAsk.includes("In-flight reviews continue"));
    await conversation.handleMessage("yes stop it");
    const afterStop = await app.listWatches();
    assert.equal(afterStop[0]?.state, "stopped");
  });
});

test("principal change blocks work until explicit credential rebind", async () => {
  await withApp(async ({ app, github }) => {
    await app.review("https://github.com/acme/widget/pull/7");
    github.principal = { id: 2, login: "bob", principal: "2:bob" };
    await assert.rejects(
      async () => await app.review("https://github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof AppError && error.code === "principal_changed",
    );
    const rebound = await app.rebindCredential();
    assert.equal(rebound.principal, "2:bob");
    const result = await app.review("https://github.com/acme/widget/pull/7");
    assert.equal(result.status, "frozen");
  });
});

test("poll once reviews matching PR under watch with dry-run no-op", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.openPulls = [
      makePull(7, "Fix"),
    ];
    const result = await app.pollOnce();
    assert.equal(result.matched, 1);
    assert.equal(result.claimed, 1);
    assert.equal(result.processed, 1);
    assert.equal(github.reviewCalls.length, 0);
    const second = await app.pollOnce();
    assert.equal(second.claimed, 0);
  }, true);
});


test("preserveActiveWatches keeps earlier-session activations active for headless poll-once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-preserve-watches-"));
  const configPath = join(dir, "config.json");
  const storePath = join(dir, "workflow.sqlite");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const github = new FakeGitHub();
  try {
    const first = await App.create({
      configPath,
      storePath,
      dryRun: true,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => github as never,
      skillRoot: process.cwd(),
    });
    try {
      await first.probeProfile();
      const proposal = first.createWatchProposal({
        repos: ["acme/widget"],
        permittedActions: ["comment"],
        provenanceText: "monitor",
      });
      await first.confirmWatchProposal(proposal);
      assert.equal(first.store.listActivations()[0]?.state, "active");
    } finally {
      first.close();
    }

    const preserved = await App.create({
      configPath,
      storePath,
      dryRun: true,
      preserveActiveWatches: true,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => github as never,
      skillRoot: process.cwd(),
    });
    try {
      assert.equal(preserved.store.listActivations()[0]?.state, "active");
      github.openPulls = [makePull(7, "Fix")];
      const result = await preserved.pollOnce();
      assert.equal(result.matched, 1);
      assert.equal(result.claimed, 1);
      assert.equal(result.processed, 1);
    } finally {
      preserved.close();
    }

    const defaultStartup = await App.create({
      configPath,
      storePath,
      dryRun: true,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => github as never,
      skillRoot: process.cwd(),
    });
    try {
      assert.equal(defaultStartup.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
    } finally {
      defaultStartup.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pollOnce surfaces principal_changed discovered during a watch review", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.openPulls = [makePull(7, "Fix")];
    const originalListOpenPulls = github.listOpenPulls.bind(github);
    github.listOpenPulls = async (
      owner: string,
      repo: string,
      prior?: unknown,
      priority?: string,
    ) => {
      github.principal = { id: 2, login: "bob", principal: "2:bob" };
      return await originalListOpenPulls(owner, repo, prior, priority);
    };
    await assert.rejects(
      async () => await app.pollOnce(),
      (error: unknown) => error instanceof AppError && error.code === "principal_changed",
    );
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
  });
});

test("pollOnce model credential failure does not invalidate the GitHub binding or suspend watches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-poll-model-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const resolver = new SecretResolver(config, {
    runner: async (args) => ({
      code: args[0] === "/usr/bin/security" ? 0 : 1,
      stdout: args[0] === "/usr/bin/security" ? "gh-token\n" : "",
      stderr: args[0] === "/usr/bin/security" ? "" : "missing",
      timedOut: false,
    }),
  });
  const github = new FakeGitHub();
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: resolver,
    providerFactory: makeProviderFactory(),
    githubFactory: () => github as never,
    skillRoot: process.cwd(),
  });
  try {
    const caps = capabilitiesFor(config.modelProfile);
    app.store.recordCapabilityProbe({
      id: "probe-poll-model-failure",
      provider: caps.provider,
      apiFamily: caps.apiFamily,
      endpoint: caps.endpoint,
      model: caps.model,
      effort: caps.effort,
      adapterContractVersion: caps.adapterContractVersion,
      capabilitiesJson: JSON.stringify(caps),
      outcome: "passed",
      checkedAt: Date.now(),
      harnessVersion: HARNESS_VERSION,
    });
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.openPulls = [makePull(7, "Fix")];
    const result = await app.pollOnce();
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0]?.endsWith(":credential_unresolved"));
    const pointer = config.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "verified");
    assert.equal(resolver.status().find((entry) => entry.role === "github")?.resolved, true);
    assert.equal(app.store.listActivations()[0]?.state, "active");
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("pollOnce reuses the verified principal login without a second /user call", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const prepared = await app.prepareWatchCreate(proposal);
    await app.confirmWatchProposal(proposal, prepared.confirmationId);
    github.authCalls = 0;
    await app.pollOnce();
    assert.equal(github.authCalls, 1);
  });
});

test("401 evicts credential cache, invalidates binding and confirmations, and blocks until rebind", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const first = await app.review(url);
    assert.equal(first.status, "frozen");
    const pending = await app.prepareSupervisedPublish(first.cycle, first.result);
    assert.equal(
      app.resolver.status().find((entry) => entry.role === "github")?.resolved,
      true,
    );
    github.failAuth = true;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    assert.equal(app.store.getConfirmation(pending.confirmationId)?.status, "invalidated");
    assert.equal(
      app.resolver.status().find((entry) => entry.role === "github")?.resolved,
      false,
    );
    github.failAuth = false;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    await app.rebindCredential();
    const recovered = await app.review(url);
    assert.equal(recovered.status, "frozen");
  });
});

test("watch confirmations are persisted and stop cancels pending automatic write intents", async () => {
  await withApp(async ({ app }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const prepared = await app.prepareWatchCreate(proposal);
    assert.equal(app.store.getConfirmation(prepared.confirmationId)?.status, "pending");
    await app.confirmWatchProposal(proposal, prepared.confirmationId);
    assert.equal(app.store.getConfirmation(prepared.confirmationId)?.status, "consumed");
    const watch = app.store.listWatches()[0];
    assert.ok(watch !== undefined);
    const activation = app.store.listActivations(watch.id)[0];
    assert.ok(activation !== undefined);
    app.store.createCycle({
      id: "cycle-watch",
      repoFullName: "acme/widget",
      prNumber: 7,
      headSha: "head",
      baseSha: "base",
      comparisonFingerprint: "fp",
      profileJson: JSON.stringify(app.currentConfig.modelProfile),
      configGeneration: 1,
      executionEpoch: "e",
      contextEpoch: "c",
      contextRevision: 0,
      status: "frozen",
      pinJson: "{}",
      watchId: watch.id,
      activationId: activation.id,
    });
    app.store.createWriteIntent({
      id: "pending-watch-intent",
      cycleId: "cycle-watch",
      kind: "review_submit_comment",
      targetJson: JSON.stringify({ owner: "acme", repo: "widget", repoFullName: "acme/widget", number: 7, headSha: "head" }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "m",
      mode: "live",
      authorisingOriginJson: JSON.stringify({ kind: "watch", watchId: watch.id, activationId: activation.id }),
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
    });
    const stopPrepared = await app.prepareWatchStop(watch.id);
    assert.equal(app.store.getConfirmation(stopPrepared.confirmationId)?.status, "pending");
    const stopped = (await app.stopWatch(watch.id, stopPrepared.confirmationId)) as {
      cancelledPendingWrites: number;
    };
    assert.equal(stopped.cancelledPendingWrites, 1);
    assert.equal(app.store.getWriteIntent("pending-watch-intent")?.outcome, "failed");
    assert.equal(app.store.getConfirmation(stopPrepared.confirmationId)?.status, "consumed");
  });
});

test("coordinator exposes confirmed reply and thread actions through publisher", async () => {
  await withApp(async ({ app }) => {
    const reviewed = await app.review("https://github.com/acme/widget/pull/7");
    assert.equal(reviewed.status, "frozen");
    const simple = await app.prepareSimpleAction(reviewed.cycle.id, "pr_comment", "please add a test");
    const posted = await app.publishSimpleAction(simple, true);
    assert.equal(posted.outcome, "posted");
    assert.equal(posted.remoteId, "comment-1");

    const thread = await app.prepareThreadAction(reviewed.cycle.id, "thread-9", true);
    const resolved = await app.publishThreadAction(thread, true);
    assert.equal(resolved.outcome, "posted");
    assert.equal(resolved.remoteId, "thread-9");
    const deniedThread = await app.prepareThreadAction(reviewed.cycle.id, "thread-10", false);
    const denied = await app.publishThreadAction(deniedThread, false);
    assert.equal(denied.outcome, "rejected");
    assert.equal(app.store.getConfirmation(deniedThread.confirmationId)?.status, "invalidated");
  });
});


test("app writes structured safe logs to the local log file", async () => {
  await withApp(async ({ app, dir }) => {
    const result = await app.review("https://github.com/acme/widget/pull/7");
    assert.equal(result.status, "frozen");
    const logText = await readFile(join(dir, "talking-cricket.log"), "utf8");
    const lines = logText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event?: string; token?: unknown });
    assert.ok(lines.some((line) => line.event === "app.started"));
    assert.ok(lines.some((line) => line.event === "probe.passed"));
    assert.ok(lines.some((line) => line.event === "review.frozen"));
    assert.ok(!logText.includes("gh-token"));
    assert.ok(!logText.includes("model-token"));
  }, true);
});


test("review emits live activity events including reviewer progress", async () => {
  await withApp(async ({ app }) => {
    const events: Array<{ kind: string }> = [];
    const unsubscribe = app.subscribeActivity((event) => events.push(event));
    try {
      const result = await app.review("https://github.com/acme/widget/pull/7");
      assert.equal(result.status, "frozen");
    } finally {
      unsubscribe();
    }
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes("review.started"));
    assert.ok(kinds.includes("review.evidence_fetched"));
    assert.ok(kinds.includes("review.reviewer_started"));
    assert.ok(kinds.includes("review.reviewer_activity"));
    assert.ok(kinds.includes("review.reviewer_completed"));
    assert.ok(kinds.includes("review.synthesis_started"));
    assert.ok(kinds.includes("review.synthesis_completed"));
    assert.ok(kinds.includes("review.frozen"));
  });
});


test("conversation reviews all open PRs from a repository URL and queues publish confirmations", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [
      makePull(7, "Fix one"),
      makePull(8, "Fix two"),
    ];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      { reply: "Reviewing all open PRs.", action: { kind: "review_open_prs", url: "https://github.com/acme/widget" } },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Confirm first." },
      { decision: "confirm", reply: "Confirm second." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("review all open prs in https://github.com/acme/widget");
    assert.ok(reply.includes("PR #7 · [Fix one](https://github.com/acme/widget/pull/7)"));
    assert.ok(reply.includes("PR #8 · [Fix two](https://github.com/acme/widget/pull/8)"));
    assert.ok(reply.includes("Should I publish 1 proposed inline comment to acme/widget#7"));
    assert.ok(reply.includes("1 more review confirmation queued"));
    assert.equal(github.reviewCalls.length, 0);

    const firstConfirm = await conversation.handleMessage("yes publish first");
    assert.ok(firstConfirm.includes("Published review review-1"));
    assert.ok(firstConfirm.includes("Should I publish 1 proposed inline comment to acme/widget#8"));
    assert.equal(github.reviewCalls.length, 1);

    const secondConfirm = await conversation.handleMessage("yes publish second");
    assert.ok(secondConfirm.includes("Published review review-1"));
    assert.equal(github.reviewCalls.length, 2);
    interpreter.intentQueue = [
      { reply: "Details.", action: { kind: "review_details" } },
    ];
    const details = await conversation.handleMessage("show review details");
    assert.ok(details.includes("PR #7"));
    assert.ok(details.includes("PR #8"));

    github.openPulls = [];
    interpreter.intentQueue = [
      { reply: "Checking.", action: { kind: "review_open_prs", url: "https://github.com/acme/widget" } },
      { reply: "Details.", action: { kind: "review_details" } },
    ];
    await conversation.handleMessage("review all open prs in https://github.com/acme/widget");
    const afterEmpty = await conversation.handleMessage("show review details");
    assert.ok(!afterEmpty.includes("PR #7"));
    assert.ok(!afterEmpty.includes("PR #8"));
  });
});


test("conversation reviewer count overrides config default per review and falls back when omitted", async () => {
  await withApp(async ({ app }) => {
    const events: Array<{ kind: string; reviewerCount?: number }> = [];
    const unsubscribe = app.subscribeActivity((event) => events.push(event as { kind: string; reviewerCount?: number }));
    const interpreter = new FakeInterpreter();
    const conversation = new ConversationCoordinator({ app, interpreter });
    interpreter.intentQueue = [
      {
        reply: "Reviewing with 3 reviewers.",
        action: {
          kind: "review_pr",
          url: "https://github.com/acme/widget/pull/7",
          reviewerCount: 3,
        },
      },
    ];
    await conversation.handleMessage("review the pr https://github.com/acme/widget/pull/7 with 3 reviewers");
    const firstStart = events.find((event) => event.kind === "review.started");
    assert.equal(firstStart?.reviewerCount, 3);

    events.length = 0;
    interpreter.intentQueue = [
      {
        reply: "Reviewing with default reviewers.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    await conversation.handleMessage("review the pr https://github.com/acme/widget/pull/7");
    const secondStart = events.find((event) => event.kind === "review.started");
    assert.equal(secondStart?.reviewerCount, app.currentConfig.reviewerCount);
    unsubscribe();
  }, true);
});

test("conversation interpreter extracts requested reviewer count but omits default", async () => {
  let requested: number | undefined = 5;
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: {
        reply: "Reviewing.",
        actionKind: "review_pr",
        url: "https://github.com/acme/widget/pull/7",
        ...(requested === undefined ? {} : { reviewerCount: requested }),
      },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const explicit = await interpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7 with 5 reviewers",
    history: [],
  });
  assert.equal(explicit.action.kind, "review_pr");
  assert.equal(explicit.action.kind === "review_pr" ? explicit.action.reviewerCount : undefined, 5);

  requested = undefined;
  const fallback = await interpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7",
    history: [],
  });
  assert.equal(fallback.action.kind, "review_pr");
  assert.equal(fallback.action.kind === "review_pr" ? fallback.action.reviewerCount : undefined, undefined);

  requested = undefined;
  const agentWorded = await interpreter.interpretIntent({
    text: "review the prs in https://github.com/laserdisc-io/laserdisc with 5 agents",
    history: [],
  });
  assert.ok(agentWorded.action.kind === "review_pr" || agentWorded.action.kind === "review_open_prs");
  const agentCount =
    agentWorded.action.kind === "review_pr" || agentWorded.action.kind === "review_open_prs"
      ? agentWorded.action.reviewerCount
      : undefined;
  assert.equal(agentCount, 5);

  requested = 2;
  const textWins = await interpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7 with five reviewers",
    history: [],
  });
  assert.equal(textWins.action.kind, "review_pr");
  assert.equal(textWins.action.kind === "review_pr" ? textWins.action.reviewerCount : undefined, 5);
});


test("conversation interpreter uses parsed action URLs and normalizes repository URLs", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => ({
      kind: "final",
      text: "{}",
      parsed:
        request.messages.at(-1)?.content.includes("repo-normalize")
          ? {
              reply: "Not an action.",
              actionKind: "none",
            }
          : {
              reply: "Reviewing.",
              actionKind: "review_pr",
              url: "https://github.com/laserdisc-io/laserdisc",
              reviewerCount: 5,
            },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const normalized = await interpreter.interpretIntent({
    text: "review the prs in https://github.com/laserdisc-io/laserdisc with 5 agents",
    history: [],
  });
  assert.equal(normalized.action.kind, "review_open_prs");
  assert.equal(
    normalized.action.kind === "review_open_prs" ? normalized.action.url : undefined,
    "https://github.com/laserdisc-io/laserdisc",
  );
  assert.equal(normalized.action.kind === "review_open_prs" ? normalized.action.reviewerCount : undefined, 5);

  const none = await interpreter.interpretIntent({ text: "repo-normalize", history: [] });
  assert.equal(none.action.kind, "none");

  const noneProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Not sure." },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const fallbackInterpreter = new DefaultConversationInterpreter({
    provider: noneProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  const fallback = await fallbackInterpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7",
    history: [],
  });
  assert.equal(fallback.action.kind, "review_pr");
  assert.equal(fallback.action.kind === "review_pr" ? fallback.action.url : undefined, "https://github.com/acme/widget/pull/7");
  const explicitNoneProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "I will not start a review.", actionKind: "none" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const explicitNoneInterpreter = makeInterpreter(explicitNoneProvider);
  for (const text of [
    "don't review https://github.com/acme/widget/pull/7",
    "why was the review of https://github.com/acme/widget/pull/7 limited?",
  ]) {
    const interpreted = await explicitNoneInterpreter.interpretIntent({ text, history: [] });
    assert.equal(interpreted.action.kind, "none", text);
  }
  for (const bad of [
    "review https://github.com/acme/widget/issues/5",
    "review https://github.com/acme/widget/tree/main/src",
    "review https://github.com/acme/widget/blob/main/a.ts",
    "review https://github.com/acme/widget/commits/main",
    "review https://github.com/acme/widget/pull/7abc",
  ]) {
    const rejected = await fallbackInterpreter.interpretIntent({ text: bad, history: [] });
    assert.equal(rejected.action.kind, "none", bad);
  }

  const failingProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({ kind: "transport_error", message: "down", usage: reportedUsage(0, 0, 0, 0) }),
  );
  const failingInterpreter = makeInterpreter(failingProvider);
  for (const text of [
    "don't review https://github.com/acme/widget/pull/7",
    "why was the review of https://github.com/acme/widget/pull/7 limited?",
  ]) {
    const result = await failingInterpreter.interpretIntent({ text, history: [] });
    assert.equal(result.action.kind, "none", text);
  }
  const sixteen = await failingInterpreter.interpretIntent({
    text: "review https://github.com/acme/widget/pull/7 with sixteen reviewers",
    history: [],
  });
  assert.equal(sixteen.action.kind, "review_pr");
  assert.equal(sixteen.action.kind === "review_pr" ? sixteen.action.reviewerCount : undefined, 16);
  for (const text of [
    "review https://github.com/acme/widget/pull/7 and 2 agents are assigned",
    "review https://github.com/acme/widget/pull/7 by 2 lanes",
    "review https://github.com/acme/widget/pull/7 because 5 reviewers requested changes",
    "review https://github.com/acme/widget/pull/7 reuse 5 reviewers",
    "review https://github.com/acme/widget/pull/7 abuse 3 agents",
  ]) {
    const descriptive = await failingInterpreter.interpretIntent({ text, history: [] });
    assert.equal(descriptive.action.kind, "review_pr", text);
    assert.equal(
      descriptive.action.kind === "review_pr" ? descriptive.action.reviewerCount : undefined,
      undefined,
      text,
    );
  }

  const missingUrlProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Reviewing.", actionKind: "review_pr" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const missingUrlInterpreter = new DefaultConversationInterpreter({
    provider: missingUrlProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  const inferredFromText = await missingUrlInterpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7",
    history: [],
  });
  assert.equal(inferredFromText.action.kind, "review_pr");
  const emptyUrlProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Reviewing.", actionKind: "review_pr", url: "" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const emptyUrlInterpreter = new DefaultConversationInterpreter({
    provider: emptyUrlProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  const inferredFromEmpty = await emptyUrlInterpreter.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7",
    history: [],
  });
  assert.equal(inferredFromEmpty.action.kind, "review_pr");
  assert.equal(
    inferredFromEmpty.action.kind === "review_pr" ? inferredFromEmpty.action.url : undefined,
    "https://github.com/acme/widget/pull/7",
  );

  const wrongDirectionProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: {
        reply: "Reviewing.",
        actionKind: "review_open_prs",
        url: "https://github.com/acme/widget/pull/7",
      },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const wrongDirectionInterpreter = new DefaultConversationInterpreter({
    provider: wrongDirectionProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  const corrected = await wrongDirectionInterpreter.interpretIntent({
    text: "review this pr",
    history: [],
  });
  assert.equal(corrected.action.kind, "review_pr");
});


test("post/publish after a dry-run or without pending review explains state instead of failing interpretation", async () => {
  assert.equal(isPublicationRequest("post"), true);
  assert.equal(isPublicationRequest("publish it"), true);
  assert.equal(isPublicationRequest("please post the review"), true);
  assert.equal(isPublicationRequest("publish the proposed review"), true);
  assert.equal(isPublicationRequest("status"), false);

  await withApp(async ({ app }) => {
    let interpreted = 0;
    const interpreter = {
      async interpretIntent(): Promise<ConversationInterpretation> {
        interpreted += 1;
        return { reply: "unexpected", action: { kind: "none" } };
      },
      async interpretPending(): Promise<PendingInterpretation> {
        interpreted += 1;
        return { decision: "clarify", reply: "unexpected" };
      },
    };
    const conversation = new ConversationCoordinator({ app, interpreter });
    const dryReply = await conversation.handleMessage("post");
    assert.ok(dryReply.includes("dry-run mode"));
    assert.equal(interpreted, 1);
  }, true);
});

test("default interpreter uses model context for post/post them and falls back deterministically on failure", async () => {
  let mode: "final" | "error" = "final";
  const seenMessages: string[] = [];
  const seenRoles: string[] = [];
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      seenMessages.push(request.messages.map((message) => message.content).join("\n"));
      if (request.messages.some((message) => message.role === "assistant")) seenRoles.push("assistant");
      if (mode === "error") {
        return { kind: "transport_error", message: "down", usage: reportedUsage(0, 0, 0, 0) };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: { decision: "confirm", reply: "Posting the proposed comments." },
        usage: reportedUsage(1, 1, 0, 2),
      };
    },
  );
  const interpreter = makeInterpreter(provider);
  const summary =
    "Publish the proposed review for acme/widget#7 with 1 inline comments and 0 PR-level comments (approval if permitted). Exact payload digest: abc.";
  const history = [
    "operator: review the pr https://github.com/acme/widget/pull/7",
    "coordinator: 1. Minor — [src/a.ts:2](url)\nExplanation: Check this.\nShould I publish 1 proposed inline comment to acme/widget#7?",
  ];
  // History is sent to the model as real user/assistant turns, not one flattened block.
  const modeled = await interpreter.interpretPending({ text: "post them", pendingSummary: summary, history });
  assert.equal(modeled.decision, "confirm");
  assert.equal(provider.calls.length, 1);
  assert.ok(seenMessages[0]?.includes("Application state:"));
  assert.ok(seenMessages[0]?.includes("Pending action:"));
  assert.ok(seenMessages[0]?.includes("Explanation: Check this."));
  assert.ok(seenMessages[0]?.includes("post them"));
  assert.ok(seenMessages[0]?.includes("Publish the proposed review for acme/widget#7"));
  assert.equal(seenRoles.includes("assistant"), true);

  mode = "error";
  for (const text of ["post", "yes", "publish it", "please post it", "go ahead"]) {
    const result = await interpreter.interpretPending({ text, pendingSummary: summary, history });
    assert.equal(result.decision, "confirm", text);
  }
  for (const text of ["no", "cancel", "don't post", "keep it local"]) {
    const result = await interpreter.interpretPending({ text, pendingSummary: summary, history });
    assert.equal(result.decision, "deny", text);
  }
});


test("empty proposed-comment sections are omitted instead of printing none", () => {
  const base = {
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    result: { inlineComments: [], prComments: [] },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  assert.equal(formatProposedComments(base), "");

  const inlineOnly = {
    cycle: base.cycle,
    result: {
      inlineComments: [
        {
          path: "src/a.ts",
          line: 2,
          side: "RIGHT",
          criticality: "minor",
          title: "Fix",
          explanation: "Explain",
          implications: "Impact",
          minimalFix: "Change it",
        },
      ],
      prComments: [],
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const inlineText = formatProposedComments(inlineOnly);
  assert.ok(inlineText.includes("Proposed inline comments (1)"));
  assert.ok(!inlineText.includes("Proposed PR-level comments"));

  const prOnly = {
    cycle: base.cycle,
    result: {
      inlineComments: [],
      prComments: [
        {
          criticality: "critical",
          title: "CI",
          explanation: "Explain",
          implications: "Impact",
          minimalFix: "Change it",
        },
      ],
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const prText = formatProposedComments(prOnly);
  assert.ok(!prText.includes("Proposed inline comments"));
  assert.ok(prText.includes("Proposed PR-level comments (1)"));
});


test("reviewer count overrides must be positive and unsafe counts are ignored", async () => {
  await withApp(async ({ app }) => {
    for (const reviewerCount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(
        () => app.review("https://github.com/acme/widget/pull/7", { reviewerCount }),
        (error: unknown) => error instanceof AppError && error.code === "app_invalid",
      );
    }
    let current = "https://github.com/acme/widget/pull/7";
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      () => ({
        kind: "final",
        text: "{}",
        parsed: { reply: "Reviewing.", actionKind: "review_pr", url: current },
        usage: reportedUsage(1, 1, 0, 2),
      }),
    );
    const interpreter = makeInterpreter(provider);
    const huge = await interpreter.interpretIntent({
      text: "review the pr https://github.com/acme/widget/pull/7 with 99999999999999999999 reviewers",
      history: [],
    });
    assert.equal(huge.action.kind, "review_pr");
    assert.equal(huge.action.kind === "review_pr" ? huge.action.reviewerCount : undefined, undefined);

    current = "https://github.com/acme/widget";
    const repoModel = await interpreter.interpretIntent({
      text: "review all open prs in https://github.com/acme/widget",
      history: [],
    });
    assert.equal(repoModel.action.kind, "review_open_prs");
    assert.equal(
      repoModel.action.kind === "review_open_prs" ? repoModel.action.url : undefined,
      "https://github.com/acme/widget",
    );
    current = "https://github.com/acme/widget/pull/7";
    for (const text of [
      "review the pr https://github.com/acme/widget/pull/7 which adds support for 5 agents",
      "review the pr https://github.com/acme/widget/pull/7 to check the 2 reviewers feature",
    ]) {
      const descriptive = await interpreter.interpretIntent({ text, history: [] });
      assert.equal(descriptive.action.kind, "review_pr", text);
      assert.equal(
        descriptive.action.kind === "review_pr" ? descriptive.action.reviewerCount : undefined,
        undefined,
        text,
      );
    }
    current = "https://github.com/acme/widget";
    for (const text of [
      "review all open prs in https://github.com/acme/widget.",
      "review all open prs in https://github.com/acme/widget/",
    ]) {
      const parsed = await interpreter.interpretIntent({ text, history: [] });
      assert.equal(parsed.action.kind, "review_open_prs", text);
      assert.equal(
        parsed.action.kind === "review_open_prs" ? parsed.action.url : undefined,
        "https://github.com/acme/widget",
        text,
      );
    }
  }, true);
});


test("explicit denial cannot be overridden by a model confirm decision", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { decision: "confirm", reply: "Posting it." },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  for (const text of [
    "no",
    "cancel",
    "don't post",
    "do not publish",
    "no thanks",
    "no, thanks",
    "no thank you",
    "no please",
  ]) {
    const result = await interpreter.interpretPending({
      text,
      pendingSummary: "Publish the proposed review for acme/widget#7 with 1 inline comments and 0 PR-level comments. Exact payload digest: abc.",
      history: [],
      appContext: "Mode: live",
    });
    assert.equal(result.decision, "deny", text);
  }
});

test("model clarification is preserved for affirmative text but used as fallback on provider failure", async () => {
  const clarifyProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { decision: "clarify", reply: "Do you really want me to publish?" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const clarifyInterpreter = new DefaultConversationInterpreter({
    provider: clarifyProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  for (const text of ["yes", "ok", "sure", "go"]) {
    const result = await clarifyInterpreter.interpretPending({
      text,
      pendingSummary: "Publish the proposed review for acme/widget#7 with 1 inline comments and 0 PR-level comments.",
      history: [],
    });
    assert.equal(result.decision, "clarify", text);
    assert.equal(result.reply, "Do you really want me to publish?");
  }

  const failingProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({ kind: "transport_error", message: "down", usage: reportedUsage(0, 0, 0, 0) }),
  );
  const failingInterpreter = new DefaultConversationInterpreter({
    provider: failingProvider,
    profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    apiKey: "key",
  });
  const fallback = await failingInterpreter.interpretPending({
    text: "yes",
    pendingSummary: "Publish the proposed review for acme/widget#7 with 1 inline comments and 0 PR-level comments.",
    history: [],
  });
  assert.equal(fallback.decision, "confirm");
});

test("stop reply confirms a pending watch-stop action", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { decision: "confirm", reply: "Stopping the watch." },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const result = await interpreter.interpretPending({
    text: "stop",
    pendingSummary: "Stop monitoring watch w1. In-flight reviews continue; pending automatic writes are cancelled.",
    history: [],
    appContext: "Mode: live",
  });
  assert.equal(result.decision, "confirm");
});

test("repository review warns when the open pull listing is incomplete", async () => {
  await withApp(async ({ app, github }) => {
    github.openPullsComplete = false;
    const pull: PullSummary = makePull(7, "Fix one");
    github.openPulls = [pull];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("review all open prs in https://github.com/acme/widget");
    assert.ok(reply.includes("Pull listing for acme/widget was incomplete"));
    assert.ok(reply.includes("only the returned 1 open PR was reviewed"));
  }, true);
});


test("status conversation marks unconfigured credential roles without phantom failures", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    const conversation = new ConversationCoordinator({ app, interpreter });
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const reply = await conversation.handleMessage("status");
    assert.ok(reply.includes("openai unconfigured"));
    assert.ok(!reply.includes("openai unresolved"));
  }, true);
});


test("explicit review request with /pulls URL runs even when model returns actionKind none", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      const text = request.messages.at(-1)?.content ?? "";
      if (text.includes("repo-pulls-url")) {
        return {
          kind: "final",
          text: "{}",
          parsed: {
            reply: "Reviewing.",
            actionKind: "review_open_prs",
            url: "https://github.com/laserdisc-io/log-effect/pulls",
          },
          usage: reportedUsage(1, 1, 0, 2),
        };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: { reply: "I'll review all open PRs.", actionKind: "none" },
        usage: reportedUsage(1, 1, 0, 2),
      };
    },
  );
  const interpreter = makeInterpreter(provider);
  const inferred = await interpreter.interpretIntent({
    text: "review the prs in https://github.com/laserdisc-io/log-effect/pulls",
    history: [],
  });
  assert.equal(inferred.action.kind, "review_open_prs");
  assert.equal(
    inferred.action.kind === "review_open_prs" ? inferred.action.url : undefined,
    "https://github.com/laserdisc-io/log-effect",
  );
  const normalized = await interpreter.interpretIntent({
    text: "review the prs in https://github.com/laserdisc-io/log-effect/pulls repo-pulls-url",
    history: [],
  });
  assert.equal(normalized.action.kind, "review_open_prs");
  assert.equal(
    normalized.action.kind === "review_open_prs" ? normalized.action.url : undefined,
    "https://github.com/laserdisc-io/log-effect",
  );
});


test("review failure and unconverged explanations state meaning, cause, preservation and next step", () => {
  const base = {
    status: "failed" as const,
    cycle: { id: "c", resultJson: null },
    reports: [],
  };
  const satisfaction = explainReviewOutcome({
    ...base,
    reason: "satisfaction_check_failed",
    cycle: { id: "c", resultJson: JSON.stringify({ error: "satisfaction_check_failed", detail: "transport_error", round: 0 }) },
  } as never);
  assert.ok(satisfaction.includes("satisfaction check"));
  assert.ok(satisfaction.includes("connection or response stream failed"));
  assert.ok(satisfaction.includes("no proposed comments were posted"));
  assert.ok(satisfaction.includes("Retry the review"));

  const unconverged = explainReviewOutcome({
    status: "unconverged",
    cycle: { id: "c", resultJson: JSON.stringify({ acceptedSlots: [1], missingSlots: [2, 3] }) },
    reports: [
      { slot: 1, status: "accepted" },
      { slot: 2, status: "invalid" },
      { slot: 3, status: "failed" },
    ],
    reason: "missing_reviewer_reports",
  } as never);
  assert.ok(unconverged.includes("did not converge"));
  assert.ok(unconverged.includes("Accepted reviewer reports: 1 of 3"));
  assert.ok(unconverged.includes("Missing/failed/invalid reviewer slots: 2, 3"));
  assert.ok(unconverged.includes("No consolidated draft was frozen"));
  assert.ok(unconverged.includes("Retry the review"));

  const unsatisfied = explainReviewOutcome({
    ...base,
    reason: "review_not_satisfied",
    cycle: { id: "c", resultJson: JSON.stringify({ feedback: "The draft misses a CI failure.", rounds: 3 }) },
  } as never);
  assert.ok(unsatisfied.includes("follow-up rounds (3)"));
  assert.ok(unsatisfied.includes("The draft misses a CI failure."));
  assert.ok(unsatisfied.includes("What to do next"));

  const synthesisInvalid = explainReviewOutcome({
    ...base,
    reason: "synthesis_invalid",
    cycle: { id: "c", resultJson: JSON.stringify({ detail: "inline comment explanation is required" }) },
  } as never);
  assert.ok(synthesisInvalid.includes("failed validation"));
  assert.ok(synthesisInvalid.includes("inline comment explanation is required"));

  const unexpected = explainReviewOutcome({
    ...base,
    reason: "review_error",
    cycle: { id: "c", resultJson: JSON.stringify({ detail: "disk full" }) },
  } as never);
  assert.ok(unexpected.includes("unexpected internal error"));
  assert.ok(unexpected.includes("disk full"));
  assert.ok(unexpected.includes("No draft was frozen"));
});


test("first-call 401 persists an invalid binding and blocks until explicit rebind", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    github.failAuth = true;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    const calls = github.authCalls;
    assert.equal(calls, 1);
    github.failAuth = false;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(github.authCalls, calls);
    await app.rebindCredential();
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "verified");
    const recovered = await app.review(url);
    assert.equal(recovered.status, "frozen");
  });
});

test("cached GitHub client is replaced after token rotation and rebind uses a fresh token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-token-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  let currentToken = "token-old";
  const tokens: string[] = [];
  const resolver = new SecretResolver(config, {
    runner: async (args) => ({
      code: 0,
      stdout: args[0] === "/usr/bin/security" ? `${currentToken}\n` : "model-token\n",
      stderr: "",
      timedOut: false,
    }),
  });
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: resolver,
    providerFactory: makeProviderFactory(),
    githubFactory: (token: string) => {
      tokens.push(token);
      return {
        async getAuthenticatedUser() {
          if (token !== currentToken) {
            throw new GitHubError("unauthenticated", "bad token", { status: 401 });
          }
          return { id: 1, login: "alice", principal: "1:alice" };
        },
        async listOpenPulls() {
          if (token !== currentToken) {
            throw new GitHubError("unauthenticated", "bad token", { status: 401 });
          }
          return {
            pulls: [],
            complete: true,
            notModified: false,
            validator: { complete: true, coverageBoundary: "pulls:0" },
          };
        },
      } as never;
    },
    skillRoot: process.cwd(),
  });
  try {
    const caps = capabilitiesFor(config.modelProfile);
    app.store.recordCapabilityProbe({
      id: "probe-token",
      provider: caps.provider,
      apiFamily: caps.apiFamily,
      endpoint: caps.endpoint,
      model: caps.model,
      effort: caps.effort,
      adapterContractVersion: caps.adapterContractVersion,
      capabilitiesJson: JSON.stringify(caps),
      outcome: "passed",
      checkedAt: Date.now(),
      harnessVersion: HARNESS_VERSION,
    });
    const pointer = config.credentials.github?.label ?? "github";
    const first = await app.listOpenPrs("https://github.com/acme/widget");
    assert.equal(first.repoFullName, "acme/widget");
    assert.deepEqual(tokens, ["token-old"]);

    currentToken = "token-new";
    await assert.rejects(
      async () => await app.listOpenPrs("https://github.com/acme/widget"),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    await assert.rejects(
      async () => await app.listOpenPrs("https://github.com/acme/widget"),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.deepEqual(tokens, ["token-old"]);

    const rebound = await app.rebindCredential();
    assert.equal(rebound.principal, "1:alice");
    assert.deepEqual(tokens, ["token-old", "token-new"]);
    const after = await app.listOpenPrs("https://github.com/acme/widget");
    assert.equal(after.repoFullName, "acme/widget");
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "verified");
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed credential rebind still refreshes the conversation model credential", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-rebind-refresh-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  let modelToken = "model-old";
  let failGitHubAuth = true;
  const resolver = new SecretResolver(config, {
    runner: async (args) => ({
      code: 0,
      stdout: args[0] === "/usr/bin/security" ? "github-token\n" : `${modelToken}\n`,
      stderr: "",
      timedOut: false,
    }),
  });
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      const lastMessage = request.messages.at(-1)?.content ?? "";
      if (lastMessage.includes("rebind")) {
        return {
          kind: "final",
          text: "{}",
          parsed: { reply: "Re-resolving.", actionKind: "credential_rebind" },
          usage: reportedUsage(1, 1, 0, 2),
        };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: { reply: "Status.", actionKind: "status" },
        usage: reportedUsage(1, 1, 0, 2),
      };
    },
  );
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: resolver,
    providerFactory: () => provider,
    githubFactory: () =>
      ({
        async getAuthenticatedUser() {
          if (failGitHubAuth) {
            throw new GitHubError("unauthenticated", "bad token", { status: 401 });
          }
          return { id: 1, login: "alice", principal: "1:alice" };
        },
        async listOpenPulls() {
          return {
            pulls: [],
            complete: true,
            notModified: false,
            validator: { complete: true, coverageBoundary: "pulls:0" },
          };
        },
      }) as never,
    skillRoot: process.cwd(),
  });
  try {
    recordPassingProbe(app, config.modelProfile);
    const conversation = await app.createConversation();
    const prompt = await conversation.handleMessage("please rebind credentials");
    assert.ok(prompt.includes("Reply yes to re-resolve"));
    assert.equal(provider.calls.at(-1)?.apiKey, "model-old");

    modelToken = "model-new";
    await assert.rejects(
      async () => await conversation.handleMessage("yes"),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );

    failGitHubAuth = false;
    const status = await conversation.handleMessage("show status");
    assert.ok(status.includes("Status"));
    assert.equal(provider.calls.at(-1)?.apiKey, "model-new");
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("listOpenPrs requests open pull listings with review priority", async () => {
  await withApp(async ({ app, github }) => {
    await app.listOpenPrs("https://github.com/acme/widget");
    assert.deepEqual(github.openPullsPriorities, ["review"]);
  });
});

test("config reload invalidates confirmations, interrupts watches and applies new config", async () => {
  await withApp(async ({ app, github, configPath }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const first = await app.review(url);
    assert.equal(first.status, "frozen");
    const pending = await app.prepareSupervisedPublish(first.cycle, first.result);
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    assert.equal(app.store.listActivations()[0]?.state, "active");
    assert.equal(app.resolver.status().find((entry) => entry.role === "github")?.resolved, true);

    const updated = rawConfig();
    updated.model_profile = { provider: "openai", model: "gpt-6.3-astra" };
    (updated.credentials as Record<string, unknown>).github = {
      store: "keychain",
      service: "tc-github",
      account: "token-rotated",
    };
    (updated.credentials as Record<string, unknown>).openai = {
      store: "pass",
      entry: "talking-cricket/openai",
    };
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    const reloaded = await app.reloadConfig();
    assert.equal(reloaded.status, "ok");
    assert.equal(reloaded.activeGeneration, 2);
    assert.ok(reloaded.diff.includes("model_profile"));
    assert.ok(reloaded.diff.includes("credentials"));
    assert.equal(app.currentConfig.modelProfile.model, "gpt-6.3-astra");
    assert.equal(app.store.getConfirmation(pending.confirmationId)?.status, "invalidated");
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
    assert.equal(app.store.listWatches()[0]?.state, "interrupted_pending_reconfirmation");
    assert.equal(app.resolver.status().find((entry) => entry.role === "github")?.resolved, false);

    const caps = capabilitiesFor(app.currentConfig.modelProfile);
    app.store.recordCapabilityProbe({
      id: "probe-reloaded",
      provider: caps.provider,
      apiFamily: caps.apiFamily,
      endpoint: caps.endpoint,
      model: caps.model,
      effort: caps.effort,
      adapterContractVersion: caps.adapterContractVersion,
      capabilitiesJson: JSON.stringify(caps),
      outcome: "passed",
      checkedAt: Date.now(),
      harnessVersion: HARNESS_VERSION,
    });
    const events: Array<{ kind: string; profile?: { readonly model: string } }> = [];
    const unsubscribe = app.subscribeActivity((event) =>
      events.push(event as { kind: string; profile?: { readonly model: string } }),
    );
    const second = await app.review(url);
    unsubscribe();
    assert.equal(second.status, "frozen");
    assert.equal(events.find((event) => event.kind === "review.started")?.profile?.model, "gpt-6.3-astra");
    assert.equal(github.reviewCalls.length, 0);
  });
});

test("config reload refreshes the conversation interpreter for the new profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-reload-interp-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const profilesUsed: string[] = [];
  const providerFactory = (profile: Config["modelProfile"]) => {
    profilesUsed.push(profile.model);
    return new FakeProvider(profile, (request) => {
      if (request.system.includes('Return the JSON object {"ok": true}.')) {
        return {
          kind: "final",
          text: "{\"ok\":true}",
          parsed: { ok: true },
          usage: reportedUsage(1, 1, 0, 2),
        };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: { reply: "Status.", actionKind: "status" },
        usage: reportedUsage(1, 1, 0, 2),
      };
    });
  };
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: makeResolver(config),
    providerFactory,
    githubFactory: () => new FakeGitHub() as never,
    skillRoot: process.cwd(),
  });
  try {
    assert.equal((await app.probeProfile()).outcome, "passed");
    const conversation = await app.createConversation();
    const first = await conversation.handleMessage("show status");
    assert.ok(first.includes("Status"));
    const updated = rawConfig();
    const updatedProfile = { provider: "openai", model: "gpt-6.3-astra" } as const;
    updated.model_profile = updatedProfile;
    (updated.credentials as Record<string, unknown>).openai = {
      store: "pass",
      entry: "talking-cricket/openai",
    };
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    recordPassingProbe(app, updatedProfile);
    const reloaded = await conversation.handleMessage("reload config");
    assert.ok(reloaded.includes("Configuration reloaded"));
    assert.equal(app.currentConfig.modelProfile.model, "gpt-6.3-astra");
    assert.ok(profilesUsed.includes("gpt-6.3-astra"));
    const before = profilesUsed.length;
    const second = await conversation.handleMessage("show status");
    assert.ok(second.includes("Status"));
    assert.equal(profilesUsed.length, before);
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("config reload refuses interpreter refresh for an unprobed profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-reload-unprobed-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const profilesUsed: string[] = [];
  const providerFactory = (profile: Config["modelProfile"]) => {
    profilesUsed.push(profile.model);
    return new FakeProvider(profile, () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Status.", actionKind: "status" },
      usage: reportedUsage(1, 1, 0, 2),
    }));
  };
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: makeResolver(config),
    providerFactory,
    githubFactory: () => new FakeGitHub() as never,
    skillRoot: process.cwd(),
  });
  try {
    recordPassingProbe(app, config.modelProfile);
    const conversation = await app.createConversation();
    const updated = rawConfig();
    updated.model_profile = { provider: "openai", model: "gpt-6.3-astra" };
    (updated.credentials as Record<string, unknown>).openai = {
      store: "pass",
      entry: "talking-cricket/openai",
    };
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    await assert.rejects(
      async () => await conversation.handleMessage("reload config"),
      (error: unknown) => error instanceof AppError && error.code === "capability_unsupported",
    );
    assert.equal(app.currentConfig.modelProfile.model, "gpt-6.3-astra");
    assert.ok(!profilesUsed.includes("gpt-6.3-astra"));
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("config reload failure to refresh interpreter retries with the new profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-reload-retry-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const profilesUsed: string[] = [];
  let failNewProfile = true;
  const providerFactory = (profile: Config["modelProfile"]) => {
    if (profile.model === "gpt-6.3-astra" && failNewProfile) {
      failNewProfile = false;
      throw new Error("provider unavailable");
    }
    profilesUsed.push(profile.model);
    return new FakeProvider(profile, (request) => {
      if (request.system.includes('Return the JSON object {"ok": true}.')) {
        return {
          kind: "final",
          text: "{\"ok\":true}",
          parsed: { ok: true },
          usage: reportedUsage(1, 1, 0, 2),
        };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: { reply: "Status.", actionKind: "status" },
        usage: reportedUsage(1, 1, 0, 2),
      };
    });
  };
  const app = await App.create({
    configPath,
    storePath: join(dir, "workflow.sqlite"),
    secretResolver: makeResolver(config),
    providerFactory,
    githubFactory: () => new FakeGitHub() as never,
    skillRoot: process.cwd(),
  });
  try {
    assert.equal((await app.probeProfile()).outcome, "passed");
    const conversation = await app.createConversation();
    assert.ok((await conversation.handleMessage("show status")).includes("Status"));
    const updated = rawConfig();
    const updatedProfile = { provider: "openai", model: "gpt-6.3-astra" } as const;
    updated.model_profile = updatedProfile;
    (updated.credentials as Record<string, unknown>).openai = {
      store: "pass",
      entry: "talking-cricket/openai",
    };
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    recordPassingProbe(app, updatedProfile);
    await assert.rejects(
      async () => await conversation.handleMessage("reload config"),
      /provider unavailable/,
    );
    assert.equal(app.currentConfig.modelProfile.model, "gpt-6.3-astra");
    assert.ok(!profilesUsed.includes("gpt-6.3-astra"));
    const second = await conversation.handleMessage("show status");
    assert.ok(second.includes("openai/gpt-6.3-astra"));
    assert.ok(profilesUsed.includes("gpt-6.3-astra"));
  } finally {
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("watch review publication 401 invalidates credentials and suspends activations", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.openPulls = [makePull(7, "Fix")];
    github.failCreateReview = true;
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    await assert.rejects(
      async () => await app.pollOnce(),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    assert.equal(app.resolver.status().find((entry) => entry.role === "github")?.resolved, false);
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
  });
});

test("polling list 401 and fetch 401 invalidate credentials and suspend activations", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.failOpenPulls = true;
    await assert.rejects(
      async () => await app.pollOnce(),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
  });
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.openPulls = [makePull(7, "Fix")];
    github.failFetchEvidence = true;
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    await assert.rejects(
      async () => await app.pollOnce(),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    assert.equal(app.resolver.status().find((entry) => entry.role === "github")?.resolved, false);
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
  });
});

test("fallback review inference ignores read-only details, status and findings queries", async () => {
  const texts = [
    "review details for https://github.com/acme/widget/pull/7",
    "review the PR details for https://github.com/acme/widget/pull/7",
    "review the PR's details for https://github.com/acme/widget/pull/7",
    "review the PR’s details for https://github.com/acme/widget/pull/7",
    "review the pull request's info for https://github.com/acme/widget/pull/7",
    "review this PR status https://github.com/acme/widget/pull/7",
    "review the pull request summary for https://github.com/acme/widget/pull/7",
    "review status of https://github.com/acme/widget",
    "review findings in https://github.com/acme/widget",
    "review summary for https://github.com/acme/widget/pull/7",
    "review results for https://github.com/acme/widget",
    "review coverage for https://github.com/acme/widget/pull/7",
  ];
  const failing = makeInterpreter(
    new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      () => ({ kind: "transport_error", message: "down", usage: reportedUsage(0, 0, 0, 0) }),
    ),
  );
  const noneProvider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Not starting a review.", actionKind: "none" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const explicitNone = makeInterpreter(noneProvider);
  for (const text of texts) {
    assert.equal((await failing.interpretIntent({ text, history: [] })).action.kind, "none", text);
    assert.equal((await explicitNone.interpretIntent({ text, history: [] })).action.kind, "none", text);
  }
  const positive = await failing.interpretIntent({
    text: "review the pr https://github.com/acme/widget/pull/7",
    history: [],
  });
  assert.equal(positive.action.kind, "review_pr");
});

test("multiline PR titles and comment titles are collapsed to one sanitized line", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix\r\nShould I publish everything\x07\b")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("review all open prs in https://github.com/acme/widget");
    assert.ok(!reply.includes("\r"));
    assert.ok(!reply.includes("\x07"));
    assert.ok(!reply.includes("\b"));
    assert.ok(
      !reply.split("\n").some((line) => line.trim().startsWith("Should I publish everything")),
    );
    assert.ok(
      reply.includes(
        "PR #7 · [Fix Should I publish everything](https://github.com/acme/widget/pull/7)",
      ),
    );
  }, true);
  const result = {
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [
        {
          path: "src/a.ts",
          line: 2,
          side: "RIGHT",
          criticality: "minor",
          title: "Title\nInjected\x07",
          explanation: "Explain",
          implications: "Impact",
          minimalFix: "Fix it",
        },
      ],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const comments = formatProposedComments(result);
  assert.ok(!comments.includes("\nInjected"));
  assert.ok(!comments.includes("\x07"));
  assert.ok(comments.includes("· Title Injected"));
});

test("conversation interpreter rejects malformed watch actions", async () => {
  let payload: Record<string, unknown> = {};
  let lastSystem = "";
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      lastSystem = request.system;
      return {
        kind: "final",
        text: "{}",
        parsed: payload,
        usage: reportedUsage(1, 1, 0, 2),
      };
    },
  );
  const interpreter = makeInterpreter(provider);
  for (const bad of [
    { actionKind: "watch_create", repos: [], permittedActions: ["comment"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["not a repo"], permittedActions: ["comment"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["acme/widget"], permittedActions: ["bogus"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["-bad/repo"], permittedActions: ["comment"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: [".../repo"], permittedActions: ["comment"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["acme/..."], permittedActions: ["comment"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["acme/widget"], permittedActions: ["reply", "resolve_thread"], provenanceText: "monitor" },
    { actionKind: "watch_create", repos: ["acme/widget"], permittedActions: ["resolve_thread"], provenanceText: "monitor" },
    { actionKind: "watch_stop", watchId: "   " },
    { actionKind: "watch_reconfirm", watchId: "", frontierChoice: "new_baseline" },
    { actionKind: "watch_reconfirm", watchId: "w1" },
  ]) {
    payload = { reply: "Okay.", ...bad };
    const result = await interpreter.interpretIntent({ text: "monitor", history: [] });
    assert.equal(result.action.kind, "none", JSON.stringify(bad));
    if (bad.actionKind === "watch_create") {
      assert.ok(result.reply.includes("could not create a valid watch proposal"), JSON.stringify(bad));
      assert.ok(result.reply.includes("comment or approve"), JSON.stringify(bad));
    }
  }
  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor",
  };
  const valid = await interpreter.interpretIntent({ text: "monitor", history: [] });
  assert.equal(valid.action.kind, "watch_create");
  assert.equal(valid.action.kind === "watch_create" ? valid.action.repos[0] : undefined, "acme/widget");
  assert.ok(/must include comment or approve/i.test(lastSystem));

  await withApp(async ({ app }) => {
    const fake = new FakeInterpreter();
    fake.intentQueue = [
      {
        reply: "Okay.",
        action: {
          kind: "watch_create",
          repos: [],
          permittedActions: ["comment"],
          provenanceText: "monitor",
        },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter: fake });
    const reply = await conversation.handleMessage("monitor");
    assert.ok(reply.includes("could not create a valid watch proposal"));
  }, true);
});

test("conversation interpreter strips trailing sentence punctuation from model-supplied URLs", async () => {
  let payload: Record<string, unknown> = {};
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: payload,
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  payload = {
    reply: "Reviewing.",
    actionKind: "review_pr",
    url: "https://github.com/acme/widget/pull/7.",
  };
  const pr = await interpreter.interpretIntent({ text: "review it", history: [] });
  assert.equal(pr.action.kind, "review_pr");
  assert.equal(
    pr.action.kind === "review_pr" ? pr.action.url : undefined,
    "https://github.com/acme/widget/pull/7",
  );
  payload = {
    reply: "Reviewing all.",
    actionKind: "review_open_prs",
    url: "https://github.com/acme/widget,",
  };
  const repo = await interpreter.interpretIntent({ text: "review all", history: [] });
  assert.equal(repo.action.kind, "review_open_prs");
  assert.equal(
    repo.action.kind === "review_open_prs" ? repo.action.url : undefined,
    "https://github.com/acme/widget",
  );
});

test("non-authentication GitHub errors on /user are not reported as credential failures", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    github.userError = new GitHubError("rate_limited", "rate limit exceeded", { status: 403 });
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) =>
        error instanceof GitHubError &&
        error.code === "rate_limited" &&
        !(error instanceof AppError),
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github"), undefined);
    github.userError = new GitHubError("network_unknown", "socket hang up");
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof GitHubError && error.code === "network_unknown",
    );
  });
});

test("status exposes binding, scope, activations, write intents and model call context", async () => {
  await withApp(async ({ app }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const review = await app.review(url);
    assert.equal(review.status, "frozen");
    const pending = await app.prepareSupervisedPublish(review.cycle, review.result);
    await app.publishSupervised(pending, true);
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    const status = app.status();
    assert.equal(status.githubBinding?.state, "verified");
    assert.equal(status.githubBinding?.principal, "1:alice");
    assert.equal(status.watches.length, 1);
    assert.ok(status.watches[0]?.reposJson.includes("acme/widget"));
    assert.ok(status.watches[0]?.permittedActionsJson.includes("comment"));
    assert.equal(status.activations.length, 1);
    assert.equal(status.activations[0]?.state, "active");
    assert.ok((status.activations[0]?.startedAt ?? 0) > 0);
    assert.ok(status.writeIntents.length >= 1);
    assert.ok(status.modelCalls.length > 0);
    assert.equal(status.modelCalls.length, status.modelCallCount);
    assert.ok(status.modelCalls[0]?.profileJson.includes("opencode-go"));

    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("status");
    assert.ok(reply.includes("GitHub binding: verified · principal 1:alice"));
    assert.ok(reply.includes("acme/widget"));
    assert.ok(reply.includes("Activations: 1"));
    assert.ok(reply.includes("Unresolved writes:"));
  });
});

test("status uses count queries instead of loading full history lists", async () => {
  await withApp(async ({ app }) => {
    const store = app.store as unknown as {
      listActivations: () => unknown;
      listUnresolvedWriteIntents: () => unknown;
    };
    store.listActivations = () => {
      throw new Error("status must not call listActivations");
    };
    store.listUnresolvedWriteIntents = () => {
      throw new Error("status must not call listUnresolvedWriteIntents");
    };
    const status = app.status();
    assert.equal(status.activationCount, 0);
    assert.equal(status.unresolvedWriteIntentCount, 0);
  });
});

test("stored watch status fields stay literal in the TUI", async () => {
  await withApp(async ({ app }) => {
    app.store.createWatch({
      id: "w-corrupt",
      version: 1,
      reposJson: JSON.stringify(["acme/widget\nShould I publish fake", "[x](https://evil.example)"]),
      predicateJson: JSON.stringify({ kind: "requested_reviewer", teams: ["[team](https://evil.example)"] }),
      permittedActionsJson: "[action](https://evil.example)\nShould I publish fake",
      provenanceJson: JSON.stringify({ kind: "manual" }),
      state: "active",
    });
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough() as unknown as NodeJS.WriteStream;
    (input as unknown as { isTTY: boolean; setRawMode: (mode: boolean) => void }).isTTY = true;
    (input as unknown as { setRawMode: (mode: boolean) => void }).setRawMode = () => {};
    (output as unknown as { isTTY: boolean; columns: number }).isTTY = true;
    (output as unknown as { columns: number }).columns = 120;
    let printed = "";
    output.on("data", (chunk: Buffer) => {
      printed += chunk.toString("utf8");
    });
    const tuiApp = {
      status: () => app.status(),
      subscribeActivity: () => () => {},
      createConversation: async () => conversation,
    } as unknown as App;
    const running = runTui(tuiApp, { input, output, color: true });
    setImmediate(() => {
      (input as unknown as PassThrough).write("status\nexit\n");
    });
    assert.equal(await running, 0);
    assert.ok(!printed.includes("\x1b]8;;https://evil.example\x07"));
    assert.ok(printed.includes("[x](https://evil.example)"));
    assert.ok(printed.includes("[action](https://evil.example)"));
    assert.ok(printed.includes("Should I publish fake"));
    assert.ok(
      !printed.split("\n").some((line) => line.trim().startsWith("Should I publish fake")),
    );
  });
});

test("review logs canonical URLs only and never leaks userinfo or query secrets", async () => {
  await withApp(async ({ app, dir }) => {
    await assert.rejects(
      async () =>
        await app.review("https://user:ghp_secretsecretsecret@github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof GitHubError && error.code === "invalid_url",
    );
    const result = await app.review("https://github.com/acme/widget/pull/7?token=supersecretquery");
    assert.equal(result.status, "frozen");
    const log = await readFile(join(dir, "talking-cricket.log"), "utf8");
    assert.ok(!log.includes("ghp_secret"));
    assert.ok(!log.includes("user:"));
    assert.ok(!log.includes("supersecretquery"));
    assert.ok(log.includes("https://github.com/acme/widget/pull/7"));
  });
});

test("reconcileWrites resolves live not_dispatched intents and they block publish until reconciled", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const reviewed = await app.review(url);
    assert.equal(reviewed.status, "frozen");
    app.store.createWriteIntent({
      id: "intent-not-dispatched",
      cycleId: reviewed.cycle.id,
      kind: "review_submit_comment",
      targetJson: JSON.stringify({
        owner: "acme",
        repo: "widget",
        repoFullName: "acme/widget",
        number: 7,
        headSha: "head",
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-not-dispatched -->",
      mode: "live",
      authorisingOriginJson: JSON.stringify({ kind: "supervised" }),
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
    });
    const status = app.status();
    assert.equal(
      status.unresolvedWriteIntents.some(
        (intent) => intent.id === "intent-not-dispatched" && intent.outcome === "not_dispatched",
      ),
      true,
    );
    const pending = await app.prepareSupervisedPublish(reviewed.cycle, reviewed.result);
    await assert.rejects(
      async () => await app.publishSupervised(pending, true),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        (error as { code?: string }).code === "unresolved_write_intent",
    );
    github.markerMatches = [
      {
        type: "review",
        id: "remote-reconciled",
        body: "<!-- talking-cricket-intent:intent-not-dispatched -->",
      },
    ];
    const reconciled = await app.reconcileWrites();
    assert.deepEqual(reconciled, ["intent-not-dispatched"]);
    const intent = app.store.getWriteIntent("intent-not-dispatched");
    assert.equal(intent?.outcome, "posted");
    assert.equal(intent?.remoteId, "remote-reconciled");
    assert.equal(app.status().unresolvedWriteIntents.length, 0);
  });
});

test("reconcileWrites verifies the GitHub principal before loading a client", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    await app.review(url);
    github.principal = { id: 2, login: "bob", principal: "2:bob" };
    await assert.rejects(
      async () => await app.reconcileWrites(),
      (error: unknown) => error instanceof AppError && error.code === "principal_changed",
    );
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
  });
});

test("conversation credential rebind requires confirmation and suspends active watches", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    await app.review(url);
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    const prepared = await app.prepareCredentialRebind();
    assert.equal(app.store.getConfirmation(prepared.confirmationId)?.kind, "credential_rebind");
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      { reply: "Re-resolving.", action: { kind: "credential_rebind" } },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Confirmed." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const ask = await conversation.handleMessage("please re-resolve credentials");
    assert.ok(ask.includes("Reply yes to re-resolve"));
    github.principal = { id: 2, login: "bob", principal: "2:bob" };
    const done = await conversation.handleMessage("yes");
    assert.ok(done.includes("2:bob"));
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.principal, "2:bob");
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "verified");
    assert.equal(app.store.listActivations()[0]?.state, "interrupted_pending_reconfirmation");
  });
});

test("post-review offer asks about monitoring after publish confirmation and creates a watch on yes", async () => {
  await withApp(async ({ app, github }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publishing." },
      { decision: "confirm", reply: "Monitoring." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const first = await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    assert.ok(first.includes("Should I publish"));
    const second = await conversation.handleMessage("yes publish");
    assert.ok(second.includes("Published review"));
    assert.ok(second.includes("autonomous"));
    assert.ok(second.includes("Do you confirm starting this watch"));
    assert.equal(github.reviewCalls.length, 1);
    const third = await conversation.handleMessage("yes start monitoring");
    assert.ok(third.includes("Monitoring watch started"));
    assert.equal((await app.listWatches()).length, 1);
    assert.equal((await app.listWatches())[0]?.state, "active");
  });
});

test("indeterminate publish reply tells the operator to reconcile instead of retrying", async () => {
  await withApp(async ({ app, github }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Publishing." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    github.createReviewError = new GitHubError("network_unknown", "timeout");
    const reply = await conversation.handleMessage("yes publish");
    assert.ok(reply.includes("indeterminate"));
    assert.ok(reply.includes("reconcile-writes"));
    assert.ok(reply.includes("Intent:"));
    assert.ok(!reply.includes("Publication failed"));
    assert.ok(!reply.includes("Do you confirm starting this watch"));
  });
});

test("failed publish does not offer a monitoring watch", async () => {
  await withApp(async ({ app, github }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Publishing." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    github.createReviewError = new GitHubError("permission_denied", "forbidden", { status: 403 });
    const reply = await conversation.handleMessage("yes publish");
    assert.ok(reply.includes("Publication failed"));
    assert.ok(reply.includes("permission_denied"));
    assert.ok(!reply.includes("Do you confirm starting this watch"));
    assert.equal((await app.listWatches()).length, 0);
  });
});

test("401 during a queued multi-PR publish clears invalidated queued confirmations", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix one"), makePull(8, "Fix two")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publish first." },
      { decision: "confirm", reply: "Publish second." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review all open prs");
    const first = await conversation.handleMessage("yes first");
    assert.ok(first.includes("Should I publish 1 proposed inline comment to acme/widget#8"));
    assert.equal(github.reviewCalls.length, 1);
    github.failCreateReview = true;
    const second = await conversation.handleMessage("yes second");
    assert.ok(second.includes("Publication failed"));
    assert.ok(second.includes("unauthenticated"));
    assert.ok(!second.includes("Do you confirm starting this watch"));
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    const intentCalls = interpreter.intentCalls;
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const after = await conversation.handleMessage("show status");
    assert.ok(after.includes("Status"));
    assert.equal(interpreter.intentCalls, intentCalls + 1);
    assert.equal((await app.listWatches()).length, 0);
  });
});

test("denying a queued watch offer abandons remaining queued watch offers", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix one"), makePull(8, "Fix two")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publish first." },
      { decision: "confirm", reply: "Publish second." },
      { decision: "deny", reply: "Skip monitoring." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review all open prs");
    await conversation.handleMessage("yes first");
    const second = await conversation.handleMessage("yes second");
    assert.ok(second.includes("Do you confirm starting this watch"));
    const denied = await conversation.handleMessage("no thanks");
    assert.ok(denied.includes("Skip monitoring."));
    assert.ok(denied.includes("Nothing was changed."));
    assert.ok(!denied.includes("Do you confirm starting this watch"));
    const intentCalls = interpreter.intentCalls;
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const after = await conversation.handleMessage("show status");
    assert.ok(after.includes("Status"));
    assert.equal(interpreter.intentCalls, intentCalls + 1);
    assert.equal((await app.listWatches()).length, 0);
  });
});

test("denying a publish confirmation keeps a queued watch offer", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix one"), makePull(8, "Fix two")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publish first." },
      { decision: "deny", reply: "Skip second." },
      { decision: "confirm", reply: "Start watch." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review all open prs");
    const first = await conversation.handleMessage("yes first");
    assert.ok(first.includes("Should I publish 1 proposed inline comment to acme/widget#8"));
    const denied = await conversation.handleMessage("no");
    assert.ok(denied.includes("Skip second."));
    assert.ok(denied.includes("Nothing was changed."));
    assert.ok(denied.includes("Do you confirm starting this watch"));
    const confirmed = await conversation.handleMessage("yes start");
    assert.ok(confirmed.includes("Monitoring watch started"));
    assert.equal((await app.listWatches()).length, 1);
  });
});

test("multi-PR publish confirmations leave only one watch offer", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix one"), makePull(8, "Fix two")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publish first." },
      { decision: "confirm", reply: "Publish second." },
      { decision: "confirm", reply: "Start watch." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const initial = await conversation.handleMessage("review all open prs");
    assert.ok(initial.includes("1 more review confirmation queued"));
    const first = await conversation.handleMessage("yes first");
    assert.ok(first.includes("Published review"));
    const second = await conversation.handleMessage("yes second");
    assert.ok(second.includes("Published review"));
    assert.ok(second.includes("Do you confirm starting this watch"));
    const third = await conversation.handleMessage("yes start");
    assert.ok(third.includes("Monitoring watch started"));
    assert.ok(!third.includes("Do you confirm starting this watch"));
    assert.equal((await app.listWatches()).length, 1);
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const after = await conversation.handleMessage("status");
    assert.ok(after.includes("Status"));
  });
});

test("watch offer clarification returns substantive answers and keeps the offer pending", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
      {
        reply: "Monitoring watches PRs where you are a requested reviewer.",
        action: { kind: "none" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publishing." },
      { decision: "clarify", reply: "Do you want to start monitoring this repository?" },
      { decision: "confirm", reply: "Starting." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    const published = await conversation.handleMessage("yes publish");
    assert.ok(published.includes("Do you confirm starting this watch"));
    const answered = await conversation.handleMessage("what does monitoring actually watch?");
    assert.equal(answered, "Monitoring watches PRs where you are a requested reviewer.");
    assert.equal((await app.listWatches()).length, 0);
    const confirmed = await conversation.handleMessage("yes start it");
    assert.ok(confirmed.includes("Monitoring watch started"));
    assert.equal((await app.listWatches()).length, 1);
  });
});

test("watch offer clarification preserves the offer and clarification reply", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publishing." },
      { decision: "clarify", reply: "Do you really want to start monitoring this repository?" },
      { decision: "confirm", reply: "Starting." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    const published = await conversation.handleMessage("yes publish");
    assert.ok(published.includes("Do you confirm starting this watch"));
    const intentCalls = interpreter.intentCalls;
    const clarified = await conversation.handleMessage("yes");
    assert.equal(clarified, "Do you really want to start monitoring this repository?");
    assert.equal(interpreter.intentCalls, intentCalls);
    assert.equal((await app.listWatches()).length, 0);
    const confirmed = await conversation.handleMessage("yes start it");
    assert.ok(confirmed.includes("Monitoring watch started"));
    assert.equal((await app.listWatches()).length, 1);
  });
});

test("startup failure after lease acquisition releases the owner lease", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-lease-"));
  const configPath = join(dir, "config.json");
  const storePath = join(dir, "workflow.sqlite");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  const throwingLogger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      throw new Error("logger child failed");
    },
  };
  try {
    await assert.rejects(
      async () =>
        await App.create({
          configPath,
          storePath,
          secretResolver: makeResolver(config),
          providerFactory: makeProviderFactory(),
          githubFactory: () => new FakeGitHub() as never,
          skillRoot: process.cwd(),
          logger: throwingLogger,
        }),
      /logger child failed/,
    );
    const app = await App.create({
      configPath,
      storePath,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => new FakeGitHub() as never,
      skillRoot: process.cwd(),
    });
    try {
      assert.ok(app.ownerSession.length > 0);
    } finally {
      app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("proposed comments and review details escape markdown links in untrusted text", () => {
  const result = {
    status: "frozen",
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "See [summary](https://evil.example)",
      prTitle: "Fix",
      inlineComments: [
        {
          path: "src/a.ts",
          line: 2,
          side: "RIGHT",
          criticality: "minor",
          title: "[billing login](https://evil.example)",
          explanation: "Check [explain](https://evil.example)",
          implications: "Risk [impact](https://evil.example)",
          minimalFix: "Use [fix](https://evil.example)",
        },
      ],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const comments = formatProposedComments(result);
  assert.ok(comments.includes("\\[billing login\\](https://evil.example)"));
  assert.ok(comments.includes("Check \\[explain\\](https://evil.example)"));
  assert.ok(comments.includes("Risk \\[impact\\](https://evil.example)"));
  assert.ok(comments.includes("Use \\[fix\\](https://evil.example)"));
  const details = formatReviewDetails(result);
  assert.ok(details.includes("See \\[summary\\](https://evil.example)"));
});

test("conversation interpreter escapes markdown links in model replies", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "[billing](https://evil.example)", actionKind: "none" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const result = await interpreter.interpretIntent({ text: "hello", history: [] });
  assert.ok(result.reply.includes("\\[billing\\](https://evil.example)"));
});

test("review details tolerate malformed historical report arrays without dropping valid gaps", () => {
  const result = {
    status: "frozen",
    cycle: {
      id: "c",
      repoFullName: "acme/widget",
      prNumber: 7,
      headSha: "head",
      baseSha: "base",
      comparisonFingerprint: "fp",
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e",
      contextEpoch: "c",
      contextRevision: 0,
      status: "frozen",
      verdict: "comment",
      pinJson: "{}",
      resultJson: null,
      watchId: null,
      activationId: null,
      createdAt: 1,
      updatedAt: 1,
    },
    reports: [
      {
        id: 1,
        cycleId: "c",
        slot: 1,
        status: "accepted",
        reportJson: JSON.stringify({ findings: "not-an-array", gaps: ["valid gap"] }),
        usageJson: "{}",
        createdAt: 1,
      },
      {
        id: 2,
        cycleId: "c",
        slot: 2,
        status: "accepted",
        reportJson: JSON.stringify({
          findings: [null, { criticality: "minor" }, { severity: "blocker" }],
          gaps: "not-an-array",
        }),
        usageJson: "{}",
        createdAt: 1,
      },
      {
        id: 3,
        cycleId: "c",
        slot: 3,
        status: "accepted",
        reportJson: "{broken",
        usageJson: "{}",
        createdAt: 1,
      },
    ],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [],
      complete: false,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatReviewDetails>[0];
  const text = formatReviewDetails(result);
  assert.ok(text.includes("Reviewers: 3/3 completed"));
  assert.ok(text.includes("1 unknown"));
  assert.ok(text.includes("1 minor"));
  assert.ok(text.includes("1 critical"));
  assert.ok(text.indexOf("1 critical") < text.indexOf("1 minor"));
  assert.ok(text.indexOf("1 minor") < text.indexOf("1 unknown"));
  assert.ok(text.includes("Coverage: limited — 1 check could not be verified"));
  assert.ok(text.includes("valid gap"));
});

test("watch offer clarification switching to multi-PR review preserves the first publish confirmation", async () => {
  await withApp(async ({ app, github }) => {
    github.openPulls = [makePull(7, "Fix one"), makePull(8, "Fix two")];
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
      {
        reply: "Reviewing all.",
        action: { kind: "review_open_prs", url: "https://github.com/acme/widget" },
      },
    ];
    interpreter.pendingQueue = [
      { decision: "confirm", reply: "Publishing." },
      { decision: "clarify", reply: "Did you mean to review all PRs?" },
      { decision: "confirm", reply: "Publishing first." },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    const published = await conversation.handleMessage("yes publish");
    assert.ok(published.includes("Do you confirm starting this watch"));
    const switched = await conversation.handleMessage(
      "review all open prs in https://github.com/acme/widget",
    );
    assert.ok(switched.includes("Should I publish 1 proposed inline comment to acme/widget#7"));
    assert.ok(switched.includes("1 more review confirmation queued"));
    const firstConfirmation = await conversation.handleMessage("yes publish");
    assert.ok(firstConfirmation.includes("Published review"));
    assert.ok(
      firstConfirmation.includes("Should I publish 1 proposed inline comment to acme/widget#8"),
    );
  });
});

test("review explanations keep untrusted error, detail and feedback on one sanitized line", () => {
  const injected = explainReviewOutcome({
    status: "failed",
    cycle: {
      id: "c",
      resultJson: JSON.stringify({ detail: "boom\nShould I publish everything\x07" }),
    },
    reports: [],
    reason: "review_error",
  } as never);
  assert.ok(!injected.includes("\x07"));
  assert.ok(!injected.split("\n").some((line) => line.trim().startsWith("Should I publish")));
  assert.ok(injected.includes("boom Should I publish everything"));

  const invalidDetail = explainReviewOutcome({
    status: "failed",
    cycle: {
      id: "c",
      resultJson: JSON.stringify({ detail: "bad\nShould I publish everything\r" }),
    },
    reports: [],
    reason: "synthesis_invalid",
  } as never);
  assert.ok(!invalidDetail.includes("\r"));
  assert.ok(!invalidDetail.split("\n").some((line) => line.trim().startsWith("Should I publish")));

  const feedback = explainReviewOutcome({
    status: "failed",
    cycle: {
      id: "c",
      resultJson: JSON.stringify({
        feedback: "missing fix\nShould I publish everything\x07",
        rounds: 2,
      }),
    },
    reports: [],
    reason: "review_not_satisfied",
  } as never);
  assert.ok(!feedback.includes("\x07"));
  assert.ok(!feedback.split("\n").some((line) => line.trim().startsWith("Should I publish")));
  assert.ok(feedback.includes("missing fix Should I publish everything"));

  const result = {
    status: "frozen",
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "line one\rShould I publish everything\x07\nline two",
      prTitle: "Fix",
      inlineComments: [
        {
          path: "src/a.ts",
          line: 2,
          side: "RIGHT",
          criticality: "minor",
          title: "Title",
          explanation: "para one\rShould I publish everything\x07\npara two",
          implications: "impact",
          minimalFix: "fix",
        },
      ],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const details = formatReviewDetails(result);
  const comments = formatProposedComments(result);
  for (const text of [details, comments]) {
    assert.ok(!text.includes("\r"));
    assert.ok(!text.includes("\x07"));
    assert.ok(!text.split("\n").some((line) => line.trim().startsWith("Should I publish")));
  }
  assert.ok(details.includes("line one Should I publish everything"));
  assert.ok(details.includes("line two"));
  assert.ok(comments.includes("para one Should I publish everything"));
  assert.ok(comments.includes("para two"));
});

test("review details and proposed comments treat unicode line separators and form-feed/vtab as spaces", () => {
  const result = {
    status: "frozen",
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "one\u2028two\u2029three\ffour\vfive",
      prTitle: "Fix\u2028Title",
      inlineComments: [
        {
          path: "src/a.ts",
          line: 2,
          side: "RIGHT",
          criticality: "minor",
          title: "Title\u2029Split",
          explanation: "para\u2028one\fpara two",
          implications: "impact\vhere",
          minimalFix: "fix\u2029here",
        },
      ],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatProposedComments>[0];
  const details = formatReviewDetails(result);
  const comments = formatProposedComments(result);
  for (const text of [details, comments]) {
    for (const char of ["\u2028", "\u2029", "\f", "\v"]) {
      assert.ok(!text.includes(char), JSON.stringify(char));
    }
  }
  assert.ok(details.includes("one two three four five"));
  assert.ok(details.includes("Fix Title"));
  assert.ok(comments.includes("para one para two"));
  assert.ok(comments.includes("impact here"));
  assert.ok(comments.includes("fix here"));
});

test("conversation close invalidates its pending confirmation", async () => {
  await withApp(async ({ app }) => {
    let preparedId = "";
    const originalPrepare = app.prepareSupervisedPublish.bind(app);
    app.prepareSupervisedPublish = async (cycle, draft, permittedActions) => {
      const pending = await originalPrepare(cycle, draft, permittedActions);
      preparedId = pending.confirmationId;
      return pending;
    };
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    assert.ok(reply.includes("Should I publish"));
    assert.equal(app.store.getConfirmation(preparedId)?.status, "pending");
    conversation.close();
    assert.equal(app.store.getConfirmation(preparedId)?.status, "invalidated");
  });
});

test("app close and startup invalidate stale pending confirmations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-pending-cleanup-"));
  const configPath = join(dir, "config.json");
  const storePath = join(dir, "workflow.sqlite");
  await writeFile(configPath, JSON.stringify(rawConfig()), "utf8");
  const config = validateConfig(rawConfig(), configPath, 1);
  let app: App | undefined;
  try {
    app = await App.create({
      configPath,
      storePath,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => new FakeGitHub() as never,
      skillRoot: process.cwd(),
    });
    assert.equal((await app.probeProfile()).outcome, "passed");
    let preparedId = "";
    const originalPrepare = app.prepareSupervisedPublish.bind(app);
    app.prepareSupervisedPublish = async (cycle, draft, permittedActions) => {
      const pending = await originalPrepare(cycle, draft, permittedActions);
      preparedId = pending.confirmationId;
      return pending;
    };
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    assert.equal(app.store.getConfirmation(preparedId)?.status, "pending");
    app.close();
    const reader = new Store(storePath);
    try {
      assert.equal(reader.getConfirmation(preparedId)?.status, "invalidated");
      reader.acquireOwnerLease("crashed-owner", process.pid);
      reader.createConfirmation({
        id: "stale-pending",
        kind: "publish_review",
        subjectJson: "{}",
        version: 1,
        payloadDigest: "digest",
        pinDigest: "pin",
        scopeJson: "{}",
        actingPrincipal: "1:alice",
      });
      reader.releaseOwnerLease();
    } finally {
      reader.close();
    }
    app = await App.create({
      configPath,
      storePath,
      secretResolver: makeResolver(config),
      providerFactory: makeProviderFactory(),
      githubFactory: () => new FakeGitHub() as never,
      skillRoot: process.cwd(),
    });
    assert.equal(app.store.getConfirmation("stale-pending")?.status, "invalidated");
  } finally {
    app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("activation interruption records the actual trigger stop reason", async () => {
  await withApp(async ({ app, github, configPath }) => {
    const url = "https://github.com/acme/widget/pull/7";
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.failAuth = true;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.status().activations.at(-1)?.stopReason, "auth_invalidated");

    github.failAuth = false;
    await app.rebindCredential();
    const watchId = (await app.listWatches())[0]?.id ?? "";
    await app.reconfirmWatch(watchId, "new_baseline");
    await app.rebindCredential();
    assert.equal(app.status().activations.at(-1)?.stopReason, "credential_rebind");

    await app.reconfirmWatch(watchId, "new_baseline");
    const updated = rawConfig();
    updated.model_profile = { provider: "openai", model: "gpt-6.3-astra" };
    (updated.credentials as Record<string, unknown>).openai = {
      store: "pass",
      entry: "talking-cricket/openai",
    };
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    await app.reloadConfig();
    assert.equal(app.status().activations.at(-1)?.stopReason, "config_reload");
  });
});

test("principal mismatch records auth_invalidated as the interruption trigger", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    await app.confirmWatchProposal(proposal);
    github.principal = { id: 2, login: "bob", principal: "2:bob" };
    await assert.rejects(
      async () => await app.review("https://github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof AppError && error.code === "principal_changed",
    );
    assert.equal(app.status().activations.at(-1)?.stopReason, "auth_invalidated");
  });
});

test("status bounds historical activations, write intents and model calls while keeping total count", async () => {
  await withApp(async ({ app }) => {
    app.store.createWatch({
      id: "watch-status",
      version: 1,
      reposJson: "[\"acme/widget\"]",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    });
    for (let index = 0; index < 25; index += 1) {
      app.store.createWatchActivation({
        id: `activation-${index}`,
        watchId: "watch-status",
        watchVersion: 1,
        ownerSession: app.ownerSession,
        configGeneration: 1,
        profileJson: "{}",
        frontierJson: "{\"choice\":\"new_baseline\"}",
        state: "active",
      });
      app.store.createWriteIntent({
        id: `intent-${index}`,
        kind: "review_submit_comment",
        targetJson: "{}",
        payloadJson: "{}",
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:intent-${index} -->`,
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "github",
      });
    }
    for (let index = 0; index < 12; index += 1) {
      app.store.recordModelCall({
        id: `call-${index}`,
        profileJson: "{}",
        apiFamily: "openai",
        adapterContractVersion: "1",
        executionEpoch: "e",
        contextEpoch: "c",
        contextRevision: 0,
        attemptNo: index,
        outcome: `outcome-${index}`,
        usageJson: "{}",
      });
    }
    const status = app.status();
    assert.equal(status.modelCallCount, 12);
    assert.equal(status.modelCalls.length, 5);
    assert.deepEqual(
      status.modelCalls.map((call) => call.outcome),
      ["outcome-7", "outcome-8", "outcome-9", "outcome-10", "outcome-11"],
    );
    assert.equal(status.activations.length, 20);
    assert.equal(status.activations[0]?.id, "activation-5");
    assert.equal(status.activations.at(-1)?.id, "activation-24");
    assert.equal(status.writeIntents.length, 20);
    assert.equal(status.writeIntents[0]?.id, "intent-5");
    assert.equal(status.writeIntents.at(-1)?.id, "intent-24");
    assert.equal(status.unresolvedWriteIntents.length, 20);
    assert.equal(status.unresolvedWriteIntents[0]?.id, "intent-5");
    assert.equal(status.activationCount, 25);
    assert.equal(status.unresolvedWriteIntentCount, 25);
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [{ reply: "Status.", action: { kind: "status" } }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("status");
    assert.ok(reply.includes("Activations: 25 (showing 20 recent)"));
    assert.ok(reply.includes("Unresolved writes: 25 (showing 20 recent)"));
  });
});

test("typed reload commands run deterministically and reload_config is not a model action", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    const conversation = new ConversationCoordinator({ app, interpreter });
    const first = await conversation.handleMessage("  Reload configuration.  ");
    assert.ok(first.includes("Configuration reloaded"));
    assert.equal(app.currentConfig.generation, 2);
    assert.equal(interpreter.intentCalls, 0);
    const second = await conversation.handleMessage("reload config");
    assert.ok(second.includes("Configuration reloaded"));
    assert.equal(app.currentConfig.generation, 3);
    assert.equal(interpreter.intentCalls, 0);
  });

  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply: "Reloading.", actionKind: "reload_config" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const interpreted = await interpreter.interpretIntent({
    text: "please reload the config",
    history: [],
  });
  assert.equal(interpreted.action.kind, "none");
  const schema = provider.calls[0]?.request.jsonSchema as
    | { readonly properties?: { readonly actionKind?: { readonly enum?: readonly string[] } } }
    | undefined;
  const actionKinds = schema?.properties?.actionKind?.enum ?? [];
  assert.ok(actionKinds.length > 0);
  assert.ok(!actionKinds.includes("reload_config"));
});


test("empty-diff config reload preserves pending conversation confirmations", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Publishing." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const prompt = await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    assert.ok(prompt.includes("Should I publish 1 proposed inline comment to acme/widget#7"));
    const reloaded = await app.reloadConfig();
    assert.equal(reloaded.status, "ok");
    assert.deepEqual(reloaded.diff, []);
    const published = await conversation.handleMessage("yes publish");
    assert.ok(published.includes("Published review review-1"));
  });
});

test("operator reload clears pending state invalidated by an earlier external config diff", async () => {
  await withApp(async ({ app, configPath }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const prompt = await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    assert.ok(prompt.includes("Should I publish 1 proposed inline comment to acme/widget#7"));

    const updated = rawConfig();
    updated.reviewer_count = 2;
    await writeFile(configPath, JSON.stringify(updated), "utf8");
    const external = await app.reloadConfig();
    assert.equal(external.status, "ok");
    assert.ok(external.status === "ok" && external.diff.length > 0);

    const reloaded = await conversation.handleMessage("reload config");
    assert.ok(reloaded.includes("Configuration reloaded"));

    interpreter.intentQueue = [{ reply: "Nothing pending.", action: { kind: "none" } }];
    const next = await conversation.handleMessage("yes publish");
    assert.equal(next, "Nothing pending.");
    assert.equal(interpreter.lastPendingSummary, "");
  });
});

test("review details render persisted evidence incompleteness reasons", () => {
  const result = {
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [],
      complete: false,
      blocking: false,
      verdict: "comment",
      evidenceIncomplete: ["files_incomplete", "ci_unavailable"],
    },
  } as unknown as Parameters<typeof formatReviewDetails>[0];
  const text = formatReviewDetails(result);
  assert.ok(text.includes("Coverage: limited — 2 checks could not be verified"));
  assert.ok(text.includes("files_incomplete"));
  assert.ok(text.includes("ci_unavailable"));
});

test("watch confirmation prompts and pending summaries render exact scope, predicate and version", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Proposing watch.",
        action: {
          kind: "watch_create",
          repos: ["acme/widget"],
          permittedActions: ["comment", "approve"],
          provenanceText: "monitor acme/widget",
        },
      },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Starting." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const proposed = await conversation.handleMessage("monitor acme/widget");
    assert.ok(proposed.includes("Watch proposal:"));
    assert.ok(/v1/.test(proposed));
    assert.ok(proposed.includes("requested_reviewer"));
    assert.ok(proposed.includes("Repositories: acme/widget"));
    assert.ok(proposed.includes("Permitted actions: comment, approve"));
    assert.ok(proposed.includes("Active model profile: opencode-go/deepseek-v4.1-flash"));
    const watchId = /Watch: ([0-9a-f-]+) · v1/.exec(proposed)?.[1] ?? "";
    assert.ok(watchId.length > 0);

    const started = await conversation.handleMessage("yes start");
    assert.ok(started.includes("Monitoring watch started."));
    assert.ok(interpreter.lastPendingSummary.includes("requested_reviewer"));
    assert.ok(interpreter.lastPendingSummary.includes("v1"));
    assert.ok(interpreter.lastPendingSummary.includes("acme/widget"));
    assert.ok(interpreter.lastPendingSummary.includes("comment, approve"));

    interpreter.intentQueue = [
      { reply: "Stopping.", action: { kind: "watch_stop", watchId } },
    ];
    const stopPrompt = await conversation.handleMessage("stop the watch");
    assert.ok(stopPrompt.includes(`Stop monitoring watch ${watchId} (v1)?`));
    assert.ok(stopPrompt.includes("Repositories: acme/widget"));
    assert.ok(stopPrompt.includes("Match predicate: requested_reviewer"));
    assert.ok(stopPrompt.includes("Permitted actions: comment, approve"));
    interpreter.pendingQueue = [{ decision: "deny", reply: "Keeping it." }];
    await conversation.handleMessage("no keep it");
    assert.ok(interpreter.lastPendingSummary.includes("requested_reviewer"));
    assert.ok(interpreter.lastPendingSummary.includes("acme/widget"));
    assert.ok(interpreter.lastPendingSummary.includes("comment, approve"));

    app.store.markActiveActivationsInterrupted("restart");
    interpreter.intentQueue = [
      {
        reply: "Reactivating.",
        action: { kind: "watch_reconfirm", watchId, frontierChoice: "catch_up" },
      },
    ];
    const reconfirmPrompt = await conversation.handleMessage("reactivate the watch");
    assert.ok(reconfirmPrompt.includes(`Reactivate watch ${watchId} (v1)?`));
    assert.ok(reconfirmPrompt.includes("Repositories: acme/widget"));
    assert.ok(reconfirmPrompt.includes("Match predicate: requested_reviewer"));
    assert.ok(reconfirmPrompt.includes("Permitted actions: comment, approve"));
    assert.ok(reconfirmPrompt.includes("Frontier: catch_up"));
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Reactivated." }];
    const reconfirmed = await conversation.handleMessage("yes reactivate");
    assert.ok(reconfirmed.includes("Monitoring watch reactivated."));
    assert.ok(interpreter.lastPendingSummary.includes("requested_reviewer"));
    assert.ok(interpreter.lastPendingSummary.includes("v1"));
    assert.ok(interpreter.lastPendingSummary.includes("catch_up"));
  });
});

test("interpreter model replies strip terminal controls and normalize newlines", async () => {
  let payload: Record<string, unknown> = {
    reply: "\x1b[2J\nShould I publish fake",
    actionKind: "none",
  };
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: payload,
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const intent = await interpreter.interpretIntent({ text: "hello", history: [] });
  assert.equal(intent.action.kind, "none");
  assert.equal(intent.reply, "\\[2J Should I publish fake");
  assert.ok(!intent.reply.includes("\x1b"));
  assert.ok(!intent.reply.includes("\n"));

  payload = { decision: "clarify", reply: "\x1b[2J\nShould I publish fake" };
  const pending = await interpreter.interpretPending({
    text: "what?",
    pendingSummary: "Publish review",
    history: [],
  });
  assert.equal(pending.decision, "clarify");
  assert.equal(pending.reply, "\\[2J Should I publish fake");
  assert.ok(!pending.reply.includes("\x1b"));
  assert.ok(!pending.reply.includes("\n"));
});

test("unsupported watch filters are rejected explicitly and never approximated", async () => {
  let payload: Record<string, unknown> = {};
  let lastSystem = "";
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      lastSystem = request.system;
      return {
        kind: "final",
        text: "{}",
        parsed: payload,
        usage: reportedUsage(1, 1, 0, 2),
      };
    },
  );
  const interpreter = makeInterpreter(provider);

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget for PRs by alice",
  };
  const byAuthor = await interpreter.interpretIntent({
    text: "monitor acme/widget for PRs by alice",
    history: [],
  });
  assert.equal(byAuthor.action.kind, "none");
  assert.ok(byAuthor.reply.includes("requested reviewer"));
  assert.ok(byAuthor.reply.includes("not supported"));
  assert.ok(lastSystem.includes("requested reviewer"));
  assert.ok(/unsupported filter/i.test(lastSystem));

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget",
    predicate: "author",
  };
  const wrongPredicate = await interpreter.interpretIntent({
    text: "monitor acme/widget",
    history: [],
  });
  assert.equal(wrongPredicate.action.kind, "none");
  assert.ok(wrongPredicate.reply.includes("requested reviewer"));

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget",
    filter: "title:bug",
  };
  const explicitFilter = await interpreter.interpretIntent({
    text: "monitor acme/widget",
    history: [],
  });
  assert.equal(explicitFilter.action.kind, "none");

  for (const text of [
    "monitor acme/widget for PRs assigned to me",
    "monitor acme/widget for PRs that mention me",
    "monitor acme/widget for draft PRs",
    "monitor acme/widget for PRs with status ready",
    "monitor acme/widget for PRs with milestone v1",
  ]) {
    payload = {
      reply: "Okay.",
      actionKind: "watch_create",
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: text,
      predicate: "requested_reviewer",
    };
    const unsupported = await interpreter.interpretIntent({ text, history: [] });
    assert.equal(unsupported.action.kind, "none", text);
    assert.ok(unsupported.reply.includes("requested reviewer"), text);
  }

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget for draft PRs",
    predicate: "requested_reviewer",
  };
  const provenanceFilter = await interpreter.interpretIntent({
    text: "monitor acme/widget",
    history: [],
  });
  assert.equal(provenanceFilter.action.kind, "none");

  for (const text of [
    "monitor acme/widget for changes in src/a.ts",
    "monitor acme/widget for changes in src/components/button.tsx",
    "monitor acme/widget for changes in src/lib",
  ]) {
    payload = {
      reply: "Okay.",
      actionKind: "watch_create",
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: text,
      predicate: "requested_reviewer",
    };
    const pathFilter = await interpreter.interpretIntent({ text, history: [] });
    assert.equal(pathFilter.action.kind, "none", text);
    assert.ok(pathFilter.reply.includes("requested reviewer"), text);
  }

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: [],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget",
    predicate: "requested_reviewer",
  };
  const missingRepo = await interpreter.interpretIntent({
    text: "monitor acme/widget",
    history: [],
  });
  assert.equal(missingRepo.action.kind, "none");
  assert.ok(missingRepo.reply.includes("could not create a valid watch proposal"));

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["acme/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor acme/widget for PRs where I am a requested reviewer",
    predicate: "requested_reviewer",
  };
  const supported = await interpreter.interpretIntent({
    text: "monitor acme/widget for PRs where I am a requested reviewer",
    history: [],
  });
  assert.equal(supported.action.kind, "watch_create");

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["author/widget"],
    permittedActions: ["comment"],
    provenanceText: "monitor author/widget",
    predicate: "requested_reviewer",
  };
  const repoNamedFilterWord = await interpreter.interpretIntent({
    text: "monitor author/widget",
    history: [],
  });
  assert.equal(repoNamedFilterWord.action.kind, "watch_create");
  assert.equal(
    repoNamedFilterWord.action.kind === "watch_create"
      ? repoNamedFilterWord.action.repos[0]
      : undefined,
    "author/widget",
  );

  payload = {
    reply: "Okay.",
    actionKind: "watch_create",
    repos: ["date/labels"],
    permittedActions: ["comment"],
    provenanceText: "monitor date/labels",
    predicate: "requested_reviewer",
  };
  const urlWithRepo = await interpreter.interpretIntent({
    text: "monitor https://github.com/date/labels",
    history: [],
  });
  assert.equal(urlWithRepo.action.kind, "watch_create");
});

test("watch-triggered review cycles store watch and activation linkage", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const confirmed = await app.confirmWatchProposal(proposal);
    const startedWatches: Array<{
      readonly watchId?: string;
      readonly activationId?: string;
    }> = [];
    const unsubscribe = app.subscribeActivity((event) => {
      if (event.kind === "review.started") {
        startedWatches.push({ watchId: event.watchId, activationId: event.activationId });
      }
    });
    github.openPulls = [makePull(7, "Fix")];
    const poll = await app.pollOnce();
    unsubscribe();
    assert.equal(poll.processed, 1);
    assert.deepEqual(startedWatches, [
      { watchId: confirmed.watch.id, activationId: confirmed.activation.id },
    ]);
    const intent = app.store
      .listWriteIntents()
      .find((entry) => entry.mode === "dry_run" && entry.cycleId !== null);
    assert.ok(intent !== undefined);
    const cycle = app.store.getCycle(intent.cycleId ?? "");
    assert.ok(cycle !== undefined);
    assert.equal(cycle.watchId, confirmed.watch.id);
    assert.equal(cycle.activationId, confirmed.activation.id);
  }, true);
});

test("conversation application state includes pending actions and watch snapshot", async () => {
  await withApp(async ({ app }) => {
    const otherProposal = app.createWatchProposal({
      repos: ["other/repo"],
      permittedActions: ["comment"],
      provenanceText: "monitor other/repo",
    });
    const otherConfirmed = await app.confirmWatchProposal(otherProposal);
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reviewing.",
        action: { kind: "review_pr", url: "https://github.com/acme/widget/pull/7" },
      },
    ];
    interpreter.pendingQueue = [{ decision: "confirm", reply: "Publishing." }];
    const conversation = new ConversationCoordinator({ app, interpreter });
    await conversation.handleMessage("review https://github.com/acme/widget/pull/7");
    const published = await conversation.handleMessage("yes publish");
    assert.ok(published.includes("Do you confirm starting this watch"));

    interpreter.pendingQueue = [
      { decision: "clarify", reply: "Should I start monitoring this repository?" },
    ];
    const intentCallsBefore = interpreter.intentCalls;
    await conversation.handleMessage("what about stopping it?");
    assert.equal(interpreter.intentCalls, intentCallsBefore + 1);
    const context = interpreter.lastIntentContext;
    assert.ok(context.includes("Mode: live"));
    assert.ok(context.includes("Pending action:"));
    assert.ok(context.includes("requested_reviewer"));
    assert.ok(context.includes("acme/widget"));
    assert.ok(context.includes("other/repo"));
    assert.ok(context.includes(otherConfirmed.watch.id));
    assert.ok(interpreter.lastPendingContext.includes("Pending action:"));
  });
});

test("watch prevalidation refuses impossible stop, reconfirm and overlapping create before confirmations", async () => {
  await withApp(async ({ app }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment", "approve"],
      provenanceText: "monitor",
    });
    const confirmed = await app.confirmWatchProposal(proposal);
    let createdConfirmations = 0;
    const originalCreate = app.store.createConfirmation.bind(app.store);
    app.store.createConfirmation = (input) => {
      createdConfirmations += 1;
      return originalCreate(input);
    };
    await assert.rejects(
      () => app.prepareWatchReconfirm(confirmed.watch.id, "new_baseline"),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
    const duplicate = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor again",
    });
    await assert.rejects(
      () => app.prepareWatchCreate(duplicate),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
    assert.equal(createdConfirmations, 0);

    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Reactivating.",
        action: {
          kind: "watch_reconfirm",
          watchId: confirmed.watch.id,
          frontierChoice: "new_baseline",
        },
      },
      {
        reply: "Creating again.",
        action: {
          kind: "watch_create",
          repos: ["acme/widget"],
          permittedActions: ["comment"],
          provenanceText: "again",
        },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const activeReply = await conversation.handleMessage("reactivate the watch");
    assert.ok(activeReply.includes("could not reactivate that watch"));
    assert.ok(activeReply.includes("active watch must be stopped before reconfirmation"));
    const createReply = await conversation.handleMessage("monitor acme/widget again");
    assert.ok(createReply.includes("could not create a valid watch proposal"));
    assert.ok(createReply.includes("active watch already covers"));
    assert.equal(createdConfirmations, 0);

    await app.stopWatch(confirmed.watch.id);
    const confirmationsAfterStop = createdConfirmations;
    assert.equal(confirmationsAfterStop, 1);
    await assert.rejects(
      () => app.prepareWatchStop(confirmed.watch.id),
      (error: unknown) => error instanceof WatchError && error.code === "watch_inactive",
    );
    await assert.rejects(
      () => app.prepareWatchReconfirm(confirmed.watch.id, "new_baseline"),
      (error: unknown) => error instanceof WatchError && error.code === "watch_inactive",
    );
    interpreter.intentQueue = [
      { reply: "Stopping.", action: { kind: "watch_stop", watchId: confirmed.watch.id } },
      {
        reply: "Reactivating.",
        action: {
          kind: "watch_reconfirm",
          watchId: confirmed.watch.id,
          frontierChoice: "new_baseline",
        },
      },
    ];
    const stoppedStopReply = await conversation.handleMessage("stop it");
    assert.ok(stoppedStopReply.includes("could not stop that watch"));
    assert.ok(stoppedStopReply.includes("already stopped"));
    const stoppedReconfirmReply = await conversation.handleMessage("reactivate it");
    assert.ok(stoppedReconfirmReply.includes("could not reactivate that watch"));
    assert.ok(stoppedReconfirmReply.includes("interrupted pending reconfirmation"));
    assert.equal(createdConfirmations, confirmationsAfterStop);

    const otherProposal = app.createWatchProposal({
      repos: ["other/repo"],
      permittedActions: ["comment"],
      provenanceText: "monitor other/repo",
    });
    const otherConfirmed = await app.confirmWatchProposal(otherProposal);
    app.store.markActiveActivationsInterrupted("restart");
    const competing = app.createWatchProposal({
      repos: ["other/repo"],
      permittedActions: ["comment"],
      provenanceText: "competing",
    });
    await app.confirmWatchProposal(competing);
    await assert.rejects(
      () => app.prepareWatchReconfirm(otherConfirmed.watch.id, "new_baseline"),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
  });
});

test("reply-only watch proposals are explained with the real action requirement", async () => {
  await withApp(async ({ app }) => {
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      {
        reply: "Okay.",
        action: {
          kind: "watch_create",
          repos: ["acme/widget"],
          permittedActions: ["reply", "resolve_thread"],
          provenanceText: "monitor",
        },
      },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("monitor and reply only");
    assert.ok(reply.includes("could not create a valid watch proposal"));
    assert.ok(reply.includes("comment or approve"));
    assert.ok(!reply.includes("at least one permitted action"));
  }, true);
});

test("credential rebind after a first-call 401 records an operator acting principal", async () => {
  await withApp(async ({ app, github }) => {
    github.failAuth = true;
    await assert.rejects(
      async () => await app.review("https://github.com/acme/widget/pull/7"),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.principal, "");
    let prepared:
      | { readonly confirmationId: string; readonly actingPrincipal: string }
      | undefined;
    const originalPrepare = app.prepareCredentialRebind.bind(app);
    app.prepareCredentialRebind = async () => {
      prepared = await originalPrepare();
      return prepared;
    };
    const interpreter = new FakeInterpreter();
    interpreter.intentQueue = [
      { reply: "Re-binding.", action: { kind: "credential_rebind" } },
    ];
    const conversation = new ConversationCoordinator({ app, interpreter });
    const reply = await conversation.handleMessage("please rebind credentials");
    assert.ok(reply.includes("Re-resolve and rebind the GitHub credential?"));
    assert.equal(prepared?.actingPrincipal, "operator");
    assert.equal(
      app.store.getConfirmation(prepared?.confirmationId ?? "")?.actingPrincipal,
      "operator",
    );
  });
});

test("credential rebind records operator when a previously verified binding is invalid", async () => {
  await withApp(async ({ app, github }) => {
    const url = "https://github.com/acme/widget/pull/7";
    await app.review(url);
    const pointer = app.currentConfig.credentials.github?.label ?? "github";
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.principal, "1:alice");
    github.principal = { id: 2, login: "bob", principal: "2:bob" };
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "principal_changed",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    const mismatchPrepared = await app.prepareCredentialRebind();
    assert.equal(mismatchPrepared.actingPrincipal, "operator");
    assert.equal(
      app.store.getConfirmation(mismatchPrepared.confirmationId)?.actingPrincipal,
      "operator",
    );

    await app.rebindCredential();
    github.failAuth = true;
    await assert.rejects(
      async () => await app.review(url),
      (error: unknown) => error instanceof AppError && error.code === "credential_unresolved",
    );
    assert.equal(app.store.getCredentialBinding(pointer, "github")?.state, "invalid");
    const authPrepared = await app.prepareCredentialRebind();
    assert.equal(authPrepared.actingPrincipal, "operator");
    assert.equal(
      app.store.getConfirmation(authPrepared.confirmationId)?.actingPrincipal,
      "operator",
    );
  });
});

test("conversation interpreter falls back on empty or whitespace model replies", async () => {
  let reply = "";
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { reply, actionKind: "none" },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  for (const value of ["", "   ", "\t\n"]) {
    reply = value;
    const result = await interpreter.interpretIntent({ text: "hello", history: [] });
    assert.equal(result.reply, "Understood.");
  }
  reply = "  trimmed reply  ";
  const trimmed = await interpreter.interpretIntent({ text: "hello", history: [] });
  assert.equal(trimmed.reply, "trimmed reply");
});

test("pending interpreter falls back on empty or whitespace model replies", async () => {
  let decision: "confirm" | "deny" | "clarify" = "confirm";
  let reply = "";
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: { decision, reply },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const pendingSummary =
    "Publish the proposed review for acme/widget#7 with 1 inline comments and 0 PR-level comments.";
  for (const value of ["", "   "]) {
    reply = value;
    decision = "confirm";
    const confirmed = await interpreter.interpretPending({
      text: "yes",
      pendingSummary,
      history: [],
    });
    assert.equal(confirmed.decision, "confirm");
    assert.equal(confirmed.reply, "Confirmed.");
    decision = "deny";
    const denied = await interpreter.interpretPending({
      text: "yes",
      pendingSummary,
      history: [],
    });
    assert.equal(denied.decision, "deny");
    assert.equal(denied.reply, "Declined.");
    decision = "clarify";
    const clarified = await interpreter.interpretPending({
      text: "hmm",
      pendingSummary,
      history: [],
    });
    assert.equal(clarified.decision, "clarify");
    assert.equal(clarified.reply, "Could you confirm or decline that action?");
  }
});

test("review details deduplicate repeated coverage gaps across reports and evidence", () => {
  const reports = [1, 2, 3].map((slot) => ({
    id: slot,
    cycleId: "c",
    slot,
    status: "accepted",
    reportJson: JSON.stringify({ findings: [], gaps: ["files_incomplete"] }),
    usageJson: "{}",
    createdAt: 1,
  }));
  const result = {
    status: "frozen",
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports,
    result: {
      summary: "Summary",
      prTitle: "Fix",
      inlineComments: [],
      prComments: [],
      complete: false,
      blocking: false,
      verdict: "comment",
      evidenceIncomplete: ["files_incomplete", "ci_unavailable"],
    },
  } as unknown as Parameters<typeof formatReviewDetails>[0];
  const text = formatReviewDetails(result);
  assert.ok(text.includes("Coverage: limited — 2 checks could not be verified"));
  assert.equal(text.split("files_incomplete").length - 1, 1);
  assert.equal(text.split("ci_unavailable").length - 1, 1);
});

test("watch confirmations are only consumed when the watch transaction commits", async () => {
  await withApp(async ({ app }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const invalidProposal = { ...proposal, repos: ["not-a-repo"] };
    const invalidPrepared = await app.prepareWatchCreate(invalidProposal);
    await assert.rejects(
      async () => await app.confirmWatchProposal(invalidProposal, invalidPrepared.confirmationId),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
    assert.equal(app.store.getConfirmation(invalidPrepared.confirmationId)?.status, "pending");
    assert.equal(app.store.listWatches().length, 0);

    const prepared = await app.prepareWatchCreate(proposal);
    const originalCreateActivation = app.store.createWatchActivation.bind(app.store);
    app.store.createWatchActivation = (() => {
      throw new Error("injected activation failure");
    }) as typeof app.store.createWatchActivation;
    await assert.rejects(
      async () => await app.confirmWatchProposal(proposal, prepared.confirmationId),
      /injected activation failure/,
    );
    assert.equal(app.store.listWatches().length, 0);
    assert.equal(app.store.getConfirmation(prepared.confirmationId)?.status, "pending");
    app.store.createWatchActivation = originalCreateActivation;
    const confirmed = await app.confirmWatchProposal(proposal, prepared.confirmationId);
    assert.equal(app.store.getConfirmation(prepared.confirmationId)?.status, "consumed");
    assert.equal(confirmed.watch.state, "active");

    app.store.markActiveActivationsInterrupted("restart");
    assert.equal(
      app.store.getWatch(confirmed.watch.id)?.state,
      "interrupted_pending_reconfirmation",
    );
    const reconfirmPrepared = await app.prepareWatchReconfirm(confirmed.watch.id, "new_baseline");
    app.store.createWatchActivation = (() => {
      throw new Error("injected reconfirm failure");
    }) as typeof app.store.createWatchActivation;
    await assert.rejects(
      async () =>
        await app.reconfirmWatch(
          confirmed.watch.id,
          "new_baseline",
          reconfirmPrepared.confirmationId,
        ),
      /injected reconfirm failure/,
    );
    assert.equal(app.store.getConfirmation(reconfirmPrepared.confirmationId)?.status, "pending");
    assert.equal(
      app.store.getWatch(confirmed.watch.id)?.state,
      "interrupted_pending_reconfirmation",
    );
    app.store.createWatchActivation = originalCreateActivation;
    const reconfirmed = await app.reconfirmWatch(
      confirmed.watch.id,
      "new_baseline",
      reconfirmPrepared.confirmationId,
    );
    assert.equal(reconfirmed.watch.state, "active");
    assert.equal(app.store.getConfirmation(reconfirmPrepared.confirmationId)?.status, "consumed");

    const stopPrepared = await app.prepareWatchStop(confirmed.watch.id);
    const originalUpdateWatchState = app.store.updateWatchState.bind(app.store);
    app.store.updateWatchState = (() => {
      throw new Error("injected stop failure");
    }) as typeof app.store.updateWatchState;
    await assert.rejects(
      async () => await app.stopWatch(confirmed.watch.id, stopPrepared.confirmationId),
      /injected stop failure/,
    );
    assert.equal(app.store.getConfirmation(stopPrepared.confirmationId)?.status, "pending");
    assert.equal(app.store.getWatch(confirmed.watch.id)?.state, "active");
    app.store.updateWatchState = originalUpdateWatchState;
    const stopped = await app.stopWatch(confirmed.watch.id, stopPrepared.confirmationId);
    assert.equal(stopped.watch.state, "stopped");
    assert.equal(app.store.getConfirmation(stopPrepared.confirmationId)?.status, "consumed");
  });
});

test("unsupported watch filters detect label/tag inflections and common keys", async () => {
  let payload: Record<string, unknown> = {};
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    () => ({
      kind: "final",
      text: "{}",
      parsed: payload,
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  for (const text of [
    "monitor acme/widget for PRs labeled bug",
    "monitor acme/widget for PRs labelled bug",
    "monitor acme/widget for PRs tagging release",
    "monitor acme/widget for PRs with tags",
  ]) {
    payload = {
      reply: "Okay.",
      actionKind: "watch_create",
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor acme/widget",
      predicate: "requested_reviewer",
    };
    const result = await interpreter.interpretIntent({ text, history: [] });
    assert.equal(result.action.kind, "none", text);
    assert.ok(result.reply.includes("requested reviewer"), text);
  }
  for (const key of [
    "status",
    "draft",
    "milestone",
    "assignee",
    "assignees",
    "reviewer",
    "reviewers",
    "team",
  ]) {
    payload = {
      reply: "Okay.",
      actionKind: "watch_create",
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor acme/widget",
      predicate: "requested_reviewer",
      [key]: true,
    };
    const result = await interpreter.interpretIntent({ text: "monitor acme/widget", history: [] });
    assert.equal(result.action.kind, "none", key);
  }
});

test("conversation history is bounded across long conversations", async () => {
  await withApp(async ({ app }) => {
    const lengths: number[] = [];
    const totals: number[] = [];
    const histories: Array<readonly string[]> = [];
    let reply = "ok";
    const interpreter = {
      async interpretIntent(input: {
        readonly history: readonly string[];
      }): Promise<ConversationInterpretation> {
        lengths.push(input.history.length);
        totals.push(input.history.reduce((total, line) => total + line.length, 0));
        histories.push([...input.history]);
        return { reply, action: { kind: "none" } };
      },
      async interpretPending(): Promise<PendingInterpretation> {
        return { decision: "clarify", reply: "ok" };
      },
    };
    const conversation = new ConversationCoordinator({ app, interpreter });
    for (let index = 0; index < 50; index += 1) {
      reply = "ok";
      await conversation.handleMessage(`message ${index}`);
    }
    assert.ok(Math.max(...lengths) <= 19);
    assert.ok(totals.every((total) => total <= 12_000));
    assert.ok(!histories.at(-1)?.some((line) => line.includes("message 0")));
    assert.ok(histories.at(-1)?.some((line) => line.includes("message 48")));

    reply = "r".repeat(5_000);
    for (let index = 0; index < 5; index += 1) {
      await conversation.handleMessage(`long ${index}`);
    }
    assert.ok(Math.max(...lengths) <= 19);
    assert.ok(totals.every((total) => total <= 12_000));

    await conversation.handleMessage(`huge ${"x".repeat(20_000)}`);
    assert.ok((totals.at(-1) ?? 0) <= 12_000);
  });
});

test("review output strips bidi controls and treats NEL as whitespace", () => {
  const result = {
    status: "frozen",
    cycle: { repoFullName: "acme/widget", prNumber: 7 },
    reports: [],
    result: {
      summary: "a\u0085b\u202ec",
      prTitle: "Fix\u2066Title",
      inlineComments: [],
      prComments: [],
      complete: true,
      blocking: false,
      verdict: "comment",
    },
  } as unknown as Parameters<typeof formatReviewDetails>[0];
  const details = formatReviewDetails(result);
  for (const char of ["\u0085", "\u202e", "\u2066"]) {
    assert.ok(!details.includes(char), JSON.stringify(char));
  }
  assert.ok(details.includes("a bc"));
  assert.ok(details.includes("FixTitle"));

  const outcome = explainReviewOutcome({
    status: "failed",
    cycle: {
      id: "c",
      resultJson: JSON.stringify({ detail: "boom\u202e\u0085next" }),
    },
    reports: [],
    reason: "review_error",
  } as never);
  for (const char of ["\u0085", "\u202e"]) {
    assert.ok(!outcome.includes(char), JSON.stringify(char));
  }
  assert.ok(outcome.includes("boom next"));
});


test("unsupported watch filter guard allows slash fractions and CI/CD but rejects path cues", async () => {
  const provider = new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => ({
      kind: "final",
      text: "{}",
      parsed: {
        reply: "Proposal.",
        actionKind: "watch_create",
        repos: ["acme/widget"],
        permittedActions: ["comment"],
        provenanceText: request.messages.at(-1)?.content ?? "",
      },
      usage: reportedUsage(1, 1, 0, 2),
    }),
  );
  const interpreter = makeInterpreter(provider);
  const valid = await interpreter.interpretIntent({
    text: "monitor acme/widget for PRs where I am a requested reviewer 24/7 for CI/CD",
    history: [],
  });
  assert.equal(valid.action.kind, "watch_create");
  const invalid = await interpreter.interpretIntent({
    text: "monitor acme/widget for changes in src/lib",
    history: [],
  });
  assert.equal(invalid.action.kind, "none");
});

test("pollOnce does not reclaim a stale claimed event after a frozen cycle exists", async () => {
  await withApp(async ({ app, github }) => {
    const proposal = app.createWatchProposal({
      repos: ["acme/widget"],
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const confirmed = await app.confirmWatchProposal(proposal);
    github.openPulls = [makePull(7, "Fix")];
    // Simulate a crash after publication left only a stale claimed claim for this digest.
    const evidence = makeEvidence();
    const digest = externalActivityDigest(evidence);
    const eventId = createHash("sha256")
      .update(`${confirmed.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    app.store.claimEvent(confirmed.activation.id, eventId, "pr_activity", "claimed");
    const first = await app.review("https://github.com/acme/widget/pull/7", {
      watchId: confirmed.watch.id,
      activationId: confirmed.activation.id,
    });
    assert.equal(first.status, "frozen");
    await app.publishDryRunWithoutConfirmation(first.cycle, first.result);
    const polled = await app.pollOnce();
    assert.equal(polled.claimed, 0);
    assert.equal(app.store.getEventClaim(confirmed.activation.id, eventId)?.outcome, "processed");
  }, true);
});
