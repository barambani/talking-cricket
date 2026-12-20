import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, StoreError, STORE_SCHEMA_VERSION } from "../src/store.ts";

async function withStore(
  fn: (store: Store, path: string) => Promise<void> | void,
  options: ConstructorParameters<typeof Store>[1] = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tc-store-"));
  const path = join(dir, "workflow.sqlite");
  const store = new Store(path, options);
  try {
    await fn(store, path);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("store creates schema version 1 and owns the workspace lease", async () => {
  await withStore(async (store, path) => {
    const lease = store.acquireOwnerLease("owner-a", process.pid);
    assert.equal(lease.fencingToken, 1);
    assert.equal(store.getOwnerLease()?.ownerToken, "owner-a");
    store.heartbeatOwnerLease();

    const second = new Store(path);
    try {
      assert.throws(
        () => second.acquireOwnerLease("owner-b", process.pid),
        (error: unknown) => {
          assert.ok(error instanceof StoreError);
          assert.equal(error.code, "owner_active");
          return true;
        },
      );
    } finally {
      second.close();
    }
    store.releaseOwnerLease();
    assert.equal(store.getOwnerLease(), undefined);
  });
});

test("store refuses incompatible or partial schemas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-store-schema-"));
  try {
    const incompatiblePath = join(dir, "bad.sqlite");
    const raw = new DatabaseSync(incompatiblePath);
    raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    raw.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("schema_version", "999");
    raw.close();
    assert.throws(
      () => new Store(incompatiblePath),
      (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "store_schema_incompatible");
        return true;
      },
    );

    const partialPath = join(dir, "partial.sqlite");
    const partial = new DatabaseSync(partialPath);
    partial.exec("CREATE TABLE unrelated (id INTEGER)");
    partial.close();
    assert.throws(
      () => new Store(partialPath),
      (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "store_schema_partial");
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store persists cycles, exclusive reviewer reports and results", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const cycle = store.createCycle({
      id: "cycle-1",
      repoFullName: "acme/widget",
      prNumber: 42,
      headSha: "head",
      baseSha: "base",
      comparisonFingerprint: "fp",
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      status: "running",
      pinJson: "{}",
    });
    assert.equal(cycle.id, "cycle-1");
    assert.equal(store.getCycle("cycle-1")?.prNumber, 42);

    const report = store.addReviewerReport("cycle-1", 1, "accepted", "{\"assessment\":\"complete\"}", "{}");
    assert.equal(report.slot, 1);
    assert.throws(
      () => store.addReviewerReport("cycle-1", 1, "accepted", "{}", "{}"),
      (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "store_conflict");
        return true;
      },
    );
    assert.equal(store.listReviewerReports("cycle-1").length, 1);

    const updated = store.updateCycleResult("cycle-1", "frozen", "no_blocking", "{\"summary\":\"ok\"}");
    assert.equal(updated.status, "frozen");
    assert.equal(updated.verdict, "no_blocking");
    assert.equal(updated.resultJson, "{\"summary\":\"ok\"}");
  });
});

test("store persists write intents, attempts, confirmations and dry-run immutability", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const dry = store.createWriteIntent({
      id: "intent-dry",
      kind: "review_submit",
      targetJson: "{}",
      payloadJson: "{}",
      bodyDigest: "digest",
      marker: "<!-- talking-cricket-intent:intent-dry -->",
      mode: "dry_run",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
    });
    assert.equal(dry.outcome, "dry_run_noop");
    assert.throws(
      () => store.updateWriteIntentOutcome("intent-dry", "posted", "remote-1"),
      (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "store_conflict");
        return true;
      },
    );

    const live = store.createWriteIntent({
      id: "intent-live",
      kind: "review_submit",
      targetJson: "{}",
      payloadJson: "{}",
      bodyDigest: "digest2",
      marker: "<!-- talking-cricket-intent:intent-live -->",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "keychain:tc-github#token",
    });
    assert.equal(live.outcome, "not_dispatched");
    store.addWriteAttempt("intent-live", 1, "posted", "{\"remoteId\":\"r1\"}");
    const posted = store.updateWriteIntentOutcome("intent-live", "posted", "r1");
    assert.equal(posted.outcome, "posted");
    assert.equal(posted.remoteId, "r1");

    const confirmation = store.createConfirmation({
      id: "confirm-1",
      kind: "publish_review",
      subjectJson: "{\"cycleId\":\"cycle-1\"}",
      version: 1,
      payloadDigest: "digest",
      pinDigest: "pin",
      scopeJson: "{}",
      actingPrincipal: "1:alice",
    });
    assert.equal(confirmation.status, "pending");
    assert.equal(store.consumeConfirmation("confirm-1"), true);
    assert.equal(store.consumeConfirmation("confirm-1"), false);
    assert.equal(store.getConfirmation("confirm-1")?.status, "consumed");

    store.createConfirmation({
      id: "confirm-2",
      kind: "watch_create",
      subjectJson: "{}",
      version: 1,
      payloadDigest: "d",
      pinDigest: "p",
      scopeJson: "{}",
      actingPrincipal: "1:alice",
    });
    assert.equal(store.invalidatePendingConfirmations(), 1);
    assert.equal(store.getConfirmation("confirm-2")?.status, "invalidated");

    store.createCycle({
      id: "cycle-1",
      repoFullName: "acme/widget",
      prNumber: 42,
      headSha: "head",
      baseSha: "base",
      comparisonFingerprint: "fp",
      profileJson: "{}",
      configGeneration: 1,
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      status: "frozen",
      pinJson: "{}",
    });
    store.addLocalAcknowledgement("ack-1", "cycle-1", "result-digest");
    assert.equal(store.getConfirmation("ack-1"), undefined);
  });
});

test("store persists probes, watches, activations, claims, watermarks, bindings and model calls", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.recordCapabilityProbe({
      id: "probe-1",
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid/v1/chat/completions",
      model: "deepseek-v4.1-flash",
      effort: "",
      adapterContractVersion: "1",
      capabilitiesJson: "{}",
      outcome: "passed",
      checkedAt: 100,
      harnessVersion: "0.1.0",
    });
    assert.equal(
      store.getLatestCapabilityProbe(
        "opencode-go",
        "openai-completions",
        "https://example.invalid/v1/chat/completions",
        "deepseek-v4.1-flash",
        "",
        "1",
      )?.outcome,
      "passed",
    );

    store.createWatch({
      id: "watch-1",
      version: 1,
      reposJson: "[\"acme/widget\"]",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    });
    store.createWatchActivation({
      id: "activation-1",
      watchId: "watch-1",
      watchVersion: 1,
      ownerSession: "owner-a",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{\"choice\":\"new_baseline\"}",
      state: "active",
    });
    assert.equal(store.markActiveActivationsInterrupted(), 1);
    assert.equal(store.getWatchActivation("activation-1")?.state, "interrupted_pending_reconfirmation");
    assert.equal(store.getWatch("watch-1")?.state, "interrupted_pending_reconfirmation");

    assert.deepEqual(store.claimEvent("activation-1", "evt-1", "issue_comments", "processed"), {
      claimed: true,
    });
    const again = store.claimEvent("activation-1", "evt-1", "issue_comments", "processed");
    assert.equal(again.claimed, false);
    assert.equal(again.existingOutcome, "processed");

    store.upsertPrWatermark({
      activationId: "activation-1",
      repoFullName: "acme/widget",
      prNumber: 7,
      stream: "issue_comments",
      eventId: "evt-1",
      digest: "d1",
      valueJson: "{}",
      validatorJson: "{}",
      completeness: "complete",
      coverageBoundary: "page-1",
    });
    store.upsertPrWatermark({
      activationId: "activation-1",
      repoFullName: "acme/widget",
      prNumber: 7,
      stream: "issue_comments",
      eventId: "evt-2",
      digest: "d2",
      valueJson: "{}",
      validatorJson: "{}",
      completeness: "complete",
      coverageBoundary: "page-2",
    });
    const watermark = store.getPrWatermark("activation-1", "acme/widget", 7, "issue_comments");
    assert.equal(watermark?.event_id, "evt-2");

    store.upsertCredentialBinding({
      pointerLabel: "keychain:tc-github#token",
      provider: "github",
      principal: "1:alice",
      verifiedAt: 100,
      state: "verified",
    });
    assert.equal(
      store.getCredentialBinding("keychain:tc-github#token", "github")?.principal,
      "1:alice",
    );
    store.setCredentialBindingState("keychain:tc-github#token", "github", "invalid");
    assert.equal(
      store.getCredentialBinding("keychain:tc-github#token", "github")?.state,
      "invalid",
    );

    store.recordModelCall({
      cycleId: "cycle-1",
      reviewerSlot: 1,
      profileJson: "{}",
      apiFamily: "openai-completions",
      adapterContractVersion: "1",
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      attemptNo: 1,
      outcome: "final",
      usageJson: "{\"input\":10,\"output\":5}",
    });
    assert.equal(store.listModelCalls("cycle-1").length, 1);
    assert.equal(STORE_SCHEMA_VERSION, 1);
  });
});
