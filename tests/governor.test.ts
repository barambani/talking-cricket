import test from "node:test";
import assert from "node:assert/strict";
import {
  GitHubRequestGovernor,
  GovernorBlockedError,
  conditionalRequestAllowed,
  interpretConditionalStatus,
} from "../src/governor.ts";

test("governor blocks polls below write reserve and honors rate-limit backoff", () => {
  let clock = 1000;
  const governor = new GitHubRequestGovernor({ now: () => clock, writeReserve: 5 });
  const request = { credential: "github", resource: "core", endpoint: "/repos", priority: "poll" as const };
  governor.observeHeaders(request, { "x-ratelimit-remaining": "4", "x-ratelimit-reset": "2" });
  assert.throws(
    () => governor.beforeRequest(request),
    (error: unknown) => {
      assert.ok(error instanceof GovernorBlockedError);
      assert.equal(error.reason, "write_reserve");
      return true;
    },
  );
  governor.beforeRequest({ ...request, priority: "write" });
  governor.observeRateLimit("github", "core", 30, "rate_limited");
  assert.throws(
    () => governor.beforeRequest({ ...request, priority: "review" }),
    (error: unknown) => {
      assert.ok(error instanceof GovernorBlockedError);
      assert.equal(error.reason, "rate_limited");
      assert.equal(error.retryAt, 31000);
      return true;
    },
  );
  clock = 31001;
  governor.beforeRequest({ ...request, priority: "review" });
  const status = governor.state("github");
  assert.equal(status.writeReserve, 5);
  assert.equal(status.resources[0]?.resource, "core");
});

test("governor coalesces identical in-flight requests", async () => {
  const governor = new GitHubRequestGovernor();
  let calls = 0;
  const run = async (): Promise<number> => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return 7;
  };
  const [a, b] = await Promise.all([
    governor.singleFlight("GET:/x", run),
    governor.singleFlight("GET:/x", run),
  ]);
  assert.equal(a, 7);
  assert.equal(b, 7);
  assert.equal(calls, 1);
});

test("conditional requests reuse validators only from complete observations", () => {
  const incomplete = { complete: false, etag: "etag-1" };
  const complete = { complete: true, etag: "etag-1" };
  assert.equal(conditionalRequestAllowed(incomplete), false);
  assert.equal(conditionalRequestAllowed(complete), true);
  assert.equal(conditionalRequestAllowed(undefined), false);
  assert.equal(interpretConditionalStatus(304, incomplete), "full_read_required");
  assert.equal(interpretConditionalStatus(304, complete), "unchanged_allowed");
  assert.equal(interpretConditionalStatus(200, complete), "ok");
});


test("governor expires quota-exhausted state once the reset window passes", () => {
  let clock = 1000;
  const governor = new GitHubRequestGovernor({ now: () => clock, writeReserve: 0 });
  const request = {
    credential: "github",
    resource: "core",
    endpoint: "/repos",
    priority: "write" as const,
  };
  governor.observeHeaders(request, {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "2",
  });
  assert.throws(
    () => governor.beforeRequest(request),
    (error: unknown) => {
      assert.ok(error instanceof GovernorBlockedError);
      assert.equal(error.reason, "quota_exhausted");
      assert.equal(error.retryAt, 2000);
      return true;
    },
  );
  clock = 2001;
  assert.doesNotThrow(() => governor.beforeRequest(request));
  const state = governor.state("github").resources[0];
  assert.equal(state?.remaining, null);
  assert.equal(state?.resetAt, null);
});
