import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import {
  GitHubError,
  comparisonFingerprintFrom,
  externalActivityDigest,
  type EvidencePrior,
  type PullEvidence,
  type PullSummary,
} from "../src/github.ts";
import {
  WatchError,
  WatchManager,
  overlappingWatchIds,
  pollOnce,
  type PollGitHub,
  type WatchReviewRequest,
} from "../src/watches.ts";
import { PublisherError } from "../src/publisher.ts";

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
    assert.ok(proposal.confirmationText.includes("Watch version 1"));
    assert.ok(proposal.confirmationText.includes("requested_reviewer"));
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
    assert.throws(
      () =>
        manager.createProposal({
          repos: ["acme/widget"],
          predicate: { kind: "requested_reviewer" as const },
          permittedActions: ["reply", "resolve_thread"],
          provenanceText: "monitor",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
    const deduped = manager.createProposal({
      repos: ["acme/widget", "Acme/Widget"],
      predicate: { kind: "requested_reviewer" },
      permittedActions: ["approve"],
      provenanceText: "monitor",
    });
    assert.deepEqual(deduped.repos, ["acme/widget"]);
  });
});

test("watch proposals normalize empty predicate teams and omit team wording", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    const proposal = manager.createProposal({
      repos: ["acme/widget"],
      predicate: { kind: "requested_reviewer", teams: [] },
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    assert.equal(proposal.predicate.teams, undefined);
    assert.ok(!proposal.confirmationText.includes("for teams"));
    const confirmed = manager.confirmProposal(proposal, {
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
    });
    const storedPredicate = JSON.parse(confirmed.watch.predicateJson) as Record<string, unknown>;
    assert.equal(storedPredicate.teams, undefined);

    store.createWatch({
      id: "legacy-empty-teams",
      version: 1,
      reposJson: JSON.stringify(["acme/other"]),
      predicateJson: JSON.stringify({ kind: "requested_reviewer", teams: [] }),
      permittedActionsJson: JSON.stringify(["comment"]),
      provenanceJson: JSON.stringify({ text: "monitor" }),
      state: "active",
    });
    const legacy = manager.list().find((watch) => watch.id === "legacy-empty-teams");
    assert.deepEqual(legacy?.predicate, { kind: "requested_reviewer" });
  });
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
        return { status: "frozen", cycle: { id: "cycle-1" } };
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
        return { status: "frozen", cycle: { id: "cycle-2" } };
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


test("watch proposals reject non-string teams and normalize duplicate team names", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    assert.throws(
      () =>
        manager.createProposal({
          repos: ["acme/widget"],
          predicate: { kind: "requested_reviewer", teams: [42 as unknown as string] },
          permittedActions: ["comment"],
          provenanceText: "monitor",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
    );
    const proposal = manager.createProposal({
      repos: ["acme/widget"],
      predicate: {
        kind: "requested_reviewer",
        teams: [" security ", "security", "platform"],
      },
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    assert.deepEqual(proposal.predicate.teams, ["security", "platform"]);
  });
});

test("watch confirmation and reconfirmation roll back atomically on a failed second write", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const proposal = manager.createProposal({
      repos: ["acme/widget"],
      predicate: { kind: "requested_reviewer" },
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    const originalCreateActivation = store.createWatchActivation.bind(store);
    store.createWatchActivation = (() => {
      throw new Error("injected activation failure");
    }) as typeof store.createWatchActivation;
    assert.throws(
      () =>
        manager.confirmProposal(proposal, {
          ownerSession: "session-1",
          configGeneration: 1,
          profileJson: "{}",
        }),
      /injected activation failure/,
    );
    assert.equal(store.listWatches().length, 0);
    store.createWatchActivation = originalCreateActivation;

    const confirmed = manager.confirmProposal(proposal, {
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
    });
    manager.markRestart();
    const originalUpdateWatchState = store.updateWatchState.bind(store);
    store.updateWatchState = (() => {
      throw new Error("injected watch state failure");
    }) as typeof store.updateWatchState;
    assert.throws(
      () =>
        manager.reconfirmWatch(proposal.id, {
          ownerSession: "session-2",
          configGeneration: 2,
          profileJson: "{}",
          frontierChoice: "catch_up",
        }),
      /injected watch state failure/,
    );
    assert.equal(store.listActivations(confirmed.watch.id).length, 1);
    assert.equal(
      store.getWatch(confirmed.watch.id)?.state,
      "interrupted_pending_reconfirmation",
    );
    store.updateWatchState = originalUpdateWatchState;
  });
});

test("overlapping active watches for the same repository and session are rejected", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    const first = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const second = manager.createProposal({
      repos: ["acme/widget", "acme/other"],
      predicate: { kind: "requested_reviewer" },
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    assert.throws(
      () =>
        manager.confirmProposal(second, {
          ownerSession: "session-1",
          configGeneration: 1,
          profileJson: "{}",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
    assert.equal(store.listWatches().length, 1);
    assert.equal(store.listWatches()[0]?.id, first.watch.id);

    const differentRepo = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/other"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    assert.equal(differentRepo.watch.state, "active");
  });
});

test("watch overlap detection is case-insensitive", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    const first = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    assert.deepEqual(overlappingWatchIds(store, "Acme/Widget"), [first.watch.id]);
    assert.throws(
      () =>
        manager.confirmProposal(
          manager.createProposal({
            repos: ["Acme/Widget"],
            predicate: { kind: "requested_reviewer" },
            permittedActions: ["comment"],
            provenanceText: "monitor",
          }),
          { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
        ),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
    assert.equal(store.listWatches().length, 1);
  });
});

test("pollOnce does not drop an event when runReview fails and retries it next poll", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["Alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence(_owner, _repo, number) {
        return evidence({ number });
      },
      async listUserTeams() {
        return [];
      },
    };
    let attempts = 0;
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        attempts += 1;
        throw new Error("transient review failure");
      },
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 0);
    assert.ok(first.errors.some((entry) => entry.startsWith("run_review:")));
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity"),
      undefined,
    );

    const seen: WatchReviewRequest[] = [];
    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async (request) => {
        attempts += 1;
        seen.push(request);
        return { status: "frozen", cycle: { id: "cycle-retry" } };
      },
    });
    assert.equal(attempts, 2);
    assert.equal(second.claimed, 1);
    assert.equal(second.processed, 1);
    assert.equal(seen.length, 1);
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.completeness,
      "complete",
    );
  });
});

test("pollOnce records deterministic publisher failures without rerunning the full review", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    let reviews = 0;
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        throw new PublisherError("unsupported_action", "review action is not permitted");
      },
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);
    assert.ok(first.errors.includes("run_review:acme/widget#7:unsupported_action"));
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    assert.equal(store.getEventClaim(watch.activation.id, eventId)?.outcome, "processed");
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.event_id,
      eventId,
    );

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        return { status: "frozen", cycle: { id: "cycle-after-publish-failure" } };
      },
    });
    assert.equal(reviews, 1);
    assert.equal(second.claimed, 0);
    assert.equal(second.processed, 0);
  });
});

test("pollOnce releases the claim for unresolved_write_intent and retries after the blocker clears", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    let reviews = 0;
    let blocked = true;
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        if (blocked) {
          throw new PublisherError("unresolved_write_intent", "blocked by unresolved intent");
        }
        return { status: "frozen", cycle: { id: "cycle-after-unblock" } };
      },
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 0);
    assert.ok(first.errors.includes("run_review:acme/widget#7:unresolved_write_intent"));
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    assert.equal(store.getEventClaim(watch.activation.id, eventId), undefined);
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity"),
      undefined,
    );

    blocked = false;
    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        return { status: "frozen", cycle: { id: "cycle-after-unblock" } };
      },
    });
    assert.equal(reviews, 2);
    assert.equal(second.claimed, 1);
    assert.equal(second.processed, 1);
    assert.equal(store.getEventClaim(watch.activation.id, eventId)?.outcome, "processed");
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.event_id,
      eventId,
    );
  });
});

test("pollOnce does not re-claim its own posted inline comments", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    let currentEvidence = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary()],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return currentEvidence;
      },
      async listUserTeams() {
        return [];
      },
    };
    let reviews = 0;
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        store.createWriteIntent({
          id: "intent-self-review",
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
          marker: "<!-- talking-cricket-intent:intent-self-review -->",
          mode: "live",
          authorisingOriginJson: "{}",
          actingPrincipal: "1:alice",
          credentialPointer: "p",
        });
        store.updateWriteIntentOutcome("intent-self-review", "posted", "review-1");
        return { status: "frozen", cycle: { id: "cycle-self" } };
      },
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);

    currentEvidence = evidence({
      number: 7,
      reviews: [
        {
          id: "review-1",
          author: "alice",
          body: "summary\n\n<!-- talking-cricket-intent:intent-self-review -->",
        },
      ],
      reviewComments: [
        {
          id: "review-comment-1",
          author: "alice",
          body: "inline\n\n<!-- talking-cricket-intent:intent-self-review -->",
        },
      ],
    });
    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviews += 1;
        return { status: "frozen", cycle: { id: "cycle-self-2" } };
      },
    });
    assert.equal(second.claimed, 0);
    assert.equal(second.processed, 0);
    assert.equal(reviews, 1);
    assert.equal(watch.watch.state, "active");
  });
});

test("pollOnce releases the claim when runReview resolves non-frozen and retries", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({
        status: "failed",
        reason: "synthesis_failed",
        cycle: { id: "cycle-failed" },
      }),
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 0);
    assert.ok(first.errors.some((entry) => entry.startsWith("run_review:")));
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity"),
      undefined,
    );
    assert.equal(store.listWriteIntents().length, 0);

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-ok" } }),
    });
    assert.equal(second.claimed, 1);
    assert.equal(second.processed, 1);
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.completeness,
      "complete",
    );
  });
});

test("pollOnce rejects malformed or non-frozen review results and releases the claim", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    for (const malformed of [
      undefined,
      {},
      { status: 42 },
      { status: "frozen" },
      { status: "frozen", cycle: {} },
      { status: "frozen", cycle: { id: "" } },
    ]) {
      const polluted = await pollOnce({
        store,
        github,
        ownerSession: "session-1",
        runReview: async () => malformed,
      });
      assert.equal(polluted.claimed, 1);
      assert.equal(polluted.processed, 0);
      assert.ok(
        polluted.errors.includes("run_review:acme/widget#7:invalid_review_result"),
        JSON.stringify(polluted.errors),
      );
      assert.equal(
        store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity"),
        undefined,
      );
    }
    const recovered = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-frozen" } }),
    });
    assert.equal(recovered.claimed, 1);
    assert.equal(recovered.processed, 1);
  });
});

test("pollOnce reclaims a claimed-but-unwatermarked event and records the processed claim", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    store.claimEvent(watch.activation.id, eventId, "pr_activity", "claimed");

    const polled = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-claim" } }),
    });
    assert.equal(polled.claimed, 1);
    assert.equal(polled.processed, 1);
    const claim = store.getEventClaim(watch.activation.id, eventId);
    assert.equal(claim?.outcome, "processed");
    assert.equal(claim?.cycleId, "cycle-claim");
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.event_id,
      eventId,
    );
  });
});

test("pollOnce requests principal and evidence reads at poll priority", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const priorities: Array<string | undefined> = [];
    const github: PollGitHub = {
      async getAuthenticatedUser(priority) {
        priorities.push(priority);
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence(_owner, _repo, _number, _prior, options) {
        priorities.push(options?.priority);
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-priority" } }),
    });
    assert.deepEqual(priorities, ["poll", "poll"]);
  });
});

test("pollOnce uses supplied principalLogin without calling getAuthenticatedUser", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    let userCalls = 0;
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        userCalls += 1;
        throw new Error("should not be called");
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["Alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      principalLogin: "alice",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-login" } }),
    });
    assert.equal(result.matched, 1);
    assert.equal(result.processed, 1);
    assert.equal(userCalls, 0);
  });
});

test("reconfirm rejects stopped watches and overlapping active watches in the same session", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    const first = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const second = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-2", configGeneration: 1, profileJson: "{}" },
    );
    manager.markRestart();
    manager.reconfirmWatch(first.watch.id, {
      ownerSession: "session-1",
      configGeneration: 2,
      profileJson: "{}",
      frontierChoice: "new_baseline",
    });
    assert.throws(
      () =>
        manager.reconfirmWatch(second.watch.id, {
          ownerSession: "session-1",
          configGeneration: 2,
          profileJson: "{}",
          frontierChoice: "new_baseline",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_already_active",
    );
    assert.equal(store.getWatch(second.watch.id)?.state, "interrupted_pending_reconfirmation");
    assert.equal(store.listActivations(second.watch.id).length, 1);

    manager.stopWatch(first.watch.id);
    assert.throws(
      () =>
        manager.reconfirmWatch(first.watch.id, {
          ownerSession: "session-1",
          configGeneration: 2,
          profileJson: "{}",
          frontierChoice: "new_baseline",
        }),
      (error: unknown) => error instanceof WatchError && error.code === "watch_inactive",
    );
  });
});

test("stopWatch rolls back activation, watch and pending intent changes on failure", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const confirmed = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    store.createWriteIntent({
      id: "intent-pending-watch",
      kind: "pr_comment",
      targetJson: JSON.stringify({
        owner: "acme",
        repo: "widget",
        repoFullName: "acme/widget",
        number: 7,
        headSha: "head",
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "marker",
      mode: "live",
      authorisingOriginJson: JSON.stringify({ kind: "watch", watchId: confirmed.watch.id }),
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    const originalAddAttempt = store.addWriteAttempt.bind(store);
    store.addWriteAttempt = (() => {
      throw new Error("injected stop failure");
    }) as typeof store.addWriteAttempt;
    assert.throws(() => manager.stopWatch(confirmed.watch.id), /injected stop failure/);
    store.addWriteAttempt = originalAddAttempt;
    assert.equal(store.getWatch(confirmed.watch.id)?.state, "active");
    assert.equal(store.getWatchActivation(confirmed.activation.id)?.state, "active");
    assert.equal(store.getWriteIntent("intent-pending-watch")?.outcome, "not_dispatched");
    assert.equal(store.listWriteAttempts("intent-pending-watch").length, 0);
  });
});

test("watch proposals accept hidden dot repositories such as .github", async () => {
  await withStore((store) => {
    const manager = new WatchManager(store);
    const proposal = manager.createProposal({
      repos: ["acme/.github"],
      predicate: { kind: "requested_reviewer" },
      permittedActions: ["comment"],
      provenanceText: "monitor",
    });
    assert.deepEqual(proposal.repos, ["acme/.github"]);
  });
});

test("pollOnce isolates open pull watermark persistence failures and still processes PRs", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const originalUpsert = store.upsertPrWatermark.bind(store);
    store.upsertPrWatermark = ((input: Parameters<typeof originalUpsert>[0]) => {
      if (input.stream === "open_pulls") {
        throw new Error("simulated open pulls watermark disk failure");
      }
      return originalUpsert(input);
    }) as typeof store.upsertPrWatermark;
    const polled = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-frozen" } }),
    });
    assert.equal(polled.claimed, 1);
    assert.equal(polled.processed, 1);
    assert.ok(polled.errors.some((entry) => entry.startsWith("watermark:acme/widget#0:")));
    assert.equal(store.getPrWatermark(watch.activation.id, "acme/widget", 0, "open_pulls"), undefined);
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.completeness,
      "complete",
    );
  });
});

test("pollOnce keeps a frozen watch claim processed when watermark persistence fails", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    const originalUpsert = store.upsertPrWatermark.bind(store);
    let failWatermark = true;
    store.upsertPrWatermark = ((input: Parameters<typeof originalUpsert>[0]) => {
      if (failWatermark && input.prNumber === 7) {
        failWatermark = false;
        throw new Error("simulated watermark disk failure");
      }
      return originalUpsert(input);
    }) as typeof store.upsertPrWatermark;
    let reviewCalls = 0;
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviewCalls += 1;
        return { status: "frozen", cycle: { id: "cycle-frozen" } };
      },
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);
    assert.ok(first.errors.some((entry) => entry.startsWith("watermark:acme/widget#7:")));
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    assert.equal(store.getEventClaim(watch.activation.id, eventId)?.outcome, "processed");
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity"),
      undefined,
    );

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviewCalls += 1;
        return { status: "frozen", cycle: { id: "cycle-duplicate" } };
      },
    });
    assert.equal(second.claimed, 0);
    assert.equal(second.processed, 0);
    assert.equal(reviewCalls, 1);
  });
});

test("pollOnce reports publication failures returned with a frozen watch review", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({
        status: "frozen",
        cycle: { id: "cycle-publication" },
        publication: { reason: "anchor_invalid_at_post" },
      }),
    });
    assert.equal(result.processed, 1);
    assert.ok(
      result.errors.includes("publish:acme/widget#7:anchor_invalid_at_post"),
      JSON.stringify(result.errors),
    );
  });
});

test("pollOnce isolates corrupt stored watch rows from healthy watches", async () => {
  await withStore(async (store) => {
    store.createWatch({
      id: "watch-corrupt",
      version: 1,
      reposJson: "{",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    });
    store.createWatchActivation({
      id: "activation-corrupt",
      watchId: "watch-corrupt",
      watchVersion: 1,
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{}",
      state: "active",
    });
    const manager = new WatchManager(store);
    const healthy = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    assert.deepEqual(overlappingWatchIds(store, "acme/widget"), [healthy.watch.id]);
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-healthy" } }),
    });
    assert.equal(result.processed, 1);
    assert.ok(
      result.errors.some((entry) => entry.startsWith("watch_invalid:watch-corrupt:")),
      JSON.stringify(result.errors),
    );
  });
});

test("pollOnce matches a PR requested to a team the user belongs to", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [
            pullSummary({
              number: 9,
              requestedReviewers: [],
              requestedTeams: ["acme/security"],
            }),
          ],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence(_owner, _repo, number) {
        return evidence({ number, requestedReviewers: [], requestedTeams: ["security"] });
      },
      async listUserTeams() {
        return { teams: ["acme/Security"], complete: true };
      },
    };
    const reviews: WatchReviewRequest[] = [];
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async (request) => {
        reviews.push(request);
        return { status: "frozen", cycle: { id: "cycle-team-match" } };
      },
    });
    assert.equal(result.checked, 1);
    assert.equal(result.matched, 1);
    assert.equal(result.claimed, 1);
    assert.equal(result.unevaluable, 0);
    assert.equal(result.processed, 1);
    assert.deepEqual(result.errors, []);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]?.prNumber, 9);
    const watermark = store.getPrWatermark(watch.activation.id, "acme/widget", 9, "pr_activity");
    const value = JSON.parse(String(watermark?.value_json)) as { readonly match?: string };
    assert.equal(value.match, "team:acme/security");
  });
});

test("pollOnce marks team membership unevaluable when the team listing is incomplete", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [
            pullSummary({ requestedReviewers: [], requestedTeams: ["security"] }),
          ],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        throw new Error("evidence must not be fetched for unevaluable membership");
      },
      async listUserTeams() {
        return { teams: [], complete: false };
      },
    };
    let reviewCalls = 0;
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        reviewCalls += 1;
        return { status: "frozen", cycle: { id: "cycle-team" } };
      },
    });
    assert.equal(result.unevaluable, 1);
    assert.equal(result.matched, 0);
    assert.equal(result.processed, 0);
    assert.equal(reviewCalls, 0);
  });
});

test("pollOnce records /user/teams errors while keeping team membership unevaluable", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: [], requestedTeams: ["security"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        throw new Error("evidence must not be fetched for unevaluable membership");
      },
      async listUserTeams() {
        throw new GitHubError("unauthenticated", "token rejected on /user/teams");
      },
    };
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => {
        throw new Error("review must not run for unevaluable membership");
      },
    });
    assert.equal(result.checked, 1);
    assert.equal(result.unevaluable, 1);
    assert.equal(result.processed, 0);
    assert.ok(result.errors.includes("list_user_teams:unauthenticated"));
  });
});

test("pollOnce does not re-review after a frozen review when claim recording fails", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    const originalUpdate = store.updateEventClaimOutcome.bind(store);
    let failClaim = true;
    store.updateEventClaimOutcome = ((...args: Parameters<typeof originalUpdate>) => {
      if (failClaim && args[2] === "processed") {
        failClaim = false;
        throw new Error("simulated claim update failure");
      }
      return originalUpdate(...args);
    }) as typeof store.updateEventClaimOutcome;
    let reviewCalls = 0;
    const runReview = async () => {
      reviewCalls += 1;
      return { status: "frozen", cycle: { id: "cycle-frozen" } };
    };
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview,
    });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);
    assert.ok(first.errors.some((entry) => entry.startsWith("record_claim:acme/widget#7:")));
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.event_id,
      eventId,
    );

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview,
    });
    assert.equal(second.claimed, 0);
    assert.equal(second.processed, 0);
    assert.equal(reviewCalls, 1);
    assert.equal(store.getEventClaim(watch.activation.id, eventId)?.outcome, "processed");
  });
});

test("pollOnce repairs a missing watermark for an already processed claim and reuses validators", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    const ev = evidence({
      number: 7,
      validators: {
        issueComments: { complete: true, etag: "ic-etag", coverageBoundary: "discussion:0" },
        reviewComments: { complete: true, etag: "rc-etag", coverageBoundary: "discussion:0" },
        reviews: { complete: true, etag: "reviews-etag", coverageBoundary: "discussion:0" },
        files: { complete: true, etag: "files-etag", coverageBoundary: "files:1" },
      },
    });
    const digest = externalActivityDigest(ev);
    const eventId = createHash("sha256")
      .update(`${watch.activation.id}:acme/widget#7:${digest}`)
      .digest("hex");
    store.claimEvent(watch.activation.id, eventId, "pr_activity", "claimed");
    store.updateEventClaimOutcome(watch.activation.id, eventId, "processed");
    const priors: Array<EvidencePrior | undefined> = [];
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence(_owner, _repo, _number, prior) {
        priors.push(prior);
        return ev;
      },
      async listUserTeams() {
        return [];
      },
    };
    const first = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-never" } }),
    });
    assert.equal(first.claimed, 0);
    assert.equal(first.processed, 0);
    assert.equal(priors[0], undefined);
    assert.equal(
      store.getPrWatermark(watch.activation.id, "acme/widget", 7, "pr_activity")?.event_id,
      eventId,
    );

    const second = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-never" } }),
    });
    assert.equal(second.processed, 0);
    assert.equal(priors[1]?.files?.etag, "files-etag");
    assert.equal(priors[1]?.files?.cached?.length, 1);
  });
});

test("pollOnce ignores malformed cached open-pull watermarks and processes healthy PRs", async () => {
  for (const corrupt of [
    [null],
    [{ number: 7, requestedReviewers: null }],
  ]) {
    await withStore(async (store) => {
      const manager = new WatchManager(store);
      const watch = manager.confirmProposal(
        manager.createProposal({
          repos: ["acme/widget"],
          predicate: { kind: "requested_reviewer" },
          permittedActions: ["comment"],
          provenanceText: "monitor",
        }),
        { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
      );
      store.upsertPrWatermark({
        activationId: watch.activation.id,
        repoFullName: "acme/widget",
        prNumber: 0,
        stream: "open_pulls",
        eventId: "corrupt-open-pulls",
        digest: "corrupt-open-pulls",
        valueJson: JSON.stringify(corrupt),
        validatorJson: JSON.stringify({
          complete: true,
          etag: "corrupt-etag",
          coverageBoundary: "pulls:1",
        }),
        completeness: "complete",
        coverageBoundary: "pulls:1",
      });
      const priors: unknown[] = [];
      const github: PollGitHub = {
        async getAuthenticatedUser() {
          return { id: 1, login: "alice", principal: "1:alice" };
        },
        async listOpenPulls(_owner, _repo, prior) {
          priors.push(prior);
          return {
            pulls: [pullSummary({ requestedReviewers: ["alice"] })],
            complete: true,
            notModified: false,
            validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
          };
        },
        async fetchEvidence() {
          return evidence({ number: 7 });
        },
        async listUserTeams() {
          return [];
        },
      };
      const result = await pollOnce({
        store,
        github,
        ownerSession: "session-1",
        runReview: async () => ({ status: "frozen", cycle: { id: "cycle-healthy" } }),
      });
      assert.equal(priors[0], undefined);
      assert.equal(result.processed, 1);
      assert.equal(result.errors.filter((entry) => entry.startsWith("poll_pr:")).length, 0);
    });
  }
});

test("pollOnce ignores malformed cached PR stream watermark shapes", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    const watch = manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    store.upsertPrWatermark({
      activationId: watch.activation.id,
      repoFullName: "acme/widget",
      prNumber: 7,
      stream: "pr_activity",
      eventId: "corrupt-pr-streams",
      digest: "corrupt-pr-streams",
      valueJson: JSON.stringify({
        headSha: "head",
        match: "direct_request",
        streams: {
          issueComments: [],
          reviewComments: [],
          reviews: [],
          files: [{ filename: "src/a.ts" }],
        },
      }),
      validatorJson: JSON.stringify({
        prStreams: { files: { complete: true, etag: "bad-files", coverageBoundary: "files:1" } },
      }),
      completeness: "complete",
      coverageBoundary: "files:1",
    });
    const priors: Array<EvidencePrior | undefined> = [];
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary({ requestedReviewers: ["alice"] })],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence(_owner, _repo, _number, prior) {
        priors.push(prior);
        return evidence({ number: 7 });
      },
      async listUserTeams() {
        return [];
      },
    };
    const result = await pollOnce({
      store,
      github,
      ownerSession: "session-1",
      runReview: async () => ({ status: "frozen", cycle: { id: "cycle-watermark" } }),
    });
    assert.equal(result.processed, 1);
    assert.equal(priors[0]?.files, undefined);
  });
});

test("pollOnce treats unrecorded intent markers in human comments as external activity", async () => {
  await withStore(async (store) => {
    const manager = new WatchManager(store);
    manager.confirmProposal(
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
      { ownerSession: "session-1", configGeneration: 1, profileJson: "{}" },
    );
    let currentEvidence = evidence({ number: 7 });
    const github: PollGitHub = {
      async getAuthenticatedUser() {
        return { id: 1, login: "alice", principal: "1:alice" };
      },
      async listOpenPulls() {
        return {
          pulls: [pullSummary()],
          complete: true,
          notModified: false,
          validator: { complete: true, etag: "etag-1", coverageBoundary: "pulls:1" },
        };
      },
      async fetchEvidence() {
        return currentEvidence;
      },
      async listUserTeams() {
        return [];
      },
    };
    let reviews = 0;
    const runReview = async () => {
      reviews += 1;
      return { status: "frozen", cycle: { id: `cycle-spoof-${reviews}` } };
    };
    const first = await pollOnce({ store, github, ownerSession: "session-1", runReview });
    assert.equal(first.claimed, 1);
    assert.equal(first.processed, 1);
    currentEvidence = evidence({
      number: 7,
      issueComments: [
        {
          id: "human-quote",
          author: "human",
          body: "quoting <!-- talking-cricket-intent:not-recorded -->",
        },
      ],
    });
    const second = await pollOnce({ store, github, ownerSession: "session-1", runReview });
    assert.equal(second.claimed, 1);
    assert.equal(second.processed, 1);
    assert.equal(reviews, 2);
  });
});

test("watch proposal caps repository count and provenance length", () => {
  const store = {} as Store;
  const manager = new WatchManager(store);
  assert.throws(
    () =>
      manager.createProposal({
        repos: Array.from({ length: 21 }, (_, i) => `acme/repo${i}`),
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "monitor",
      }),
    (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
  );
  assert.throws(
    () =>
      manager.createProposal({
        repos: ["acme/widget"],
        predicate: { kind: "requested_reviewer" },
        permittedActions: ["comment"],
        provenanceText: "x".repeat(2001),
      }),
    (error: unknown) => error instanceof WatchError && error.code === "watch_invalid",
  );
});
