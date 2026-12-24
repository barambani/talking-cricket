import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type Config } from "../src/config.ts";
import { SecretResolver } from "../src/secrets.ts";
import { GitHubError, comparisonFingerprintFrom, type PullEvidence, type PullSummary } from "../src/github.ts";
import { FakeProvider, capabilitiesFor, reportedUsage, type Provider } from "../src/providers.ts";
import {
  App,
  AppError,
  ConversationCoordinator,
  DefaultConversationInterpreter,
  explainReviewOutcome,
  formatProposedComments,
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
  reviewCalls: Array<{ event: string; body: string; comments: number }> = [];
  openPulls: readonly PullSummary[] = [];
  openPullsComplete = true;

  async getAuthenticatedUser() {
    if (this.failAuth) throw new GitHubError("unauthenticated", "bad token", { status: 401 });
    return this.principal;
  }
  async fetchEvidence() {
    return makeEvidence();
  }
  async listOpenPulls() {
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
    return [];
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

  async interpretIntent(): Promise<ConversationInterpretation> {
    return this.intentQueue.shift() ?? { reply: "ok", action: { kind: "none" } };
  }

  async interpretPending(input: { readonly text: string; readonly pendingSummary: string; readonly history: readonly string[] }): Promise<PendingInterpretation> {
    this.lastPendingSummary = input.pendingSummary;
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


test("reviewer count overrides are bounded and huge counts are ignored", async () => {
  await withApp(async ({ app }) => {
    await assert.rejects(
      () => app.review("https://github.com/acme/widget/pull/7", { reviewerCount: 17 }),
      (error: unknown) => error instanceof AppError && error.code === "app_invalid",
    );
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
  for (const text of ["no", "cancel", "don't post", "do not publish"]) {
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
});
