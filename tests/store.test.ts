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
    assert.equal(store.getWatchActivation("activation-1")?.stopReason, "restart");
    assert.equal(typeof store.getWatchActivation("activation-1")?.stoppedAt, "number");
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


test("duplicate write attempt numbers raise typed store_conflict errors", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.createWriteIntent({
      id: "intent-attempt",
      kind: "pr_comment",
      targetJson: "{}",
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "m",
      mode: "live",
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    });
    store.addWriteAttempt("intent-attempt", 1, "posted", "{}");
    assert.throws(
      () => store.addWriteAttempt("intent-attempt", 1, "posted", "{}"),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );
  });
});

test("write attempts for missing intents raise typed store_not_found errors", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    assert.throws(
      () => store.addWriteAttempt("missing-intent", 1, "posted", "{}"),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
  });
});

test("replaceReviewerReport preserves the original creation timestamp", async () => {
  let clock = 1000;
  await withStore(
    async (store) => {
      store.acquireOwnerLease("owner-a", process.pid);
      store.createCycle({
        id: "cycle-created-at",
        repoFullName: "acme/widget",
        prNumber: 7,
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
      const created = store.addReviewerReport("cycle-created-at", 1, "accepted", "{}", "{}");
      assert.equal(created.createdAt, 1000);
      clock = 5000;
      const replaced = store.replaceReviewerReport("cycle-created-at", 1, "failed", "{\"error\":\"x\"}", "{}");
      assert.equal(replaced.createdAt, 1000);
      assert.equal(replaced.status, "failed");
      assert.equal(store.listReviewerReports("cycle-created-at")[0]?.createdAt, 1000);
    },
    { now: () => clock },
  );
});

test("schema validation failure closes the handle and allows recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-store-close-"));
  const path = join(dir, "partial.sqlite");
  try {
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE unrelated (id INTEGER)");
    raw.close();
    assert.throws(
      () => new Store(path),
      (error: unknown) => error instanceof StoreError && error.code === "store_schema_partial",
    );
    const cleanup = new DatabaseSync(path);
    cleanup.exec("DROP TABLE unrelated");
    cleanup.close();
    const recovered = new Store(path);
    try {
      recovered.acquireOwnerLease("owner-a", process.pid);
      assert.equal(recovered.getOwnerLease()?.ownerToken, "owner-a");
    } finally {
      recovered.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("markActiveActivationsInterrupted rolls back both tables on failure", async () => {
  await withStore(async (store, path) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.createWatch({
      id: "watch-tx",
      version: 1,
      reposJson: "[\"acme/widget\"]",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    });
    store.createWatchActivation({
      id: "activation-tx",
      watchId: "watch-tx",
      watchVersion: 1,
      ownerSession: "owner-a",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{}",
      state: "active",
    });
    const raw = new DatabaseSync(path);
    raw.exec(
      "CREATE TRIGGER fail_watch_update BEFORE UPDATE ON watches BEGIN SELECT RAISE(ABORT, 'watch update failed'); END",
    );
    raw.close();
    assert.throws(() => store.markActiveActivationsInterrupted(), /watch update failed/);
    assert.equal(store.getWatchActivation("activation-tx")?.state, "active");
    assert.equal(store.getWatch("watch-tx")?.state, "active");
  });
});

test("capability probes replace the current row for a profile key deterministically", async () => {
  await withStore(async (store, path) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const base = {
      provider: "opencode-go",
      apiFamily: "openai-completions",
      endpoint: "https://example.invalid/v1/chat/completions",
      model: "deepseek-v4.1-flash",
      effort: "",
      adapterContractVersion: "1",
      capabilitiesJson: "{}",
      harnessVersion: "0.1.0",
    };
    store.recordCapabilityProbe({
      ...base,
      id: "probe-old",
      outcome: "failed",
      checkedAt: 100,
    });
    store.recordCapabilityProbe({
      ...base,
      id: "probe-new",
      outcome: "passed",
      checkedAt: 200,
    });
    const latest = store.getLatestCapabilityProbe(
      base.provider,
      base.apiFamily,
      base.endpoint,
      base.model,
      base.effort,
      base.adapterContractVersion,
    );
    assert.equal(latest?.outcome, "passed");
    assert.equal(latest?.id, "probe-new");
    assert.equal(latest?.checkedAt, 200);
    const raw = new DatabaseSync(path);
    try {
      const row = raw
        .prepare("SELECT COUNT(*) AS count FROM capability_probes")
        .get() as { count: number };
      assert.equal(row.count, 1);
    } finally {
      raw.close();
    }
  });
});

test("blocked write scopes persist per repository and update idempotently", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.recordBlockedWriteScope({
      repoFullName: "acme/widget",
      action: "pr_comment",
      reason: "permission_denied",
      credentialPointer: "github",
    });
    store.recordBlockedWriteScope({
      repoFullName: "acme/widget",
      action: "review_submit_comment",
      reason: "permission_denied",
      credentialPointer: "github-2",
    });
    const blocked = store.getBlockedWriteScope("acme/widget");
    assert.equal(blocked?.reason, "permission_denied");
    assert.equal(blocked?.action, "review_submit_comment");
    assert.equal(store.getBlockedWriteScope("acme/other"), undefined);
  });
});

test("blocked write scopes match repository names case-insensitively", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.recordBlockedWriteScope({
      repoFullName: "Acme/Widget",
      action: "review_submit_comment",
      reason: "permission_denied",
      credentialPointer: "github",
    });
    assert.equal(store.getBlockedWriteScope("acme/widget")?.action, "review_submit_comment");
    store.recordBlockedWriteScope({
      repoFullName: "acme/WIDGET",
      action: "resolve_thread",
      reason: "permission_denied",
      credentialPointer: "github-2",
    });
    assert.equal(store.getBlockedWriteScope("ACME/Widget")?.action, "resolve_thread");
  });
});

test("store write constraint and foreign-key violations raise typed StoreError codes", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const cycleInput = {
      id: "cycle-typed",
      repoFullName: "acme/widget",
      prNumber: 7,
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
    };
    store.createCycle(cycleInput);
    assert.throws(
      () => store.createCycle(cycleInput),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );
    const intentInput = {
      id: "intent-typed",
      kind: "review_submit_comment",
      targetJson: "{}",
      payloadJson: "{}",
      bodyDigest: "d",
      marker: "m",
      mode: "live" as const,
      authorisingOriginJson: "{}",
      actingPrincipal: "1:alice",
      credentialPointer: "p",
    };
    assert.throws(
      () => store.createWriteIntent({ ...intentInput, cycleId: "missing-cycle" }),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
    store.createWriteIntent(intentInput);
    assert.throws(
      () => store.createWriteIntent(intentInput),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );

    const confirmationInput = {
      id: "confirm-typed",
      kind: "publish_review" as const,
      subjectJson: "{}",
      version: 1,
      payloadDigest: "d",
      pinDigest: "p",
      scopeJson: "{}",
      actingPrincipal: "1:alice",
    };
    store.createConfirmation(confirmationInput);
    assert.throws(
      () => store.createConfirmation(confirmationInput),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );

    const watchInput = {
      id: "watch-typed",
      version: 1,
      reposJson: "[\"acme/widget\"]",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    };
    store.createWatch(watchInput);
    assert.throws(
      () => store.createWatch(watchInput),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );

    const activationInput = {
      id: "activation-typed",
      watchId: "watch-typed",
      watchVersion: 1,
      ownerSession: "session-1",
      configGeneration: 1,
      profileJson: "{}",
      frontierJson: "{}",
      state: "active",
    };
    assert.throws(
      () => store.createWatchActivation({ ...activationInput, watchId: "missing-watch" }),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
    store.createWatchActivation(activationInput);
    assert.throws(
      () => store.createWatchActivation(activationInput),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );

    assert.throws(
      () => store.addReviewerReport("missing-cycle", 1, "accepted", "{}", "{}"),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
    assert.throws(
      () =>
        store.upsertPrWatermark({
          activationId: "missing-activation",
          repoFullName: "acme/widget",
          prNumber: 7,
          stream: "pull",
          eventId: "event-1",
          digest: "digest",
          valueJson: "{}",
          validatorJson: "{}",
          completeness: "complete",
          coverageBoundary: "none",
        }),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
    assert.throws(
      () => store.claimEvent("missing-activation", "event-typed", "pull", "claimed"),
      (error: unknown) => error instanceof StoreError && error.code === "store_not_found",
    );
    const modelCall = {
      id: "model-call-typed",
      profileJson: "{}",
      apiFamily: "openai-responses",
      adapterContractVersion: "v1",
      executionEpoch: "e1",
      contextEpoch: "c1",
      contextRevision: 0,
      attemptNo: 1,
      outcome: "final",
      usageJson: "{}",
    };
    store.recordModelCall(modelCall);
    assert.throws(
      () => store.recordModelCall(modelCall),
      (error: unknown) => error instanceof StoreError && error.code === "store_conflict",
    );
  });
});

test("requireLease rejects a heartbeat update that loses a takeover race", async () => {
  await withStore(async (store, path) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const raw = new DatabaseSync(path);
    try {
      raw.exec(`CREATE TRIGGER simulate_takeover_before_heartbeat
        BEFORE UPDATE OF heartbeat_at ON owner_lease
        BEGIN
          UPDATE owner_lease SET owner_token = 'owner-b', fencing_token = fencing_token + 1;
          SELECT RAISE(IGNORE);
        END`);
    } finally {
      raw.close();
    }
    assert.throws(
      () =>
        store.recordModelCall({
          profileJson: "{}",
          apiFamily: "openai-completions",
          adapterContractVersion: "1",
          executionEpoch: "e1",
          contextEpoch: "c1",
          contextRevision: 0,
          attemptNo: 1,
          outcome: "final",
          usageJson: "{}",
        }),
      (error: unknown) => error instanceof StoreError && error.code === "owner_lease_lost",
    );
    const lease = store.getOwnerLease();
    assert.equal(lease?.ownerToken, "owner-b");
    assert.equal(lease?.fencingToken, 2);
  });
});

test("store writes refresh the lease heartbeat and only stale dead owners can be taken over", async () => {
  let clock = 1000;
  const liveOptions = {
    now: () => clock,
    leaseStaleMs: 30_000,
    isPidAlive: () => true,
  };
  const deadOptions = {
    now: () => clock,
    leaseStaleMs: 30_000,
    isPidAlive: () => false,
  };
  await withStore(
    async (store, path) => {
      store.acquireOwnerLease("owner-a", process.pid);
      clock = 20_000;
      store.recordModelCall({
        profileJson: "{}",
        apiFamily: "openai-completions",
        adapterContractVersion: "1",
        executionEpoch: "e1",
        contextEpoch: "c1",
        contextRevision: 0,
        attemptNo: 1,
        outcome: "final",
        usageJson: "{}",
      });
      const assertOwnerActive = (options: typeof liveOptions): void => {
        const contender = new Store(path, options);
        try {
          assert.throws(
            () => contender.acquireOwnerLease("owner-b", process.pid),
            (error: unknown) => error instanceof StoreError && error.code === "owner_active",
          );
        } finally {
          contender.close();
        }
      };

      clock = 30_000;
      assertOwnerActive(deadOptions);
      clock = 40_000;
      assertOwnerActive(liveOptions);
      clock = 56_000;
      assertOwnerActive(liveOptions);

      const successor = new Store(path, deadOptions);
      try {
        const lease = successor.acquireOwnerLease("owner-b", process.pid);
        assert.equal(lease.fencingToken, 2);
        assert.throws(
          () =>
            store.recordModelCall({
              profileJson: "{}",
              apiFamily: "openai-completions",
              adapterContractVersion: "1",
              executionEpoch: "e1",
              contextEpoch: "c1",
              contextRevision: 0,
              attemptNo: 2,
              outcome: "final",
              usageJson: "{}",
            }),
          (error: unknown) =>
            error instanceof StoreError && error.code === "owner_lease_lost",
        );
      } finally {
        successor.close();
      }
    },
    liveOptions,
  );
});

test("store bounds recent status queries and parameterizes interrupted stop reason", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.createWatch({
      id: "watch-recent",
      version: 1,
      reposJson: "[\"acme/widget\"]",
      predicateJson: "{\"kind\":\"requested_reviewer\"}",
      permittedActionsJson: "[\"comment\"]",
      provenanceJson: "{}",
      state: "active",
    });
    for (let index = 0; index < 25; index += 1) {
      store.createWatchActivation({
        id: `activation-${index}`,
        watchId: "watch-recent",
        watchVersion: 1,
        ownerSession: "owner-a",
        configGeneration: 1,
        profileJson: "{}",
        frontierJson: "{\"choice\":\"new_baseline\"}",
        state: "active",
      });
      store.createWriteIntent({
        id: `intent-${index}`,
        kind: "review_submit_comment",
        targetJson: "{}",
        payloadJson: "{}",
        bodyDigest: "d",
        marker: `<!-- talking-cricket-intent:intent-${index} -->`,
        mode: "live",
        authorisingOriginJson: "{}",
        actingPrincipal: "1:alice",
        credentialPointer: "github",
      });
    }
    for (let index = 0; index < 12; index += 1) {
      store.recordModelCall({
        id: `call-${index}`,
        profileJson: "{}",
        apiFamily: "openai",
        adapterContractVersion: "1",
        executionEpoch: "e",
        contextEpoch: "c",
        contextRevision: 0,
        attemptNo: index,
        outcome: `outcome-${index}`,
        usageJson: "{}",
      });
    }

    assert.equal(store.countModelCalls(), 12);
    const calls = store.listRecentModelCalls(5);
    assert.deepEqual(
      calls.map((call) => call.outcome),
      ["outcome-7", "outcome-8", "outcome-9", "outcome-10", "outcome-11"],
    );
    assert.equal(store.listRecentModelCalls(0).length, 0);
    assert.equal(store.listRecentModelCalls(-3).length, 0);

    const activations = store.listRecentActivations(20);
    assert.equal(activations.length, 20);
    assert.equal(activations[0]?.id, "activation-5");
    assert.equal(activations[19]?.id, "activation-24");
    const intents = store.listRecentWriteIntents(20);
    assert.equal(intents.length, 20);
    assert.equal(intents[0]?.id, "intent-5");
    assert.equal(intents[19]?.id, "intent-24");
    const unresolved = store.listRecentUnresolvedWriteIntents(20);
    assert.equal(unresolved.length, 20);
    assert.equal(unresolved[0]?.id, "intent-5");
    assert.equal(store.listRecentUnresolvedWriteIntents(0).length, 0);

    assert.equal(store.markActiveActivationsInterrupted("config_reload"), 25);
    assert.equal(store.getWatchActivation("activation-24")?.stopReason, "config_reload");
    store.updateWatchState("watch-recent", "active");
    store.createWatchActivation({
      id: "activation-default",
      watchId: "watch-recent",
      watchVersion: 1,
      ownerSession: "owner-a",
      configGeneration: 2,
      profileJson: "{}",
      frontierJson: "{\"choice\":\"new_baseline\"}",
      state: "active",
    });
    assert.equal(store.markActiveActivationsInterrupted(), 1);
    assert.equal(store.getWatchActivation("activation-default")?.stopReason, "restart");
  });
});

test("store migrates a pre-change v1 schema with duplicate probe rows and missing blocked scopes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-store-migrate-"));
  const path = join(dir, "workflow.sqlite");
  try {
    const initial = new Store(path);
    initial.acquireOwnerLease("owner-a", process.pid);
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec("DROP INDEX capability_probes_profile_key");
    legacy.exec("DROP TABLE blocked_write_scopes");
    const insertProbe = legacy.prepare(
      `INSERT INTO capability_probes
        (id, provider, api_family, endpoint, model, effort, adapter_contract_version, capabilities_json, outcome, checked_at, harness_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const profile = [
      "opencode-go",
      "openai-completions",
      "https://example.invalid/v1/chat/completions",
      "deepseek-v4.1-flash",
      "",
      "1",
      "{}",
    ];
    insertProbe.run("probe-a", ...profile, "failed", 100, "0.1.0");
    insertProbe.run("probe-b", ...profile, "failed", 200, "0.1.0");
    insertProbe.run("probe-c", ...profile, "passed", 200, "0.1.0");
    legacy.close();

    const migrated = new Store(path);
    try {
      migrated.acquireOwnerLease("owner-a", process.pid);
      assert.equal(
        migrated.getLatestCapabilityProbe(
          "opencode-go",
          "openai-completions",
          "https://example.invalid/v1/chat/completions",
          "deepseek-v4.1-flash",
          "",
          "1",
        )?.id,
        "probe-c",
      );
      migrated.recordBlockedWriteScope({
        repoFullName: "ACME/Widget",
        action: "review_submit_comment",
        reason: "permission_denied",
        credentialPointer: "p",
      });
      assert.equal(
        migrated.getBlockedWriteScope("acme/widget")?.reason,
        "permission_denied",
      );
    } finally {
      migrated.close();
    }

    const checked = new DatabaseSync(path);
    try {
      const probes = checked
        .prepare("SELECT COUNT(*) AS count, MIN(id) AS id FROM capability_probes")
        .get() as { count: number; id: string };
      assert.equal(probes.count, 1);
      assert.equal(probes.id, "probe-c");
      assert.ok(
        checked
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'capability_probes_profile_key'",
          )
          .get() !== undefined,
      );
      assert.ok(
        checked
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'blocked_write_scopes'",
          )
          .get() !== undefined,
      );
    } finally {
      checked.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested transactions use savepoints and deeper failures roll back only the inner scope", async () => {
  await withStore((store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    const call = (id: string) => ({
      id,
      profileJson: "{}",
      apiFamily: "openai",
      adapterContractVersion: "1",
      executionEpoch: "e",
      contextEpoch: "c",
      contextRevision: 0,
      attemptNo: 1,
      outcome: "final",
      usageJson: "{}",
    });
    store.transaction(() => {
      store.recordModelCall(call("outer-1"));
      assert.throws(
        () =>
          store.transaction(() => {
            store.recordModelCall(call("inner-rolled-back"));
            throw new Error("inner failure");
          }),
        /inner failure/,
      );
      store.recordModelCall(call("outer-2"));
    });
    assert.throws(
      () =>
        store.transaction(() => {
          store.recordModelCall(call("outer-rolled-back"));
          throw new Error("outer failure");
        }),
      /outer failure/,
    );
    assert.deepEqual(
      store.listModelCalls().map((row) => row.id),
      ["outer-1", "outer-2"],
    );
  });
});

test("list queries tie-break identical timestamps by rowid and expose count queries", async () => {
  await withStore(
    (store) => {
      store.acquireOwnerLease("owner-a", process.pid);
      for (const id of ["watch-1", "watch-2"]) {
        store.createWatch({
          id,
          version: 1,
          reposJson: "[\"acme/widget\"]",
          predicateJson: "{\"kind\":\"requested_reviewer\"}",
          permittedActionsJson: "[\"comment\"]",
          provenanceJson: "{}",
          state: "active",
        });
      }
      for (const id of ["activation-1", "activation-2"]) {
        store.createWatchActivation({
          id,
          watchId: "watch-1",
          watchVersion: 1,
          ownerSession: "owner-a",
          configGeneration: 1,
          profileJson: "{}",
          frontierJson: "{}",
          state: "active",
        });
      }
      for (const id of ["intent-1", "intent-2"]) {
        store.createWriteIntent({
          id,
          kind: "pr_comment",
          targetJson: "{}",
          payloadJson: "{}",
          bodyDigest: "d",
          marker: `<!-- talking-cricket-intent:${id} -->`,
          mode: "live",
          authorisingOriginJson: "{}",
          actingPrincipal: "1:alice",
          credentialPointer: "p",
        });
      }
      for (const id of ["call-1", "call-2"]) {
        store.recordModelCall({
          id,
          profileJson: "{}",
          apiFamily: "openai",
          adapterContractVersion: "1",
          executionEpoch: "e",
          contextEpoch: "c",
          contextRevision: 0,
          attemptNo: 1,
          outcome: "final",
          usageJson: "{}",
        });
      }

      assert.deepEqual(store.listWatches().map((row) => row.id), ["watch-1", "watch-2"]);
      assert.deepEqual(store.listActivations().map((row) => row.id), [
        "activation-1",
        "activation-2",
      ]);
      assert.deepEqual(store.listActivations("watch-1").map((row) => row.id), [
        "activation-1",
        "activation-2",
      ]);
      assert.deepEqual(store.listWriteIntents().map((row) => row.id), [
        "intent-1",
        "intent-2",
      ]);
      assert.deepEqual(store.listUnresolvedWriteIntents().map((row) => row.id), [
        "intent-1",
        "intent-2",
      ]);
      assert.deepEqual(store.listModelCalls().map((row) => row.id), ["call-1", "call-2"]);
      assert.deepEqual(store.listModelCalls("cycle-none"), []);
      assert.equal(store.countActivations(), 2);
      assert.equal(store.countUnresolvedWriteIntents(), 2);
      store.updateWriteIntentOutcome("intent-1", "posted", "remote-1");
      assert.equal(store.countUnresolvedWriteIntents(), 1);
      assert.deepEqual(store.listUnresolvedWriteIntents().map((row) => row.id), ["intent-2"]);
    },
    { now: () => 1000 },
  );
});

test("store opens legacy databases that still contain a local_acknowledgements table", async () => {
  await withStore(async (store, path) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.releaseOwnerLease();
    const raw = new DatabaseSync(path);
    try {
      raw.exec("CREATE TABLE local_acknowledgements (id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, result_digest TEXT NOT NULL, created_at INTEGER NOT NULL)");
      raw.prepare("INSERT INTO local_acknowledgements (id, cycle_id, result_digest, created_at) VALUES (?, ?, ?, ?)").run(
        "legacy-ack",
        "cycle-legacy",
        "digest",
        1,
      );
    } finally {
      raw.close();
    }
    const reopened = new Store(path);
    try {
      reopened.acquireOwnerLease("owner-a", process.pid);
      assert.equal(reopened.getOwnerLease()?.ownerToken, "owner-a");
    } finally {
      reopened.close();
    }
    const checked = new DatabaseSync(path);
    try {
      const row = checked.prepare("SELECT result_digest FROM local_acknowledgements WHERE id = ?").get("legacy-ack") as { result_digest?: string } | undefined;
      assert.equal(row?.result_digest, "digest");
    } finally {
      checked.close();
    }
  });
});

test("heartbeatOwnerLease performs a single heartbeat read and update", async () => {
  let clock = 1000;
  let nowCalls = 0;
  await withStore(
    (store) => {
      store.acquireOwnerLease("owner-a", process.pid);
      nowCalls = 0;
      clock = 1500;
      store.heartbeatOwnerLease();
      assert.equal(nowCalls, 1);
    },
    {
      now: () => {
        nowCalls += 1;
        return clock;
      },
    },
  );
});

test("migrating legacy credential binding labels preserves invalid state", async () => {
  await withStore(async (store) => {
    store.acquireOwnerLease("owner-a", process.pid);
    store.upsertCredentialBinding({
      pointerLabel: "pass:talking-cricket/token",
      provider: "github",
      principal: "1:alice",
      verifiedAt: 1,
      state: "invalid",
    });
    store.migrateCredentialBindingLabel(
      "pass:talking-cricket/token",
      "pass:work#talking-cricket/token",
      "github",
    );
    assert.equal(store.getCredentialBinding("pass:talking-cricket/token", "github"), undefined);
    const migrated = store.getCredentialBinding("pass:work#talking-cricket/token", "github");
    assert.equal(migrated?.principal, "1:alice");
    assert.equal(migrated?.state, "invalid");
  });
});
