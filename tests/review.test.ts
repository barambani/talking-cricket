import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { FakeProvider, reportedUsage } from "../src/providers.ts";
import { loadSkillBundle } from "../src/skills.ts";
import { comparisonFingerprintFrom, type PullEvidence } from "../src/github.ts";
import {
  containsDelegatedInvestigation,
  deriveVerdict,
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
    assert.equal(store.listReviewerReports("cycle-1").length, 3);
    assert.equal(store.listModelCalls("cycle-1").length, 5);
    assert.ok(provider.calls.every((call) => call.sessionId.startsWith("cycle-1:")));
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
    for (const reviewerCount of [0, -1, 17]) {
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
    summary: "Summary",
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
