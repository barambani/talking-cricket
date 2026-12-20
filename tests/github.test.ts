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
  type FetchLike,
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
