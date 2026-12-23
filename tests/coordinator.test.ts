import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type Config } from "../src/config.ts";
import { SecretResolver } from "../src/secrets.ts";
import { GitHubError, comparisonFingerprintFrom, type PullEvidence, type PullSummary } from "../src/github.ts";
import { FakeProvider, capabilitiesFor, reportedUsage } from "../src/providers.ts";
import {
  App,
  AppError,
  ConversationCoordinator,
  HARNESS_VERSION,
  type ConversationInterpretation,
  type ConversationInterpreter,
  type PendingInterpretation,
  type PendingAction,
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
      complete: true,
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
            inlineComments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "Check this" }],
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

  async interpretPending(input: { readonly text: string; readonly pendingSummary: string }): Promise<PendingInterpretation> {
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
    assert.ok(reply.includes("Dry-run"));
    assert.equal(github.reviewCalls.length, 0);
    const intents = app.store.listWriteIntents();
    assert.equal(intents.some((intent) => intent.mode === "dry_run" && intent.outcome === "dry_run_noop"), true);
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
    assert.ok(first.includes("Should I publish this exact review"));
    assert.ok(first.includes("Exact payload digest"));
    assert.equal(github.reviewCalls.length, 0);
    const second = await conversation.handleMessage("yes, publish it");
    assert.ok(interpreter.lastPendingSummary.includes("Exact payload digest"));
    assert.ok(second.includes("Published review review-1"));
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
    const watches = (await app.listWatches()) as Array<{ id: string; state: string }>;
    assert.equal(watches.length, 1);
    assert.equal(watches[0]?.state, "active");
    interpreter.intentQueue[0] = {
      reply: "Stopping.",
      action: { kind: "watch_stop", watchId: watches[0]?.id ?? "" },
    };
    const stopAsk = await conversation.handleMessage("stop the watch");
    assert.ok(stopAsk.includes("In-flight reviews continue"));
    await conversation.handleMessage("yes stop it");
    const afterStop = (await app.listWatches()) as Array<{ state: string }>;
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
      {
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
        headRepoFullName: "acme/widget",
        baseRepoFullName: "acme/widget",
        requestedReviewers: ["alice"],
        requestedTeams: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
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
    assert.ok(first.draft !== undefined);
    const pending = await app.prepareSupervisedPublish(first.cycle, first.draft as NonNullable<typeof first.draft>);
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
  await withApp(async ({ app, github }) => {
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
