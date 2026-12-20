# Talking Cricket — Design Draft

**Date:** 2026-12-19  
**Source:** [concepts_brief.md](concepts_brief.md)  
**Status:** Implementation draft after consolidated EGM review resolution, targeting TypeScript on Node.js 26.

## The Problem

Operators want a coordinator they can talk to in natural English that reviews GitHub pull requests with independent model reviewers, posts authorised review activity, and can run monitoring watches for repositories they care about. Existing coding agents either let a model call arbitrary tools or hide context and credential handling. The harness must own model context, secret resolution, evidence pinning, publication authority and recovery state while keeping the operator interaction conversational. This document is a greenfield design; no application source code exists yet.

## Overview

Talking Cricket is a TypeScript application targeting Node.js 26. It requires no runtime npm dependencies; the implementation uses Node built-ins: native TypeScript type stripping, `fetch`, `node:sqlite`, `node:test`, `node:child_process`, `node:readline` and `node:crypto`. The operator interacts in natural English; no command vocabulary is required. Internal state transitions remain typed.

Main capabilities:

- Local operator config in a Pi-style local agent directory (Pi is a local agent harness whose configuration lives under a user agent directory; Talking Cricket uses its own directory `~/.talking-cricket/agent`).
- Credential pointers for `pass` and macOS Keychain, resolved in memory with explicit re-resolution and principal checks.
- Stateless provider adapters for OpenAI Responses (`gpt-6.3-astra` at `low`) and opencode-go chat completions (`deepseek-v4.1-flash`, no effort field).
- GitHub.com adapter using one fine-grained PAT, numeric principal binding, pinned evidence and review-only actions.
- Independent reviewer runs, deterministic verdict calculation, coordinator synthesis and frozen results.
- Application-owned publisher with durable intents, confirmations, markers, reconciliation and dry-run no-ops.
- Monitoring watches with typed predicates, session-bound activations, adaptive polling, conditional requests, event claims/watermarks and self-comment suppression.
- SQLite workflow store and shared TUI/headless operations.

## Goals

1. Own model turns, independent reviewer execution, context assembly, capacity guarding and basic compaction (summarising older context into a model-written checkpoint while retaining recent complete exchanges and authoritative evidence), with typed outcomes.
2. Read GitHub PR facts and pinned source through one least-privilege PAT, with explicit incomplete/unknown outcomes.
3. Post only allowed review activity through a deterministic publisher, with a durable ledger, marker reconciliation, dry-run no-ops and zero remote writes in dry-run.
4. Support supervised conversational review requests and autonomous monitoring watches with explicit operator confirmation and stop/reconfirm lifecycle.
5. Keep operator interaction natural English while retaining typed internal actions and audit.
6. Keep secrets memory-only, pointer-driven, never logged or persisted.
7. Keep durable state recoverable and auditable without auto-resuming watches or replaying consumed writes.

## Non-Goals

1. Remote merging, closing, labelling, assignee changes, repository administration or comment edit/delete.
2. `REQUEST_CHANGES` GitHub review events (no blocking reviews) or automatic merge.
3. Multiple GitHub API keys/accounts/hosts, persistent coordinator/reviewer sessions across process runs.
4. Advanced context-window management beyond the first capacity guard and basic compaction; learned calibration decreases.
5. Autonomous spend/token ceilings or cycle-rate caps (operator can stop/pause; usage is still recorded).
6. Webhook service, detached background daemon or network control endpoint.

## Glossary

- **Reviewer count (N):** configured `reviewer_count` integer, default 3; required independent evaluations per cycle.
- **Accepted report:** a reviewer call returned validated structured output with complete or incomplete assessment and explicit gaps; execution failure/cancellation is not a report.
- **Confirmed blocking finding:** a validated finding of severity `blocker` present in an accepted report for the cycle; the application derives this, not model prose.
- **Complete assessment:** accepted report with no unresolved required gaps. Clean means complete with zero confirmed findings.
- **Convergence-ready:** every expected reviewer slot has one durably accepted report. Otherwise the cycle records an explicit unconverged collection.
- **Anchor:** an inline GitHub review-comment target `{path, side, line}` bound to the reviewed commit and PR comparison.
- **PR comparison fingerprint:** SHA-256 digest of canonical admitted `base_sha`, `head_sha`, merge-base, ordered changed-file paths/statuses and patch bodies.
- **Stale at post:** current PR comparison fingerprint differs from the cycle's admitted fingerprint.
- **Compaction:** replacing older completed exchanges with a model-written checkpoint (CP1–CP4: task/progress, candidate findings, remaining work, operative instructions) plus recent complete exchanges; authoritative evidence stays outside the context.
- **Owner session:** one foreground application process holding the workspace owner lease.
- **Pending action:** application-owned proposed typed operation rendered conversationally; only an operator chat answer can confirm it.
- **Execution epoch / context epoch / context revision:** config+profile+adapter generation; cycle boundary or profile change; monotonic counter of committed compactions.
- **Monitoring watch:** operator-confirmed durable definition of repositories, predicate and permitted actions; separate from its session-bound activation.

## Risks & Mitigations

- **Untrusted PR content steering authority:** PR titles, bodies, diffs and comments are labelled evidence, never instructions. Operator-channel answers alone confirm pending actions; the model cannot create confirmations, write targets, watch scope or action kinds.
- **Secret leakage:** config holds pointers only; fixed argv/no shell lookup with sanitized environment, bounded timeout and stdout; memory-only cache; central redaction; status exposes pointer health without values.
- **Wrong-account or revoked credential:** cache entries carry pointer+verified principal; `401` invalidates binding/confirmations and evicts cache; changed principal suspends watches and requires explicit rebind/reconfirmation; no retry under another account.
- **Duplicate or lost publication:** durable intents/markers before dispatch; grouped review action atomicity; indeterminate writes reconcile via marker/read-back and never blind-retry; unresolved intents block writes for that PR.
- **Posting stale review:** compare current PR comparison fingerprint against admitted pin before dispatch; mismatch is `review_stale_at_post` requiring a new cycle; invalid anchors fail `anchor_invalid_at_post` with no PR-level fallback.
- **Polling/API quota exhaustion:** one credential/resource-scoped governor with review/write priority, coalescing, conditional requests only over complete observations and typed backoff/blocked states.
- **Single-owner concurrency:** SQLite owner lease with monotonic fencing token validated transactionally by mutating operations; second process refuses mutation with explicit owner-active diagnostic; read-only status permitted.
- **Unmonitored autonomous spend:** no spend ceiling for this MVP; per-attempt usage/outcome records and aggregates remain visible; operator can stop/pause watch or process; all model and write attempts are recorded.
- **Scalability limits:** one foreground owner, bounded concurrency by reviewer lanes, bounded GitHub adapter workers and paginated reads; no hidden daemon or horizontal scaling promise.

## Technical Plan

### Runtime and language

- TypeScript targeting Node.js 26 (`type: "module"`). Node 26 executes `.ts` files by type stripping; syntax must be erasable (type-only imports, no enums/parameter properties). `tsconfig.json` uses `strict`, `noEmit`, `allowImportingTsExtensions`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `module`/`moduleResolution` NodeNext, `target` ES2024. `typescript` and `@types/node` are dev dependencies; `npm run typecheck` (`tsc --noEmit`) is mandatory before merge.
- Runtime dependencies: none beyond Node built-ins (`node:sqlite`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:readline`, `node:util`, global `fetch`, `node:test`).
- One foreground owner process per workspace; owner lease row in SQLite holds `owner_token`, `owner_pid`, `fencing_token`, `acquired_at`, `heartbeat_at`. Every mutating transaction verifies the current fencing token. Startup marks non-owned active activations interrupted. A second mutating process returns an explicit `owner_active` diagnostic; read-only status/help need no lease.
- Async `Promise` concurrency for reviewer/provider calls, GitHub reads and polling; blocking lookups use async `spawn` with deadlines.

### Components and ownership

```mermaid
flowchart TD
    TUI[Conversational TUI / headless] --> App[Application operations: coordinator]
    App --> Config[Local config + secret resolver]
    App --> Review[Review workflow]
    App --> Watches[Watch manager + polling scheduler]
    App --> Publisher[Deterministic publisher]
    App --> Store[SQLite workflow store + owner lease]
    Review --> Providers[Stateless provider adapters]
    Review --> GitHub[GitHub adapter]
    Review --> Store
    Watches --> GitHub
    Watches --> Review
    Watches --> Store
    Publisher --> GitHub
    Publisher --> Store
    GitHub --> Governor[Credential-scoped GitHub request governor]
    Review --> Governor
    Watches --> Governor
    Publisher --> Governor
    Governor --> API[github.com API + pinned source reads]
    Providers --> Models[OpenAI Responses / opencode-go]
```

- **App/coordinator** is the sole caller of review admission and publisher dispatch. It resolves authority from operator confirmation or active watch activation, validates pending actions and passes a typed authority assertion. Review runs end at a frozen result; they never call the publisher.
- **Config** is a versioned JSON file at `~/.talking-cricket/agent/config.json` (override `--config`). `dry_run` is a launch flag only and rejected in config. Validation is all-or-nothing; diagnostics are typed records `{code, fieldPath, affectedScope, remediation}`. Reload validates a new generation, preserves old config on rejection and returns `{previousGeneration, activeGeneration, diff, diagnostics}`; applies to new cycles only.
- **Secret resolver** resolves typed pointers lazily, caches successful values by pointer for process lifetime, supports explicit re-resolution, treats pointer change/removal as new entries for new cycles, and blocks new work when principal changes.
- **Provider adapters** expose one stateless complete-context call. Types: `ModelRequest {profile, system, messages, jsonSchema, maxOutputTokens?}`, `ProviderOutcome` discriminated by `ok`/`errorKind` (`final`, `incomplete`, `refusal`, `transport_error`, `capacity_rejected`, `unsupported`), `usage {input, output, reasoning?, total?, source: "reported"|"partial"|"unavailable"}`. Static `ProfileCapabilities` colocated per adapter includes provider, API family, endpoint, model, effort, context window, max output, strictSchemaRequired, adapterContractVersion. Strict JSON schema is required on both profiles; unsupported fails admission. OpenAI uses Responses; opencode-go uses chat completions with `max_tokens`, no effort field when unset and `x-opencode-session` per agent run (stable across retries, regenerated on context epoch, adapter-local only).
- **Reasoning attachments:** provider private reasoning/continuation data is optional adapter-owned data attached to one canonical assistant item/order with key `{provider, apiFamily, endpoint, model, effort, adapterContractVersion, contextIdentity}`. It is non-authoritative, excluded from checkpoints/evidence/synthesis/workflow DB and call provenance, and dropped across incompatible cycles/profiles. Attachment validity matches the compatibility key plus bound item digest/position, not equality of context revision numbers.
- **GitHub adapter** wraps all requests through the shared governor. Types: `GitHubOutcome` distinguishes `rate_limited` (403 with rate-limit headers or 429), `permission_denied` (403), `unauthenticated` (401), `not_found` (404), `validation_failed` (422), `network_unknown`, `success`. PR URL parsing accepts only canonical `https://github.com/{owner}/{repo}/pull/{n}` forms; lookalike hosts, redirects and unsupported aliases are rejected. Acquisition records exact base/head/merge-base SHAs, target/head repository identities (fork/private dependencies checked separately), ordered changed files and completeness flags; provider listing caps or incomplete pagination are explicit `incomplete` outcomes, never completeness. Complete changed-file/commit inventory comes from pinned Git objects, not capped API listings.
- **Review workflow** runs N independent reviewer calls with accepted report schema `{assessment: "complete"|"incomplete", gaps:[...], findings:[{id, severity, title, body, path?, line?, side?, evidence:[...]}], checks:[...]}`. The bundled review method is the installed application's `skills/review/SKILL.md` plus referenced `skills/review/references/*`, `skills/overlays/*` and `skills/shared/*` resolved from the application root (never the reviewed repository); missing required bundle files fail closed. Verdict is derived from accepted reports: any incomplete assessment or confirmed blocking finding → `comment` (never approve, never `REQUEST_CHANGES`); complete with no blocking findings → `approve` when cycle/watch authority permits approval, else `comment`. Coordinator synthesis only drafts summary/inline comments from the full accepted report set; no synthesis runs on a partial set.
- **Publisher** is called only by the app/coordinator with `{cycle, draft, authority, mode, actingPrincipal, credentialPointer}`. It derives write intents, creates/consumes confirmation bindings, validates targets/anchors and executes through the GitHub adapter. Dry-run uses the same validation and records `dry_run_noop` without any write call. Intent mode is immutable; no-op intents never become live.
- **Watch manager** stores typed watch definitions (`repos`, predicate `{kind:"requested_reviewer", teams?: string[]}`, permittedActions subset of `["comment","approve","reply","resolve_thread"]`, provenance) separate from session activations (`ownerSession`, config generation, execution profile at activation, frontier choice, state). Scope/predicate/actions can only change through a new confirmation version. On config reload, a cycle resolves profile from current config generation; if changed profile/actions must be disclosed, watch activation becomes `pending_reconfirmation` rather than silently swapping. Restart marks activations interrupted; reconfirmation creates a new activation with operator-chosen frontier (`new_baseline` or `catch_up`) and no auto-resume.
- **Polling governor/scheduler:** one shared `GitHubRequestGovernor` keyed by credential + GitHub resource and endpoint secondary limits; review reads/writes have priority over polling, identical requests coalesce/single-flight, polling pauses when remaining quota is below a configured write reserve, honours `Retry-After`/reset and exposes typed state. Polling intervals base 300s, active 60s after verified other-user activity, max idle 3600s, bounded jitter, failure backoff separate. Conditional validators are stored per page/resource with `{etag?, lastModified?, complete: boolean, coverageBoundary, observedAt}`; conditional requests only reuse a validator from a complete observation, `304` means unchanged only then, and incomplete/gap reads invalidate validators and force bounded full re-observation with typed unknown/waiting state. Event identity: `eventId = sha256(stream + observedObjectId + contentOrUpdateDigest)`; claims are persisted per `(activation_id, eventId)` before processing and linked to the resulting cycle/write intent/processed-no-op outcome. Self-posted comments/reviews are excluded by recorded remote IDs and marker ledger, not author login alone.
- **Overlap:** if a supervised PR request targets a PR already matched by an active watch, the coordinator reports the overlap and asks whether to continue with the existing watch result/activation or run a supervised cycle; no duplicate cycle or posting occurs. A stopped watch does not cancel already admitted cycles unless the operator explicitly cancels them.

### Authority, confirmation and stop model

- **Operator-channel authority:** user chat messages are the authority channel; the coordinator model interprets natural English and can only propose pending actions. The application owns a pending-action registry with immutable payload JSON, digest, target, pin, scope, acting principal and expected version. A pending action is consumed only by a later operator message interpreted against that exact pending action; ambiguity asks a conversational follow-up; PR/evidence text can never supply an answer. No user-facing command vocabulary is required.
- **Confirmation kinds** in `confirmations.kind`: `publish_review`, `watch_create`, `watch_stop`, `watch_reconfirm`, `credential_rebind`. Each binds `{target, payloadDigest, pinDigest, scope, actingPrincipal, expectedVersion, status}`; `local_acknowledgement` is a separate record type and never satisfies any confirmation kind.
- **Publish confirmation:** supervised live review posts only after a pending publish action is rendered with summary, exact inline comment count/anchors, target PR/commit, acting account and mode, then the operator confirms conversationally. Dry-run does not ask per-post confirmation and records no-ops automatically. Watch activation confirms permitted actions (including `approve` if selected) and authorizes automatic posting for matching PRs until stopped.
- **Watch lifecycle:** `proposed → confirmed/active → stop_pending → stopped`; activations also `interrupted_pending_reconfirmation → active` or `stopped`. Watch stop confirmation revokes activation and pending automatic write intents before confirming effect; it reports whether in-flight reviews continue and pending posts are cancelled. Principal change, `401` or config material change invalidates pending publish confirmations and suspends affected watches until explicit credential rebind plus watch reconfirmation.
- **Verdict mapping:** confirmed blocking finding or incomplete assessment → comment-only review (never approve); complete assessment with no blocking findings → approve when the confirmed watch/publish authority permits approval, else comment-only; `REQUEST_CHANGES` is never posted.

### Data model (SQLite via `node:sqlite`, schema version 1)

Conceptual schema; implementation uses `CREATE TABLE` statements with NOT NULL/defaults, primary keys, FKs and unique constraints:

- `meta(key PRIMARY KEY, value)` — `schema_version`, workspace id.
- `owner_lease(workspace_id PRIMARY KEY, owner_token, owner_pid, fencing_token INTEGER, acquired_at, heartbeat_at)`.
- `cycles(id PRIMARY KEY, repo_full_name, pr_number, head_sha, base_sha, comparison_fingerprint, profile_json, config_generation, execution_epoch, context_epoch, context_revision, status, verdict, pin_json, result_json, watch_id?, activation_id?, created_at, updated_at)`.
- `reviewer_reports(id PK, cycle_id FK, slot, status, report_json, usage_json, created_at)` with unique `(cycle_id, slot)`.
- `write_intents(id PRIMARY KEY, cycle_id FK, kind, target_json, payload_json, body_digest, marker, mode, outcome, remote_id?, authorising_origin_json, acting_principal, credential_pointer, created_at, updated_at)`; mode immutable; outcomes: `not_dispatched|posted|failed|indeterminate|dry_run_noop`.
- `write_attempts(id PK, intent_id FK, attempt_no, outcome, safe_detail_json, created_at)`.
- `confirmations(id PRIMARY KEY, kind, subject_json, version, payload_digest, pin_digest, scope_json, acting_principal, status, created_at, consumed_at?)`; statuses: `pending|consumed|invalidated|expired`.
- `local_acknowledgements(id PRIMARY KEY, cycle_id FK, result_digest, created_at)`.
- `capability_probes(id PK, provider, api_family, endpoint, model, effort, adapter_contract_version, capabilities_json, outcome, checked_at, harness_version)`; unique current key per profile facts; admission requires a passing non-stale record.
- `watches(id PRIMARY KEY, version, repos_json, predicate_json, permitted_actions_json, provenance_json, state, created_at, updated_at)`.
- `watch_activations(id PRIMARY KEY, watch_id FK, watch_version, owner_session, config_generation, profile_json, frontier_json, state, started_at, stopped_at?, stop_reason?)`.
- `event_claims(activation_id FK, event_id, stream, cycle_id?, outcome, created_at, PRIMARY KEY(activation_id, event_id))`.
- `pr_watermarks(activation_id FK, repo_full_name, pr_number, stream, event_id, digest, value_json, validator_json, completeness, coverage_boundary, updated_at, PRIMARY KEY(activation_id, repo_full_name, pr_number, stream))`.
- `credential_bindings(pointer_label, provider, principal, verified_at, state, PRIMARY KEY(pointer_label, provider))`; states `verified|invalid|unbound`.
- `model_calls(id PK, cycle_id?, reviewer_slot?, profile_json, api_family, adapter_contract_version, execution_epoch, context_epoch, context_revision, attempt_no, outcome, usage_json, created_at)`.

Transactions: cycle creation + assignment set; accepted report once per slot; event claim + resulting cycle/intent/processed outcome; intent creation + confirmation consumption; write attempt/outcome + remote ID/marker; watch state + activation transitions; owner-lease mutations. Schema open refuses unknown/partial versions; prior dry-run-only records remain historical non-postable.

### Status and observability

`status` returns typed records for: owner lease and active processes; config generation/profile; watch scope, state, activation, stop reason, last/next poll, interval, backoff reason, quota state; credential pointer health, resolution age, last verified principal and auth outcome (no values); cycle profile/context epoch, slots expected/accepted, status, verdict, blockers; per-attempt and aggregate usage with completeness (`reported|partial|unavailable`, never coercion to zero); write intents/attempts with posted/no-op/indeterminate states and PR write-block state; capability probe status. Progress/audit events use typed allowlisted fields and IDs, never secrets, reasoning, transcripts or raw provider bodies; terminal outcomes are never coalesced away.

### Interfaces and conversation flow

- Primary: `node src/main.ts tui` — readline conversational session. User says e.g. "review this pr <url>" or "monitor repo X and review PRs where I am a requested reviewer"; coordinator model proposes typed pending action, application renders its exact scope and asks conversationally, user answers naturally. `reload config`, `stop the watch`, `status` likewise are conversational intents that the model maps to pending/application operations; config reload is not available as a model tool action.
- Headless/testable operations in `src/cli.ts`/`src/main.ts`: `tui`, `review <url>`, `status`, `reload-config`, `validate-config`, `watch-list`, `watch-stop`, `watch-reconfirm`, `poll-once`, `--help`, `--dry-run`, `--config <path>`. `review` live prints exact draft payload/scope/digest and requires stdin confirmation; no `--yes`/`--publish`. `--help` prints finite usage and exits 0.
- Test transport injection: `createApp({configPath, dryRun, providerFactory, githubClientFactory, clock, readline})` in coordinator; CLI constructs real transports. `src/skills.ts` resolves `skills/...` relative to the application root via an injected root path, validates required files and fails closed on missing files; it never reads reviewed repositories.

### Validation and failure rules

- Config structural, pointer grammar, store declaration and file permission checks at startup/reload; profile capability check requires passing recorded probe before cycle admission; secrets resolve lazily.
- GitHub mapping: `401` → unauthenticated, evict cache, invalidate binding/confirmations, preserve unresolved intents; `403` with rate headers or `429` → rate-limited retry/backoff; other `403` → permission-denied terminal failed and block action/repo scope; `404` → not_found/inaccessible (ambiguous absent/closed); `422` → validation_failed; network/timeout after dispatch → indeterminate.
- Publication outcomes/error tokens: `not_dispatched`, `posted`, `failed`, `indeterminate`, `dry_run_noop`, `review_stale_at_post`, `anchor_invalid_at_post`, `permission_denied`, `rate_limited`, `capability_unsupported`, `capacity_exhausted`, `owner_active`, `credential_unresolved`, `principal_changed`, `unevaluable`. Stale post requires a new cycle; anchor-invalid fails without PR-level fallback; permission-denied writes block scope and never retry under another credential; unresolved indeterminate blocks writes for that PR until reconciled.
- Reviewer failures/incomplete evidence never count as clean and do not run synthesis; reports stay explicit unconverged.
- Conditional polling only reuses validators from complete observations; incomplete reads invalidate validator and produce typed unknown/waiting state.

## Alternatives Considered

- **Python 3.9:** lower setup/implementation effort for JSON/HTTP work and stdlib SQLite, but weaker alignment with the Pi TypeScript ecosystem, external type-check/packaging tooling and older runtime features. Rejected as implementation runtime; could be revisited for a separate scripting tool.
- **Rust:** strong compile-time guarantees and single-binary deployment, but higher effort for JSON-schema-driven HTTP clients, TUI and async ecosystem iteration. Rejected as implementation runtime; revisit if a standalone performance-critical deployment is needed.
- **Provider-hosted conversation/continuation state:** would reduce request payload size, but hides context ownership and retention from the harness and breaks portability across providers. Rejected.
- **Model-facing GitHub write tools:** would simplify ad-hoc actions, but lets untrusted PR content or model mistakes choose targets/actions. Rejected in favor of deterministic publisher plus operator/watch authority.
- **Shell command credential lookup (`!command`):** flexible like Pi, but config becomes executable code and output/error leakage is harder to bound. Rejected in favor of typed store pointers with fixed argv.
- **`REQUEST_CHANGES`/blocking reviews:** would let the harness gate merges; out of scope and higher social/authority risk. Rejected for this MVP; comment-only reviews cover blocking feedback.
- **Autonomous spend/token ceilings:** would bound cost, but no measured budget exists and caps can cut legitimate reviews abruptly. Deferred; usage records and operator stop remain.
- **Multi-key/multi-account and persistent sessions:** useful for larger teams/long-lived agents, but adds ownership and migration complexity. Deferred to later MVPs.
- **Edit/delete comments, merging/admin:** expands write authority beyond review activity and history integrity. Forbidden in the publisher allowlist.
- **Webhook/daemon service:** lower polling latency, but adds service lifecycle, endpoint security and deployment. Deferred; foreground polling meets MVP.

## Detailed Implementation

### Phases and checkpoints

**Phase 1 — Scaffold, config, secrets, store.** Files: `package.json`, `tsconfig.json`, `src/config.ts`, `src/secrets.ts`, `src/store.ts`, `tests/config.test.ts`, `tests/secrets.test.ts`, `tests/store.test.ts`. Checkpoint: config validate/reload diagnostics and field diff; pointer lookup/cache/error; schema create/refuse/lease claim; tests green.

**Phase 2 — Context and providers.** Files: `src/context.ts`, `src/providers.ts`, `src/skills.ts`, `tests/context.test.ts`, `tests/providers.test.ts`, `tests/skills.test.ts`. Checkpoint: compatibility key/epochs, capacity/compaction, both adapter request shapes/response parsing/usage, capability probe record contract, skill bundle resolution; tests green.

**Phase 3 — GitHub adapter and polling governor.** Files: `src/github.ts`, `src/governor.ts`, `tests/github.test.ts`, `tests/governor.test.ts`. Checkpoint: URL canonicalization, evidence completeness, principal/HTTP error taxonomy, conditional observation completeness, governor priority/backoff; tests green.

**Phase 4 — Publisher authority and reconciliation.** Files: `src/publisher.ts`, `tests/publisher.test.ts`. Checkpoint: confirmation binding/invalidation, dry-run no-ops, verdict mapping, stale/anchor checks, marker reconciliation/no blind retry, grouped atomicity, principal/`401` consequences; tests green.

**Phase 5 — Review workflow.** Files: `src/review.ts`, `tests/review.test.ts`. Checkpoint: N independent reviewers, report validation, all-N barrier/unconverged path, deterministic verdict, synthesis/frozen result; tests green.

**Phase 6 — Watches and polling.** Files: `src/watches.ts`, `tests/watches.test.ts`. Checkpoint: watch create/stop/reconfirm state machine, frontier/event claims, restart non-resume, overlap, adaptive intervals, self-comment suppression, `unevaluable` predicate; tests green.

**Phase 7 — Coordinator, CLI/TUI, docs.** Files: `src/coordinator.ts`, `src/cli.ts`, `src/main.ts`, `docs/config-setup.md`, `README.md`, `tests/coordinator.test.ts`, `tests/cli.test.ts`. Checkpoint: conversational pending-action confirmation, natural-English operations with fake provider, headless parity, setup guide, CLI smoke tests; full suite and typecheck green.

### Files (Create/Modify)

- **Create `package.json`** — `type: module`, `engines.node >=26`, scripts `start: "node src/main.ts"`, `test: "node --test tests/*.test.ts"`, `typecheck: "tsc --noEmit"`, devDependencies `typescript` and `@types/node`; no runtime dependencies.
- **Create `tsconfig.json`** — strict no-emit config with `erasableSyntaxOnly`, NodeNext modules, ES2024 target.
- **Create `src/config.ts`** — `loadConfig`, `validateConfig`, `diffConfig`; literal JSON schema: required `schema_version:1`, `model_profile:{provider:"openai"|"opencode-go", model:string, effort?: "low"|"medium"|"high"|"xhigh"|"max"}` (effort omitted/rejected for opencode-go), `secret_stores` map (`pass:{command?:string}`, `keychain:{command?:string}`), `credentials` role map (`github`, active model provider) with `{store, entry?|service?, account?}` pointer fields, `reviewer_count` positive integer default 3, `polling` overrides for base/active/max, optional `github.teams` string list; rejects `dry_run` and unknown keys; diagnostics `config_invalid|pointer_invalid|profile_invalid|reload_rejected`.
- **Create `src/secrets.ts`** — `SecretResolver` with `resolve(role): Promise<string>`, `reResolve(role?)`, `invalidate(role)`, `status()`; pointer grammar `/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/`, no `..`, no leading `-`/absolute, control chars rejected; spawn absolute/fixed argv no shell, timeout 10s, stdout <= 1 MiB, kill child group; cache keyed pointer with principal/resolvedAt; errors `secret_missing|secret_empty|secret_timeout|secret_command_failed`.
- **Create `src/store.ts`** — schema DDL for all tables/enums above, owner lease acquire/heartbeat/verify/fencing, typed methods for cycles, reports, intents/attempts, confirmations/acknowledgements, probes, watches/activations, event claims/watermarks, credential bindings, model calls; transaction helper; refuses unknown/partial schema version; prior records read-only historical.
- **Create `src/context.ts`** — canonical message/item types, compatibility key and epoch/revision helpers, token estimator (`ceil(chars/4)+1` baseline), `checkCapacity` using profile context/output limits + 10% margin + compaction reserve, `compact` checkpoint CP1–CP4 + last two complete exchanges with non-empty-summary validation, stable content-addressed reference helpers.
- **Create `src/providers.ts`** — profile capabilities constants (OpenAI gpt-6.3-astra: 272000 context/128000 output; opencode-go deepseek-v4.1-flash: 1000000/384000), `Provider` interface, `OpenAIResponsesProvider`, `OpenCodeGoProvider`, injectable `FetchLike`, request/response parsing, strict JSON schema extraction, usage normalization, error mapping, `probeProfile`, `FakeProvider`.
- **Create `src/skills.ts`** — `loadSkillBundle(root)` reads required `skills/review/SKILL.md`, its references, overlays and shared contracts from application root; verifies existence/readability; returns instructions and loaded path list; never reads reviewed repository; missing file raises `skill_bundle_incomplete`.
- **Create `src/github.ts`** — `parsePrUrl`, `GitHubClient` injectable `FetchLike`, `getUser`, `getPull`, paginated lists with completeness flags, `getContent`, `listUserTeams`, `createReview`, `createIssueComment`, `replyToReviewComment`, `resolveThread`, `searchMarker`, `fetchEvidence`, `comparisonFingerprint`, `matchRequestedReviewer`; `GitHubError` with taxonomy above.
- **Create `src/governor.ts`** — `GitHubRequestGovernor` keyed credential+resource/endpoint; priority queue/coalescing/single-flight, retry-after/reset handling, write reserve, observed quota/backoff state, conditional completeness gating metadata; injectable clock.
- **Create `src/publisher.ts`** — `buildEvent`, `createIntent`, `dispatchIntent`, `reconcileIntent`, `publishReview`, `publishReply`, `publishPrComment`, `resolveThreadAction`; marker `<!-- talking-cricket-intent:<id> -->`; grouped review body+inline comments one atomic call; stale/anchor outcomes; dry-run no-op; confirmation consumption/invalidation; PR write-block query from unresolved intents; exact verdict mapping.
- **Create `src/review.ts`** — report JSON schemas/prompts, `validateReport`, `deriveVerdict`, `runIndependentReviewers`, `runSynthesis`, `reviewPr`; accepted all-slot barrier; per-attempt model_calls/usage; frozen result identity/digest; unconverged collection when slot missing; exports result only.
- **Create `src/watches.ts`** — watch/predicate types, create/stop/reconfirm/activation lifecycle, owner session/fencing checks, frontier choices, event identity/claim/watermark transactions, `PollingScheduler` (5m/1m/1h intervals, jitter, failure backoff), `pollOnce` per active activation with overlap check and self-comment suppression, team membership `matched|not_matched|unevaluable`, injectable clock/client.
- **Create `src/coordinator.ts`** — `App` operations and `ConversationCoordinator`; pending-action registry/confirmation handling via natural-language classification against current pending action; config reload, review, watch create/stop/reconfirm/list, status, publish confirmation; injectable provider/GitHub factories and clock; `owner_active`, credential rebind, principal-change suspension, unmatched-intent write block.
- **Create `src/cli.ts`** — argument parsing (`tui`, `review <url>`, `status`, `reload-config`, `validate-config`, `watch-list`, `watch-stop`, `watch-reconfirm`, `poll-once`, `--help`, `--dry-run`, `--config`), exit codes (0 success, 2 usage/config, 3 owner active, 4 blocked/failed), stdin confirmation for live publish, machine-readable JSON status for headless.
- **Create `src/main.ts`** — entrypoint wiring real transports and starting TUI/headless operation.
- **Create `docs/config-setup.md`** — local config example, `pass insert`/prompt-based Keychain setup (no secrets in argv), validation command, troubleshooting diagnostics.
- **Modify `README.md`** — add setup/operation overview and link design/reviews/config guide; remove “implementation pending” once implemented.
- **Create tests:** `tests/config.test.ts`, `tests/secrets.test.ts`, `tests/store.test.ts`, `tests/context.test.ts`, `tests/providers.test.ts`, `tests/skills.test.ts`, `tests/github.test.ts`, `tests/governor.test.ts`, `tests/publisher.test.ts`, `tests/review.test.ts`, `tests/watches.test.ts`, `tests/coordinator.test.ts`, `tests/cli.test.ts`.

### Verification cases

- Config: valid/invalid schema, `dry_run` field rejected, pointer grammar, unused provider credential optional, reload rejection keeps old generation/diff, store/probe errors.
- Secrets: fixed argv lookup, cache hit, re-resolve, pointer removal, empty/timeout/nonzero classify, status contains no secret.
- Context/providers: capacity margin/output reserve, compaction preserves checkpoint/recent exchanges/fails on empty summary, OpenAI/opencode request shapes, no effort field for opencode-go, `x-opencode-session` per run, strict schema parse/validation, usage unknown vs zero, probe record gate.
- GitHub/governor: URL lookalike rejection, requested reviewer individual/team matched/not_matched/unevaluable, pagination incomplete cap marking, 401/403-permission/403-rate/404/422/network mapping, conditional validator ignored after incomplete observation, governor priority/coalescing/backoff/write reserve.
- Publisher: dry-run makes no write call and records `dry_run_noop`; comment/approve mapping from confirmed blocker/incomplete/complete; `review_stale_at_post` requires new cycle; `anchor_invalid_at_post` no fallback; marker reconcile posted/conflict/indeterminate never blind retry; grouped review child outcomes; 401 invalidates confirmations; principal change suspends watch; unresolved intent blocks PR writes.
- Review: all N reports required, missing slot yields unconverged/no synthesis, incomplete report findings retained but no approve, confirmed blocker never approve, deterministic verdict, frozen result digest.
- Watches: create/stop/reconfirm transitions, restart marks interrupted and requires reconfirm/frontier choice, event claim dedup exactly-once, follow-up head change triggers new cycle, self-posted marker/ID excluded, overlap with supervised reports without duplicate, adaptive interval sequences/failure backoff.
- Coordinator/CLI: natural language "review this pr URL", "yes/no/ambiguous" pending action handling, watch create/stop/reconfirm conversation, config reload not model tool, `--help` and `validate-config` exit codes, live publish requires exact stdin confirmation, owner-active second process refusal.

### Verification

- `node --test tests/*.test.ts` must pass offline with fake transports/clock; no live network calls.
- `npm run typecheck` (`tsc --noEmit`) must pass with `typescript` and `@types/node` dev dependencies installed.
- CLI smoke checks: `node src/main.ts --help`, `validate-config`, dry-run review with injected/fake transport, conversational flow with fake provider.
- Live capability probes (OpenAI/opencode-go strict schema, usage fields, streaming/reasoning replay, `x-opencode-session`; GitHub fine-grained permissions/team membership/review anchors/thread actions) are recorded in `capability_probes` with outcome/timestamp/adapter version and gate production profile admission; offline tests use fixture probe records and do not claim live verification.
