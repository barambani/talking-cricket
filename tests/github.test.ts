import test from "node:test";
import assert from "node:assert/strict";
import {
  GitHubClient,
  GitHubError,
  comparisonFingerprintFrom,
  externalActivityDigest,
  fetchEvidence,
  matchRequestedReviewer,
  parsePrUrl,
  parseRepoUrl,
  type FetchLike,
  type PullEvidence,
  type PullSummary,
} from "../src/github.ts";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

const PULL = {
  number: 7,
  title: "Fix bug",
  body: "Description",
  state: "open",
  draft: false,
  merged: false,
  user: { login: "author" },
  base: { sha: "base-sha", repo: { full_name: "acme/widget" } },
  head: { sha: "head-sha", repo: { full_name: "acme/widget" } },
  requested_reviewers: [{ login: "alice" }],
  requested_teams: [{ slug: "security" }],
  updated_at: "2026-01-01T00:00:00Z",
};

function makeClient(
  routes: Record<string, (url: string) => Response>,
  fetchOverride?: FetchLike,
): GitHubClient {
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    const key = `${method} ${path}`;
    const handler = routes[key];
    if (handler !== undefined) return handler(url);
    if (fetchOverride !== undefined) return await fetchOverride(url, init);
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return new GitHubClient({ token: "gh-test", fetchImpl });
}

test("parsePrUrl accepts only canonical github.com PR URLs", () => {
  assert.deepEqual(parsePrUrl("https://github.com/acme/widget/pull/42/files"), {
    owner: "acme",
    repo: "widget",
    number: 42,
    repoFullName: "acme/widget",
    canonicalUrl: "https://github.com/acme/widget/pull/42",
  });
  for (const bad of [
    "http://github.com/acme/widget/pull/42",
    "https://github.com.evil.test/acme/widget/pull/42",
    "https://github.com:8443/acme/widget/pull/42",
    "https://github.com/acme/widget/issues/42",
    "https://github.com/acme/widget/pull/0",
    "not a url",
  ]) {
    assert.throws(
      () => parsePrUrl(bad),
      (error: unknown) => error instanceof GitHubError && error.code === "invalid_url",
    );
  }
});

test("GitHub adapter maps HTTP errors and pagination completeness", async () => {
  const client = makeClient({
    "GET /user": () => jsonResponse({ id: 1, login: "alice" }),
    "GET /repos/acme/widget/pulls/7/files": () =>
      jsonResponse(
        Array.from({ length: 100 }, (_, index) => ({
          filename: `f${index}.txt`,
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: "@@ -1 +1 @@\n-old\n+new",
        })),
      ),
  });
  assert.deepEqual(await client.getAuthenticatedUser(), {
    id: 1,
    login: "alice",
    principal: "1:alice",
  });
  const files = await client.listPullFiles("acme", "widget", 7);
  assert.equal(files.files.length, 3000);
  assert.equal(files.complete, false);

  const errorCases: Array<[number, string, Record<string, string>?]> = [
    [401, "unauthenticated"],
    [403, "permission_denied"],
    [404, "not_found"],
    [422, "validation_failed"],
    [500, "network_unknown"],
  ];
  for (const [status, expected] of errorCases) {
    const failing = new GitHubClient({
      token: "t",
      fetchImpl: async () => jsonResponse({}, status),
    });
    await assert.rejects(
      async () => await failing.getPull("a", "b", 1),
      (error: unknown) => {
        assert.ok(error instanceof GitHubError);
        assert.equal(error.code, expected);
        return true;
      },
    );
  }
  const rate = new GitHubClient({
    token: "t",
    fetchImpl: async () => jsonResponse({}, 403, { "x-ratelimit-remaining": "0", "retry-after": "60" }),
  });
  await assert.rejects(
    async () => await rate.getPull("a", "b", 1),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, "rate_limited");
      assert.equal(error.retryAfterSeconds, 60);
      return true;
    },
  );
});

test("requested reviewer predicate matches direct user, teams and reports unevaluable", () => {
  assert.deepEqual(
    matchRequestedReviewer({
      requestedReviewers: ["alice"],
      requestedTeams: [],
      principalLogin: "alice",
    }),
    { state: "matched", reason: "direct_request" },
  );
  assert.deepEqual(
    matchRequestedReviewer({
      requestedReviewers: [],
      requestedTeams: ["security"],
      principalLogin: "alice",
      userTeams: ["security"],
    }),
    { state: "matched", reason: "team:security" },
  );
  assert.deepEqual(
    matchRequestedReviewer({
      requestedReviewers: [],
      requestedTeams: ["security"],
      principalLogin: "alice",
      userTeams: [],
    }),
    { state: "not_matched", reason: "team_not_member" },
  );
  assert.deepEqual(
    matchRequestedReviewer({
      requestedReviewers: [],
      requestedTeams: ["security"],
      principalLogin: "alice",
      teamsUnavailable: true,
    }),
    { state: "unevaluable", reason: "team_membership_unavailable" },
  );
});

test("fetchEvidence pins comparison and external activity digest excludes harness markers", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/pulls/7": () => jsonResponse(PULL),
    "GET /repos/acme/widget/pulls/7/files": () =>
      jsonResponse([
        {
          filename: "src/a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: "@@ -1,2 +1,2 @@\n-old\n+new\n keep",
        },
      ]),
    "GET /repos/acme/widget/issues/7/comments": () =>
      jsonResponse([
        {
          id: 10,
          user: { login: "human" },
          body: "please fix",
          updated_at: "2026-01-01T01:00:00Z",
        },
        {
          id: 11,
          user: { login: "alice" },
          body: "own\n<!-- talking-cricket-intent:abc -->",
        },
      ]),
    "GET /repos/acme/widget/pulls/7/comments": () => jsonResponse([]),
    "GET /repos/acme/widget/pulls/7/reviews": () => jsonResponse([]),
  });
  const evidence = await fetchEvidence(client, "acme", "widget", 7);
  assert.equal(evidence.headSha, "head-sha");
  assert.equal(evidence.filesComplete, true);
  assert.equal(evidence.discussionComplete, true);
  assert.equal(evidence.ci, undefined);
  assert.equal(
    evidence.comparisonFingerprint,
    comparisonFingerprintFrom({
      baseSha: "base-sha",
      headSha: "head-sha",
      files: [
        {
          filename: "src/a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: "@@ -1,2 +1,2 @@\n-old\n+new\n keep",
        },
      ],
    }),
  );
  const digestWithMarker = externalActivityDigest(evidence);
  const changedMarkerEvidence = {
    ...evidence,
    issueComments: evidence.issueComments.map((comment) =>
      comment.id === "11"
        ? { ...comment, body: "different own\n<!-- talking-cricket-intent:different -->" }
        : comment,
    ),
  };
  assert.equal(externalActivityDigest(changedMarkerEvidence), digestWithMarker);
});

test("conditional reads send validators, return cached 304 data, and ignore incomplete validators", async () => {
  const seenHeaders: Array<Record<string, string>> = [];
  const conditionalClient = new GitHubClient({
    token: "t",
    fetchImpl: async (_url, init) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(null, { status: 304, headers: { etag: "v1" } });
    },
  });
  const cachedPull = pullSummaryForTest();
  const reused = await conditionalClient.listOpenPulls("acme", "widget", {
    complete: true,
    etag: "v1",
    coverageBoundary: "pulls:1",
    cached: [cachedPull],
  });
  assert.equal(reused.notModified, true);
  assert.equal(reused.pulls.length, 1);
  assert.equal(seenHeaders[0]?.["If-None-Match"], "v1");
  assert.equal(seenHeaders[0]?.["If-Modified-Since"], undefined);

  const fullHeaders: Array<Record<string, string>> = [];
  const fullClient = new GitHubClient({
    token: "t",
    fetchImpl: async (_url, init) => {
      fullHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json", etag: "v2", "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT" },
      });
    },
  });
  const fresh = await fullClient.listOpenPulls("acme", "widget", {
    complete: false,
    etag: "v1",
    cached: [cachedPull],
  });
  assert.equal(fresh.notModified, false);
  assert.equal(fresh.validator.etag, "v2");
  assert.equal(fresh.validator.lastModified, "Wed, 01 Jan 2026 00:00:00 GMT");
  assert.equal(fullHeaders[0]?.["If-None-Match"], undefined);

  const discussionClient = makeClient({
    "GET /repos/acme/widget/issues/7/comments": () =>
      new Response(JSON.stringify([{ id: 1, user: { login: "x" }, body: "hi" }]), {
        status: 200,
        headers: { "content-type": "application/json", etag: "disc-1" },
      }),
  });
  const discussion = await discussionClient.listIssueComments("acme", "widget", 7);
  assert.equal(discussion.complete, true);
  assert.equal(discussion.notModified, false);
  assert.equal(discussion.validator.etag, "disc-1");
  assert.equal(discussion.items[0]?.body, "hi");
});

function pullSummaryForTest(): PullSummary {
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
  };
}


test("external activity digest excludes recorded remote IDs even without markers", () => {
  const ev = evidenceForPostedIds([
    { id: "10", author: "alice", body: "own posted comment" },
    { id: "11", author: "human", body: "external comment" },
  ]);
  const quiet = externalActivityDigest(ev, { issueComments: new Set(["10"]) });
  const changedOwn = evidenceForPostedIds([
    { id: "10", author: "alice", body: "edited own posted comment" },
    { id: "11", author: "human", body: "external comment" },
  ]);
  assert.equal(externalActivityDigest(changedOwn, { issueComments: new Set(["10"]) }), quiet);
  const changedExternal = evidenceForPostedIds([
    { id: "10", author: "alice", body: "own posted comment" },
    { id: "11", author: "human", body: "changed external comment" },
  ]);
  assert.notEqual(externalActivityDigest(changedExternal, { issueComments: new Set(["10"]) }), quiet);
});

function evidenceForPostedIds(issueComments: PullEvidence["issueComments"]): PullEvidence {
  const files: PullEvidence["files"] = [];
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
    issueComments,
    reviewComments: [],
    reviews: [],
    discussionComplete: true,
    comparisonFingerprint: comparisonFingerprintFrom({ baseSha: "base", headSha: "head", files }),
    fetchedAt: 1,
  };
}


test("parseRepoUrl accepts repository URLs and owner/repo and rejects lookalikes or PR paths", () => {
  assert.deepEqual(parseRepoUrl("https://github.com/laserdisc-io/laserdisc"), {
    owner: "laserdisc-io",
    repo: "laserdisc",
    repoFullName: "laserdisc-io/laserdisc",
    canonicalUrl: "https://github.com/laserdisc-io/laserdisc",
  });
  assert.equal(parseRepoUrl("laserdisc-io/laserdisc.git").repoFullName, "laserdisc-io/laserdisc");
  assert.equal(parseRepoUrl("https://github.com/laserdisc-io/laserdisc/").repoFullName, "laserdisc-io/laserdisc");
  assert.equal(parseRepoUrl("https://github.com/laserdisc-io/laserdisc/pulls").canonicalUrl, "https://github.com/laserdisc-io/laserdisc");
  assert.equal(parseRepoUrl("https://github.com/laserdisc-io/laserdisc/pulls/").canonicalUrl, "https://github.com/laserdisc-io/laserdisc");
  assert.equal(parseRepoUrl("https://github.com/laserdisc-io/laserdisc/pulls?q=is%3Aopen").canonicalUrl, "https://github.com/laserdisc-io/laserdisc");
  for (const bad of [
    "https://github.com/laserdisc-io/laserdisc/pull/1042",
    "https://github.com/laserdisc-io/laserdisc/pulls/1042",
    "http://github.com/laserdisc-io/laserdisc",
    "https://github.com.evil.test/laserdisc-io/laserdisc",
    "https://github.com:8443/laserdisc-io/laserdisc",
    "not a repo",
  ]) {
    assert.throws(
      () => parseRepoUrl(bad),
      (error: unknown) => error instanceof GitHubError && error.code === "invalid_url",
    );
  }
});

test("GitHub CI evidence captures failed checks, annotations, statuses and job log excerpts", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 2,
        check_runs: [
          {
            id: 55,
            name: "CI / test",
            status: "completed",
            conclusion: "failure",
            details_url: "https://github.com/acme/widget/actions/runs/10/job/900",
            html_url: "https://github.com/acme/widget/runs/55",
            output: { title: null, summary: null, annotations_count: 1 },
          },
          {
            id: 56,
            name: "CI / lint",
            status: "completed",
            conclusion: "success",
            output: { annotations_count: 0 },
          },
        ],
      }),
    "GET /repos/acme/widget/check-runs/55/annotations": () =>
      jsonResponse([
        {
          path: "src/a.ts",
          start_line: 9,
          annotation_level: "failure",
          title: "Build",
          message: "compile error",
        },
      ]),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({
        state: "failure",
        statuses: [{ context: "ci/build", state: "failure", description: "unit tests failed" }],
      }),
    "GET /repos/acme/widget/actions/jobs/900/logs": () =>
      new Response(
        "step 1\n\u001b[31merror\u001b[0m: minimum clang is 15; discovered 14\n##[error]compile error: missing symbol\n##[error]Process completed with exit code 1.\n",
        {
        status: 200,
          headers: { "content-type": "text/plain" },
        },
      ),
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") throw new Error("expected available CI evidence");
  assert.equal(ci.totalCount, 2);
  assert.equal(ci.passedCount, 1);
  assert.equal(ci.failedCount, 1);
  assert.equal(ci.checkRuns.length, 1);
  const failed = ci.checkRuns[0];
  assert.equal(failed?.name, "CI / test");
  assert.equal(failed?.annotations[0]?.message, "compile error");
  assert.equal(failed?.log.status, "available");
  assert.ok(failed?.log.status === "available" && failed.log.excerpt.includes("minimum clang is 15"));
  assert.ok(failed?.log.status === "available" && failed.log.excerpt.includes("compile error: missing symbol"));
  assert.equal(ci.statuses[0]?.context, "ci/build");
});


test("parseRepoUrl rejects degenerate owner/repository segments", () => {
  assert.equal(parseRepoUrl("https://github.com/acme/widget").repoFullName, "acme/widget");
  assert.equal(parseRepoUrl("acme/widget").repoFullName, "acme/widget");
  for (const bad of [
    "https://github.com/acme/.git",
    "https://github.com/../widget",
    "https://github.com/acme/..",
    "acme/.git",
    "../widget",
  ]) {
    assert.throws(
      () => parseRepoUrl(bad),
      (error: unknown) => error instanceof GitHubError && error.code === "invalid_url",
      bad,
    );
  }
});

test("CI evidence records status, annotation, pending and log failures as explicit gaps", async () => {
  const statusFailureClient = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({ total_count: 0, check_runs: [] }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ state: "pending", statuses: [] }, 403),
  });
  const unavailable = await statusFailureClient.fetchCIEvidence("acme", "widget", "head");
  assert.equal(unavailable.status, "unavailable");
  if (unavailable.status === "unavailable") assert.equal(unavailable.error, "permission_denied");

  const annotationClient = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 55,
            name: "CI / failed",
            status: "completed",
            conclusion: "failure",
            details_url: "https://github.com/acme/widget/actions/runs/10/job/900",
            output: { annotations_count: 1 },
          },
        ],
      }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ state: "pending", statuses: [{ context: "legacy/check", state: "pending" }] }),
    "GET /repos/acme/widget/check-runs/55/annotations": () =>
      jsonResponse({ message: "forbidden" }, 403),
    "GET /repos/acme/widget/actions/jobs/900/logs": () => jsonResponse({ message: "forbidden" }, 403),
  });
  const available = await annotationClient.fetchCIEvidence("acme", "widget", "head");
  assert.equal(available.status, "available");
  if (available.status !== "available") return;
  assert.equal(available.statuses[0]?.state, "pending");
  assert.equal(available.checkRuns[0]?.annotationError, "permission_denied");
  assert.deepEqual(available.checkRuns[0]?.log, {
    status: "unavailable",
    error: "permission_denied",
  });
});


test("job log budget is reserved for completed failing checks", async () => {
  const logCalls: string[] = [];
  const checkRuns = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: 100 + index,
      name: `pending ${index + 1}`,
      status: "in_progress",
      conclusion: null,
      details_url: `https://github.com/acme/widget/actions/runs/1/job/${100 + index}`,
      output: {},
    })),
    {
      id: 200,
      name: "failed job",
      status: "completed",
      conclusion: "failure",
      details_url: "https://github.com/acme/widget/actions/runs/1/job/200",
      output: {},
    },
  ];
  const routes: Record<string, (url: string) => Response> = {
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({ total_count: checkRuns.length, check_runs: checkRuns }),
    "GET /repos/acme/widget/commits/head/status": () => jsonResponse({ statuses: [], total_count: 0 }),
  };
  for (const id of [100, 101, 102, 103, 200]) {
    routes[`GET /repos/acme/widget/actions/jobs/${id}/logs`] = () => {
      logCalls.push(String(id));
      return new Response("##[error]failure reason from log\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };
  }
  const client = makeClient(routes);
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.deepEqual(logCalls, ["200"]);
  const failed = ci.checkRuns.find((run) => run.name === "failed job");
  assert.equal(failed?.log.status, "available");
});

test("check-run pagination continues without total_count", async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: `run ${index + 1}`,
    status: "completed",
    conclusion: "success",
    output: {},
  }));
  const page2 = [{ id: 101, name: "run 101", status: "completed", conclusion: "success", output: {} }];
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": (url) =>
      jsonResponse({
        check_runs: new URL(url).searchParams.get("page") === "2" ? page2 : page1,
      }),
  });
  const result = await client.listCheckRuns("acme", "widget", "head");
  assert.equal(result.checkRuns.length, 101);
  assert.equal(result.complete, true);
});

test("CI evidence flags truncated annotations and commit statuses", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 55,
            name: "many annotations",
            status: "completed",
            conclusion: "failure",
            output: { annotations_count: 60 },
          },
        ],
      }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({
        total_count: 40,
        statuses: Array.from({ length: 30 }, (_, index) => ({
          context: `ctx/${index}`,
          state: "failure",
        })),
      }),
    "GET /repos/acme/widget/check-runs/55/annotations": () =>
      jsonResponse(
        Array.from({ length: 60 }, (_, index) => ({
          path: "src/a.ts",
          start_line: index + 1,
          message: `annotation ${index + 1}`,
        })),
      ),
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.equal(ci.checkRuns[0]?.annotations.length, 50);
  assert.equal(ci.checkRuns[0]?.annotationsComplete, false);
  assert.equal(ci.statusesComplete, false);
});


test("job log excerpt retains bounded tail from a large streamed response", async () => {
  const prefix = "x".repeat(1_500_000);
  const suffix = "\n##[error]tail failure reason\n";
  const client = makeClient({
    "GET /repos/acme/widget/actions/jobs/42/logs": () =>
      new Response(prefix + suffix, { status: 200, headers: { "content-type": "text/plain" } }),
  });
  const log = await client.getJobLogExcerpt("acme", "widget", "42");
  assert.equal(log.status, "available");
  if (log.status !== "available") return;
  assert.ok(log.excerpt.includes("tail failure reason"));
  assert.ok(log.excerpt.length <= 12_000);
});


test("empty job log bodies are reported unavailable", async () => {
  for (const response of [
    () => new Response("", { status: 200, headers: { "content-type": "text/plain" } }),
    () => new Response(null, { status: 204 }),
  ]) {
    const client = makeClient({ "GET /repos/acme/widget/actions/jobs/42/logs": response });
    const log = await client.getJobLogExcerpt("acme", "widget", "42");
    assert.equal(log.status, "unavailable");
    if (log.status === "unavailable") assert.equal(log.error, "empty_log");
  }
});


test("CI endpoint authentication failures propagate instead of degrading to unavailable", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({ message: "Bad credentials" }, 401),
  });
  await assert.rejects(
    () => client.fetchCIEvidence("acme", "widget", "head"),
    (error: unknown) => error instanceof GitHubError && error.code === "unauthenticated",
  );
});


test("short final check-run page with known total is marked incomplete", async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: `run ${index + 1}`,
    status: "completed",
    conclusion: "success",
    output: {},
  }));
  const page2 = Array.from({ length: 40 }, (_, index) => ({
    id: 101 + index,
    name: `run ${101 + index}`,
    status: "completed",
    conclusion: "success",
    output: {},
  }));
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": (url) =>
      jsonResponse({
        total_count: 150,
        check_runs: new URL(url).searchParams.get("page") === "2" ? page2 : page1,
      }),
  });
  const result = await client.listCheckRuns("acme", "widget", "head");
  assert.equal(result.checkRuns.length, 140);
  assert.equal(result.complete, false);
});


test("commit status pagination retrieves failures after the first page", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({ total_count: 0, check_runs: [] }),
    "GET /repos/acme/widget/commits/head/status": (url) => {
      const page = new URL(url).searchParams.get("page");
      return jsonResponse({
        total_count: 101,
        statuses:
          page === "2"
            ? [{ context: "ci/last", state: "failure" }]
            : Array.from({ length: 100 }, (_, index) => ({
                context: `ctx/${index}`,
                state: "success",
              })),
      });
    },
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.equal(ci.statuses.length, 101);
  assert.equal(ci.statuses[100]?.context, "ci/last");
  assert.equal(ci.statusesComplete, true);
});


test("summarized job log excerpts remove non-SGR terminal escapes", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/actions/jobs/42/logs": () =>
      new Response("ok\x1b[K\n##[error]failure\x1b]52;c;secret\x07\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
  });
  const log = await client.getJobLogExcerpt("acme", "widget", "42");
  assert.equal(log.status, "available");
  if (log.status !== "available") return;
  assert.ok(log.excerpt.includes("failure"));
  assert.ok(!log.excerpt.includes("\x1b"));
});


test("malformed check-run responses are marked incomplete rather than clean", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () => jsonResponse({}),
    "GET /repos/acme/widget/commits/head/status": () => jsonResponse({ statuses: [] }),
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.equal(ci.complete, false);
  assert.equal(ci.checkRuns.length, 0);
});


test("CI evidence counts pending check runs separately", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 1,
        check_runs: [
          { id: 1, name: "CI pending", status: "in_progress", conclusion: null, output: {} },
        ],
      }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ total_count: 0, statuses: [] }),
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.equal(ci.pendingCount, 1);
  assert.equal(ci.failedCount, 0);
});


test("fatal auth errors on annotations propagate out of CI evidence", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 1,
            name: "CI",
            status: "completed",
            conclusion: "failure",
            output: { annotations_count: 1 },
          },
        ],
      }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ total_count: 0, statuses: [] }),
    "GET /repos/acme/widget/check-runs/1/annotations": () =>
      jsonResponse({ message: "Bad credentials" }, 401),
  });
  await assert.rejects(
    () => client.fetchCIEvidence("acme", "widget", "head"),
    (error: unknown) => error instanceof GitHubError && error.code === "unauthenticated",
  );
});

test("neutral and skipped checks are reported separately with their names", async () => {
  const client = makeClient({
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({
        total_count: 3,
        check_runs: [
          { id: 1, name: "passed", status: "completed", conclusion: "success", output: {} },
          { id: 2, name: "neutral check", status: "completed", conclusion: "neutral", output: {} },
          { id: 3, name: "skipped check", status: "completed", conclusion: "skipped", output: {} },
        ],
      }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ total_count: 0, statuses: [] }),
  });
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.equal(ci.passedCount, 1);
  assert.equal(ci.skippedCount, 2);
  assert.deepEqual(
    ci.checkRuns.map((run) => run.name),
    ["neutral check", "skipped check"],
  );
});


test("skipped and neutral checks do not consume failed-job log budget", async () => {
  const logCalls: string[] = [];
  const runs = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: 10 + index,
      name: `skip ${index}`,
      status: "completed",
      conclusion: index % 2 === 0 ? "skipped" : "neutral",
      details_url: `https://github.com/acme/widget/actions/runs/1/job/${10 + index}`,
      output: {},
    })),
    {
      id: 99,
      name: "failed",
      status: "completed",
      conclusion: "failure",
      details_url: "https://github.com/acme/widget/actions/runs/1/job/99",
      output: {},
    },
  ];
  const routes: Record<string, (url: string) => Response> = {
    "GET /repos/acme/widget/commits/head/check-runs": () =>
      jsonResponse({ total_count: runs.length, check_runs: runs }),
    "GET /repos/acme/widget/commits/head/status": () =>
      jsonResponse({ total_count: 0, statuses: [] }),
  };
  for (const run of runs) {
    routes[`GET /repos/acme/widget/actions/jobs/${run.id}/logs`] = () => {
      logCalls.push(String(run.id));
      return new Response("##[error]failed reason\n", { status: 200 });
    };
  }
  const client = makeClient(routes);
  const ci = await client.fetchCIEvidence("acme", "widget", "head");
  assert.equal(ci.status, "available");
  if (ci.status !== "available") return;
  assert.deepEqual(logCalls, ["99"]);
  assert.equal(ci.checkRuns.find((run) => run.name === "failed")?.log.status, "available");
});
