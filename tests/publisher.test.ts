import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type CycleRecord } from "../src/store.ts";
import {
  GitHubError,
  comparisonFingerprintFrom,
  type InlineDraft,
  type MarkerMatch,
  type PullEvidence,
} from "../src/github.ts";
import { WatchManager } from "../src/watches.ts";
import {
  PublisherError,
  buildEvent,
  createPublishConfirmation,
  createSimpleActionConfirmation,
  createThreadActionConfirmation,
  markerFor,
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
  resolveThreadError?: Error;
  writeResultId?: string;
  markerMatches: readonly MarkerMatch[];
  reviewInputs: Array<{
    readonly event: "COMMENT" | "APPROVE";
    readonly body: string;
    readonly comments: readonly InlineDraft[];
  }>;
}

function fakeGithub(initialEvidence: PullEvidence): FakeGitHub {
  const fake: FakeGitHub = {
    calls: [],
    evidenceValue: initialEvidence,
    markerMatches: [],
    reviewInputs: [],
    async fetchEvidence() {
      fake.calls.push("fetchEvidence");
      return fake.evidenceValue;
    },
    async createReview(_owner, _repo, _number, input) {
      fake.calls.push(`createReview:${input.event}:${input.body}:${input.comments.length}`);
      fake.reviewInputs.push({
        event: input.event,
        body: input.body,
        comments: input.comments,
      });
      if (fake.createReviewError !== undefined) throw fake.createReviewError;
      return { id: fake.writeResultId ?? "review-100" };
    },
    async createIssueComment() {
      fake.calls.push("createIssueComment");
      return { id: fake.writeResultId ?? "comment-200" };
    },
    async replyToReviewComment() {
      fake.calls.push("replyToReviewComment");
      return { id: fake.writeResultId ?? "reply-300" };
    },
    async searchMarker() {
      fake.calls.push("searchMarker");
      return fake.markerMatches;
    },
    async resolveThread(threadNodeId: string, resolve: boolean) {
      fake.calls.push(`resolveThread:${threadNodeId}:${resolve}`);
      if (fake.resolveThreadError !== undefined) throw fake.resolveThreadError;
      return { id: fake.writeResultId ?? threadNodeId };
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
      resultJson: JSON.stringify(draft()),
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

test("publishReview rejects a draft that does not match the frozen cycle result", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const mismatched = draft({ blocking: true });
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: mismatched,
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-mismatch",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: mismatched,
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-draft-mismatch",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
    );
    assert.equal(store.getWriteIntent("intent-draft-mismatch"), undefined);
    assert.equal(store.getConfirmation("confirm-mismatch")?.status, "pending");
    assert.equal(github.calls.length, 0);

    for (const [index, resultJson] of [null, "{not json", "{}"].entries()) {
      const corruptCycle = { ...cycle, resultJson };
      await assert.rejects(
        async () =>
          await publishReview({
            store,
            github,
            cycle: corruptCycle,
            draft: draft(),
            mode: "dry_run",
            authority: { kind: "supervised" },
            permittedActions: ["comment"],
            actingPrincipal: "1:alice",
            credentialPointer: "p",
            intentId: `intent-corrupt-result-${index}`,
          }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
    }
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
    const anchorCycle = { ...cycle, resultJson: JSON.stringify(anchorDraft) };
    const anchorGithub = fakeGithub(evidence());
    const anchorConfirm = createPublishConfirmation(store, {
      cycle: anchorCycle,
      draft: anchorDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment", "approve"],
      id: "confirm-anchor",
    });
    const anchor = await publishReview({
      store,
      github: anchorGithub,
      cycle: anchorCycle,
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
    const incompleteDraft = draft({ complete: false, blocking: false });
    const incompleteCycle = { ...cycle, resultJson: JSON.stringify(incompleteDraft) };
    const confirmation = createPublishConfirmation(store, {
      cycle: incompleteCycle,
      draft: incompleteDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-ind",
    });
    const result = await publishReview({
      store,
      github,
      cycle: incompleteCycle,
      draft: incompleteDraft,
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
    const incompleteDraft = draft({ complete: false });
    const incompleteCycle = { ...cycle, resultJson: JSON.stringify(incompleteDraft) };
    const confirmation = createPublishConfirmation(store, {
      cycle: incompleteCycle,
      draft: incompleteDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-ind2",
    });
    await publishReview({
      store,
      github,
      cycle: incompleteCycle,
      draft: incompleteDraft,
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
    assert.equal(store.getConfirmation(blockConfirm.id)?.status, "pending");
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
    const prCycle = { ...cycle, resultJson: JSON.stringify(prDraft) };
    const confirmation = createPublishConfirmation(store, {
      cycle: prCycle,
      draft: prDraft,
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-pr-comments",
    });
    const result = await publishReview({
      store,
      github,
      cycle: prCycle,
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


function createActiveWatch(
  store: Store,
  id: string,
  permittedActions: readonly string[] = ["comment"],
  repos: readonly string[] = ["acme/widget"],
): { readonly watchId: string; readonly activationId: string } {
  const watch = store.createWatch({
    id,
    version: 1,
    reposJson: JSON.stringify(repos),
    predicateJson: JSON.stringify({ kind: "requested_reviewer" }),
    permittedActionsJson: JSON.stringify(permittedActions),
    provenanceJson: JSON.stringify({ text: "monitor" }),
    state: "active",
  });
  const activation = store.createWatchActivation({
    id: `${id}-activation`,
    watchId: watch.id,
    watchVersion: watch.version,
    ownerSession: "session-1",
    configGeneration: 1,
    profileJson: "{}",
    frontierJson: JSON.stringify({ choice: "new_baseline" }),
    state: "active",
  });
  return { watchId: watch.id, activationId: activation.id };
}

test("thread reconciliation fails closed on corrupt or unknown authorising origins", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const target = { owner: "acme", repo: "widget", repoFullName: "acme/widget", number: 7, headSha: ev.headSha };
    const origins = [
      "{not json",
      "[]",
      "\"watch\"",
      "{}",
      JSON.stringify({ kind: "mystery" }),
    ];
    for (const [index, origin] of origins.entries()) {
      const id = `intent-thread-bad-origin-${index}`;
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "resolve_thread",
        targetJson: JSON.stringify({ ...target, threadNodeId: "thread-origin" }),
        payloadJson: JSON.stringify({ threadNodeId: "thread-origin", resolve: true }),
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:${id} -->`,
        mode: "live",
        authorisingOriginJson: origin,
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
    }
    const github = fakeGithub(ev);
    for (let index = 0; index < origins.length; index += 1) {
      await assert.rejects(
        async () =>
          await reconcileIntent({
            store,
            github,
            intentId: `intent-thread-bad-origin-${index}`,
          }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
    }
    assert.ok(!github.calls.some((call) => call.startsWith("resolveThread")));
  });
});

test("watch authority enforces stored permitted actions and repository scope", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const limitedWatch = createActiveWatch(store, "watch-limited", ["comment"]);
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "watch", ...limitedWatch },
          permittedActions: ["comment", "approve"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-watch-actions",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "unsupported_action",
    );
    assert.equal(store.getWriteIntent("intent-watch-actions"), undefined);
    assert.equal(github.calls.length, 0);

    const otherCycle = store.createCycle({
      id: "cycle-other",
      repoFullName: "other/repo",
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
      verdict: "comment",
      pinJson: "{\"headSha\":\"head-sha\"}",
      resultJson: JSON.stringify(draft()),
    });
    const scopedWatch = createActiveWatch(store, "watch-scoped", ["comment"], ["acme/widget"]);
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle: otherCycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "watch", ...scopedWatch },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-watch-repo",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "watch_inactive",
    );
    assert.equal(store.getWriteIntent("intent-watch-repo"), undefined);
    assert.equal(github.calls.length, 0);

    const simpleWatch = createActiveWatch(store, "watch-simple-scope", ["comment"]);
    await assert.rejects(
      async () =>
        await publishSimpleAction({
          store,
          github,
          cycle,
          mode: "live",
          authority: { kind: "watch", ...simpleWatch },
          permittedActions: ["reply"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          kind: "reply_comment",
          commentId: "123",
          body: "reply body",
          intentId: "intent-watch-simple",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "unsupported_action",
    );
    assert.equal(store.getWriteIntent("intent-watch-simple"), undefined);
  });
});

test("publisher rejects stored watch rows with invalid repositories or actions", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const cases = [
      { id: "watch-bad-repo", actions: ["comment"], repos: ["acme/widget/extra"] },
      { id: "watch-bad-action", actions: ["comment", "merge"], repos: ["acme/widget"] },
    ];
    for (const item of cases) {
      const watch = createActiveWatch(store, item.id, item.actions, item.repos);
      await assert.rejects(
        async () =>
          await publishReview({
            store,
            github: fakeGithub(ev),
            cycle,
            draft: draft(),
            mode: "dry_run",
            authority: { kind: "watch", ...watch },
            permittedActions: ["comment"],
            actingPrincipal: "1:alice",
            credentialPointer: "p",
          }),
        (error: unknown) => error instanceof PublisherError && error.code === "watch_inactive",
      );
    }
  });
});

test("review markers cover the review body and inline comments while reconcile matches the review type only", async () => {
  await withEnv(async ({ store, cycle }) => {
    const github = fakeGithub(evidence());
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-marker-layout",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-marker-layout",
    });
    assert.equal(result.intent.outcome, "posted");
    const review = github.reviewInputs[0];
    assert.ok(review?.body.includes("talking-cricket-intent:intent-marker-layout"));
    assert.ok(
      review?.comments.every((comment) =>
        comment.body.includes("talking-cricket-intent:intent-marker-layout"),
      ),
    );

    github.createReviewError = new GitHubError("network_unknown", "timeout");
    const legacyConfirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-legacy-reconcile",
    });
    const ambiguous = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: legacyConfirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-legacy-reconcile",
    });
    assert.equal(ambiguous.intent.outcome, "indeterminate");
    github.markerMatches = [
      { type: "review", id: "review-77", body: "body marker" },
      { type: "review_comment", id: "rc-1", body: "legacy inline marker" },
    ];
    const reconciled = await reconcileIntent({
      store,
      github,
      intentId: "intent-legacy-reconcile",
    });
    assert.equal(reconciled.outcome, "posted");
    assert.equal(reconciled.remoteId, "review-77");
  });
});

test("reconcile records a repeated marker conflict only once", async () => {
  await withEnv(async ({ store, cycle }) => {
    const github = fakeGithub(evidence());
    github.createReviewError = new GitHubError("network_unknown", "timeout");
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-conflict",
    });
    await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-conflict",
    });
    github.markerMatches = [
      { type: "review", id: "review-1", body: "marker" },
      { type: "review", id: "review-2", body: "marker" },
    ];
    assert.equal((await reconcileIntent({ store, github, intentId: "intent-conflict" })).outcome, "indeterminate");
    assert.equal((await reconcileIntent({ store, github, intentId: "intent-conflict" })).outcome, "indeterminate");
    const conflicts = store
      .listWriteAttempts("intent-conflict")
      .filter((attempt) => attempt.safeDetailJson.includes("marker_conflict"));
    assert.equal(conflicts.length, 1);
  });
});

test("indeterminate thread actions are reconciled by retrying the idempotent mutation", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    github.resolveThreadError = new GitHubError("network_unknown", "timeout");
    const confirmation = createThreadActionConfirmation(store, {
      cycle,
      threadNodeId: "thread-1",
      resolve: true,
      actingPrincipal: "1:alice",
      id: "confirm-thread-indeterminate",
    });
    const result = await publishThreadAction({
      store,
      github,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["resolve_thread"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      threadNodeId: "thread-1",
      resolve: true,
      intentId: "intent-thread-indeterminate",
    });
    assert.equal(result.intent.outcome, "indeterminate");
    github.resolveThreadError = undefined;
    const reconciled = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-indeterminate",
    });
    assert.equal(reconciled.outcome, "posted");
    assert.equal(reconciled.remoteId, "thread-1");
    assert.equal(
      github.calls.filter((call) => call.startsWith("resolveThread:thread-1:true")).length,
      2,
    );
  });
});

test("reconcileIntent thread retries enforce blocked scopes and record mutation failures", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const createIntent = (id: string, repoFullName: string, threadNodeId: string): void => {
      const [owner, repo] = repoFullName.split("/");
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "resolve_thread",
        targetJson: JSON.stringify({
          owner,
          repo,
          repoFullName,
          number: 7,
          headSha: ev.headSha,
          threadNodeId,
        }),
        payloadJson: JSON.stringify({ threadNodeId, resolve: true }),
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:${id} -->`,
        mode: "live",
        authorisingOriginJson: JSON.stringify({ kind: "supervised" }),
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
    };
    store.recordBlockedWriteScope({
      repoFullName: "acme/widget",
      action: "resolve_thread",
      reason: "permission_denied",
      credentialPointer: "p",
    });
    createIntent("intent-thread-scope-blocked", "Acme/Widget", "thread-blocked");
    const github = fakeGithub(ev);
    const blocked = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-scope-blocked",
    });
    assert.equal(blocked.outcome, "failed");
    assert.ok(!github.calls.some((call) => call.startsWith("resolveThread:thread-blocked")));
    const blockedAttempts = store.listWriteAttempts("intent-thread-scope-blocked");
    assert.equal(blockedAttempts.length, 1);
    assert.equal(blockedAttempts[0]?.outcome, "failed");
    assert.ok(blockedAttempts[0]?.safeDetailJson.includes("permission_denied"));

    createIntent("intent-thread-unknown", "acme/other", "thread-unknown");
    github.resolveThreadError = new GitHubError("network_unknown", "timeout");
    const unknown = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-unknown",
    });
    assert.equal(unknown.outcome, "indeterminate");
    const unknownAttempts = store.listWriteAttempts("intent-thread-unknown");
    assert.equal(unknownAttempts.length, 1);
    assert.equal(unknownAttempts[0]?.outcome, "indeterminate");
    assert.ok(unknownAttempts[0]?.safeDetailJson.includes("network_unknown"));

    createIntent("intent-thread-denied", "acme/third", "thread-denied");
    github.resolveThreadError = new GitHubError("permission_denied", "forbidden", { status: 403 });
    const denied = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-denied",
    });
    assert.equal(denied.outcome, "failed");
    const deniedAttempts = store.listWriteAttempts("intent-thread-denied");
    assert.equal(deniedAttempts.length, 1);
    assert.equal(deniedAttempts[0]?.outcome, "failed");
    assert.ok(deniedAttempts[0]?.safeDetailJson.includes("permission_denied"));
    assert.equal(store.getBlockedWriteScope("Acme/Third")?.reason, "permission_denied");
  });
});

test("publishReview enforces permitted actions for the review event", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const watch = createActiveWatch(store, "watch-resolve-only", ["resolve_thread"]);
    const github = fakeGithub(ev);
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "watch", ...watch },
          permittedActions: ["resolve_thread"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-not-permitted",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "unsupported_action",
    );
    assert.equal(store.getWriteIntent("intent-not-permitted"), undefined);
  });
});

test("publishSimpleAction rejects malformed reply comment ids before creating intents", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    for (const commentId of ["0", "abc", "1/../../issues/2", "1?x=1", " 123 "]) {
      await assert.rejects(
        async () =>
          await publishSimpleAction({
            store,
            github,
            cycle,
            mode: "dry_run",
            authority: { kind: "supervised" },
            permittedActions: ["reply"],
            actingPrincipal: "1:alice",
            credentialPointer: "p",
            kind: "reply_comment",
            body: "reply",
            commentId,
            intentId: "intent-bad-comment-id",
          }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
        commentId,
      );
    }
    assert.equal(store.getWriteIntent("intent-bad-comment-id"), undefined);
    assert.equal(github.calls.length, 0);
  });
});

test("reply_comment requires the explicit reply permission", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const denied = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["comment", "approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "reply_comment",
      body: "reply",
      commentId: "123",
      intentId: "intent-reply-denied",
    }).catch((error: unknown) => error);
    assert.ok(denied instanceof PublisherError);
    assert.equal(denied.code, "unsupported_action");
    const allowed = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["reply"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "reply_comment",
      body: "reply",
      commentId: "123",
      intentId: "intent-reply-allowed",
    });
    assert.equal(allowed.intent.outcome, "dry_run_noop");
  });
});

test("publisher rejects malformed cycle repository names", async () => {
  await withEnv(async ({ store, ev }) => {
    for (const [index, repoFullName] of ["acme/", "acme/widget/extra", "/widget"].entries()) {
      const cycle = store.createCycle({
        id: `cycle-malformed-${index}`,
        repoFullName,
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
        pinJson: "{}",
        resultJson: JSON.stringify(draft()),
      });
      await assert.rejects(
        async () =>
          await publishReview({
            store,
            github: fakeGithub(ev),
            cycle,
            draft: draft(),
            mode: "dry_run",
            authority: { kind: "supervised" },
            permittedActions: ["comment"],
            actingPrincipal: "1:alice",
            credentialPointer: "p",
          }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
    }
    const dotCycle = store.createCycle({
      id: "cycle-dot-github",
      repoFullName: "acme/.github",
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
      pinJson: "{}",
      resultJson: JSON.stringify(draft()),
    });
    const dry = await publishReview({
      store,
      github: fakeGithub(ev),
      cycle: dotCycle,
      draft: draft(),
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-dot-github",
    });
    assert.equal(dry.intent.outcome, "dry_run_noop");
  });
});

test("simple and thread actions check unresolved conflicts before creating intents", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    store.createWriteIntent({
      id: "blocking-intent",
      cycleId: cycle.id,
      kind: "pr_comment",
      targetJson: JSON.stringify({
        owner: "acme",
        repo: "widget",
        repoFullName: "acme/widget",
        number: 7,
        headSha: ev.headSha,
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "m",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.updateWriteIntentOutcome("blocking-intent", "indeterminate");
    const github = fakeGithub(ev);
    const confirmation = createSimpleActionConfirmation(store, {
      cycle,
      kind: "pr_comment",
      body: "hello",
      actingPrincipal: "1:alice",
      id: "confirm-conflict-simple",
    });
    await assert.rejects(
      async () =>
        await publishSimpleAction({
          store,
          github,
          cycle,
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          kind: "pr_comment",
          body: "hello",
          intentId: "intent-should-not-exist-simple",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
    const threadConfirmation = createThreadActionConfirmation(store, {
      cycle,
      threadNodeId: "thread-1",
      resolve: true,
      actingPrincipal: "1:alice",
      id: "confirm-conflict-thread",
    });
    await assert.rejects(
      async () =>
        await publishThreadAction({
          store,
          github,
          cycle,
          mode: "live",
          authority: { kind: "supervised", confirmationId: threadConfirmation.id },
          permittedActions: ["resolve_thread"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          threadNodeId: "thread-1",
          resolve: true,
          intentId: "intent-should-not-exist-thread",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
    assert.deepEqual(store.listWriteIntents().map((intent) => intent.id), ["blocking-intent"]);
  });
});

test("reconcileIntent rejects non-canonical stored intent markers", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    for (const [index, marker] of ["", "marker", "<!-- talking-cricket-intent:bad id -->"].entries()) {
      const id = `intent-bad-marker-${index}`;
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "review_submit_comment",
        targetJson: JSON.stringify({
          owner: "acme",
          repo: "widget",
          repoFullName: "acme/widget",
          number: 7,
          headSha: ev.headSha,
        }),
        payloadJson: "{}",
        bodyDigest: "d",
        marker,
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
      const github = fakeGithub(ev);
      await assert.rejects(
        async () => await reconcileIntent({ store, github, intentId: id }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
      assert.ok(!github.calls.includes("searchMarker"));
    }
  });
});

test("reconcileIntent rejects inconsistent stored targets and thread payloads", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const baseTarget = {
      owner: "acme",
      repo: "widget",
      repoFullName: "acme/widget",
      number: 7,
      headSha: ev.headSha,
    };
    const targets: Array<Record<string, unknown>> = [
      { ...baseTarget, repoFullName: "acme/other" },
      { ...baseTarget, number: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const [index, target] of targets.entries()) {
      const id = `intent-bad-target-${index}`;
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "review_submit_comment",
        targetJson: JSON.stringify(target),
        payloadJson: "{}",
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:${id} -->`,
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
      const github = fakeGithub(ev);
      await assert.rejects(
        async () => await reconcileIntent({ store, github, intentId: id }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
      assert.ok(!github.calls.includes("searchMarker"));
    }

    store.createWriteIntent({
      id: "intent-thread-mismatch",
      cycleId: cycle.id,
      kind: "resolve_thread",
      targetJson: JSON.stringify({ ...baseTarget, threadNodeId: "thread-1" }),
      payloadJson: JSON.stringify({ threadNodeId: "thread-2", resolve: true }),
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-thread-mismatch -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.updateWriteIntentOutcome("intent-thread-mismatch", "indeterminate");
    const github = fakeGithub(ev);
    await assert.rejects(
      async () =>
        await reconcileIntent({ store, github, intentId: "intent-thread-mismatch" }),
      (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
    );
    for (const [kind, resolve] of [
      ["resolve_thread", false],
      ["unresolve_thread", true],
    ] as const) {
      const id = `intent-thread-resolve-mismatch-${kind}`;
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind,
        targetJson: JSON.stringify({ ...baseTarget, threadNodeId: "thread-1" }),
        payloadJson: JSON.stringify({ threadNodeId: "thread-1", resolve }),
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:${id} -->`,
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
      await assert.rejects(
        async () => await reconcileIntent({ store, github, intentId: id }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
    }
    assert.ok(!github.calls.some((call) => call.startsWith("resolveThread:")));
  });
});

test("reconcileIntent rejects corrupt stored target JSON with PublisherError", async () => {
  await withEnv(async ({ store, cycle }) => {
    for (const [index, targetJson] of ["{not json", "{}", JSON.stringify({ owner: "acme" })].entries()) {
      const id = `intent-corrupt-${index}`;
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "review_submit_comment",
        targetJson,
        payloadJson: "{}",
        bodyDigest: "d",
        marker: "m",
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
      store.updateWriteIntentOutcome(id, "indeterminate");
      await assert.rejects(
        async () => await reconcileIntent({ store, github: fakeGithub(evidence()), intentId: id }),
        (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
      );
    }
  });
});

test("validLineNumbers ignores file headers and trailing blank lines", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-old",
    "+new",
    " keep",
    "",
  ].join("\n");
  for (const side of ["LEFT", "RIGHT"] as const) {
    const numbers = [...validLineNumbers(patch, side)].sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2]);
  }
});

test("watch stop during live fetch prevents configured review and simple posts", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const manager = new WatchManager(store);
    const reviewWatch = createActiveWatch(store, "watch-stop-review", ["comment"]);
    const reviewGithub = fakeGithub(ev);
    reviewGithub.fetchEvidence = async () => {
      manager.stopWatch(reviewWatch.watchId);
      return ev;
    };
    const reviewResult = await publishReview({
      store,
      github: reviewGithub,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "watch", ...reviewWatch },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-stop-review",
    });
    assert.equal(reviewResult.reason, "watch_inactive");
    assert.equal(reviewResult.intent.outcome, "failed");
    assert.ok(!reviewGithub.calls.some((call) => call.startsWith("createReview")));

    const simpleWatch = createActiveWatch(store, "watch-stop-simple", ["comment"]);
    const simpleGithub = fakeGithub(ev);
    simpleGithub.fetchEvidence = async () => {
      manager.stopWatch(simpleWatch.watchId);
      return ev;
    };
    const simpleResult = await publishSimpleAction({
      store,
      github: simpleGithub,
      cycle,
      mode: "live",
      authority: { kind: "watch", ...simpleWatch },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "hello",
      intentId: "intent-stop-simple",
    });
    assert.equal(simpleResult.reason, "watch_inactive");
    assert.equal(simpleResult.intent.outcome, "failed");
    assert.ok(!simpleGithub.calls.includes("createIssueComment"));
  });
});

test("crash after remote write leaves indeterminate intent recoverable by marker", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-crash",
    });
    const originalAddAttempt = store.addWriteAttempt.bind(store);
    let failed = false;
    store.addWriteAttempt = ((...args: Parameters<typeof store.addWriteAttempt>) => {
      if (!failed) {
        failed = true;
        throw new Error("simulated crash before outcome persistence");
      }
      return originalAddAttempt(...args);
    }) as typeof store.addWriteAttempt;
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-crash",
        }),
      /simulated crash/,
    );
    store.addWriteAttempt = originalAddAttempt;
    assert.equal(store.getWriteIntent("intent-crash")?.outcome, "indeterminate");
    assert.ok(github.calls.some((call) => call.startsWith("createReview")));
    github.markerMatches = [{ type: "review", id: "review-55", body: "marker" }];
    const reconciled = await reconcileIntent({
      store,
      github,
      intentId: "intent-crash",
    });
    assert.equal(reconciled.outcome, "posted");
    assert.equal(reconciled.remoteId, "review-55");
  });
});

test("legacy not_dispatched intent with an attempt blocks writes and reconciles", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const target = {
      owner: "acme",
      repo: "widget",
      repoFullName: "acme/widget",
      number: 7,
      headSha: ev.headSha,
    };
    store.createWriteIntent({
      id: "intent-legacy-nd",
      cycleId: cycle.id,
      kind: "review_submit_comment",
      targetJson: JSON.stringify(target),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-legacy-nd -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.addWriteAttempt(
      "intent-legacy-nd",
      1,
      "indeterminate",
      JSON.stringify({ code: "network_unknown" }),
    );
    const github = fakeGithub(ev);
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-legacy-nd",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-new-after-legacy",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
    github.markerMatches = [{ type: "review", id: "review-legacy", body: "marker" }];
    const reconciled = await reconcileIntent({
      store,
      github,
      intentId: "intent-legacy-nd",
    });
    assert.equal(reconciled.outcome, "posted");
    assert.equal(reconciled.remoteId, "review-legacy");
  });
});

test("governor_blocked and rate_limited writes fail without blocking later writes", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    for (const code of ["governor_blocked", "rate_limited"] as const) {
      const github = fakeGithub(ev);
      github.createReviewError = new GitHubError(code, "blocked before dispatch");
      const confirmation = createPublishConfirmation(store, {
        cycle,
        draft: draft(),
        actingPrincipal: "1:alice",
        permittedActions: ["comment"],
        id: `confirm-${code}`,
      });
      const result = await publishReview({
        store,
        github,
        cycle,
        draft: draft(),
        mode: "live",
        authority: { kind: "supervised", confirmationId: confirmation.id },
        permittedActions: ["comment"],
        actingPrincipal: "1:alice",
        credentialPointer: "p",
        intentId: `intent-${code}`,
      });
      assert.equal(result.reason, code);
      assert.equal(result.intent.outcome, "failed");
      assert.ok(
        !store
          .listUnresolvedWriteIntents()
          .some((intent) => intent.id === `intent-${code}`),
      );
    }
  });
});

test("confirmation consumption rolls back on intent creation failure and validates scope/version", async () => {
  await withEnv(async ({ store, cycle }) => {
    const github = fakeGithub(evidence());
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-intent-fail",
    });
    const originalCreateIntent = store.createWriteIntent.bind(store);
    store.createWriteIntent = (() => {
      throw new Error("injected intent creation failure");
    }) as typeof store.createWriteIntent;
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-rollback",
        }),
      /injected intent creation failure/,
    );
    store.createWriteIntent = originalCreateIntent;
    assert.equal(store.getConfirmation(confirmation.id)?.status, "pending");

    const validDigest = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-valid-reference",
    });
    const scoped = store.createConfirmation({
      id: "confirm-wrong-scope",
      kind: "publish_review",
      subjectJson: JSON.stringify({
        cycleId: cycle.id,
        repoFullName: cycle.repoFullName,
        prNumber: cycle.prNumber,
      }),
      version: 1,
      payloadDigest: validDigest.payloadDigest,
      pinDigest: validDigest.pinDigest,
      scopeJson: JSON.stringify({ permittedActions: ["approve"] }),
      actingPrincipal: "1:alice",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: scoped.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-scope-mismatch",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "confirmation_invalid",
    );
    assert.equal(store.getConfirmation(scoped.id)?.status, "pending");

    const wrongVersion = store.createConfirmation({
      id: "confirm-wrong-version",
      kind: "publish_review",
      subjectJson: JSON.stringify({
        cycleId: cycle.id,
        repoFullName: cycle.repoFullName,
        prNumber: cycle.prNumber,
      }),
      version: 2,
      payloadDigest: validDigest.payloadDigest,
      pinDigest: validDigest.pinDigest,
      scopeJson: JSON.stringify({ permittedActions: ["comment"] }),
      actingPrincipal: "1:alice",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: wrongVersion.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-version-mismatch",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "confirmation_invalid",
    );
  });
});

test("permission_denied persists a blocked repository scope and prevents later writes", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    github.createReviewError = new GitHubError("permission_denied", "forbidden", { status: 403 });
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-denied",
    });
    const denied = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-denied",
    });
    assert.equal(denied.reason, "permission_denied");
    assert.equal(denied.intent.outcome, "failed");
    assert.equal(store.getBlockedWriteScope("acme/widget")?.reason, "permission_denied");

    const laterGithub = fakeGithub(ev);
    const commentConfirm = createSimpleActionConfirmation(store, {
      cycle,
      kind: "pr_comment",
      body: "blocked comment",
      actingPrincipal: "1:alice",
      id: "confirm-after-denied",
    });
    const blocked = await publishSimpleAction({
      store,
      github: laterGithub,
      cycle,
      mode: "live",
      authority: { kind: "supervised", confirmationId: commentConfirm.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "blocked comment",
      intentId: "intent-blocked-scope",
    });
    assert.equal(blocked.reason, "permission_denied");
    assert.equal(blocked.intent.outcome, "failed");
    assert.ok(!laterGithub.calls.includes("createIssueComment"));
    assert.equal(laterGithub.calls.length, 0);
  });
});

test("publisher leaves intents indeterminate when write responses omit an id", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    github.writeResultId = "  ";
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-missing-id",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-missing-id",
    });
    assert.equal(result.intent.outcome, "indeterminate");
    assert.equal(result.reason, "network_unknown");
    assert.equal(result.intent.remoteId, null);
    const attempts = store.listWriteAttempts("intent-missing-id");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome, "indeterminate");
    assert.ok(attempts[0]?.safeDetailJson.includes("network_unknown"));
  });
});

test("publisher returns unauthenticated without mutating auth lifecycle state", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    store.upsertCredentialBinding({
      pointerLabel: "p",
      provider: "github",
      principal: "1:alice",
      verifiedAt: 1,
      state: "verified",
    });
    store.createConfirmation({
      id: "pending-unrelated",
      kind: "watch_create",
      subjectJson: "{}",
      version: 1,
      payloadDigest: "d",
      pinDigest: "p",
      scopeJson: "{}",
      actingPrincipal: "1:alice",
    });
    const github = fakeGithub(ev);
    github.createReviewError = new GitHubError("unauthenticated", "bad token", { status: 401 });
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-401",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-401",
    });
    assert.equal(result.reason, "unauthenticated");
    assert.equal(result.intent.outcome, "failed");
    assert.equal(store.getCredentialBinding("p", "github")?.state, "verified");
    assert.equal(store.getConfirmation("pending-unrelated")?.status, "pending");
  });
});

test("publisher aborts dispatch when an intent closes after validation", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const originalFetch = github.fetchEvidence.bind(github);
    github.fetchEvidence = async (...args) => {
      const result = await originalFetch(...args);
      store.updateWriteIntentOutcome("intent-closed", "failed");
      return result;
    };
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-closed",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-closed",
    });
    assert.equal(result.reason, "intent_closed");
    assert.equal(result.intent.outcome, "failed");
    assert.ok(!github.calls.some((call) => call.startsWith("createReview")));
  });
});

test("blocked repository scopes match cycle repository casing case-insensitively", async () => {
  await withEnv(async ({ store }) => {
    const mixedEvidence = evidence({
      owner: "Acme",
      repo: "Widget",
      repoFullName: "Acme/Widget",
      headRepoFullName: "Acme/Widget",
      baseRepoFullName: "Acme/Widget",
    });
    const mixedCycle = store.createCycle({
      id: "cycle-mixed-repo",
      repoFullName: "Acme/Widget",
      prNumber: 7,
      headSha: mixedEvidence.headSha,
      baseSha: mixedEvidence.baseSha,
      comparisonFingerprint: mixedEvidence.comparisonFingerprint,
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      status: "frozen",
      verdict: "approve",
      pinJson: "{}",
      resultJson: JSON.stringify(draft()),
    });
    store.recordBlockedWriteScope({
      repoFullName: "acme/widget",
      action: "review_submit_comment",
      reason: "permission_denied",
      credentialPointer: "p",
    });
    const github = fakeGithub(mixedEvidence);
    const confirmation = createPublishConfirmation(store, {
      cycle: mixedCycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-mixed-blocked",
    });
    const result = await publishReview({
      store,
      github,
      cycle: mixedCycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-mixed-blocked",
    });
    assert.equal(result.reason, "permission_denied");
    assert.equal(result.intent.outcome, "failed");
    assert.equal(github.calls.length, 0);
  });
});

test("unresolved write intents block publication across repository casing", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    store.createWriteIntent({
      id: "intent-mixed-blocker",
      cycleId: cycle.id,
      kind: "review_submit_comment",
      targetJson: JSON.stringify({
        owner: "Acme",
        repo: "Widget",
        repoFullName: "Acme/Widget",
        number: 7,
        headSha: ev.headSha,
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-mixed-blocker -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.updateWriteIntentOutcome("intent-mixed-blocker", "indeterminate");
    const github = fakeGithub(ev);
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-mixed-conflict",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-mixed-conflict",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
    assert.ok(!github.calls.some((call) => call.startsWith("createReview")));
  });
});

test("reconcileIntent fails closed on unknown intent kinds", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    store.createWriteIntent({
      id: "intent-unknown-kind",
      cycleId: cycle.id,
      kind: "mystery_action",
      targetJson: JSON.stringify({
        owner: "acme",
        repo: "widget",
        repoFullName: "acme/widget",
        number: 7,
        headSha: ev.headSha,
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-unknown-kind -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.updateWriteIntentOutcome("intent-unknown-kind", "indeterminate");
    const github = fakeGithub(ev);
    await assert.rejects(
      async () =>
        await reconcileIntent({ store, github, intentId: "intent-unknown-kind" }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "invalid_payload",
    );
    assert.ok(!github.calls.includes("searchMarker"));
  });
});

test("reconciling a not_dispatched intent without a marker clears it as failed", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    store.createWriteIntent({
      id: "intent-nd-nomarker",
      cycleId: cycle.id,
      kind: "review_submit_comment",
      targetJson: JSON.stringify({
        owner: "acme",
        repo: "widget",
        repoFullName: "acme/widget",
        number: 7,
        headSha: ev.headSha,
      }),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-nd-nomarker -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    const reconciled = await reconcileIntent({
      store,
      github: fakeGithub(ev),
      intentId: "intent-nd-nomarker",
    });
    assert.equal(reconciled.outcome, "failed");
    assert.ok(!store.listUnresolvedWriteIntents().some((intent) => intent.id === "intent-nd-nomarker"));
    const attempts = store.listWriteAttempts("intent-nd-nomarker");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome, "failed");
    assert.ok(attempts[0]?.safeDetailJson.includes("marker_not_found"));
  });
});


test("indeterminate non-thread intent without a marker stays fail-closed and blocks writes", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const target = {
      owner: "acme",
      repo: "widget",
      repoFullName: "acme/widget",
      number: 7,
      headSha: ev.headSha,
    };
    store.createWriteIntent({
      id: "intent-indeterminate-no-marker",
      cycleId: cycle.id,
      kind: "review_submit_comment",
      targetJson: JSON.stringify(target),
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "<!-- talking-cricket-intent:intent-indeterminate-no-marker -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.updateWriteIntentOutcome("intent-indeterminate-no-marker", "indeterminate");
    const github = fakeGithub(ev);
    github.markerMatches = [];
    const reconciled = await reconcileIntent({
      store,
      github,
      intentId: "intent-indeterminate-no-marker",
    });
    assert.equal(reconciled.outcome, "indeterminate");
    assert.ok(
      store
        .listUnresolvedWriteIntents()
        .some((intent) => intent.id === "intent-indeterminate-no-marker"),
    );
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-after-indeterminate-no-marker",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "intent-blocked-by-no-marker",
        }),
      (error: unknown) =>
        error instanceof PublisherError && error.code === "unresolved_write_intent",
    );
    assert.ok(!github.calls.some((call) => call.startsWith("createReview")));
  });
});

test("publisher refuses to confirm or publish non-frozen cycles", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const running = store.createCycle({
      id: "cycle-running",
      repoFullName: "acme/widget",
      prNumber: 7,
      headSha: cycle.headSha,
      baseSha: cycle.baseSha,
      comparisonFingerprint: cycle.comparisonFingerprint,
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      status: "running",
      pinJson: "{}",
    });
    const isInvalidPayload = (error: unknown): boolean =>
      error instanceof PublisherError && error.code === "invalid_payload";
    assert.throws(
      () =>
        createPublishConfirmation(store, {
          cycle: running,
          draft: draft(),
          actingPrincipal: "1:alice",
          permittedActions: ["comment"],
          id: "confirm-running",
        }),
      isInvalidPayload,
    );
    assert.throws(
      () =>
        createSimpleActionConfirmation(store, {
          cycle: running,
          kind: "pr_comment",
          body: "hello",
          actingPrincipal: "1:alice",
          id: "confirm-simple-running",
        }),
      isInvalidPayload,
    );
    assert.throws(
      () =>
        createThreadActionConfirmation(store, {
          cycle: running,
          threadNodeId: "thread-1",
          resolve: true,
          actingPrincipal: "1:alice",
          id: "confirm-thread-running",
        }),
      isInvalidPayload,
    );
    const github = fakeGithub(ev);
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle: running,
          draft: draft(),
          mode: "dry_run",
          authority: { kind: "supervised" },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
        }),
      isInvalidPayload,
    );
    await assert.rejects(
      async () =>
        await publishSimpleAction({
          store,
          github,
          cycle: running,
          mode: "dry_run",
          authority: { kind: "supervised" },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          kind: "pr_comment",
          body: "hello",
        }),
      isInvalidPayload,
    );
    await assert.rejects(
      async () =>
        await publishThreadAction({
          store,
          github,
          cycle: running,
          mode: "dry_run",
          authority: { kind: "supervised" },
          permittedActions: ["resolve_thread"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          threadNodeId: "thread-1",
          resolve: true,
        }),
      isInvalidPayload,
    );
  });
});

test("publisher rejects unsafe intent IDs before creating markers or intents", async () => {
  assert.equal(markerFor("safe_id-1"), "<!-- talking-cricket-intent:safe_id-1 -->");
  assert.throws(
    () => markerFor("bad.id"),
    (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
  );
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-unsafe-intent-id",
    });
    await assert.rejects(
      async () =>
        await publishReview({
          store,
          github,
          cycle,
          draft: draft(),
          mode: "live",
          authority: { kind: "supervised", confirmationId: confirmation.id },
          permittedActions: ["comment"],
          actingPrincipal: "1:alice",
          credentialPointer: "p",
          intentId: "unsafe.intent",
        }),
      (error: unknown) => error instanceof PublisherError && error.code === "invalid_payload",
    );
    assert.equal(store.getWriteIntent("unsafe.intent"), undefined);
    assert.equal(github.calls.length, 0);
  });
});

test("publisher rechecks blocked scopes after awaiting evidence before dispatch", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const fetchEvidence = github.fetchEvidence;
    github.fetchEvidence = async (owner, repo, number) => {
      const result = await fetchEvidence(owner, repo, number);
      store.recordBlockedWriteScope({
        repoFullName: "acme/widget",
        action: "review_submit_comment",
        reason: "permission_denied",
        credentialPointer: "p",
      });
      return result;
    };
    const confirmation = createPublishConfirmation(store, {
      cycle,
      draft: draft(),
      actingPrincipal: "1:alice",
      permittedActions: ["comment"],
      id: "confirm-post-await-block",
    });
    const result = await publishReview({
      store,
      github,
      cycle,
      draft: draft(),
      mode: "live",
      authority: { kind: "supervised", confirmationId: confirmation.id },
      permittedActions: ["comment"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      intentId: "intent-post-await-block",
    });
    assert.equal(result.reason, "permission_denied");
    assert.equal(result.intent.outcome, "failed");
    assert.ok(github.calls.includes("fetchEvidence"));
    assert.ok(!github.calls.some((call) => call.startsWith("createReview")));
  });
});

test("thread reconciliation revalidates watch authority before dispatching", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const createIntent = (id: string, watchId: string, activationId: string): void => {
      store.createWriteIntent({
        id,
        cycleId: cycle.id,
        kind: "resolve_thread",
        targetJson: JSON.stringify({
          owner: "acme",
          repo: "widget",
          repoFullName: "acme/widget",
          number: 7,
          headSha: ev.headSha,
          threadNodeId: "thread-watch",
        }),
        payloadJson: JSON.stringify({ threadNodeId: "thread-watch", resolve: true }),
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:${id} -->`,
        mode: "live",
        authorisingOriginJson: JSON.stringify({ kind: "watch", watchId, activationId }),
        actingPrincipal: "1:alice",
        credentialPointer: "p",
      });
    };
    const github = fakeGithub(ev);
    const activeWatch = createActiveWatch(store, "watch-thread-active", ["resolve_thread"]);
    createIntent("intent-thread-watch-active", activeWatch.watchId, activeWatch.activationId);
    const active = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-watch-active",
    });
    assert.equal(active.outcome, "posted");
    assert.equal(active.remoteId, "thread-watch");
    assert.ok(github.calls.some((call) => call.startsWith("resolveThread:thread-watch:true")));

    const interruptedWatch = createActiveWatch(store, "watch-thread-interrupted", [
      "resolve_thread",
    ]);
    createIntent(
      "intent-thread-watch-interrupted",
      interruptedWatch.watchId,
      interruptedWatch.activationId,
    );
    store.markActiveActivationsInterrupted("restart");
    const callCount = github.calls.length;
    const denied = await reconcileIntent({
      store,
      github,
      intentId: "intent-thread-watch-interrupted",
    });
    assert.equal(denied.outcome, "failed");
    assert.equal(github.calls.length, callCount);
    const attempts = store.listWriteAttempts("intent-thread-watch-interrupted");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome, "failed");
    assert.ok(attempts[0]?.safeDetailJson.includes("watch_inactive"));
  });
});

test("approve permission does not authorize standalone PR comments", async () => {
  await withEnv(async ({ store, cycle, ev }) => {
    const github = fakeGithub(ev);
    const denied = await publishSimpleAction({
      store,
      github,
      cycle,
      mode: "dry_run",
      authority: { kind: "supervised" },
      permittedActions: ["approve"],
      actingPrincipal: "1:alice",
      credentialPointer: "p",
      kind: "pr_comment",
      body: "comment",
      intentId: "intent-approve-only-comment",
    }).catch((error: unknown) => error);
    assert.ok(denied instanceof PublisherError);
    assert.equal(denied.code, "unsupported_action");
  });
});
