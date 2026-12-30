import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import {
  FakeProvider,
  ProviderError,
  completeGuarded,
  reportedUsage,
  type Provider,
  type ProviderResult,
  type TokenUsage,
} from "../src/providers.ts";
import { loadSkillBundle } from "../src/skills.ts";
import { comparisonFingerprintFrom, type PullEvidence } from "../src/github.ts";
import { createLogger, type Logger } from "../src/log.ts";
import {
  containsDelegatedInvestigation,
  deriveVerdict,
  evaluateEvidenceCompleteness,
  runReviewCycle,
  buildEvidenceText,
  validateReport,
  validateSynthesisDraft,
  type ReviewReport,
} from "../src/review.ts";

function evidence(): PullEvidence {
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
    title: "Fix bug",
    body: "description",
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

const fakeGithub = { fetchEvidence: async () => evidence() };

function cleanProvider(): FakeProvider {
  return new FakeProvider(
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    (request) => {
      if (request.system.includes("Evaluate whether the consolidated review")) {
        return {
          kind: "final",
          text: "{}",
          parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
          usage: reportedUsage(5, 2, 0, 7),
        };
      }
      if (request.system.includes("coordinator synthesising")) {
        return {
          kind: "final",
          text: "{}",
          parsed: { summary: "Synthesis", inlineComments: [], prComments: [] },
          usage: reportedUsage(20, 10, 0, 30),
        };
      }
      return {
        kind: "final",
        text: "{}",
        parsed: report(),
        usage: reportedUsage(10, 5, 0, 15),
      };
    },
  );
}

function report(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    assessment: "complete",
    gaps: [],
    findings: [],
    ...overrides,
  };
}

async function withReviewStore(
  name: string,
  fn: (store: Store) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), name));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner", process.pid);
    await fn(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("validateReport and validateSynthesisDraft enforce report invariants", () => {
  assert.deepEqual(validateReport(report()), report());
  assert.throws(
    () => validateReport({ assessment: "incomplete", gaps: [], findings: [] }),
    (error: unknown) => error instanceof Error && error.message.includes("gap"),
  );
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [
          {
            id: "f",
            criticality: "bad",
            title: "t",
            explanation: "e",
            implications: "i",
            minimalFix: "m",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("criticality"),
  );
  const synthesisComment = {
    path: "src/a.ts",
    line: 2,
    side: "RIGHT" as const,
    criticality: "medium" as const,
    title: "Check",
    explanation: "Why",
    implications: "Impact",
    minimalFix: "Fix it.",
  };
  assert.deepEqual(
    validateSynthesisDraft({
      summary: "ok",
      inlineComments: [synthesisComment],
    }),
    {
      summary: "ok",
      inlineComments: [synthesisComment],
      prComments: [],
    },
  );
  assert.throws(
    () =>
      validateSynthesisDraft({
        summary: "ok",
        inlineComments: [{ ...synthesisComment, path: "" }],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("path"),
  );
});

test("verdict mapping never approves confirmed blocking or incomplete assessments", () => {
  assert.deepEqual(deriveVerdict([report()]), {
    complete: true,
    blocking: false,
    verdict: "approve",
  });
  assert.deepEqual(deriveVerdict([report()], { permittedActions: ["comment"] }), {
    complete: true,
    blocking: false,
    verdict: "comment",
  });
  assert.deepEqual(deriveVerdict([report()], { permittedActions: ["comment", "approve"] }), {
    complete: true,
    blocking: false,
    verdict: "approve",
  });
  assert.deepEqual(
    deriveVerdict([
      report({
        findings: [
          {
            id: "b",
            criticality: "critical",
            title: "b",
            explanation: "e",
            implications: "i",
            minimalFix: "m",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    ]),
    { complete: true, blocking: true, verdict: "comment" },
  );
  assert.deepEqual(
    deriveVerdict([
      report({ assessment: "incomplete", gaps: ["missing test evidence"] }),
    ]),
    { complete: false, blocking: false, verdict: "comment" },
  );
});

test("review runs all N reviewers, freezes result and records model calls", async () => {
  await withReviewStore("tc-review-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.jsonSchema === undefined) throw new Error("schema missing");
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        const isReviewer = request.messages.some((message) =>
          message.content.startsWith("Pull request evidence:"),
        );
        if (isReviewer) {
          reviewerCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed: report({
              findings: [
                {
                  id: "n1",
                  criticality: "nitpick",
                  title: "nit",
                  explanation: "body",
                  implications: "none significant",
                  minimalFix: "adjust naming",
                  path: "src/a.ts",
                  line: 2,
                  side: "RIGHT",
                  evidence: ["src/a.ts:2"],
                },
              ],
            }),
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: {
            summary: "Synthesised summary",
            inlineComments: [
              {
                path: "src/a.ts",
                line: 2,
                side: "RIGHT",
                criticality: "minor",
                title: "Please check",
                explanation: "Explain the issue.",
                implications: "Impact remains.",
                minimalFix: "Apply the fix.",
              },
            ],
          },
          usage: reportedUsage(20, 10, 0, 30),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 3,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-1",
    });
    assert.equal(result.status, "frozen");
    assert.equal(reviewerCalls, 3);
    assert.equal(result.cycle.status, "frozen");
    assert.equal(result.cycle.verdict, "approve");
    assert.equal(result.result.complete, true);
    assert.equal(result.result.blocking, false);
    assert.equal(result.result.evidenceIncomplete, undefined);
    assert.equal(store.listReviewerReports("cycle-1").length, 3);
    assert.equal(store.listModelCalls("cycle-1").length, 5);
    assert.ok(provider.calls.every((call) => call.sessionId.startsWith("cycle-1:")));
  });
});

test("watch cycles without approve permission freeze complete reviews as comment", async () => {
  await withReviewStore("tc-review-watch-verdict-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    store.createWatch({
      id: "watch-comment-only",
      version: 1,
      reposJson: JSON.stringify(["acme/widget"]),
      predicateJson: JSON.stringify({ kind: "requested_reviewer" }),
      permittedActionsJson: JSON.stringify(["comment"]),
      provenanceJson: JSON.stringify({ text: "monitor" }),
      state: "active",
    });
    store.createWatchActivation({
      id: "activation-comment-only",
      watchId: "watch-comment-only",
      watchVersion: 1,
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{}",
      state: "active",
    });
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider: cleanProvider(),
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-watch-comment-only",
      watchId: "watch-comment-only",
      activationId: "activation-comment-only",
    });
    assert.equal(result.status, "frozen");
    if (result.status !== "frozen") return;
    assert.equal(result.result.complete, true);
    assert.equal(result.result.blocking, false);
    assert.equal(result.result.verdict, "comment");
    assert.equal(result.cycle.verdict, "comment");
  });
});

test("watch review freezes comment-only when watch or activation is inactive", async () => {
  await withReviewStore("tc-review-watch-inactive-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const cases = [
      { label: "watch-stopped", watchState: "stopped", activationState: "active", includeActivation: true },
      { label: "activation-stopped", watchState: "active", activationState: "stopped", includeActivation: true },
      { label: "activation-missing", watchState: "active", activationState: "active", includeActivation: false },
    ] as const;
    for (const item of cases) {
      const watchId = `watch-${item.label}`;
      const activationId = `activation-${item.label}`;
      store.createWatch({
        id: watchId,
        version: 1,
        reposJson: JSON.stringify(["acme/widget"]),
        predicateJson: JSON.stringify({ kind: "requested_reviewer" }),
        permittedActionsJson: JSON.stringify(["comment", "approve"]),
        provenanceJson: JSON.stringify({ text: "monitor" }),
        state: item.watchState,
      });
      if (item.includeActivation) {
        store.createWatchActivation({
          id: activationId,
          watchId,
          watchVersion: 1,
          ownerSession: "session-1",
          configGeneration: 1,
          profileJson: "{}",
          frontierJson: "{}",
          state: item.activationState,
        });
      }
      const result = await runReviewCycle({
        store,
        github: fakeGithub,
        provider: cleanProvider(),
        profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        apiKey: "key",
        skillBundle,
        reviewerCount: 1,
        prUrl: "https://github.com/acme/widget/pull/7",
        configGeneration: 1,
        cycleId: `cycle-inactive-${item.label}`,
        watchId,
        ...(item.includeActivation ? { activationId } : {}),
      });
      assert.equal(result.status, "frozen");
      if (result.status !== "frozen") continue;
      assert.equal(result.result.complete, true);
      assert.equal(result.result.verdict, "comment");
      assert.equal(result.cycle.verdict, "comment");
    }
  });
});

test("watch review freezes comment-only when activationId is supplied without watchId", async () => {
  await withReviewStore("tc-review-activation-only-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    store.createWatch({
      id: "watch-activation-only",
      version: 1,
      reposJson: JSON.stringify(["acme/widget"]),
      predicateJson: JSON.stringify({ kind: "requested_reviewer" }),
      permittedActionsJson: JSON.stringify(["comment", "approve"]),
      provenanceJson: JSON.stringify({ text: "monitor" }),
      state: "active",
    });
    store.createWatchActivation({
      id: "activation-only",
      watchId: "watch-activation-only",
      watchVersion: 1,
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{}",
      state: "active",
    });
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider: cleanProvider(),
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-activation-only",
      activationId: "activation-only",
    });
    assert.equal(result.status, "frozen");
    if (result.status !== "frozen") return;
    assert.equal(result.result.complete, true);
    assert.equal(result.result.verdict, "comment");
    assert.equal(result.cycle.verdict, "comment");
  });
});

test("review evidence rejection with a non-object error preserves the original failure", async () => {
  await withReviewStore("tc-review-evidence-rejection-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    for (const rejection of [null, "boom", 42] as const) {
      const activity: string[] = [];
      let caught: unknown = Symbol("not-caught");
      try {
        await runReviewCycle({
          store,
          github: {
            fetchEvidence: async () => {
              throw rejection;
            },
          },
          provider: cleanProvider(),
          profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
          apiKey: "key",
          skillBundle,
          reviewerCount: 1,
          prUrl: "https://github.com/acme/widget/pull/7",
          configGeneration: 1,
          cycleId: `cycle-evidence-rejection-${String(rejection)}`,
          onActivity: (event) => activity.push(event.kind),
        });
      } catch (error) {
        caught = error;
      }
      assert.equal(caught, rejection);
      assert.ok(activity.includes("review.failed"));
    }
  });
});

test("review logs bound feedback and draft excerpts to hashed metadata", async () => {
  await withReviewStore("tc-review-log-metadata-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (line) => lines.push(line) });
    let synthesisCalls = 0;
    let satisfactionCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          if (satisfactionCalls === 1) {
            return {
              kind: "final",
              text: "{}",
              parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
              usage: reportedUsage(5, 2, 0, 7),
            };
          }
          return {
            kind: "final",
            text: "{}",
            parsed: {
              satisfied: false,
              feedback:
                satisfactionCalls === 2
                  ? "ORDINARY_FEEDBACK_SENTINEL"
                  : "MAXROUND_FEEDBACK_SENTINEL",
              reviewerRequests: [{ slot: 1, request: "Recheck" }],
            },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          synthesisCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed: {
              summary: "Summary",
              inlineComments: [],
              prComments:
                synthesisCalls === 1
                  ? [
                      {
                        criticality: "minor",
                        title: "Delegated",
                        explanation: "Draft excerpt",
                        implications: "Impact",
                        minimalFix:
                          "DELEGATED_DRAFT_SENTINEL please investigate whether the cache is stale.",
                      },
                    ]
                  : [],
            },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-log-metadata",
      logger,
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.reason, "review_not_satisfied");
    const serialized = lines.join("");
    assert.ok(!serialized.includes("ORDINARY_FEEDBACK_SENTINEL"));
    assert.ok(!serialized.includes("MAXROUND_FEEDBACK_SENTINEL"));
    assert.ok(!serialized.includes("DELEGATED_DRAFT_SENTINEL"));
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const delegatedLog = entries.find(
      (entry) => entry.event === "review.satisfaction_delegated_investigation",
    );
    assert.ok(delegatedLog !== undefined);
    assert.equal(typeof delegatedLog.excerptChars, "number");
    assert.equal(typeof delegatedLog.excerptHash, "string");
    assert.equal("excerpt" in delegatedLog, false);
    const checkedLogs = entries.filter((entry) => entry.event === "review.satisfaction_checked");
    assert.equal(checkedLogs.length, 3);
    for (const entry of checkedLogs) {
      assert.equal(typeof entry.feedbackChars, "number");
      assert.equal(typeof entry.feedbackHash, "string");
      assert.equal("feedback" in entry, false);
    }
    const followupLogs = entries.filter((entry) => entry.event === "review.followup_requested");
    assert.equal(followupLogs.length, 2);
    for (const entry of followupLogs) {
      assert.equal(typeof entry.feedbackChars, "number");
      assert.equal(typeof entry.feedbackHash, "string");
      assert.equal("feedback" in entry, false);
    }
    const notSatisfied = entries.find((entry) => entry.event === "review.not_satisfied");
    assert.ok(notSatisfied !== undefined);
    assert.equal(typeof notSatisfied.feedbackChars, "number");
    assert.equal(typeof notSatisfied.feedbackHash, "string");
    assert.equal("feedback" in notSatisfied, false);
  });
});

test("accepted report persistence failures surface review_error without invalid report rows", async () => {
  await withReviewStore("tc-review-persist-error-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    store.addReviewerReport = (() => {
      throw new Error("simulated accepted report persistence failure");
    }) as typeof store.addReviewerReport;
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider: cleanProvider(),
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-persist-error",
    });
    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.reason, "review_error");
    assert.equal(result.cycle.status, "failed");
    assert.equal(result.cycle.verdict, null);
    assert.ok(result.cycle.resultJson?.includes("review_error"));
    assert.equal(store.listReviewerReports("cycle-persist-error").length, 0);
  });
});

test("missing or invalid reviewer report leaves cycle unconverged and skips synthesis", async () => {
  await withReviewStore("tc-review-unconverged-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let calls = 0;
    const provider = new FakeProvider(
      { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      (_request, _apiKey, sessionId) => {
        calls += 1;
        if (sessionId.includes(":reviewer:2:")) {
          return {
            kind: "transport_error",
            message: "boom",
            usage: reportedUsage(0, 0, 0, 0),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 3,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-u",
    });
    assert.equal(result.status, "unconverged");
    assert.equal(result.cycle.status, "unconverged");
    assert.equal(result.cycle.verdict, null);
    assert.equal(calls, 5);
    const storedReports = store.listReviewerReports("cycle-u");
    assert.equal(storedReports.filter((r) => r.status === "accepted").length, 2);
    assert.equal(storedReports.filter((r) => r.status === "failed").length, 1);
    assert.equal(storedReports.find((r) => r.slot === 2)?.status, "failed");
  });
});


test("review findings and synthesis require five-point criticality and full comment detail", () => {
  const finding = validateReport({
    assessment: "complete",
    gaps: [],
    findings: [
      {
        id: "f1",
        criticality: "important",
        title: "Validate input",
        explanation: "Input is parsed without validation.",
        implications: "Malformed requests fail late.",
        minimalFix: "Validate before parsing.",
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
        evidence: ["src/a.ts:2"],
      },
    ],
  });
  const [first] = finding.findings;
  assert.equal(first?.criticality, "important");
  assert.equal(first?.explanation, "Input is parsed without validation.");
  assert.equal(first?.implications, "Malformed requests fail late.");
  assert.equal(first?.minimalFix, "Validate before parsing.");
  assert.throws(
    () =>
      validateSynthesisDraft({
        summary: "Summary",
        inlineComments: [
          {
            path: "src/a.ts",
            line: 2,
            side: "RIGHT",
            criticality: "medium",
            title: "Missing detail",
            explanation: "Explain",
            implications: "Impact",
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("minimalFix"),
  );
  assert.throws(
    () =>
      validateSynthesisDraft({
        summary: "Summary",
        inlineComments: [
          {
            path: "src/a.ts",
            line: 2,
            side: "RIGHT",
            criticality: "not-a-level",
            title: "Bad",
            explanation: "Explain",
            implications: "Impact",
            minimalFix: "Fix",
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("criticality"),
  );
});


test("review evidence text includes CI failures, annotations and job log reasons", () => {
  const text = buildEvidenceText({
    owner: "acme",
    repo: "widget",
    repoFullName: "acme/widget",
    number: 7,
    title: "Bump dependency",
    body: "description",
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
    files: [],
    filesComplete: true,
    issueComments: [],
    reviewComments: [],
    reviews: [],
    discussionComplete: true,
    comparisonFingerprint: "fp",
    fetchedAt: 1,
    ci: {
      status: "available",
      totalCount: 2,
      passedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      complete: true,
      checkRuns: [
        {
          id: "55",
          name: "CI / test",
          status: "completed",
          conclusion: "failure",
          annotationsComplete: true,
          annotations: Array.from({ length: 12 }, (_, index) => ({
            annotationLevel: "failure",
            path: "src/a.ts",
            startLine: index + 1,
            message: `compile error ${index + 1}`,
          })),
          log: { status: "available", excerpt: "##[error]compile error: missing symbol" },
        },
      ],
      statuses: [{ context: "ci/build", state: "failure", description: "unit tests failed" }],
      statusesComplete: true,
    },
  });
  assert.ok(text.includes("CI checks and commit statuses:"));
  assert.ok(text.includes("1 failed"));
  assert.ok(text.includes("CI / test"));
  assert.ok(text.includes("compile error: missing symbol"));
  assert.ok(text.includes("... (+2 more annotations)"));
  assert.ok(text.includes("ci/build: failure"));
});

test("coordinator follow-up requests revise targeted reviewer reports and re-synthesise", async () => {
  await withReviewStore("tc-review-followup-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    let synthesisCalls = 0;
    let satisfactionCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          if (satisfactionCalls === 1) {
            return {
              kind: "final",
              text: "{}",
              parsed: {
                satisfied: false,
                feedback: "Reviewer 2 must re-check the CI failure.",
                reviewerRequests: [{ slot: 2, request: "Verify the failed CI log reason." }],
              },
              usage: reportedUsage(5, 2, 0, 7),
            };
          }
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          synthesisCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed: {
              summary: `Synthesis round ${synthesisCalls}`,
              inlineComments: [],
              prComments: [],
            },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        const content = request.messages[0]?.content ?? "";
        const isFollowup = content.includes("Specific follow-up request:");
        return {
          kind: "final",
          text: "{}",
          parsed: report({
            ...(isFollowup ? { assessment: "incomplete", gaps: ["follow-up applied"] } : {}),
          }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const events: Array<{ kind: string; round?: number; slots?: readonly number[] }> = [];
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 2,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-followup",
      onActivity: (event) => events.push(event),
    });
    assert.equal(result.status, "frozen");
    assert.equal(reviewerCalls, 3);
    assert.equal(synthesisCalls, 2);
    assert.equal(satisfactionCalls, 2);
    assert.equal(result.result?.followupRounds, 1);
    const followupEvent = events.find((event) => event.kind === "review.followup_requested");
    assert.deepEqual(followupEvent?.slots, [2]);
    assert.ok(events.some((event) => event.kind === "review.satisfaction_checked"));
    const reports = store.listReviewerReports("cycle-followup");
    assert.equal(reports.length, 2);
    assert.equal(reports.find((entry) => entry.slot === 2)?.status, "accepted");
    assert.ok(provider.calls.some((call) => call.sessionId.includes(":reviewer:2:round:1:")));
    assert.ok(store.listModelCalls("cycle-followup").some((call) => call.attempt_no === 2));
  });
});


test("failed reviewer report persistence failures surface review_error without follow-up", async () => {
  await withReviewStore("tc-review-report-insert-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Synthesis", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        if (reviewerCalls === 1) throw new Error("simulated reviewer transport failure");
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const originalAdd = store.addReviewerReport.bind(store);
    let failed = false;
    store.addReviewerReport = ((...args: Parameters<typeof store.addReviewerReport>) => {
      if (!failed) {
        failed = true;
        throw new Error("simulated round-zero report insert failure");
      }
      return originalAdd(...args);
    }) as typeof store.addReviewerReport;
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-report-insert",
    });
    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.reason, "review_error");
    assert.equal(result.cycle.status, "failed");
    assert.equal(result.cycle.verdict, null);
    assert.ok(result.cycle.resultJson?.includes("review_error"));
    assert.equal(store.listReviewerReports("cycle-report-insert").length, 0);
    assert.equal(
      provider.calls.some((call) => call.sessionId.includes(":synthesis:")),
      false,
    );
  });
});


test("reviewer slots finish before a sibling persistence failure fails the cycle", async () => {
  await withReviewStore("tc-review-sibling-settle-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let markSlot2Started = (): void => undefined;
    const slot2Started = new Promise<void>((resolve) => {
      markSlot2Started = resolve;
    });
    let releaseSlot2 = (): void => undefined;
    const slot2Gate = new Promise<void>((resolve) => {
      releaseSlot2 = resolve;
    });
    let markSlot1PersistFailed = (): void => undefined;
    const slot1PersistFailed = new Promise<void>((resolve) => {
      markSlot1PersistFailed = resolve;
    });
    const originalAdd = store.addReviewerReport.bind(store);
    store.addReviewerReport = ((cycleId, slot, status, reportJson, usageJson) => {
      if (slot === 1) {
        markSlot1PersistFailed();
        throw new Error("simulated slot 1 persistence failure");
      }
      return originalAdd(cycleId, slot, status, reportJson, usageJson);
    }) as typeof store.addReviewerReport;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      async (request, _apiKey, sessionId) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Synthesis", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        if (sessionId.includes(":reviewer:2:")) {
          markSlot2Started();
          await slot2Gate;
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const runPromise = runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 2,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-sibling-settle",
    });
    await slot2Started;
    await slot1PersistFailed;
    const pending = await Promise.race([
      runPromise,
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25)),
    ]);
    assert.equal(pending, "pending");
    releaseSlot2();
    const result = await runPromise;
    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.reason, "review_error");
    assert.ok(
      store
        .listReviewerReports("cycle-sibling-settle")
        .some((entry) => entry.slot === 2 && entry.status === "accepted"),
    );
  });
});

test("compaction usage callbacks persist model calls and surface store failures", async () => {
  await withReviewStore("tc-review-compaction-usage-", async (store) => {
    const profile = { provider: "opencode-go" as const, model: "deepseek-v4.1-flash" as const };
    store.createCycle({
      id: "cycle-compaction-usage",
      repoFullName: "acme/widget",
      prNumber: 7,
      headSha: "head",
      baseSha: "base",
      comparisonFingerprint: "fp",
      profileJson: JSON.stringify(profile),
      configGeneration: 1,
      executionEpoch: "exec",
      contextEpoch: "ctx",
      contextRevision: 0,
      status: "running",
      pinJson: "{}",
    });
    const provider: Provider = {
      capabilities: {
        provider: "opencode-go",
        apiFamily: "openai-completions",
        endpoint: "https://example.invalid",
        model: "small-model",
        effort: "",
        contextWindow: 2700,
        maxOutputTokens: 100,
        adapterContractVersion: "1",
        strictSchemaRequired: true,
        requiresReasoningReplay: false,
      },
      async complete(request): Promise<ProviderResult> {
        if (request.system.includes("Summarise the older conversation")) {
          return {
            kind: "final",
            text: "short checkpoint",
            parsed: undefined,
            usage: reportedUsage(3, 4, 0, 7),
          };
        }
        return { kind: "final", text: "final", parsed: undefined, usage: reportedUsage(1, 1, 0, 2) };
      },
    };
    const request = {
      profile,
      system: "sys",
      messages: [
        { role: "user" as const, content: "a".repeat(600) },
        { role: "assistant" as const, content: "b".repeat(600) },
        { role: "user" as const, content: "r".repeat(600) },
        { role: "assistant" as const, content: "s".repeat(600) },
      ],
    };
    const recordUsage = (usage: TokenUsage): void => {
      store.recordModelCall({
        cycleId: "cycle-compaction-usage",
        profileJson: JSON.stringify(profile),
        apiFamily: provider.capabilities.apiFamily,
        adapterContractVersion: provider.capabilities.adapterContractVersion,
        executionEpoch: "exec",
        contextEpoch: "ctx",
        contextRevision: 0,
        attemptNo: 1,
        outcome: "compacted",
        usageJson: JSON.stringify(usage),
      });
    };
    const result = await completeGuarded(provider, request, "key", "session-ledger", undefined, {
      onCompactionUsage: recordUsage,
    });
    assert.equal(result.kind, "final");
    const rows = store.listModelCalls("cycle-compaction-usage");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.outcome, "compacted");
    assert.equal(rows[0]?.reviewer_slot, null);
    store.recordModelCall = (() => {
      throw new Error("simulated compaction ledger failure");
    }) as typeof store.recordModelCall;
    await assert.rejects(
      async () =>
        await completeGuarded(provider, request, "key", "session-ledger-fail", undefined, {
          onCompactionUsage: recordUsage,
        }),
      /simulated compaction ledger failure/,
    );
  });
});

test("delegating investigation comments are detected and rejected through coordinator follow-up", async () => {
  assert.equal(
    containsDelegatedInvestigation({
      minimalFix:
        "If it reproduces, investigate and fix the race, or quarantine it and rerun the checks.",
    }),
    true,
  );
  assert.equal(
    containsDelegatedInvestigation({
      explanation: "The added line dereferences a null value after the guard.",
      minimalFix: "Guard the nullable value before use.",
    }),
    false,
  );

  await withReviewStore("tc-review-investigation-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    let synthesisCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          synthesisCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed: {
              summary: "Synthesis",
              inlineComments: [
                {
                  path: "src/a.ts",
                  line: 2,
                  side: "RIGHT",
                  criticality: "important",
                  title: "CI failure",
                  explanation: "The CI job failed.",
                  implications: "CI remains red.",
                  minimalFix:
                    synthesisCalls === 1
                      ? "If it reproduces, investigate and fix the race."
                      : "The log shows clang 14 but Scala Native 0.5.14 requires clang 15; install clang 15 in CI.",
                },
              ],
              prComments: [],
            },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const events: Array<{ kind: string; feedback?: string }> = [];
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-delegated",
      onActivity: (event) => events.push(event),
    });
    assert.equal(result.status, "frozen");
    assert.equal(result.result?.followupRounds, 1);
    assert.equal(reviewerCalls, 2);
    assert.equal(synthesisCalls, 2);
    const followup = events.find((event) => event.kind === "review.followup_requested");
    assert.ok(followup?.feedback?.includes("delegates investigation"));
  });
});


test("coordinator requests a follow-up report when a reviewer report is invalid", async () => {
  await withReviewStore("tc-review-invalid-repair-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let slot2Attempts = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request, _apiKey, sessionId) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        if (sessionId.includes(":reviewer:2:")) {
          slot2Attempts += 1;
          if (slot2Attempts === 1) {
            return {
              kind: "final",
              text: "{}",
              parsed: {
                assessment: "complete",
                gaps: [],
                findings: [
                  {
                    id: "bad",
                    criticality: "minor",
                    title: "Broken",
                    explanation: "Missing path",
                    implications: "None",
                    minimalFix: "Fix",
                    path: "",
                    evidence: ["src/a.ts:2"],
                  },
                ],
              },
              usage: reportedUsage(10, 5, 0, 15),
            };
          }
          const followupContent = request.messages[0]?.content ?? "";
          assert.ok(followupContent.includes("failed validation"));
          assert.ok(followupContent.includes("finding path must be a non-empty string"));
          assert.ok(followupContent.includes("\"title\":\"Broken\""));
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report(),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const events: Array<{ kind: string; round?: number; slots?: readonly number[] }> = [];
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 2,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-repair",
      onActivity: (event) => events.push(event),
    });
    assert.equal(result.status, "frozen");
    assert.equal(slot2Attempts, 2);
    assert.equal(result.result?.followupRounds, 1);
    const followup = events.find((event) => event.kind === "review.followup_requested");
    assert.deepEqual(followup?.slots, [2]);
    assert.equal(followup?.round, 1);
    const reports = store.listReviewerReports("cycle-repair");
    assert.equal(reports.length, 2);
    assert.equal(reports.find((r) => r.slot === 2)?.status, "accepted");
    assert.ok(provider.calls.some((call) => call.sessionId.includes(":reviewer:2:round:1:")));
    assert.ok(store.listModelCalls("cycle-repair").some((call) => call.reviewer_slot === 2 && call.attempt_no === 2));
  });
});


test("report validation rejects complete-with-gaps and missing new fields while keeping legacy fallback", () => {
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: ["CI logs unavailable"],
        findings: [],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("empty gaps"),
  );
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [
          {
            id: "f1",
            criticality: "minor",
            title: "Missing details",
            explanation: "Explain",
            minimalFix: "Fix",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("implications"),
  );
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [
          {
            id: "f1",
            criticality: "minor",
            title: "Missing details",
            explanation: "Explain",
            implications: "Impact",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("minimalFix"),
  );
  const legacy = validateReport({
    assessment: "complete",
    gaps: [],
    findings: [
      {
        id: "legacy",
        severity: "blocker",
        title: "Legacy",
        body: "Old body shape",
        evidence: ["src/a.ts:2"],
      },
    ],
  }, { allowLegacy: true });
  assert.equal(legacy.findings[0]?.criticality, "critical");
  assert.equal(legacy.findings[0]?.explanation, "Old body shape");
  assert.ok(legacy.findings[0]?.minimalFix.includes("No minimal fix"));
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [
          {
            id: "mixed",
            criticality: "important",
            severity: "blocker",
            title: "Mixed shape",
            explanation: "Explain",
            implications: "Impact",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("minimalFix"),
  );
});

test("delegated-investigation guard flags delegation cues but not concrete code fixes or descriptions", () => {
  for (const text of [
    "If it reproduces, investigate and fix the race.",
    "A reviewer should investigate why the cache is empty.",
    "A reviewer should determine whether the cause is real.",
    "A developer should reproduce the failure to discover the cause.",
    "Please investigate the failing job before merging.",
    "Investigate why the queue stalls.",
  ]) {
    assert.equal(containsDelegatedInvestigation({ minimalFix: text }), true, text);
  }
  for (const text of [
    "The handler does not check whether the token has expired.",
    "No code path investigates this error.",
    "The parser should check whether the input is empty before indexing.",
    "The handler must determine whether the user owns the resource.",
    "The code needs to investigate the failure path.",
    "Check whether the input is empty before parsing.",
    "Please check whether the input is empty before parsing.",
    "You should determine whether the value is null before dereferencing it.",
    "You must reproduce the failure in a unit test before fixing it.",
    "Reproduce the failure in a unit test and fix the null check.",
    "Please reproduce the failure in a unit test.",
    "Determine whether the map is bounded before merging.",
  ]) {
    assert.equal(containsDelegatedInvestigation({ minimalFix: text }), false, text);
  }
});
test("malformed satisfaction decisions fail the cycle explicitly", async () => {
  await withReviewStore("tc-review-satisfaction-invalid-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "not empty", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return { kind: "final", text: "{}", parsed: report(), usage: reportedUsage(10, 5, 0, 15) };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-satisfaction-invalid",
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.reason, "satisfaction_invalid");
    assert.equal(result.cycle.status, "failed");
  });
});

test("unsatisfied reviews stop after the bounded follow-up rounds", async () => {
  await withReviewStore("tc-review-not-satisfied-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    let satisfactionCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed: {
              satisfied: false,
              feedback: "Still not good enough.",
              reviewerRequests: [{ slot: 1, request: "Improve the finding." }],
            },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        return { kind: "final", text: "{}", parsed: report(), usage: reportedUsage(10, 5, 0, 15) };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-not-satisfied",
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.reason, "review_not_satisfied");
    assert.equal(reviewerCalls, 3);
    assert.equal(satisfactionCalls, 3);
  });
});


test("critical synthesis comments force comment verdict even when reviewer reports are non-blocking", async () => {
  await withReviewStore("tc-review-critical-synthesis-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: {
              summary: "Summary",
              inlineComments: [
                {
                  path: "src/a.ts",
                  line: 2,
                  side: "RIGHT",
                  criticality: "critical",
                  title: "Raised to critical",
                  explanation: "This is blocking after consolidation.",
                  implications: "Merge would break production.",
                  minimalFix: "Fix before merging.",
                },
              ],
              prComments: [],
            },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({
            findings: [
              {
                id: "f1",
                criticality: "important",
                title: "Important only",
                explanation: "Reviewer rated important.",
                implications: "Impact",
                minimalFix: "Fix",
                evidence: ["src/a.ts:2"],
              },
            ],
          }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-critical-synthesis",
    });
    assert.equal(result.status, "frozen");
    if (result.status !== "frozen") return;
    assert.equal(result.result.blocking, true);
    assert.equal(result.result.verdict, "comment");
    assert.equal(result.cycle.verdict, "comment");
  });
});


test("satisfaction decision may omit reviewerRequests when satisfied", async () => {
  await withReviewStore("tc-review-satisfaction-omit-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "" },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return { kind: "final", text: "{}", parsed: report(), usage: reportedUsage(10, 5, 0, 15) };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-satisfaction-omit",
    });
    assert.equal(result.status, "frozen");
  });
});


test("runReviewCycle rejects invalid reviewer counts at the engine boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-review-count-"));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner", process.pid);
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      () => ({ kind: "final", text: "{}", parsed: report(), usage: reportedUsage(1, 1, 0, 2) }),
    );
    for (const reviewerCount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(
        () =>
          runReviewCycle({
            store,
            github: fakeGithub,
            provider,
            profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
            apiKey: "key",
            skillBundle,
            reviewerCount,
            prUrl: "https://github.com/acme/widget/pull/7",
            configGeneration: 1,
            cycleId: `cycle-bad-count-${reviewerCount}`,
          }),
        (error: unknown) => error instanceof Error && error.message.includes("reviewerCount"),
      );
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsatisfied satisfaction decisions may omit reviewerRequests", async () => {
  await withReviewStore("tc-review-unsatisfied-omit", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let satisfactionCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed:
              satisfactionCalls === 1
                ? { satisfied: false, feedback: "Add more evidence." }
                : { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return { kind: "final", text: "{}", parsed: report(), usage: reportedUsage(10, 5, 0, 15) };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-unsatisfied-omit",
    });
    assert.equal(result.status, "frozen");
  });
});


test("report validation rejects findings without evidence strings", () => {
  for (const evidence of [[], ["   "], [1]]) {
    assert.throws(
      () =>
        validateReport({
          assessment: "complete",
          gaps: [],
          findings: [
            {
              id: "f",
              criticality: "minor",
              title: "No evidence",
              explanation: "Explain",
              implications: "Impact",
              minimalFix: "Fix",
              evidence,
            },
          ],
        }),
      (error: unknown) => error instanceof Error && error.message.includes("evidence"),
    );
  }
});


test("in-progress check runs do not claim log budget exhaustion", () => {
  const text = buildEvidenceText({
    ...evidence(),
    ci: {
      status: "available",
      totalCount: 1,
      passedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      pendingCount: 1,
      skippedCount: 0,
      complete: true,
      statusesComplete: true,
      statuses: [],
      checkRuns: [
        {
          id: "1",
          name: "CI / pending",
          status: "in_progress",
          conclusion: null,
          annotations: [],
          annotationsComplete: true,
          log: { status: "not_attempted" },
        },
      ],
    },
  });
  assert.ok(text.includes("CI / pending"));
  assert.ok(!text.includes("log budget exhausted"));
});


test("report validation rejects whitespace-only finding paths", () => {
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [
          {
            id: "f",
            criticality: "minor",
            title: "Whitespace path",
            explanation: "Explain",
            implications: "Impact",
            minimalFix: "Fix",
            path: "   ",
            evidence: ["src/a.ts:2"],
          },
        ],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("path"),
  );
});


test("report and synthesis validation trim surrounding path whitespace", () => {
  const report = validateReport({
    assessment: "complete",
    gaps: [],
    findings: [
      {
        id: "f",
        criticality: "minor",
        title: "Padded path",
        explanation: "Explain",
        implications: "Impact",
        minimalFix: "Fix",
        path: "  src/a.ts  ",
        line: 2,
        side: "RIGHT",
        evidence: ["src/a.ts:2"],
      },
    ],
  });
  assert.equal(report.findings[0]?.path, "src/a.ts");
  const draft = validateSynthesisDraft({
    summary: "  Summary  ",
    inlineComments: [
      {
        path: "  src/a.ts  ",
        line: 2,
        side: "RIGHT",
        criticality: "minor",
        title: "Padded",
        explanation: "Explain",
        implications: "Impact",
        minimalFix: "Fix",
      },
    ],
    prComments: [],
  });
  assert.equal(draft.summary, "Summary");
  assert.equal(draft.inlineComments[0]?.path, "src/a.ts");
});


test("synthesis draft validation rejects explicit null prComments", () => {
  assert.throws(
    () =>
      validateSynthesisDraft({
        summary: "Summary",
        inlineComments: [],
        prComments: null,
      }),
    (error: unknown) => error instanceof Error && error.message.includes("prComments"),
  );
});


test("fresh report validation rejects legacy-only shapes unless legacy reading is enabled", () => {
  const legacyRaw = {
    assessment: "complete",
    gaps: [],
    findings: [
      {
        id: "legacy",
        severity: "blocker",
        title: "Legacy",
        body: "Old body shape",
        evidence: ["src/a.ts:2"],
      },
    ],
  };
  assert.throws(
    () => validateReport(legacyRaw),
    (error: unknown) => error instanceof Error && error.message.includes("criticality"),
  );
  assert.equal(
    validateReport(legacyRaw, { allowLegacy: true }).findings[0]?.criticality,
    "critical",
  );
});


test("legacy report reading normalizes historical complete-with-gaps reports", () => {
  const report = validateReport(
    {
      assessment: "complete",
      gaps: ["old gap"],
      findings: [
        {
          id: "legacy",
          severity: "blocker",
          title: "Legacy",
          body: "Old body",
          evidence: ["src/a.ts:2"],
        },
      ],
    },
    { allowLegacy: true },
  );
  assert.equal(report.assessment, "complete");
  assert.deepEqual(report.gaps, []);
  assert.equal(report.findings[0]?.criticality, "critical");
});


test("fresh report validation does not map legacy severity without allowLegacy", () => {
  const raw = {
    assessment: "complete",
    gaps: [],
    findings: [
      {
        id: "f",
        severity: "blocker",
        title: "Fresh severity",
        explanation: "Explain",
        implications: "Impact",
        minimalFix: "Fix",
        evidence: ["src/a.ts:2"],
      },
    ],
  };
  assert.throws(
    () => validateReport(raw),
    (error: unknown) => error instanceof Error && error.message.includes("criticality"),
  );
  assert.equal(
    validateReport(raw, { allowLegacy: true }).findings[0]?.criticality,
    "critical",
  );
});


test("follow-up invalid primitive does not replace reviewer previous accepted report", async () => {
  await withReviewStore("tc-review-null-followup", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let satisfactionCalls = 0;
    let reviewerCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed:
              satisfactionCalls === 1
                ? { satisfied: false, feedback: "Recheck.", reviewerRequests: [{ slot: 1, request: "Recheck" }] }
                : { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        if (reviewerCalls === 1) {
          return {
            kind: "final",
            text: "{}",
            parsed: report({ findings: [] }),
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        if (reviewerCalls === 2) {
          return {
            kind: "final",
            text: "null",
            parsed: null,
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-null-followup",
    });
    assert.equal(result.status, "frozen");
    const followups = provider.calls.filter((call) =>
      call.request.system.includes("follow-up round"),
    );
    assert.ok(followups.length >= 1);
    for (const call of followups) {
      if (call.request.messages.some((message) => message.content.includes("Your previous report"))) {
        assert.ok(!call.request.messages.some((message) => message.content.includes("Your previous report (JSON):\nnull")));
      }
    }
  });
});


test("legacy report validation permits historical empty evidence arrays", () => {
  const report = validateReport(
    {
      assessment: "complete",
      gaps: [],
      findings: [
        {
          id: "old",
          severity: "minor",
          title: "Old",
          body: "Body",
          evidence: [],
        },
      ],
    },
    { allowLegacy: true },
  );
  assert.deepEqual(report.findings[0]?.evidence, []);
  assert.equal(report.findings[0]?.criticality, "minor");
});


test("evidence text labels base SHA honestly as not a computed merge base", () => {
  const text = buildEvidenceText({ ...evidence(), mergeBaseSha: "base-sha-value" });
  assert.ok(text.includes("Base SHA (merge base not computed): base-sha-value"));
  assert.ok(!text.includes("Merge base SHA:"));
  assert.equal(text.split("\n").filter((line) => line.startsWith("Base SHA:")).length, 0);
});

test("provider rejection during synthesis finishes the cycle as failed", async () => {
  await withReviewStore("tc-review-provider-throw-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        const isReviewer = request.messages.some((message) =>
          message.content.startsWith("Pull request evidence:"),
        );
        if (isReviewer) {
          return {
            kind: "final",
            text: "{}",
            parsed: report(),
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        throw new Error("provider rejected synthesis");
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-provider-throw",
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.reason, "synthesis_failed");
    assert.equal(store.getCycle("cycle-provider-throw")?.status, "failed");
  });
});

test("follow-up malformed object does not replace the last accepted previous report", async () => {
  await withReviewStore("tc-review-malformed-object-followup", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    let satisfactionCalls = 0;
    let reviewerCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          satisfactionCalls += 1;
          return {
            kind: "final",
            text: "{}",
            parsed:
              satisfactionCalls === 1
                ? {
                    satisfied: false,
                    feedback: "Recheck.",
                    reviewerRequests: [{ slot: 1, request: "Recheck" }],
                  }
                : { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        reviewerCalls += 1;
        if (reviewerCalls === 2) {
          return {
            kind: "final",
            text: "{}",
            parsed: {
              assessment: "complete",
              gaps: [],
              findings: [{ id: "raw-invalid" }],
            },
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-malformed-object-followup",
    });
    assert.equal(result.status, "frozen");
    const followups = provider.calls.filter((call) =>
      call.request.system.includes("follow-up round"),
    );
    assert.ok(followups.length >= 2);
    for (const call of followups) {
      for (const message of call.request.messages) {
        assert.ok(!message.content.includes("raw-invalid"));
      }
    }
  });
});

test("incomplete files, discussion or CI evidence cannot freeze a complete approve result", async () => {
  await withReviewStore("tc-review-incomplete-evidence", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const cases: Array<[string, Partial<PullEvidence>]> = [
      ["files", { filesComplete: false }],
      ["discussion", { discussionComplete: false }],
      ["ci", { ci: { status: "unavailable", error: "permission_denied" } }],
    ];
    for (const [label, overrides] of cases) {
      const github = { fetchEvidence: async () => ({ ...evidence(), ...overrides }) };
      const result = await runReviewCycle({
        store,
        github,
        provider,
        profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        apiKey: "key",
        skillBundle,
        reviewerCount: 1,
        prUrl: "https://github.com/acme/widget/pull/7",
        configGeneration: 1,
        cycleId: `cycle-incomplete-${label}`,
      });
      assert.equal(result.status, "frozen");
      if (result.status !== "frozen") continue;
      assert.equal(result.result.complete, false);
      assert.equal(result.cycle.verdict, "comment");
      assert.equal(result.result.verdict, "comment");
    }
  });
});

test("deriveVerdict keeps incomplete evidence comment-only", () => {
  assert.deepEqual(deriveVerdict([report()], { evidenceComplete: false }), {
    complete: false,
    blocking: false,
    verdict: "comment",
  });
});

test("provider thrown errors keep their message in logs and failed cycle detail", async () => {
  await withReviewStore("tc-review-provider-message", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const entries: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error(event, fields) {
        entries.push({ event, ...(fields === undefined ? {} : { fields }) });
      },
      child() {
        return logger;
      },
    };
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          throw new Error("custom synthesis explosion");
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-provider-message",
      logger,
    });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.reason, "synthesis_failed");
    assert.ok(
      entries.some(
        (entry) =>
          entry.event === "review.provider_call_threw" &&
          String(entry.fields?.errorMessage ?? "").includes("custom synthesis explosion"),
      ),
    );
    assert.ok(
      store.getCycle("cycle-provider-message")?.resultJson?.includes("custom synthesis explosion"),
    );
  });
});


test("CI annotation and log gaps make evidence incomplete and block approval", async () => {
  const partialCi = {
    status: "available" as const,
    totalCount: 3,
    passedCount: 0,
    failedCount: 3,
    cancelledCount: 0,
    pendingCount: 0,
    skippedCount: 0,
    complete: true,
    statusesComplete: true,
    statuses: [],
    checkRuns: [
      {
        id: "ann-error",
        name: "annotation error",
        status: "completed",
        conclusion: "failure",
        annotations: [],
        annotationsComplete: false,
        annotationError: "permission_denied",
        log: { status: "unavailable" as const, error: "permission_denied" },
      },
      {
        id: "ann-truncated",
        name: "annotation truncated",
        status: "completed",
        conclusion: "failure",
        annotations: [],
        annotationsComplete: false,
        log: { status: "available" as const, excerpt: "failure log" },
      },
      {
        id: "log-budget",
        name: "log budget",
        status: "completed",
        conclusion: "failure",
        annotations: [],
        annotationsComplete: true,
        log: { status: "not_attempted" as const },
      },
    ],
  };
  const partialEvidence = { ...evidence(), ci: partialCi };
  const completeness = evaluateEvidenceCompleteness(partialEvidence);
  assert.equal(completeness.complete, false);
  for (const reason of [
    "annotation_error:ann-error",
    "log_unavailable:ann-error",
    "annotation_incomplete:ann-truncated",
    "log_not_attempted:log-budget",
  ]) {
    assert.ok(completeness.reasons.includes(reason), JSON.stringify(completeness.reasons));
  }
  assert.deepEqual(
    deriveVerdict([report()], { evidenceComplete: completeness.complete }),
    { complete: false, blocking: false, verdict: "comment" },
  );

  await withReviewStore("tc-review-ci-gaps-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: { fetchEvidence: async () => partialEvidence },
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-ci-gaps",
    });
    assert.equal(result.status, "frozen");
    if (result.status !== "frozen") return;
    assert.equal(result.result.complete, false);
    assert.equal(result.result.verdict, "comment");
    assert.equal(result.cycle.verdict, "comment");
    for (const reason of [
      "annotation_error:ann-error",
      "log_unavailable:ann-error",
      "annotation_incomplete:ann-truncated",
      "log_not_attempted:log-budget",
    ]) {
      assert.ok(result.result.evidenceIncomplete?.includes(reason), JSON.stringify(result.result));
    }
    const persisted = JSON.parse(result.cycle.resultJson ?? "{}") as Record<string, unknown>;
    assert.deepEqual(persisted.evidenceIncomplete, result.result.evidenceIncomplete);
  });
});

test("pending CI checks and commit statuses keep evidence incomplete and verdict comment-only", () => {
  const pendingEvidence: PullEvidence = {
    ...evidence(),
    ci: {
      status: "available",
      totalCount: 2,
      passedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      pendingCount: 1,
      skippedCount: 0,
      complete: true,
      statusesComplete: true,
      statuses: [{ context: "ci/pending", state: "pending" }],
      checkRuns: [
        {
          id: "pending-1",
          name: "CI / pending",
          status: "in_progress",
          conclusion: null,
          annotations: [],
          annotationsComplete: true,
          log: { status: "not_attempted" },
        },
      ],
    },
  };
  const completeness = evaluateEvidenceCompleteness(pendingEvidence);
  assert.equal(completeness.complete, false);
  assert.ok(completeness.reasons.includes("check_pending:pending-1"));
  assert.ok(completeness.reasons.includes("status_pending:ci/pending"));
  assert.deepEqual(deriveVerdict([report()], { evidenceComplete: completeness.complete }), {
    complete: false,
    blocking: false,
    verdict: "comment",
  });
});

test("deriveVerdict never approves an empty report list", () => {
  assert.deepEqual(deriveVerdict([]), {
    complete: false,
    blocking: false,
    verdict: "comment",
  });
});

test("evidence_fetched activity bounds fileNames while reporting total files", async () => {
  await withReviewStore("tc-review-activity-bound-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const base = evidence();
    const files = Array.from({ length: 25 }, (_, index) => ({
      filename: `src/file-${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -1 +1 @@\n-old\n+new",
    }));
    const manyFilesEvidence: PullEvidence = {
      ...base,
      files,
      comparisonFingerprint: comparisonFingerprintFrom({
        baseSha: base.baseSha,
        headSha: base.headSha,
        files,
      }),
    };
    const events: Array<{ readonly kind: string; readonly fileNames?: readonly string[]; readonly files?: number }> = [];
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { satisfied: true, feedback: "", reviewerRequests: [] },
            usage: reportedUsage(5, 2, 0, 7),
          };
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: { fetchEvidence: async () => manyFilesEvidence },
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-activity-bound",
      onActivity: (event) => {
        if (event.kind === "review.evidence_fetched") {
          events.push({
            kind: event.kind,
            fileNames: event.fileNames,
            files: event.files,
          });
        }
      },
    });
    assert.equal(result.status, "frozen");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.files, 25);
    assert.equal(events[0]?.fileNames?.length, 20);
  });
});

test("invalid provider response errors map to incomplete rather than unsupported", async () => {
  await withReviewStore("tc-review-provider-map-", async (store) => {
    const skillBundle = await loadSkillBundle(process.cwd());
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.system.includes("Evaluate whether the consolidated review")) {
          throw new ProviderError("invalid_provider_response", "malformed satisfaction payload");
        }
        if (request.system.includes("coordinator synthesising")) {
          return {
            kind: "final",
            text: "{}",
            parsed: { summary: "Summary", inlineComments: [], prComments: [] },
            usage: reportedUsage(20, 10, 0, 30),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: report({ findings: [] }),
          usage: reportedUsage(10, 5, 0, 15),
        };
      },
    );
    const result = await runReviewCycle({
      store,
      github: fakeGithub,
      provider,
      profile: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      apiKey: "key",
      skillBundle,
      reviewerCount: 1,
      prUrl: "https://github.com/acme/widget/pull/7",
      configGeneration: 1,
      cycleId: "cycle-provider-map",
    });
    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.reason, "satisfaction_check_failed");
    const detail = JSON.parse(result.cycle.resultJson ?? "{}") as Record<string, unknown>;
    assert.equal(detail.detail, "incomplete");
    assert.ok(
      store
        .listModelCalls("cycle-provider-map")
        .some((call) => call.outcome === "incomplete"),
    );
  });
});

test("successful and non-required check runs do not require log evidence", () => {
  const ev: PullEvidence = {
    ...evidence(),
    ci: {
      status: "available",
      totalCount: 3,
      passedCount: 2,
      failedCount: 0,
      cancelledCount: 1,
      pendingCount: 0,
      skippedCount: 0,
      complete: true,
      statusesComplete: true,
      statuses: [],
      checkRuns: [
        {
          id: "success-not-attempted",
          name: "passed",
          status: "completed",
          conclusion: "success",
          annotations: [],
          annotationsComplete: true,
          log: { status: "not_attempted" },
        },
        {
          id: "success-unavailable",
          name: "passed two",
          status: "completed",
          conclusion: "success",
          annotations: [],
          annotationsComplete: true,
          log: { status: "unavailable", error: "permission_denied" },
        },
        {
          id: "cancelled-unavailable",
          name: "cancelled",
          status: "completed",
          conclusion: "cancelled",
          annotations: [],
          annotationsComplete: true,
          log: { status: "unavailable", error: "permission_denied" },
        },
      ],
    },
  };
  assert.deepEqual(evaluateEvidenceCompleteness(ev), { complete: true, reasons: [] });
  const text = buildEvidenceText(ev);
  assert.ok(!text.includes("log excerpt not attempted"));
  assert.ok(!text.includes("log excerpt unavailable"));
});


test("delegated investigation guard catches you-should and ask-developer phrasing", () => {
  assert.equal(containsDelegatedInvestigation({ explanation: "You should investigate why the build fails." }), true);
  assert.equal(containsDelegatedInvestigation({ explanation: "Please ask the developer to investigate the failure." }), true);
  assert.equal(containsDelegatedInvestigation({ minimalFix: "Check the input before parsing it." }), false);
});
