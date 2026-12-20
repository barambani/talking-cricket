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
  deriveVerdict,
  runReviewCycle,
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

test("validateReport and validateSynthesisDraft enforce report invariants", () => {
  assert.deepEqual(validateReport(report()), report());
  assert.throws(
    () => validateReport({ assessment: "incomplete", gaps: [], findings: [] }),
    (error: unknown) => error instanceof Error && error.message.includes("explicit gaps"),
  );
  assert.throws(
    () =>
      validateReport({
        assessment: "complete",
        gaps: [],
        findings: [{ id: "f", severity: "bad", title: "t", body: "b", evidence: [] }],
      }),
    (error: unknown) => error instanceof Error && error.message.includes("severity"),
  );
  assert.deepEqual(
    validateSynthesisDraft({
      summary: "ok",
      inlineComments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "comment" }],
    }),
    {
      summary: "ok",
      inlineComments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "comment" }],
    },
  );
  assert.throws(
    () => validateSynthesisDraft({ summary: "ok", inlineComments: [{ path: "", line: 1, side: "RIGHT", body: "x" }] }),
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
          { id: "b", severity: "blocker", title: "b", body: "b", evidence: ["src/a.ts:2"] },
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
  const dir = await mkdtemp(join(tmpdir(), "tc-review-"));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner", process.pid);
    const skillBundle = await loadSkillBundle(process.cwd());
    let reviewerCalls = 0;
    const provider = new FakeProvider(
      { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      (request) => {
        if (request.jsonSchema === undefined) throw new Error("schema missing");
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
                  severity: "nit",
                  title: "nit",
                  body: "body",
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
            inlineComments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "Please check" }],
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
    assert.equal(result.draft?.complete, true);
    assert.equal(result.draft?.blocking, false);
    assert.equal(store.listReviewerReports("cycle-1").length, 3);
    assert.equal(store.listModelCalls("cycle-1").length, 4);
    assert.ok(provider.calls.every((call) => call.sessionId.startsWith("cycle-1:")));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing or invalid reviewer report leaves cycle unconverged and skips synthesis", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-review-unconverged-"));
  const store = new Store(join(dir, "workflow.sqlite"));
  try {
    store.acquireOwnerLease("owner", process.pid);
    const skillBundle = await loadSkillBundle(process.cwd());
    let calls = 0;
    const provider = new FakeProvider(
      { provider: "openai", model: "gpt-6.3-astra", effort: "low" },
      (request) => {
        calls += 1;
        if (calls === 1) {
          return {
            kind: "final",
            text: "{}",
            parsed: report(),
            usage: reportedUsage(10, 5, 0, 15),
          };
        }
        if (calls === 2) {
          return {
            kind: "transport_error",
            message: "boom",
            usage: reportedUsage(0, 0, 0, 0),
          };
        }
        return {
          kind: "final",
          text: "{}",
          parsed: { assessment: "complete", gaps: [], findings: [] },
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
    assert.equal(calls, 3);
    const storedReports = store.listReviewerReports("cycle-u");
    assert.equal(storedReports.filter((r) => r.status === "accepted").length, 2);
    assert.equal(storedReports.filter((r) => r.status === "failed").length, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
