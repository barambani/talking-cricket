# Goldfish Brainstorm Review — GitHub, opencode-go and credential revision

**Date:** 2026-12-19  
**Target:** [concepts_brief.md](concepts_brief.md), section “Latest brainstorm revision (2026-12-19)”  
**Mode:** Brainstorm (15 focused reviewer instances)  
**Status:** Completed; findings are proposals from document review. No live GitHub, OpenAI, opencode-go, `pass` or Keychain verification was performed.

## Reviewer coverage

All 15 focused reviewer instances returned findings. No reviewer reported a missing required context file. The existing design and review skill were read as supporting context; they still describe the pre-revision read-only, single-backend scope and were flagged as conflicting authorities.

| # | Focus | Reviewer lens |
| --- | --- | --- |
| 1 | Secret storage and lookup security | Design |
| 2 | GitHub token least privilege and principal binding | Zoom-out |
| 3 | opencode-go adapter specifics | Codebase details |
| 4 | Canonical context codec and epochs | Structural |
| 5 | Config schema, profiles, secret pointers and reload | Comprehension |
| 6 | Capacity, context window and compaction | Implementation readiness |
| 7 | GitHub read adapter and matching condition | Design |
| 8 | GitHub review publication and dry-run | Zoom-out |
| 9 | Autonomous recurring-task authority and lifecycle | Codebase details |
| 10 | Prompt injection and authority isolation | Comprehension |
| 11 | Polling, rate limits and loop prevention | Implementation readiness |
| 12 | Persistence and recovery entities | Structural |
| 13 | Operator UX, terminology and document authority | Style |
| 14 | Smallest coherent MVP and YAGNI cut | Inventive catalyst |
| 15 | End-to-end incident scenarios | Zoom-out |

## Blockers and major findings

### G1 — Contradictory authorities and overloaded operator terms
- **Severity:** Blocker
- **Lenses:** Style, implementation readiness, several others
- The brief revision permits posting, two model backends, config-declared credentials, recurring tasks and polling. The linked current design still forbids publication (`N1`), assumes app-owned sign-in/renewal (`TP27/T29`), fixes one OpenAI `max` profile (`I4`), and retains configured discovery. `skills/review/SKILL.md` still says the work is read-only and acknowledging publishes nothing.
- “Confirmation” now means review start, supervised posting consent and restart reconfirmation. “Approve” means both a local acknowledgement and a GitHub review event. “Task” collides with the design’s reviewer-task/coroutine term. “Supervised”, “autonomous” and dry-run are not clearly scoped states.
- **Recommendation:** Name one normative authority for this revision, mark the current design and skill statements superseded, and rewrite them alongside implementation. Define distinct action names and outcome labels: start confirmation, posting confirmation, dry-run acknowledgement, GitHub approve, and posted / no-op / failed / unknown.

### G2 — Config and credential pointers are an unvalidated trust boundary
- **Severity:** Blocker / Major
- **Lenses:** Design #1, comprehension #5
- The config schema, required fields, defaults and validation timing are unspecified. A writable or repository-controlled config could redirect which secret is read; pointer values can be parsed as command options; ambient `PATH`, `PASSWORD_STORE_DIR`, `GNUPGHOME` or pinentry settings can change lookup behaviour or prompt interactively.
- Native Keychain access through the `security` CLI is tied to that binary, not to the harness process; same-user processes may read the item unless a dedicated Keychain/ACL is configured and verified.
- Reload clearing the process credential cache can make an already-running cycle resolve a new pointer/account mid-cycle, contradicting cycle pinning. Concurrent lookups and process-group cleanup are unspecified.
- **Recommendation:** Require an operator-owned, permission-restricted config outside repositories; a closed pointer grammar per store; absolute binaries or fixed sanitized environment; non-interactive GPG/Keychain behaviour; bounded stdout capture; process-group kill on timeout; single-flight lookup; and credential pointer/generation pinning per cycle with explicit blocking when the resolved principal changes. State the accepted Keychain protection level.

### G3 — GitHub credential class, scope and principal binding are undefined
- **Severity:** Blocker / Major
- **Lenses:** Zoom-out #2, design #7, incident #15
- “GitHub API key” does not say token class. A classic `repo` PAT can merge, change administration, and write to every accessible repository even though the harness forbids those actions. Fine-grained PATs and Apps differ in renewal, bot identity and reviewer-list matching.
- “Validate review write scope before execution” cannot be done purely by preflight: GitHub does not expose fine-grained token permission introspection, and write testing would itself be a write. Team membership matching may require org permissions and can be unevaluable.
- There is no durable numeric GitHub principal binding, so a reloaded pointer could silently change the posting account and reviewer-match identity.
- **Recommendation:** Require a fine-grained token restricted to the exact configured repositories with the minimum mapped permissions (typically pull requests write, contents read, metadata read, and issues write only if PR conversation comments require it); reject classic PATs. Persist and verify the numeric account ID; same-account rotation is allowed, different-account replacement blocks and requires explicit rebinding. Validate identity and read access before admission; treat write permission rejection at the write call as authoritative. Treat team membership as a closed predicate returning matched / not-matched / unevaluable, or cut teams from the MVP.

### G4 — Publication needs a deterministic authority boundary and prompt-injection isolation
- **Severity:** Blocker
- **Lenses:** Comprehension #10, zoom-out #8, design #1
- If the coordinator model can call free-form write tools, untrusted PR titles, diffs and comments can steer posting, approvals, task stop/start or config changes. PR text is evidence, not authority.
- The existing design keeps publication outside the model tool surface. The revision does not define the replacement boundary.
- **Recommendation:** All authority-changing actions — task creation/widening/stop, posting confirmation, config reload, dry-run change, approval/change request — are operator-channel typed actions. The model may propose a draft or pending action; only the application commits it. A deterministic publisher derives allowed writes from the exact frozen result and admitted PR identity; model output supplies only validated content fields. Untrusted PR content never changes targets, scope, credentials or task state. Enumerate the narrow model-facing tool surface.

### G5 — GitHub publication lacks a durable write ledger, idempotency and reconciliation
- **Severity:** Blocker
- **Lenses:** Zoom-out #8, structural #12, incident #15, codebase details #9
- GitHub has no general client-supplied idempotency key for review/comment creation. A timeout, crash or lost response can leave “posted or not?” unknowable; blind retry duplicates comments and non-retry loses them.
- Multi-action publication is not atomic: one review with inline comments is atomic, but separate replies/comments are not. Per-action outcomes are undefined.
- Self-reply/self-edit loop avoidance is stated as an outcome, not a mechanism. Post-time anchor validation differs from review-time anchor validation; force-pushes can invalidate inline anchors.
- Dry-run no-op records have no defined content, durability or retrieval, and a mode flip could make an old dry-run draft publishable.
- **Recommendation:** Add a durable publication ledger in the workflow database: write intent bound to exact frozen result/version, PR identity/pin, target anchor or reply parent, body digest, mode captured at creation (`dry_run` or `live`), authorisation origin, pre-dispatch state; attempts with outcome states (`not_dispatched`, `accepted` with remote ID, `indeterminate`, `failed`, `no_op_recorded`). Reconcile indeterminate writes by reading PR state and matching a stable marker/content digest before any retry; never auto-retry indeterminate posts. Capture dry-run payloads with the same validation and never convert them to live posts. Validate inline anchors against the pinned commit/diff at post time; one invalid anchor rejects the atomic review. Persist remote comment/review IDs and markers to suppress self-triggered follow-ups.

### G6 — Continuous task authority, lifecycle and stop control are underspecified
- **Severity:** Blocker
- **Lenses:** Codebase details #9, comprehension #10, implementation readiness #11
- Plain-English chat agreement has no typed path to a task definition or confirmation. Persisting prose and re-interpreting it on each poll is non-deterministic.
- “Stopped in chat” is model-mediated; operator belief that a task stopped is not proof that autonomous posting stopped. Stop may need to distinguish polling, in-flight reviews and pending posts.
- Supervised vs autonomous precedence is unclear when a direct PR URL targets a PR also matched by a task. Restart re-confirmation must distinguish operator-stopped from restart-stopped and must not resurrect authority.
- **Recommendation:** Coordinator proposes a typed task proposal (repositories, compiled condition, profile, allowed write actions, dry-run, polling bounds, exact autonomous-posting wording). Only an application-owned operator confirmation creates a durable task definition plus a session-bound activation. Stop is an application control that revokes activation and pending automatic writes; report the exact effect. Persist activation history and frontier; restart shows tasks as interrupted-pending-reconfirmation and requires explicit reconfirmation. Define precedence between direct supervised requests and task matches; a direct request never silently inherits autonomous authority. Compile the match condition into a closed typed predicate and reject unsupported plain-English clauses explicitly.

### G7 — Polling, shared-key quota, cursors and completeness
- **Severity:** Blocker / Major
- **Lenses:** Codebase details #11, zoom-out #14, design #7, implementation readiness #11
- All reads, polls, revalidations, source fetches and writes share one GitHub key’s primary and secondary limits. Without a credential-scoped governor, polling can starve review work or writes. Adaptive thresholds are undecided and speculative; hot-loops on auth errors or rate limits are possible; several tasks can duplicate polling of the same repo/PR.
- GitHub’s capped PR file/commit/compare listings can return partial success-like data; pagination exhaustion is not completeness. Team membership changes do not reliably change PR versions.
- A persisted cursor is not proof of “nothing missed”; own comments can retrigger unless excluded by durable posted IDs/markers.
- **Recommendation:** Define a single per-credential GitHub request governor with priority/reservation for review work and writes over polling, coalescing/single-flight per resource, `Retry-After`/rate-limit handling, visible quota/backoff state, and explicit blocked state on exhaustion. Use conditional requests (`ETag`/`If-None-Match`, 304 tied to the original complete observation). Persist polling schedule/state or state clearly what resets on restart. Derive complete changed-file/commit inventories from pinned Git objects and report provider caps as incomplete. Exclude harness-authored comments by recorded remote ID/marker, not author login alone. Consider a fixed interval plus conditional requests for MVP; add adaptive frequency only if needed.

### G8 — Provider codec, context identities and profile qualification need tightening
- **Severity:** Blocker / Major
- **Lenses:** Structural #4, codebase details #3, implementation readiness #6, incident #15
- `x-opencode-session` conflicts with the stateless claim unless defined as routing/telemetry metadata with explicit scope and lifetime. `reasoning_content` empty-string replay is Pi adapter behaviour, not a verified provider contract. Canonical items must not contain provider wire fields; reasoning is a tagged attachment bound to assistant item order, provider, API family, model, effort and adapter contract version, excluded from checkpoints/evidence.
- Execution epoch (profile/config), context epoch (cycle boundary/profile change), context revision (each compaction) are conflated; attachment and capacity invalidation keys are undefined. A preserved visible transcript may not fit or render validly under a newly reloaded profile.
- `opencode-go` usage fields, stream termination, strict-schema behaviour, rate-limit/error shapes and reasoning replay are unverified. Capability facts should be colocated constants for two adapters, not a generic declaration DSL.
- **Recommendation:** Define canonical items as visible content only plus optional tagged private attachments; adapters alone render reasoning fields. Define one execution/context/compaction identity model and compatibility key. At a cycle-boundary profile change, size preserved history against the new profile and either re-render/compact or fail explicitly; start calibration cold. Require a live contract probe and recorded verified capability facts before enabling each profile; strict-schema enforcement is always backed by harness-side validation of tool args and final reports. Move the empty-string reasoning rule into adapter fixtures.

### G9 — Persistence, migration, retention and existing-record disposition
- **Severity:** Major
- **Lenses:** Implementation readiness #11, structural #12, incident #15, YAGNI #14
- New durable entities are needed: publication intent/attempts, task definitions and activations, polling state/cursors, credential principal/pointer binding, epoch provenance and per-call profile/adapter provenance. Existing design stores do not cover them.
- Pre-revision frozen results and acknowledgements must remain dry-run-only and can never authorise a post. Old discovery/repository-list/title-exclusion config and pending records need an explicit disposition. Old approval/skill wording conflicts.
- Retention/eviction for Git objects, poll history, validators, write intents, markers and calibration must preserve dedup/reconciliation evidence; losing it can cause duplicate posts.
- **Recommendation:** Extend the versioned workflow database schema with these entities, bump the schema version, preserve pre-revision records as historical non-postable, and define retention that never evicts reconciliation/dedup authority while active. Explicitly supersede design sections (N1, I4, TP27/T29, T16A, TP16–T19, discovery flows) and update the skill publication sentence.

### G10 — Autonomous spend, quotas and observability are unbounded
- **Severity:** Major
- **Lenses:** Design #1, codebase details #13, comprehension #13
- Autonomous full-context resend plus retries, compaction and recurring tasks can spend money and GitHub write quota without a human gate. Status lacks polling schedule/backoff, quota exhaustion, credential health, task/activation state, write reconciliation state, and per-attempt usage aggregates. Credential failures may block all repositories but appear single-call.
- **Recommendation:** Add safe durable per-attempt usage/outcome records and per-cycle/task/repo/provider aggregates; define an operator-visible configurable spend/cycle-rate guardrail or explicit paused state for autonomous tasks (distinct from a fixed per-review token budget), quota-exhaustion states, and typed status fields for credential pointers, polling, backoff, task state and write reconciliation. Exclude all secrets, reasoning content and raw provider bodies.

## Proposed MVP simplifications (YAGNI lens)

These are proposals to consider, not accepted changes:

1. Start with PR-URL intake and one configured model profile; keep continuous monitoring but use a single configurable fixed interval plus conditional requests before adding adaptive thresholds.
2. Match direct requested reviewers only for MVP; add team membership resolution only if required, with explicit unevaluable state.
3. First write set: submit one review with summary + inline comments, plus a PR conversation comment. Defer approve/request-changes, thread resolution, edit/delete and standalone replies until the publication ledger/idempotency path is proven.
4. Replace generic capability DSL with two concrete adapter modules carrying static typed capability constants and fail-fast verification.
5. Keep conservative fixed per-profile capacity margin with basic compaction; defer learned decrease windows/durable calibration snapshots.
6. Keep one authoritative brief after this round; move earlier baseline material to a clearly non-normative appendix or separate history file.

## Decisions requested before rewriting the design

1. Which normative document governs this revision, and will the current design and `skills/review/SKILL.md` be rewritten or explicitly marked superseded?
2. Are the operator-only typed-action boundary, deterministic publisher and durable write-intent ledger accepted as required design rules?
3. Should the first MVP limit GitHub writes to a comment review or include approve/request-changes and thread resolution?
4. Should team-based reviewer matching be in this MVP, and if so which org permission tier is acceptable?
5. Should adaptive polling be in this MVP or simplified to fixed interval + conditional requests?
6. What are the dry-run default, credential pointer schema, and config ownership/permission requirements?
7. What spend/rate guardrails are required for autonomous recurring tasks before they can post?
