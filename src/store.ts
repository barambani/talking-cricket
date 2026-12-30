import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export const STORE_SCHEMA_VERSION = 1 as const;

export type StoreErrorCode =
  | "store_schema_incompatible"
  | "store_schema_partial"
  | "owner_active"
  | "owner_lease_lost"
  | "store_conflict"
  | "store_not_found";

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "StoreError";
    this.code = code;
  }
}

export interface StoreOptions {
  readonly now?: () => number;
  readonly leaseStaleMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface OwnerLease {
  readonly ownerToken: string;
  readonly ownerPid: number;
  readonly fencingToken: number;
  readonly acquiredAt: number;
}

export interface CreateCycleInput {
  readonly id: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly comparisonFingerprint: string;
  readonly profileJson: string;
  readonly configGeneration: number;
  readonly executionEpoch: string;
  readonly contextEpoch: string;
  readonly contextRevision: number;
  readonly status: string;
  readonly verdict?: string;
  readonly pinJson: string;
  readonly resultJson?: string;
  readonly watchId?: string;
  readonly activationId?: string;
}

export interface CycleRecord {
  readonly id: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly comparisonFingerprint: string;
  readonly profileJson: string;
  readonly configGeneration: number;
  readonly executionEpoch: string;
  readonly contextEpoch: string;
  readonly contextRevision: number;
  readonly status: string;
  readonly verdict: string | null;
  readonly pinJson: string;
  readonly resultJson: string | null;
  readonly watchId: string | null;
  readonly activationId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ReviewerReportRecord {
  readonly id: number;
  readonly cycleId: string;
  readonly slot: number;
  readonly status: string;
  readonly reportJson: string;
  readonly usageJson: string;
  readonly createdAt: number;
}

export type WriteIntentMode = "dry_run" | "live";
export type WriteIntentOutcome = "not_dispatched" | "posted" | "failed" | "indeterminate" | "dry_run_noop";

export interface CreateWriteIntentInput {
  readonly id: string;
  readonly cycleId?: string;
  readonly kind: string;
  readonly targetJson: string;
  readonly payloadJson: string;
  readonly bodyDigest: string;
  readonly marker: string;
  readonly mode: WriteIntentMode;
  readonly authorisingOriginJson: string;
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
}

export interface WriteIntentRecord {
  readonly id: string;
  readonly cycleId: string | null;
  readonly kind: string;
  readonly targetJson: string;
  readonly payloadJson: string;
  readonly bodyDigest: string;
  readonly marker: string;
  readonly mode: WriteIntentMode;
  readonly outcome: WriteIntentOutcome;
  readonly remoteId: string | null;
  readonly authorisingOriginJson: string;
  readonly actingPrincipal: string;
  readonly credentialPointer: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WriteAttemptRecord {
  readonly id: number;
  readonly intentId: string;
  readonly attemptNo: number;
  readonly outcome: string;
  readonly safeDetailJson: string;
  readonly createdAt: number;
}

export type ConfirmationKind =
  | "publish_review"
  | "watch_create"
  | "watch_stop"
  | "watch_reconfirm"
  | "credential_rebind";
export type ConfirmationStatus = "pending" | "consumed" | "invalidated";

export interface CreateConfirmationInput {
  readonly id: string;
  readonly kind: ConfirmationKind;
  readonly subjectJson: string;
  readonly version: number;
  readonly payloadDigest: string;
  readonly pinDigest: string;
  readonly scopeJson: string;
  readonly actingPrincipal: string;
}

export interface ConfirmationRecord {
  readonly id: string;
  readonly kind: ConfirmationKind;
  readonly subjectJson: string;
  readonly version: number;
  readonly payloadDigest: string;
  readonly pinDigest: string;
  readonly scopeJson: string;
  readonly actingPrincipal: string;
  readonly status: ConfirmationStatus;
  readonly createdAt: number;
  readonly consumedAt: number | null;
}

export interface CapabilityProbeInput {
  readonly id: string;
  readonly provider: string;
  readonly apiFamily: string;
  readonly endpoint: string;
  readonly model: string;
  readonly effort: string;
  readonly adapterContractVersion: string;
  readonly capabilitiesJson: string;
  readonly outcome: string;
  readonly checkedAt: number;
  readonly harnessVersion: string;
}

export interface WatchRecord {
  readonly id: string;
  readonly version: number;
  readonly reposJson: string;
  readonly predicateJson: string;
  readonly permittedActionsJson: string;
  readonly provenanceJson: string;
  readonly state: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WatchActivationRecord {
  readonly id: string;
  readonly watchId: string;
  readonly watchVersion: number;
  readonly ownerSession: string;
  readonly configGeneration: number;
  readonly profileJson: string;
  readonly frontierJson: string;
  readonly state: string;
  readonly startedAt: number;
  readonly stoppedAt: number | null;
  readonly stopReason: string | null;
}

export interface EventClaimResult {
  readonly claimed: boolean;
  readonly existingOutcome?: string;
}

export interface EventClaimRecord {
  readonly activationId: string;
  readonly eventId: string;
  readonly stream: string;
  readonly cycleId: string | null;
  readonly outcome: string;
  readonly createdAt: number;
}

export interface BlockedWriteScopeRecord {
  readonly repoFullName: string;
  readonly action: string;
  readonly reason: string;
  readonly credentialPointer: string;
  readonly blockedAt: number;
}

export interface CredentialBindingRecord {
  readonly pointerLabel: string;
  readonly provider: string;
  readonly principal: string;
  readonly verifiedAt: number;
  readonly state: string;
}

export interface ModelCallInput {
  readonly id?: string;
  readonly cycleId?: string;
  readonly reviewerSlot?: number;
  readonly profileJson: string;
  readonly apiFamily: string;
  readonly adapterContractVersion: string;
  readonly executionEpoch: string;
  readonly contextEpoch: string;
  readonly contextRevision: number;
  readonly attemptNo: number;
  readonly outcome: string;
  readonly usageJson: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_lease (
  workspace_id TEXT PRIMARY KEY,
  owner_token TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  fencing_token INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cycles (
  id TEXT PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  comparison_fingerprint TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  config_generation INTEGER NOT NULL,
  execution_epoch TEXT NOT NULL,
  context_epoch TEXT NOT NULL,
  context_revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  verdict TEXT,
  pin_json TEXT NOT NULL,
  result_json TEXT,
  watch_id TEXT,
  activation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL REFERENCES cycles(id),
  slot INTEGER NOT NULL,
  status TEXT NOT NULL,
  report_json TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(cycle_id, slot)
);
CREATE TABLE IF NOT EXISTS write_intents (
  id TEXT PRIMARY KEY,
  cycle_id TEXT REFERENCES cycles(id),
  kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('dry_run','live')),
  outcome TEXT NOT NULL CHECK(outcome IN ('not_dispatched','posted','failed','indeterminate','dry_run_noop')),
  remote_id TEXT,
  authorising_origin_json TEXT NOT NULL,
  acting_principal TEXT NOT NULL,
  credential_pointer TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS write_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL REFERENCES write_intents(id),
  attempt_no INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  safe_detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(intent_id, attempt_no)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('publish_review','watch_create','watch_stop','watch_reconfirm','credential_rebind')),
  subject_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  payload_digest TEXT NOT NULL,
  pin_digest TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  acting_principal TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','consumed','invalidated')),
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS capability_probes (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  api_family TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  adapter_contract_version TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  outcome TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  harness_version TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS capability_probes_profile_key
  ON capability_probes(provider, api_family, endpoint, model, effort, adapter_contract_version);
CREATE TABLE IF NOT EXISTS blocked_write_scopes (
  repo_full_name TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  credential_pointer TEXT NOT NULL,
  blocked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  repos_json TEXT NOT NULL,
  predicate_json TEXT NOT NULL,
  permitted_actions_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watch_activations (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watches(id),
  watch_version INTEGER NOT NULL,
  owner_session TEXT NOT NULL,
  config_generation INTEGER NOT NULL,
  profile_json TEXT NOT NULL,
  frontier_json TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  stopped_at INTEGER,
  stop_reason TEXT
);
CREATE TABLE IF NOT EXISTS event_claims (
  activation_id TEXT NOT NULL REFERENCES watch_activations(id),
  event_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  cycle_id TEXT,
  outcome TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(activation_id, event_id)
);
CREATE TABLE IF NOT EXISTS pr_watermarks (
  activation_id TEXT NOT NULL REFERENCES watch_activations(id),
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  stream TEXT NOT NULL,
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  value_json TEXT NOT NULL,
  validator_json TEXT NOT NULL,
  completeness TEXT NOT NULL,
  coverage_boundary TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(activation_id, repo_full_name, pr_number, stream)
);
CREATE TABLE IF NOT EXISTS credential_bindings (
  pointer_label TEXT NOT NULL,
  provider TEXT NOT NULL,
  principal TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY(pointer_label, provider)
);
CREATE TABLE IF NOT EXISTS model_calls (
  id TEXT PRIMARY KEY,
  cycle_id TEXT,
  reviewer_slot INTEGER,
  profile_json TEXT NOT NULL,
  api_family TEXT NOT NULL,
  adapter_contract_version TEXT NOT NULL,
  execution_epoch TEXT NOT NULL,
  context_epoch TEXT NOT NULL,
  context_revision INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const REQUIRED_TABLES = [
  "meta",
  "owner_lease",
  "cycles",
  "reviewer_reports",
  "write_intents",
  "write_attempts",
  "confirmations",
  "capability_probes",
  "watches",
  "watch_activations",
  "event_claims",
  "pr_watermarks",
  "credential_bindings",
  "model_calls",
] as const;

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code !== "ESRCH";
  }
}

function sqliteErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === "number" ? errcode : undefined;
}

function translateConstraintError(error: unknown, context: string): StoreError | undefined {
  if (error instanceof StoreError) return error;
  const errcode = sqliteErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (errcode === 787 || /FOREIGN KEY constraint failed/i.test(message)) {
    return new StoreError("store_not_found", `${context}: ${message}`);
  }
  if (
    errcode === 19 ||
    errcode === 1555 ||
    errcode === 2067 ||
    errcode === 1299 ||
    /UNIQUE constraint failed|PRIMARY KEY constraint failed|CHECK constraint failed|NOT NULL constraint failed/i.test(
      message,
    )
  ) {
    return new StoreError("store_conflict", `${context}: ${message}`);
  }
  return undefined;
}

function runStoreWrite<T>(context: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    const translated = translateConstraintError(error, context);
    throw translated ?? error;
  }
}

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.floor(limit);
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly leaseStaleMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly workspaceId = "default";
  private fencingToken: number | undefined;
  private ownerToken: string | undefined;
  private transactionDepth = 0;

  constructor(path: string, options: StoreOptions = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.now = options.now ?? Date.now;
    this.leaseStaleMs = options.leaseStaleMs ?? 30_000;
    this.isPidAlive = options.isPidAlive ?? defaultPidAlive;
    try {
      this.db.exec("PRAGMA foreign_keys = ON");
      this.openOrCreateSchema();
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Preserve the schema error if closing the handle also fails.
      }
      throw error;
    }
  }

  private closed = false;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private openOrCreateSchema(): void {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as unknown as ReadonlyArray<{ name: string }>;
    const tableNames = new Set(tables.map((row) => row.name));
    if (!tableNames.has("meta")) {
      if (tableNames.size > 0) {
        throw new StoreError(
          "store_schema_partial",
          "database has tables but no schema metadata; refusing partial store",
        );
      }
      this.transaction(() => {
        this.db.exec(SCHEMA_SQL);
        this.db
          .prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
          .run("schema_version", String(STORE_SCHEMA_VERSION));
      });
      return;
    }
    const versionRow = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get("schema_version") as { value?: string } | undefined;
    if (versionRow?.value !== String(STORE_SCHEMA_VERSION)) {
      throw new StoreError(
        "store_schema_incompatible",
        `unsupported schema version ${versionRow?.value ?? "missing"}`,
      );
    }
    for (const required of REQUIRED_TABLES) {
      if (!tableNames.has(required)) {
        throw new StoreError("store_schema_partial", `missing required table ${required}`);
      }
    }
    this.ensureAdditiveSchema();
  }

  private ensureAdditiveSchema(): void {
    this.transaction(() => {
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS blocked_write_scopes (
          repo_full_name TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          reason TEXT NOT NULL,
          credential_pointer TEXT NOT NULL,
          blocked_at INTEGER NOT NULL
        )`,
      );
      const index = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'capability_probes_profile_key'")
        .get()
      if (index === undefined) {
        this.db
          .prepare(
            `DELETE FROM capability_probes
             WHERE EXISTS (
               SELECT 1 FROM capability_probes newer
               WHERE newer.provider = capability_probes.provider
                 AND newer.api_family = capability_probes.api_family
                 AND newer.endpoint = capability_probes.endpoint
                 AND newer.model = capability_probes.model
                 AND newer.effort = capability_probes.effort
                 AND newer.adapter_contract_version = capability_probes.adapter_contract_version
                 AND (newer.checked_at > capability_probes.checked_at
                   OR (newer.checked_at = capability_probes.checked_at AND newer.rowid > capability_probes.rowid))
             )`,
          )
          .run();
        this.db.exec(
          `CREATE UNIQUE INDEX IF NOT EXISTS capability_probes_profile_key
             ON capability_probes(provider, api_family, endpoint, model, effort, adapter_contract_version)`,
        );
      }
    });
  }

  private requireLease(): number {
    const fencingToken = this.fencingToken;
    const ownerToken = this.ownerToken;
    if (fencingToken === undefined || ownerToken === undefined) {
      throw new StoreError("owner_lease_lost", "store has no active owner lease in this process");
    }
    const row = this.db
      .prepare(
        "SELECT owner_token, fencing_token FROM owner_lease WHERE workspace_id = ?",
      )
      .get(this.workspaceId) as { owner_token?: string; fencing_token?: number } | undefined;
    if (
      row === undefined ||
      row.owner_token !== ownerToken ||
      row.fencing_token !== fencingToken
    ) {
      throw new StoreError("owner_lease_lost", "owner lease is no longer held by this store");
    }
    const result = runStoreWrite("owner lease heartbeat", () =>
      this.db
        .prepare("UPDATE owner_lease SET heartbeat_at = ? WHERE workspace_id = ? AND fencing_token = ?")
        .run(this.now(), this.workspaceId, fencingToken),
    );
    if (Number(result.changes) !== 1) {
      throw new StoreError("owner_lease_lost", "lease heartbeat failed");
    }
    return fencingToken;
  }

  acquireOwnerLease(ownerToken: string, ownerPid: number): OwnerLease {
    const now = this.now();
    runStoreWrite(`owner lease ${ownerToken}`, () =>
      this.transaction(() => {
        const existing = this.db
          .prepare(
            "SELECT owner_token, owner_pid, fencing_token, acquired_at, heartbeat_at FROM owner_lease WHERE workspace_id = ?",
          )
          .get(this.workspaceId) as
          | {
              owner_token: string;
              owner_pid: number;
              fencing_token: number;
              acquired_at: number;
              heartbeat_at: number;
            }
          | undefined;
        if (existing !== undefined) {
          const sameProcess = existing.owner_token === ownerToken && existing.owner_pid === ownerPid;
          const stale = now - existing.heartbeat_at > this.leaseStaleMs;
          const alive = this.isPidAlive(existing.owner_pid);
          if (!sameProcess && (alive || !stale)) {
            throw new StoreError("owner_active", "another owner holds the workspace lease");
          }
          const fencingToken = sameProcess ? existing.fencing_token : existing.fencing_token + 1;
          this.db
            .prepare(
              "UPDATE owner_lease SET owner_token = ?, owner_pid = ?, fencing_token = ?, acquired_at = ?, heartbeat_at = ? WHERE workspace_id = ?",
            )
            .run(ownerToken, ownerPid, fencingToken, sameProcess ? existing.acquired_at : now, now, this.workspaceId);
          this.fencingToken = fencingToken;
          this.ownerToken = ownerToken;
          return;
        }
        this.db
          .prepare(
            "INSERT INTO owner_lease (workspace_id, owner_token, owner_pid, fencing_token, acquired_at, heartbeat_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(this.workspaceId, ownerToken, ownerPid, 1, now, now);
        this.fencingToken = 1;
        this.ownerToken = ownerToken;
      }),
    );
    const lease = this.getOwnerLease();
    if (lease === undefined) throw new StoreError("owner_lease_lost", "lease was not created");
    return lease;
  }

  getOwnerLease(): OwnerLease | undefined {
    const row = this.db
      .prepare(
        "SELECT owner_token, owner_pid, fencing_token, acquired_at FROM owner_lease WHERE workspace_id = ?",
      )
      .get(this.workspaceId) as
      | { owner_token: string; owner_pid: number; fencing_token: number; acquired_at: number }
      | undefined;
    if (row === undefined) return undefined;
    return {
      ownerToken: row.owner_token,
      ownerPid: row.owner_pid,
      fencingToken: row.fencing_token,
      acquiredAt: row.acquired_at,
    };
  }

  heartbeatOwnerLease(): void {
    this.requireLease();
  }

  releaseOwnerLease(): void {
    this.requireLease();
    runStoreWrite("owner lease release", () =>
      this.db
        .prepare("DELETE FROM owner_lease WHERE workspace_id = ? AND fencing_token = ?")
        .run(this.workspaceId, this.fencingToken as number),
    );
    this.fencingToken = undefined;
    this.ownerToken = undefined;
  }

  transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) {
      const savepoint = `tc_sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.transactionDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Outer rollback still discards partial inner work.
        }
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure; surface original error.
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  createCycle(input: CreateCycleInput): CycleRecord {
    this.requireLease();
    const now = this.now();
    runStoreWrite(`cycle ${input.id}`, () =>
      this.db
        .prepare(
          `INSERT INTO cycles (id, repo_full_name, pr_number, head_sha, base_sha, comparison_fingerprint, profile_json, config_generation, execution_epoch, context_epoch, context_revision, status, verdict, pin_json, result_json, watch_id, activation_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.repoFullName,
          input.prNumber,
          input.headSha,
          input.baseSha,
          input.comparisonFingerprint,
          input.profileJson,
          input.configGeneration,
          input.executionEpoch,
          input.contextEpoch,
          input.contextRevision,
          input.status,
          input.verdict ?? null,
          input.pinJson,
          input.resultJson ?? null,
          input.watchId ?? null,
          input.activationId ?? null,
          now,
          now,
        ),
    );
    return this.getCycle(input.id) as CycleRecord;
  }

  getFrozenCycleIdForActivationPr(
    activationId: string,
    repoFullName: string,
    prNumber: number,
    since: number,
  ): string | undefined {
    const row = this.db
      .prepare(
        "SELECT id FROM cycles WHERE activation_id = ? AND repo_full_name = ? AND pr_number = ? AND status = 'frozen' AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(activationId, repoFullName, prNumber, since) as { id?: string } | undefined;
    return row?.id;
  }

  hasWriteIntentForCycle(cycleId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM write_intents WHERE cycle_id = ? LIMIT 1")
      .get(cycleId);
    return row !== undefined;
  }

  getCycle(id: string): CycleRecord | undefined {
    const row = this.db.prepare("SELECT * FROM cycles WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id as string,
      repoFullName: row.repo_full_name as string,
      prNumber: row.pr_number as number,
      headSha: row.head_sha as string,
      baseSha: row.base_sha as string,
      comparisonFingerprint: row.comparison_fingerprint as string,
      profileJson: row.profile_json as string,
      configGeneration: row.config_generation as number,
      executionEpoch: row.execution_epoch as string,
      contextEpoch: row.context_epoch as string,
      contextRevision: row.context_revision as number,
      status: row.status as string,
      verdict: (row.verdict as string | null) ?? null,
      pinJson: row.pin_json as string,
      resultJson: (row.result_json as string | null) ?? null,
      watchId: (row.watch_id as string | null) ?? null,
      activationId: (row.activation_id as string | null) ?? null,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  updateCycleResult(id: string, status: string, verdict: string | null, resultJson: string): CycleRecord {
    this.requireLease();
    const result = runStoreWrite(`cycle ${id}`, () =>
      this.db
        .prepare("UPDATE cycles SET status = ?, verdict = ?, result_json = ?, updated_at = ? WHERE id = ?")
        .run(status, verdict, resultJson, this.now(), id),
    );
    if (Number(result.changes) !== 1) throw new StoreError("store_not_found", `cycle ${id}`);
    return this.getCycle(id) as CycleRecord;
  }

  addReviewerReport(
    cycleId: string,
    slot: number,
    status: string,
    reportJson: string,
    usageJson: string,
  ): ReviewerReportRecord {
    this.requireLease();
    const now = this.now();
    const id = runStoreWrite(`reviewer report cycle ${cycleId} slot ${slot}`, () => {
      const result = this.db
        .prepare(
          "INSERT INTO reviewer_reports (cycle_id, slot, status, report_json, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(cycleId, slot, status, reportJson, usageJson, now);
      return Number(result.lastInsertRowid);
    });
    return {
      id,
      cycleId,
      slot,
      status,
      reportJson,
      usageJson,
      createdAt: now,
    };
  }

  replaceReviewerReport(
    cycleId: string,
    slot: number,
    status: string,
    reportJson: string,
    usageJson: string,
  ): ReviewerReportRecord {
    this.requireLease();
    const existing = this.db
      .prepare("SELECT id, created_at FROM reviewer_reports WHERE cycle_id = ? AND slot = ?")
      .get(cycleId, slot) as { id?: number; created_at?: number } | undefined;
    if (existing?.id === undefined || existing.created_at === undefined) {
      throw new StoreError("store_not_found", `reviewer report cycle ${cycleId} slot ${slot}`);
    }
    runStoreWrite(`reviewer report cycle ${cycleId} slot ${slot}`, () =>
      this.db
        .prepare(
          "UPDATE reviewer_reports SET status = ?, report_json = ?, usage_json = ? WHERE cycle_id = ? AND slot = ?",
        )
        .run(status, reportJson, usageJson, cycleId, slot),
    );
    return {
      id: existing.id,
      cycleId,
      slot,
      status,
      reportJson,
      usageJson,
      createdAt: existing.created_at,
    };
  }

  listReviewerReports(cycleId: string): readonly ReviewerReportRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM reviewer_reports WHERE cycle_id = ? ORDER BY slot")
      .all(cycleId) as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as number,
      cycleId: row.cycle_id as string,
      slot: row.slot as number,
      status: row.status as string,
      reportJson: row.report_json as string,
      usageJson: row.usage_json as string,
      createdAt: row.created_at as number,
    }));
  }

  createWriteIntent(input: CreateWriteIntentInput): WriteIntentRecord {
    this.requireLease();
    const now = this.now();
    runStoreWrite(`write intent ${input.id}`, () =>
      this.db
        .prepare(
          `INSERT INTO write_intents (id, cycle_id, kind, target_json, payload_json, body_digest, marker, mode, outcome, remote_id, authorising_origin_json, acting_principal, credential_pointer, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.cycleId ?? null,
          input.kind,
          input.targetJson,
          input.payloadJson,
          input.bodyDigest,
          input.marker,
          input.mode,
          input.mode === "dry_run" ? "dry_run_noop" : "not_dispatched",
          input.authorisingOriginJson,
          input.actingPrincipal,
          input.credentialPointer,
          now,
          now,
        ),
    );
    return this.getWriteIntent(input.id) as WriteIntentRecord;
  }

  private writeIntentFromRow(row: Record<string, unknown>): WriteIntentRecord {
    return {
      id: row.id as string,
      cycleId: (row.cycle_id as string | null) ?? null,
      kind: row.kind as string,
      targetJson: row.target_json as string,
      payloadJson: row.payload_json as string,
      bodyDigest: row.body_digest as string,
      marker: row.marker as string,
      mode: row.mode as WriteIntentMode,
      outcome: row.outcome as WriteIntentOutcome,
      remoteId: (row.remote_id as string | null) ?? null,
      authorisingOriginJson: row.authorising_origin_json as string,
      actingPrincipal: row.acting_principal as string,
      credentialPointer: row.credential_pointer as string,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  getWriteIntent(id: string): WriteIntentRecord | undefined {
    const row = this.db.prepare("SELECT * FROM write_intents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? undefined : this.writeIntentFromRow(row);
  }

  updateWriteIntentOutcome(
    id: string,
    outcome: WriteIntentOutcome,
    remoteId?: string,
  ): WriteIntentRecord {
    this.requireLease();
    const existing = this.getWriteIntent(id);
    if (existing === undefined) throw new StoreError("store_not_found", `write intent ${id}`);
    if (existing.mode === "dry_run" && outcome !== "dry_run_noop" && outcome !== "failed") {
      throw new StoreError("store_conflict", "dry-run write intent cannot transition to a live outcome");
    }
    const result = runStoreWrite(`write intent ${id}`, () =>
      this.db
        .prepare("UPDATE write_intents SET outcome = ?, remote_id = COALESCE(?, remote_id), updated_at = ? WHERE id = ?")
        .run(outcome, remoteId ?? null, this.now(), id),
    );
    if (Number(result.changes) !== 1) throw new StoreError("store_not_found", `write intent ${id}`);
    return this.getWriteIntent(id) as WriteIntentRecord;
  }

  addWriteAttempt(
    intentId: string,
    attemptNo: number,
    outcome: string,
    safeDetailJson: string,
  ): void {
    this.requireLease();
    runStoreWrite(`write attempt ${attemptNo} for intent ${intentId}`, () =>
      this.db
        .prepare(
          "INSERT INTO write_attempts (intent_id, attempt_no, outcome, safe_detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(intentId, attemptNo, outcome, safeDetailJson, this.now()),
    );
  }

  listWriteAttempts(intentId: string): readonly WriteAttemptRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM write_attempts WHERE intent_id = ? ORDER BY attempt_no")
      .all(intentId) as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as number,
      intentId: row.intent_id as string,
      attemptNo: row.attempt_no as number,
      outcome: row.outcome as string,
      safeDetailJson: row.safe_detail_json as string,
      createdAt: row.created_at as number,
    }));
  }

  listUnresolvedWriteIntents(): readonly WriteIntentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM write_intents WHERE outcome IN ('not_dispatched','indeterminate') ORDER BY created_at, rowid")
      .all() as unknown as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => this.writeIntentFromRow(row));
  }

  countUnresolvedWriteIntents(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM write_intents WHERE outcome IN ('not_dispatched','indeterminate')")
      .get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  listRecentUnresolvedWriteIntents(limit: number): readonly WriteIntentRecord[] {
    const bounded = normalizeLimit(limit);
    if (bounded === 0) return [];
    const rows = this.db
      .prepare(
        "SELECT id FROM write_intents WHERE outcome IN ('not_dispatched','indeterminate') ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(bounded) as unknown as ReadonlyArray<{ id: string }>;
    return rows.map((row) => this.getWriteIntent(row.id) as WriteIntentRecord).reverse();
  }

  listWriteIntents(): readonly WriteIntentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM write_intents ORDER BY created_at, rowid")
      .all() as unknown as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => this.writeIntentFromRow(row));
  }

  listRecentWriteIntents(limit: number): readonly WriteIntentRecord[] {
    const bounded = normalizeLimit(limit);
    if (bounded === 0) return [];
    const rows = this.db
      .prepare("SELECT id FROM write_intents ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(bounded) as unknown as ReadonlyArray<{ id: string }>;
    return rows.map((row) => this.getWriteIntent(row.id) as WriteIntentRecord).reverse();
  }

  createConfirmation(input: CreateConfirmationInput): ConfirmationRecord {
    this.requireLease();
    const now = this.now();
    runStoreWrite(`confirmation ${input.id}`, () =>
      this.db
        .prepare(
          `INSERT INTO confirmations (id, kind, subject_json, version, payload_digest, pin_digest, scope_json, acting_principal, status, created_at, consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        )
        .run(
          input.id,
          input.kind,
          input.subjectJson,
          input.version,
          input.payloadDigest,
          input.pinDigest,
          input.scopeJson,
          input.actingPrincipal,
          now,
        ),
    );
    return this.getConfirmation(input.id) as ConfirmationRecord;
  }

  getConfirmation(id: string): ConfirmationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM confirmations WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id as string,
      kind: row.kind as ConfirmationKind,
      subjectJson: row.subject_json as string,
      version: row.version as number,
      payloadDigest: row.payload_digest as string,
      pinDigest: row.pin_digest as string,
      scopeJson: row.scope_json as string,
      actingPrincipal: row.acting_principal as string,
      status: row.status as ConfirmationStatus,
      createdAt: row.created_at as number,
      consumedAt: (row.consumed_at as number | null) ?? null,
    };
  }

  consumeConfirmation(id: string): boolean {
    this.requireLease();
    const result = runStoreWrite(`confirmation ${id}`, () =>
      this.db
        .prepare("UPDATE confirmations SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'pending'")
        .run(this.now(), id),
    );
    return Number(result.changes) === 1;
  }

  invalidateConfirmation(id: string): boolean {
    this.requireLease();
    const result = runStoreWrite(`confirmation ${id}`, () =>
      this.db
        .prepare("UPDATE confirmations SET status = 'invalidated' WHERE id = ? AND status = 'pending'")
        .run(id),
    );
    return Number(result.changes) === 1;
  }

  invalidatePendingConfirmations(): number {
    this.requireLease();
    const result = runStoreWrite("confirmations", () =>
      this.db
        .prepare("UPDATE confirmations SET status = 'invalidated' WHERE status = 'pending'")
        .run(),
    );
    return Number(result.changes);
  }

  recordCapabilityProbe(input: CapabilityProbeInput): void {
    this.requireLease();
    runStoreWrite(`capability probe ${input.id}`, () =>
      this.db
        .prepare(
          `INSERT INTO capability_probes (id, provider, api_family, endpoint, model, effort, adapter_contract_version, capabilities_json, outcome, checked_at, harness_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider, api_family, endpoint, model, effort, adapter_contract_version) DO UPDATE SET
             id = excluded.id,
             capabilities_json = excluded.capabilities_json,
             outcome = excluded.outcome,
             checked_at = excluded.checked_at,
             harness_version = excluded.harness_version`,
        )
        .run(
          input.id,
          input.provider,
          input.apiFamily,
          input.endpoint,
          input.model,
          input.effort,
          input.adapterContractVersion,
          input.capabilitiesJson,
          input.outcome,
          input.checkedAt,
          input.harnessVersion,
        ),
    );
  }

  getLatestCapabilityProbe(
    provider: string,
    apiFamily: string,
    endpoint: string,
    model: string,
    effort: string,
    adapterContractVersion: string,
  ): CapabilityProbeInput | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM capability_probes
         WHERE provider = ? AND api_family = ? AND endpoint = ? AND model = ? AND effort = ? AND adapter_contract_version = ?
         ORDER BY checked_at DESC, rowid DESC LIMIT 1`,
      )
      .get(provider, apiFamily, endpoint, model, effort, adapterContractVersion) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id as string,
      provider: row.provider as string,
      apiFamily: row.api_family as string,
      endpoint: row.endpoint as string,
      model: row.model as string,
      effort: row.effort as string,
      adapterContractVersion: row.adapter_contract_version as string,
      capabilitiesJson: row.capabilities_json as string,
      outcome: row.outcome as string,
      checkedAt: row.checked_at as number,
      harnessVersion: row.harness_version as string,
    };
  }

  createWatch(input: {
    readonly id: string;
    readonly version: number;
    readonly reposJson: string;
    readonly predicateJson: string;
    readonly permittedActionsJson: string;
    readonly provenanceJson: string;
    readonly state: string;
  }): WatchRecord {
    this.requireLease();
    const now = this.now();
    runStoreWrite(`watch ${input.id}`, () =>
      this.db
        .prepare(
          "INSERT INTO watches (id, version, repos_json, predicate_json, permitted_actions_json, provenance_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.id,
          input.version,
          input.reposJson,
          input.predicateJson,
          input.permittedActionsJson,
          input.provenanceJson,
          input.state,
          now,
          now,
        ),
    );
    return this.getWatch(input.id) as WatchRecord;
  }

  getWatch(id: string): WatchRecord | undefined {
    const row = this.db.prepare("SELECT * FROM watches WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id as string,
      version: row.version as number,
      reposJson: row.repos_json as string,
      predicateJson: row.predicate_json as string,
      permittedActionsJson: row.permitted_actions_json as string,
      provenanceJson: row.provenance_json as string,
      state: row.state as string,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  updateWatchState(id: string, state: string): WatchRecord {
    this.requireLease();
    const result = runStoreWrite(`watch ${id}`, () =>
      this.db
        .prepare("UPDATE watches SET state = ?, updated_at = ? WHERE id = ?")
        .run(state, this.now(), id),
    );
    if (Number(result.changes) !== 1) throw new StoreError("store_not_found", `watch ${id}`);
    return this.getWatch(id) as WatchRecord;
  }

  listWatches(): readonly WatchRecord[] {
    const rows = this.db.prepare("SELECT * FROM watches ORDER BY created_at, rowid").all() as ReadonlyArray<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      id: row.id as string,
      version: row.version as number,
      reposJson: row.repos_json as string,
      predicateJson: row.predicate_json as string,
      permittedActionsJson: row.permitted_actions_json as string,
      provenanceJson: row.provenance_json as string,
      state: row.state as string,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    }));
  }

  listActivations(watchId?: string): readonly WatchActivationRecord[] {
    const rows = (
      watchId === undefined
        ? this.db.prepare("SELECT * FROM watch_activations ORDER BY started_at, rowid").all()
        : this.db
            .prepare("SELECT * FROM watch_activations WHERE watch_id = ? ORDER BY started_at, rowid")
            .all(watchId)
    ) as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as string,
      watchId: row.watch_id as string,
      watchVersion: row.watch_version as number,
      ownerSession: row.owner_session as string,
      configGeneration: row.config_generation as number,
      profileJson: row.profile_json as string,
      frontierJson: row.frontier_json as string,
      state: row.state as string,
      startedAt: row.started_at as number,
      stoppedAt: (row.stopped_at as number | null) ?? null,
      stopReason: (row.stop_reason as string | null) ?? null,
    }));
  }

  listActiveActivations(): readonly WatchActivationRecord[] {
    return this.listActivations().filter((activation) => activation.state === "active");
  }

  countActivations(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM watch_activations").get() as
      | { count?: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  listRecentActivations(limit: number): readonly WatchActivationRecord[] {
    const bounded = normalizeLimit(limit);
    if (bounded === 0) return [];
    const rows = this.db
      .prepare("SELECT id FROM watch_activations ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(bounded) as unknown as ReadonlyArray<{ id: string }>;
    return rows.map((row) => this.getWatchActivation(row.id) as WatchActivationRecord).reverse();
  }

  createWatchActivation(input: {
    readonly id: string;
    readonly watchId: string;
    readonly watchVersion: number;
    readonly ownerSession: string;
    readonly configGeneration: number;
    readonly profileJson: string;
    readonly frontierJson: string;
    readonly state: string;
  }): WatchActivationRecord {
    this.requireLease();
    runStoreWrite(`watch activation ${input.id}`, () =>
      this.db
        .prepare(
          "INSERT INTO watch_activations (id, watch_id, watch_version, owner_session, config_generation, profile_json, frontier_json, state, started_at, stopped_at, stop_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
        )
        .run(
          input.id,
          input.watchId,
          input.watchVersion,
          input.ownerSession,
          input.configGeneration,
          input.profileJson,
          input.frontierJson,
          input.state,
          this.now(),
        ),
    );
    return this.getWatchActivation(input.id) as WatchActivationRecord;
  }

  getWatchActivation(id: string): WatchActivationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM watch_activations WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id as string,
      watchId: row.watch_id as string,
      watchVersion: row.watch_version as number,
      ownerSession: row.owner_session as string,
      configGeneration: row.config_generation as number,
      profileJson: row.profile_json as string,
      frontierJson: row.frontier_json as string,
      state: row.state as string,
      startedAt: row.started_at as number,
      stoppedAt: (row.stopped_at as number | null) ?? null,
      stopReason: (row.stop_reason as string | null) ?? null,
    };
  }

  updateWatchActivation(
    id: string,
    state: string,
    stopReason?: string,
    frontierJson?: string,
  ): WatchActivationRecord {
    this.requireLease();
    const existing = this.getWatchActivation(id);
    if (existing === undefined) throw new StoreError("store_not_found", `activation ${id}`);
    const stoppedAt = stopReason === undefined ? existing.stoppedAt : this.now();
    const result = runStoreWrite(`activation ${id}`, () =>
      this.db
        .prepare(
          "UPDATE watch_activations SET state = ?, stopped_at = ?, stop_reason = ?, frontier_json = COALESCE(?, frontier_json) WHERE id = ?",
        )
        .run(state, stoppedAt, stopReason ?? existing.stopReason, frontierJson ?? null, id),
    );
    if (Number(result.changes) !== 1) throw new StoreError("store_not_found", `activation ${id}`);
    return this.getWatchActivation(id) as WatchActivationRecord;
  }

  markActiveActivationsInterrupted(stopReason = "restart"): number {
    this.requireLease();
    return runStoreWrite("watch activations interrupt", () =>
      this.transaction(() => {
        const now = this.now();
        const activeRows = this.db
          .prepare("SELECT id, watch_id FROM watch_activations WHERE state = 'active'")
          .all() as unknown as ReadonlyArray<{ id: string; watch_id: string }>;
        for (const row of activeRows) {
          this.db
            .prepare("UPDATE watch_activations SET state = 'interrupted_pending_reconfirmation', stopped_at = ?, stop_reason = ? WHERE id = ?")
            .run(now, stopReason, row.id);
          this.db
            .prepare("UPDATE watches SET state = 'interrupted_pending_reconfirmation', updated_at = ? WHERE id = ? AND state = 'active'")
            .run(now, row.watch_id);
        }
        return activeRows.length;
      }),
    );
  }

  claimEvent(
    activationId: string,
    eventId: string,
    stream: string,
    outcome: string,
    cycleId?: string,
  ): EventClaimResult {
    this.requireLease();
    const inserted = runStoreWrite(`event claim ${activationId}/${eventId}`, () =>
      this.db
        .prepare(
          "INSERT OR IGNORE INTO event_claims (activation_id, event_id, stream, cycle_id, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(activationId, eventId, stream, cycleId ?? null, outcome, this.now()),
    );
    if (Number(inserted.changes) === 1) return { claimed: true };
    const existing = this.db
      .prepare("SELECT outcome FROM event_claims WHERE activation_id = ? AND event_id = ?")
      .get(activationId, eventId) as { outcome?: string } | undefined;
    return existing === undefined
      ? { claimed: false }
      : {
          claimed: false,
          ...(existing.outcome === undefined ? {} : { existingOutcome: existing.outcome }),
        };
  }

  deleteEventClaim(activationId: string, eventId: string): void {
    this.requireLease();
    runStoreWrite(`event claim ${activationId}/${eventId}`, () =>
      this.db
        .prepare("DELETE FROM event_claims WHERE activation_id = ? AND event_id = ?")
        .run(activationId, eventId),
    );
  }

  getEventClaim(activationId: string, eventId: string): EventClaimRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM event_claims WHERE activation_id = ? AND event_id = ?")
      .get(activationId, eventId) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    return {
      activationId: row.activation_id as string,
      eventId: row.event_id as string,
      stream: row.stream as string,
      cycleId: (row.cycle_id as string | null) ?? null,
      outcome: row.outcome as string,
      createdAt: row.created_at as number,
    };
  }

  updateEventClaimOutcome(
    activationId: string,
    eventId: string,
    outcome: string,
    cycleId?: string,
  ): void {
    this.requireLease();
    const result = runStoreWrite(`event claim ${activationId}/${eventId}`, () =>
      this.db
        .prepare(
          "UPDATE event_claims SET outcome = ?, cycle_id = COALESCE(?, cycle_id) WHERE activation_id = ? AND event_id = ?",
        )
        .run(outcome, cycleId ?? null, activationId, eventId),
    );
    if (Number(result.changes) !== 1) {
      throw new StoreError("store_not_found", `event claim ${activationId}/${eventId}`);
    }
  }

  upsertPrWatermark(input: {
    readonly activationId: string;
    readonly repoFullName: string;
    readonly prNumber: number;
    readonly stream: string;
    readonly eventId: string;
    readonly digest: string;
    readonly valueJson: string;
    readonly validatorJson: string;
    readonly completeness: string;
    readonly coverageBoundary: string;
  }): void {
    this.requireLease();
    runStoreWrite(`pr watermark ${input.activationId}/${input.repoFullName}#${input.prNumber}/${input.stream}`, () =>
      this.db
        .prepare(
          `INSERT INTO pr_watermarks (activation_id, repo_full_name, pr_number, stream, event_id, digest, value_json, validator_json, completeness, coverage_boundary, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(activation_id, repo_full_name, pr_number, stream) DO UPDATE SET
             event_id = excluded.event_id, digest = excluded.digest, value_json = excluded.value_json,
             validator_json = excluded.validator_json, completeness = excluded.completeness,
             coverage_boundary = excluded.coverage_boundary, updated_at = excluded.updated_at`,
        )
        .run(
          input.activationId,
          input.repoFullName,
          input.prNumber,
          input.stream,
          input.eventId,
          input.digest,
          input.valueJson,
          input.validatorJson,
          input.completeness,
          input.coverageBoundary,
          this.now(),
        ),
    );
  }

  getPrWatermark(
    activationId: string,
    repoFullName: string,
    prNumber: number,
    stream: string,
  ): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        "SELECT * FROM pr_watermarks WHERE activation_id = ? AND repo_full_name = ? AND pr_number = ? AND stream = ?",
      )
      .get(activationId, repoFullName, prNumber, stream) as Record<string, unknown> | undefined;
  }

  upsertCredentialBinding(record: CredentialBindingRecord): void {
    this.requireLease();
    runStoreWrite(`credential binding ${record.pointerLabel}/${record.provider}`, () =>
      this.db
        .prepare(
          `INSERT INTO credential_bindings (pointer_label, provider, principal, verified_at, state) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(pointer_label, provider) DO UPDATE SET principal = excluded.principal, verified_at = excluded.verified_at, state = excluded.state`,
        )
        .run(record.pointerLabel, record.provider, record.principal, record.verifiedAt, record.state),
    );
  }

  getCredentialBinding(pointerLabel: string, provider: string): CredentialBindingRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM credential_bindings WHERE pointer_label = ? AND provider = ?")
      .get(pointerLabel, provider) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    return {
      pointerLabel: row.pointer_label as string,
      provider: row.provider as string,
      principal: row.principal as string,
      verifiedAt: row.verified_at as number,
      state: row.state as string,
    };
  }

  migrateCredentialBindingLabel(oldLabel: string, newLabel: string, provider: string): void {
    if (oldLabel === newLabel) return;
    this.requireLease();
    this.transaction(() => {
      const oldRow = this.db
        .prepare("SELECT * FROM credential_bindings WHERE pointer_label = ? AND provider = ?")
        .get(oldLabel, provider) as Record<string, unknown> | undefined;
      if (oldRow === undefined) return;
      const existing = this.db
        .prepare("SELECT 1 FROM credential_bindings WHERE pointer_label = ? AND provider = ?")
        .get(newLabel, provider);
      if (existing === undefined) {
        runStoreWrite("credential binding migration", () =>
          this.db
            .prepare(
              "INSERT INTO credential_bindings (pointer_label, provider, principal, verified_at, state) VALUES (?, ?, ?, ?, ?)",
            )
            .run(newLabel, provider, oldRow.principal as string, oldRow.verified_at as number, oldRow.state as string),
        );
      }
      this.db
        .prepare("DELETE FROM credential_bindings WHERE pointer_label = ? AND provider = ?")
        .run(oldLabel, provider);
    });
  }

  setCredentialBindingState(pointerLabel: string, provider: string, state: string): void {
    this.requireLease();
    runStoreWrite(`credential binding ${pointerLabel}/${provider}`, () =>
      this.db
        .prepare("UPDATE credential_bindings SET state = ? WHERE pointer_label = ? AND provider = ?")
        .run(state, pointerLabel, provider),
    );
  }

  recordBlockedWriteScope(input: {
    readonly repoFullName: string;
    readonly action: string;
    readonly reason: string;
    readonly credentialPointer: string;
  }): void {
    this.requireLease();
    runStoreWrite(`blocked write scope ${input.repoFullName}`, () =>
      this.db
        .prepare(
          `INSERT INTO blocked_write_scopes (repo_full_name, action, reason, credential_pointer, blocked_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             action = excluded.action,
             reason = excluded.reason,
             credential_pointer = excluded.credential_pointer,
             blocked_at = excluded.blocked_at`,
        )
        .run(
          input.repoFullName.toLowerCase(),
          input.action,
          input.reason,
          input.credentialPointer,
          this.now(),
        ),
    );
  }

  getBlockedWriteScope(repoFullName: string): BlockedWriteScopeRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM blocked_write_scopes WHERE lower(repo_full_name) = ? ORDER BY blocked_at DESC, rowid DESC LIMIT 1",
      )
      .get(repoFullName.toLowerCase()) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    return {
      repoFullName: row.repo_full_name as string,
      action: row.action as string,
      reason: row.reason as string,
      credentialPointer: row.credential_pointer as string,
      blockedAt: row.blocked_at as number,
    };
  }

  listBlockedWriteScopes(): readonly BlockedWriteScopeRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM blocked_write_scopes ORDER BY blocked_at DESC, rowid DESC")
      .all() as unknown as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => ({
      repoFullName: row.repo_full_name as string,
      action: row.action as string,
      reason: row.reason as string,
      credentialPointer: row.credential_pointer as string,
      blockedAt: row.blocked_at as number,
    }));
  }

  clearBlockedWriteScopes(): void {
    this.requireLease();
    runStoreWrite("clear blocked write scopes", () =>
      this.db.prepare("DELETE FROM blocked_write_scopes").run(),
    );
  }

  recordModelCall(input: ModelCallInput): string {
    this.requireLease();
    const id = input.id ?? randomUUID();
    runStoreWrite(`model call ${id}`, () =>
      this.db
        .prepare(
          `INSERT INTO model_calls (id, cycle_id, reviewer_slot, profile_json, api_family, adapter_contract_version, execution_epoch, context_epoch, context_revision, attempt_no, outcome, usage_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.cycleId ?? null,
          input.reviewerSlot ?? null,
          input.profileJson,
          input.apiFamily,
          input.adapterContractVersion,
          input.executionEpoch,
          input.contextEpoch,
          input.contextRevision,
          input.attemptNo,
          input.outcome,
          input.usageJson,
          this.now(),
        ),
    );
    return id;
  }

  listModelCalls(cycleId?: string): readonly Record<string, unknown>[] {
    if (cycleId === undefined) {
      return this.db.prepare("SELECT * FROM model_calls ORDER BY created_at, rowid").all() as ReadonlyArray<
        Record<string, unknown>
      >;
    }
    return this.db
      .prepare("SELECT * FROM model_calls WHERE cycle_id = ? ORDER BY created_at, rowid")
      .all(cycleId) as ReadonlyArray<Record<string, unknown>>;
  }

  listRecentModelCalls(limit: number): readonly Record<string, unknown>[] {
    const bounded = normalizeLimit(limit);
    if (bounded === 0) return [];
    const rows = this.db
      .prepare("SELECT * FROM model_calls ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(bounded) as ReadonlyArray<Record<string, unknown>>;
    return [...rows].reverse();
  }

  countModelCalls(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM model_calls").get() as
      | { count?: number }
      | undefined;
    return Number(row?.count ?? 0);
  }
}
