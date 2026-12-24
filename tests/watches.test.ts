import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { comparisonFingerprintFrom, type PullEvidence, type PullSummary } from "../src/github.ts";
import {
  PollingScheduler,
  WatchError,
  WatchManager,
  nextIntervalSeconds,
  overlappingWatchIds,
  pollOnce,
  type PollGitHub,
  type WatchReviewRequest,
} from "../src/watches.ts";

function evidence(overrides: Partial<PullEvidence> = {}): PullEvidence {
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
    ...overrides,
  };
}

function pullSummary(overrides: Partial<PullSummary> = {}): PullSummary {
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
    headRepoFullName: "acme/widget",
    baseRepoFullName: "acme/widget",
    requestedReviewers: ["alice"],
    requestedTeams: [],
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

async function withStore(fn: (store: Store) => Promise<void> | void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tc-watches-"));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner-a", process.pid);
    await fn(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("watch lifecycle: proposal, confirm, stop, restart interruption and reconfirm frontier", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const proposal = manager.createProposal({
      repos: ["acme/widget"],
      predicate: { kind: "requested_reviewer" },
      permittedActions: ["comment", "approve"],
      provenanceText: "monitor acme/widget",
    });
    assert.ok(proposal.confirmationText.includes("without further confirmation until stopped"));
    const confirmed = manager.confirmProposal(proposal, {
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
    });
    assert.equal(confirmed.watch.state, "active");
    assert.equal(confirmed.activation.state, "active");
    assert.deepEqual(overlappingWatchIds(store, "acme/widget"), [proposal.id]);

    await assert.rejects(
      async () =>
        manager.reconfirmWatch(proposal.id, {
          ownerSession: "session-2",
          configGeneration: 1,
          profileJson: "{}",
          frontierChoice: "catch_up",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );

    assert.equal(manager.markRestart(), 1);
    assert.equal(store.getWatch(proposal.id)?.state, "interrupted_pending_reconfirmation");
    assert.equal(
      store.getWatchActivation(confirmed.activation.id)?.state,
      "interrupted_pending_reconfirmation",
    );

    const reconfirmed = manager.reconfirmWatch(proposal.id, {
      ownerSession: "session-2",
      configGeneration: 2,
      profileJson: "{}",
      frontierChoice: "catch_up",
    });
    assert.equal(reconfirmed.watch.state, "active");
    assert.equal(reconfirmed.activation.state, "active");
    assert.equal(JSON.parse(reconfirmed.activation.frontierJson).choice, "catch_up");

    const stopped = manager.stopWatch(proposal.id);
    assert.equal(stopped.watch.state, "stopped");
    assert.equal(stopped.stoppedActivations, 2);
    assert.equal(store.getWatchActivation(reconfirmed.activation.id)?.stopReason, "operator_stop");
    assert.deepEqual(overlappingWatchIds(store, "acme/widget"), []);
  });
});

test("watch proposal rejects invalid repositories, actions and predicates", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    assert.throws(
      () => manager.createProposal({ repos: ["bad"], predicate: { kind: "requested_reviewer" }, permittedActions: ["comment"], provenanceText: "x" }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
    assert.throws(
      () => manager.createProposal({ repos: ["acme/widget"], predicate: { kind: "requested_reviewer" }, permittedActions: ["merge"], provenanceText: "x" }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
    assert.throws(
      () =>
        manager.createProposal({
          repos: ["acme/widget"],
          predicate: { kind: "requested_reviewer" as const },
          permittedActions: ["comment"],
          provenanceText: " ",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
  });
});

test("adaptive polling intervals and scheduler transition with activity and failure backoff", () => {
  const config = { baseSeconds: 300, activeSeconds: 60, maxIdleSeconds: 3600 };
  assert.equal(nextIntervalSeconds(300, "activity", config), 60);
  assert.equal(nextIntervalSeconds(60, "idle", config), 300);
  assert.equal(nextIntervalSeconds(300, "idle", config), 600);
  assert.equal(nextIntervalSeconds(1800, "idle", config), 3600);
  assert.equal(nextIntervalSeconds(3600, "idle", config), 3600);
  assert.equal(nextIntervalSeconds(60, "failure", config), 300);
  assert.equal(nextIntervalSeconds(300, "failure", config), 600);

  let now = 1000;
  const scheduler = new PollingScheduler(config, () => now);
  scheduler.register("watch:repo");
  assert.equal(scheduler.intervalFor("watch:repo"), 300);
  assert.equal(scheduler.nextPollAt("watch:repo"), 301000);
  scheduler.recordEvent("watch:repo", "activity");
  assert.equal(scheduler.intervalFor("watch:repo"), 60);
  assert.equal(scheduler.nextPollAt("watch:repo"), 61000);
  now = 2000;
  scheduler.recordEvent("watch:repo", "failure");
  assert.equal(scheduler.intervalFor("watch:repo"), 300);
});

test("pollOnce claims matching PR event once and respects unevaluable team membership", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment", "approve"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const priors: unknown[] = [];
    const evidencePriors: Array<unknown> = [];
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls(_owner, _repo, prior) {
        priors.push(prior);
        if (prior?.complete === true && prior.cached !== undefined) {
          return {
            pulls: prior.cached,
            complete: true,
            notModified: true,
            validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:2" },
          };
        }
        return {
          pulls: [
            pullSummary(),
            pullSummary({
              number: 8,
              requestedReviewers: [],
              requestedTeams: ["security"],
            }),
          ],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:2" },
        };
      },
      async fetchEvidence(_owner, _repo, number, prior) {
        evidencePriors.push(prior);
        return {
          ...evidence({ number }),
          validators: {
            issueComments: { complete: true, etag: "comments-1", coverageBoundary: "d:0" },
            reviewComments: { complete: true, etag: "reviews-1", coverageBoundary: "d:0" },
            reviews: { complete: true, etag: "review-bodies-1", coverageBoundary: "d:0" },
            files: { complete: true, etag: "files-1", coverageBoundary: "f:1" },
          },
        };
      },
      async listUserTeams() {
        throw new Error("no org permission");
      },
    };
    const reviews: WatchReviewRequest[] = [];
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async (request) => {
        reviews.push(request);
      },
    });
    assert.equal(first.checked, 2);
    assert.equal(first.matched, 1);
    assert.equal(first.unevaluable, 1);
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);
    assert.equal(reviews[0]?.watchId, watch.watch.id);
    assert.equal(reviews[0]?.activationId, watch.activation.id);
    assert.deepEqual(reviews[0]?.permittedActions, ["comment", "approve"]);

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async (request) => {
        reviews.push(request);
      },
    });
    assert.equal(second.claimed, 0);
    assert.equal(second.processed, 0);
    assert.equal(reviews.length, 1);
    assert.equal(priors[0], undefined);
    assert.equal((priors[1] as { cached?: readonly unknown[] } | undefined)?.cached?.length, 2);
    assert.equal(evidencePriors[0], undefined);
    assert.equal(
      (evidencePriors[1] as { issueComments?: { etag?: string } } | undefined)?.issueComments?.etag,
      "comments-1",
    );
    assert.equal(store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.completeness, "complete");
    assert.equal(store.getPrWatermark(watch.activation.id, "acme/widget", 0, "open_pulls")?.stream, "open_pulls");
  });
});


test("watch proposals reject degenerate repository segments", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    for (const repo of ["../x", "a/..", "./b", "a/."]) {
      assert.throws(
        () =>
          manager.createProposal({
            repos: [repo],
            predicate: { kind: "requested_reviewer" },
            permittedActions: ["comment"],
            provenanceText: "test",
          }),
        (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
      );
    }
  });
});


test("corrupt stored watch JSON raises WatchError instead of SyntaxError", () => {
  const corruptStore = {
    listWatches: () => [
      {
        id: "w1",
        version: 1,
        reposJson: "{",
        predicateJson: "{}",
        permittedActionsJson: "[]",
        provenanceJson: "{}",
        state: "active",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  } as unknown as Store;
  assert.throws(
    () => new WatchManager(corruptStore).list(),
    (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
  );
});
