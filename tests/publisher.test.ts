import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type CycleRecord } from "../src/store.ts";
import {
  GitHubError,
  comparisonFingerprintFrom,
  type MarkerMatch,
  type PullEvidence,
} from "../src/github.ts";
import {
  PublisherError,
  buildEvent,
  createPublishConfirmation,
  createSimpleActionConfirmation,
  createThreadActionConfirmation,
  publishReview,
  publishSimpleAction,
  publishThreadAction,
  reconcileIntent,
  validLineNumbers,
  validateInlineAnchors,
  validateDraftShape,
  type PublisherGitHub,
  type ReviewDraft,
} from "../src/publisher.ts";

function evidence(overrides: Partial<PullEvidence> = {}): PullEvidence {
  const files = [
    {
      filename: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: "@@ -1,2 +1,2 @@\n-old\n+new\n keep",
    },
  ];
  const baseSha = overrides.baseSha ?? "base-sha";
  const headSha = overrides.headSha ?? "head-sha";
  const mergedFiles = overrides.files ?? files;
  return {
    owner: "acme",
    repo: "widget",
    repoFullName: "acme/widget",
    number: 7,
    title: "Fix bug",
    body: "description",
    state: "open",
    draft: false,
    merged: false,
    userLogin: "author",
    baseSha,
    headSha,
    mergeBaseSha: baseSha,
    headRepoFullName: "acme/widget",
    baseRepoFullName: "acme/widget",
    requestedReviewers: ["alice"],
    requestedTeams: [],
    files: mergedFiles,
    filesComplete: true,
    issueComments: [],
    reviewComments: [],
    reviews: [],
    discussionComplete: true,
    comparisonFingerprint: comparisonFingerprintFrom({ baseSha, headSha, files: mergedFiles }),
    fetchedAt: 1,
    ...overrides,
  };
}

function draft(overrides: Partial<ReviewDraft> = {}): ReviewDraft {
  return {
    summary: "Summary",
    inlineComments: [
      {
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
        criticality: "minor",
        title: "Inline issue",
        explanation: "This needs a correction.",
        implications: "The issue remains.",
        minimalFix: "Apply the smallest correction.",
      },
    ],
    prComments: [],
    complete: true,
    blocking: false,
    ...overrides,
  };
}

interface FakeGitHub extends PublisherGitHub {
  calls: string[];
  evidenceValue: PullEvidence;
  createReviewError?: Error;
  markerMatches: readonly MarkerMatch[];
}

function fakeGithub(initialEvidence: PullEvidence): FakeGitHub {
  const fake: FakeGitHub = {
    calls: [],
    evidenceValue: initialEvidence,
    markerMatches: [],
    async fetchEvidence() {
      fake.calls.push("fetchEvidence");
      return fake.evidenceValue;
    },
    async createReview(_owner, _repo, _number, input) {
      fake.calls.push(`createReview:${input.event}:${input.body}:${input.comments.length}`);
      if (fake.createReviewError !== undefined) throw fake.createReviewError;
      return { id: "review-100" };
    },
    async createIssueComment() {
      fake.calls.push("createIssueComment");
      return { id: "comment-200" };
    },
    async replyToReviewComment() {
      fake.calls.push("replyToReviewComment");
      return { id: "reply-300" };
    },
    async searchMarker() {
      fake.calls.push("searchMarker");
      return fake.markerMatches;
    },
    async resolveThread(threadNodeId: string, resolve: boolean) {
      fake.calls.push(`resolveThread:${threadNodeId}:${resolve}`);
      return { id: threadNodeId };
    },
  };
  return fake;
}

async function withEnv(
  fn: (context: {
    store: Store;
    cycle: CycleRecord;
    ev: PullEvidence;
  }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tc-publisher-"));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner-a", process.pid);
    const ev = evidence();
    const cycle = store.createCycle({
      id: "cycle-1",
      repoFullName: "acme/widget",
      prNumber: 7,
      headSha: ev.headSha,
      baseSha: ev.baseSha,
      comparisonFingerprint: ev.comparisonFingerprint,
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      status: "frozen",
      verdict: "approve",
      pinJson: "{\"headSha\":\"head-sha\"}",
    });
    await fn({ store, cycle, ev });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("verdict mapping posts comment for blocking/incomplete and approve only when permitted", () => {
  assert.equal(buildEvent({ complete: true, blocking: false }, ["comment", "approve"]), "APPROVE");
  assert.equal(buildEvent({ complete: true, blocking: false }, ["comment"]), "COMMENT");
  assert.equal(buildEvent({ complete: true, blocking: true }, ["comment", "approve"]), "COMMENT");
  assert.equal(buildEvent({ complete: false, blocking: false }, ["comment", "approve"]), "COMMENT");
  assert.equal(validLineNumbers("@@ -1,2 +1,2 @@\n-old\n+new\n keep", "RIGHT").has(2), true);
  assert.equal(validLineNumbers("@@ -1,2 +1,2 @@\n-old\n+new\n keep", "RIGHT").has(99), false);
});

test("publisher dry-run records noop without fetching or writing", async () => {
  await withEnv(async ({ store, cycle }) => {
    const github = fakeGithub(evidence());
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["comment", "approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
      intentId: "intent-dry",
    });
    assert.equal(result.intent.outcome, "dry_run_noop");
    assert.equal(github.calls.length, 0);
    assert.throws(
      () => store.updateWriteIntentOutcome("intent-dry", "posted", "r"),
      (error: unknown) => error instanceof Error && error.message.includes("store_conflict"),
    );
  });
});

test("live supervised publish consumes exact confirmation, validates anchors, and posts approve", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment", "approve"],
      id: "confirm-1",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment", "approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
      intentId: "intent-live",
    });
    assert.equal(result.intent.outcome, "posted");
    assert.equal(result.intent.remoteId, "review-100");
    assert.equal(store.getConfirmation("confirm-1")?.status, "consumed");
    assert.ok(github.calls[0]?.startsWith("fetchEvidence"));
    assert.ok(github.calls[1]?.startsWith("createReview:APPROVE:"));
    assert.ok(github.calls[1]?.includes("talking-cricket-intent:intent-live"));
    assert.equal(
      validateInlineAnchors([{ path: "src/a.ts", line: 2, side: "RIGHT" }], ev).ok,
      true,
    );
  });
});

test("publisher fails stale and invalid-anchor posts without fallback", async () => {
  await withEnv(async ({ store, cycle }) => {
    const staleGithub = fakeGithub(evidence({ headSha: "different-head" }));
    const staleConfirm = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment", "approve"],
      id: "confirm-stale",
    });
    const stale = await publishReview({
      store,
      github: staleGithub,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: staleConfirm.id },
      permittedActions: ["comment", "approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-stale",
    });
    assert.equal(stale.reason, "review_stale_at_post");
    assert.equal(stale.intent.outcome, "failed");
    assert.ok(!staleGithub.calls.some((call) => call.startsWith("createReview")));

    const anchorDraft = draft({
      inlineComments: [
        {
          path: "src/a.ts",
          line: 99,
          side: "RIGHT",
          criticality: "minor",
          title: "Bad anchor",
          explanation: "Line does not exist.",
          implications: "Comment cannot anchor.",
          minimalFix: "Use a valid changed line.",
        },
      ],
    });
    const anchorGithub = fakeGithub(evidence());
    const anchorConfirm = createPublishConfirmation(store, {
      cycle,
      draft: anchorDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment", "approve"],
      id: "confirm-anchor",
    });
    const anchor = await publishReview({
      store,
      github: anchorGithub,
      cycle,
      draft: anchorDraft,
      mode: "live",
      authority: { kind: "supervised", confirmationId: anchorConfirm.id },
      permittedActions: ["comment", "approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-anchor",
    });
    assert.equal(anchor.reason, "anchor_invalid_at_post");
    assert.equal(anchor.intent.outcome, "failed");
    assert.ok(!anchorGithub.calls.some((call) => call.startsWith("createReview")));
  });
});

test("publisher marks indeterminate writes, reconciles once by marker, and never blind retries", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    github.createReviewError = new GitHubError("network_unknown", "timeout");
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-ind",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft({ complete: false, blocking: false }),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-ind",
    });
    assert.equal(result.intent.outcome, "indeterminate");
    const fetched = github.calls.filter((call) => call.startsWith("createReview")).length;
    assert.equal(fetched, 1);
    github.markerMatches = [{ type: "review", id: "remote-9", body: "has marker" }];
    const reconciled = await reconcileIntent({ store, github, intentId: "intent-ind" });
    assert.equal(reconciled.outcome, "posted");
    assert.equal(reconciled.remoteId, "remote-9");
    const callsAfterReconcile = github.calls.length;
    await reconcileIntent({ store, github, intentId: "intent-ind" });
    assert.equal(github.calls.length, callsAfterReconcile);
  });
});

test("publisher rejects invalid confirmations, inactive watches and unresolved PR intents", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised" },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "confirmation_invalid",
    );
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "watch", watchId: "missing", activationId: "missing" },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "watch_inactive",
    );

    github.createReviewError = new GitHubError("network_unknown", "timeout");
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-ind2",
    });
    await publishReview({
      store,
      github,
      cycle,
      draft: draft({ complete: false }),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-ind2",
    });
    const blockConfirm = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-block",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: blockConfirm.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-blocked",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
  });
});

test("simple comment action enforces dry-run and permission, reply requires commentId", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const dry = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "hello",
      intentId: "simple-dry",
    });
    assert.equal(dry.intent.outcome, "dry_run_noop");
    assert.equal(github.calls.length, 0);

    const reply = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: "unused" },
      permittedActions: ["reply"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "reply_comment",
      body: "reply",
    }).catch((error: unknown) => error);
    assert.ok(reply instanceof PublisherError);
    assert.equal(reply.code, "invalid_payload");
  });
});


test("simple comments and thread actions require confirmations and fail stale posts", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const confirmation = createSimpleActionConfirmation(store, {
      cycle,
      kind: "pr_comment",
      body: "please check",
      actingPrincipal: "1:alice",
      id: "confirm-comment",
    });
    const posted = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "please check",
      intentId: "intent-comment",
    });
    assert.equal(posted.intent.outcome, "posted");
    assert.equal(posted.remoteId, "comment-200");
    assert.ok(github.calls.includes("createIssueComment"));

    github.evidenceValue = evidence({ headSha: "moved-head" });
    const staleConfirmation = createSimpleActionConfirmation(store, {
      cycle,
      kind: "pr_comment",
      body: "stale comment",
      actingPrincipal: "1:alice",
      id: "confirm-stale-comment",
    });
    const stale = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: staleConfirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "stale comment",
      intentId: "intent-stale-comment",
    });
    assert.equal(stale.reason, "review_stale_at_post");
    assert.equal(stale.intent.outcome, "failed");

    github.evidenceValue = ev;
    const threadConfirmation = createThreadActionConfirmation(store, {
      cycle,
      threadNodeId: "thread-1",
      resolve: true,
      actingPrincipal: "1:alice",
      id: "confirm-thread",
    });
    const resolved = await publishThreadAction({
      store,
      github,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: threadConfirmation.id },
      permittedActions: ["comment", "approve", "reply", "resolve_thread"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      threadNodeId: "thread-1",
      resolve: true,
      intentId: "intent-thread",
    });
    assert.equal(resolved.intent.outcome, "posted");
    assert.equal(resolved.remoteId, "thread-1");
    assert.ok(github.calls.includes("resolveThread:thread-1:true"));

    const dryThread = await publishThreadAction({
      store,
      github,
      cycle,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["resolve_thread"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      threadNodeId: "thread-2",
      resolve: false,
      intentId: "intent-thread-dry",
    });
    assert.equal(dryThread.intent.outcome, "dry_run_noop");
    assert.equal(github.calls.filter((call) => call.includes("thread-2")).length, 0);
  });
});


test("publisher renders PR-level comments as structured Markdown without the draft summary", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const prDraft: ReviewDraft = {
      summary: "HIDDEN DRAFT SUMMARY",
      inlineComments: [],
      prComments: [
        {
          criticality: "critical",
          title: "CI check fails",
          explanation: "The required check fails.",
          implications: "The PR cannot merge.",
          minimalFix: "Fix the failing check.",
        },
        {
          criticality: "minor",
          title: "Flaky test",
          explanation: "The same test failed intermittently.",
          implications: "Results are unreliable.",
          minimalFix: "Stabilize the test.",
        },
      ],
      complete: false,
      blocking: true,
    };
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: prDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-pr-comments",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: prDraft,
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
      intentId: "intent-pr-comments",
    });
    assert.equal(result.intent.outcome, "posted");
    const call = github.calls.find((entry) => entry.startsWith("createReview:")) ?? "";
    assert.ok(call.includes("**Critical — CI check fails**"));
    assert.ok(call.includes("**Explanation:**"));
    assert.ok(call.includes("**If unresolved:**"));
    assert.ok(call.includes("**Minimal proposed fix:**"));
    assert.ok(call.includes("---"));
    assert.ok(call.includes("talking-cricket-intent:intent-pr-comments"));
    assert.ok(!call.includes("HIDDEN DRAFT SUMMARY"));
  });
});

test("publisher maps missing or non-string comment fields to invalid_payload", () => {
  assert.throws(
    () =>
      validateDraftShape({
        summary: "Summary",
        inlineComments: [
          {
            path: "src/a.ts",
            line: 2,
            side: "RIGHT",
            criticality: "minor",
            explanation: "Explain",
            implications: "Impact",
            minimalFix: "Fix",
          } as unknown as ReviewDraft["inlineComments"][number],
        ],
        prComments: [],
        complete: true,
        blocking: false,
      }),
    (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
  );
  assert.throws(
    () =>
      validateDraftShape({
        summary: "Summary",
        inlineComments: [],
        prComments: [null as unknown as NonNullable<ReviewDraft["prComments"]>[number]],
        complete: true,
        blocking: false,
      }),
    (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
  );
});

test("publisher rejects malformed PR-level comments before posting", () => {
  assert.throws(
    () =>
      validateDraftShape({
        summary: "Summary",
        inlineComments: [],
        prComments: [
          {
            criticality: "minor",
            title: "",
            explanation: "Missing title",
            implications: "Impact",
            minimalFix: "Fix",
          },
        ],
        complete: true,
        blocking: false,
      }),
    (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
  );
});


test("publisher validates a legacy partial draft without prComments as invalid payload", () => {
  assert.throws(
    () =>
      validateDraftShape({
        summary: "Summary",
        inlineComments: [
          {
            path: "",
            line: 0,
            side: "RIGHT",
            criticality: "minor",
            title: "T",
            explanation: "E",
            implications: "I",
            minimalFix: "F",
          },
        ],
        complete: true,
        blocking: false,
      } as unknown as ReviewDraft),
    (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
  );
});


test("publisher rejects missing or non-array prComments with invalid_payload", () => {
  const validInline = {
    path: "src/a.ts",
    line: 2,
    side: "RIGHT",
    criticality: "minor",
    title: "T",
    explanation: "E",
    implications: "I",
    minimalFix: "F",
  };
  for (const prComments of [undefined, { bad: true }]) {
    assert.throws(
      () =>
        validateDraftShape({
          summary: "Summary",
          inlineComments: [validInline],
          prComments,
          complete: true,
          blocking: false,
        } as unknown as ReviewDraft),
      (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
    );
  }
});


test("publisher rejects non-array inlineComments cleanly", () => {
  for (const draft of [
    { summary: "Summary", prComments: [], inlineComments: {}, complete: true, blocking: false },
  ]) {
    assert.throws(
      () => validateDraftShape(draft as unknown as ReviewDraft),
      (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
    );
  }
});


test("empty inline comment list validates without requiring complete file listing", () => {
  const check = validateInlineAnchors([], { ...evidence(), filesComplete: false });
  assert.deepEqual(check, { ok: true });
});
