# Consolidated Goldfish Review Report

**Target:** [design_draft.md](design_draft.md)  
**Context:** [concepts_brief.md](concepts_brief.md)  
**Date:** 2026-12-19  
**Flow:** Consolidated uninterrupted EGM review, Stages 5–9  
**Result:** 10 reviewer instances completed; no missing required inputs. 0 unresolved reviewer failures. Findings are document-review proposals; no live provider or GitHub verification was performed.

## Reviewer Status

| Stage | Reviewer | Status |
| --- | --- | --- |
| 5 — Initial Zoom Out | `egm-zoom-out` | completed |
| 5 — Initial Zoom Out | `egm-inventive-catalyst` | completed |
| 6 — Comprehension Test | `egm-comprehension` | completed |
| 7 — Critic Review | `egm-design` | completed |
| 7 — Critic Review | `egm-structural` | completed |
| 7 — Critic Review | `egm-style` | completed |
| 8 — Intermediate Zoom Out | `egm-zoom-out` | completed |
| 9 — Implementation Readiness | `egm-implementation-readiness` | completed |
| 9 — Implementation Readiness | `egm-codebase-details` | completed |
| 9 — Implementation Readiness | `egm-style` | completed |

## Consolidated Action Items

### B1 — Define one durable authority, ownership and confirmation model — Blocker
The design asserts a single foreground owner, operator-confirmed watches, confirmation-bound publication and principal-change invalidation, but has no durable lease/fencing, no complete confirmation binding/invalidation model, and no clear application caller for the publisher. Confirmation kinds are conflated with local acknowledgement; watch stop effect, overlap arbitration and restart frontier choice are not represented.

**Actions:** Define the owner lease/fencing record and startup/owner-loss rules. Make the application/coordinator the sole publisher caller while keeping reviewer runs ending at the frozen result. Define confirmation records and invalidation triggers for publish confirmation, watch creation, stop, reconfirm and local acknowledgement, including exact target, payload digest, pin, scope, acting principal, consumed/invalidated state and permission to post. Specify stop semantics on in-flight work, restart frontier choice, watch-vs-supervised overlap handling, and conversational confirmation of an application-owned pending action without introducing a user command language.

### B2 — Reconcile the persistence schema with the brief — Blocker
Schema 1 omits or under-defines owner lease/fencing, full confirmation binding fields, acknowledgements, execution/context epoch and compatibility-key provenance, per-attempt probe records, watch owner identity, event identity/digest rules, config-generation ownership for watches, and PR blocked/unresolved-write state. Transaction boundaries and foreign keys/uniqueness constraints are unspecified.

**Actions:** Expand the conceptual schema to cover every durable contract, define event identity and claim/watermark transactions, define watch confirmed-scope versus config-generation/profile resolution and reconfirmation when profile/actions change, define unresolved-intent PR blocking and stale-confirmation invalidation, and enumerate statuses/enums. State transaction boundaries and schema-open refusal rules.

### B3 — Restore provider/GitHub contract requirements and capability-probe gate — Blocker
The draft drops persisted live probe admission, reasoning-attachment/epoch lifecycle, typed adapter contracts, explicit GitHub error taxonomy (401 vs permission 403 vs rate-limit 403 vs 404/429), incomplete-pagination/Git-derived completeness and fork-source dependencies. Conditional polling can reuse validators from incomplete baselines unless completeness is tracked. Static capability facts alone cannot enforce pre-admission profile rejection.

**Actions:** Add provider call/outcome/capability contracts, persisted probe records keyed by contract version/endpoint/model/effort with freshness/admission gate and operator re-probe, reasoning attachment compatibility/drop rules and epoch/context identity fields, typed GitHub outcomes and URL/identity/pin/completeness contracts, and polling rules that store validator completeness and force full re-observation after incomplete/gap reads.

### B4 — Make the implementation plan executable and phase-based — Blocker
The flat file list provides no phases/checkpoints, no concrete per-file contracts (JSON schemas, DDL, union variants, diagnostic codes, CLI/exit contracts, marker/anchor formats), uses `tests/*.test.ts` glob instead of named files, leaves skill bundle loading incomplete and ambiguous, and has an unverified Node/TypeScript toolchain assumption (`@types/node`, erasable syntax, transport-injection seam, `--help`).

**Actions:** Split implementation into ordered phases with offline test/typecheck gates. Enumerate exact files created/modified, named test files and concrete cases/assertions for each safety invariant. Define exported contracts per module and literal config/SQLite/enum/diagnostic schemas. Specify skill resolution covering `review/`, `overlays/*` and `shared/*` relative to the installed application root, never the reviewed repository. Add concrete timeout/retry/backoff/interval constants, named error outcomes and fixture/injection contracts. State probe-recording location and enforcement, and add `@types/node`, `erasableSyntaxOnly` and mandatory typecheck rule.

### M1 — Add Risks & Mitigations, real alternatives rationale and a glossary — Major
The document lacks an explicit Risks & Mitigations section; Alternatives uses unlinked “rejected by author” attributions and non-technical deferrals; load-bearing terms (`confirmed blocking finding`, `anchor`, `stale`, PR comparison, `N`, compaction, convergence-ready, owner lease, “conversation-first”) are undefined or only partially explained.

**Actions:** Add Risks & Mitigations covering untrusted PR text, secret lookup/subprocess trust boundary, polling/quota limits, single-owner concurrency, unbudgeted spend, and fail-closed publication. Rewrite alternatives with concrete technical/scope trade-offs and when to revisit; remove unlinked author attributions. Add a short glossary linking to the brief where appropriate and define verdict predicates and anchor/staleness rules.

### M2 — Align architecture, component ownership and terminology — Major
The diagram lacks the shared credential-scoped GitHub request governor and routes publication only through review; the application/coordinator ownership of confirmation and publisher dispatch is unclear. Timer/governor/watch component names vary; “confirmation” is used unqualified; Node/conversation/prohibitions are duplicated across sections; some wording asserts unverified host facts.

**Actions:** Redraw the diagram with `App`/coordinator as publisher caller and one shared GitHub governor used by review, publisher and polling. Use consistent component names and the brief’s operator action terms. Calibrate host/runtime claims to requirements. Remove duplicated prohibitions and repeated natural-language clauses.

### M3 — Specify the review skill method, verdict predicates and post-time checks — Major
The review workflow does not say what the review method is, where it comes from or how its references are loaded; `N` reviewer selection is unstated; verdict predicates and post-time `review_stale_at_post` / `anchor_invalid_at_post` criteria are undefined. Watch creation/stop/reconfirm conversational authority needs explicit application flow rules.

**Actions:** Define the bundled review skill source and loading set; state `reviewer_count` source/default; define accepted report, complete/incomplete assessment, confirmed blocking finding, convergence requirements and the exact verdict-to-event mapping; define PR comparison fingerprint, anchor representation and stale/anchor failure checks; document how conversational watch create/stop/reconfirm confirmations bind to pending actions and how the application reports effects.

### M4 — Tighten validation, observability and test invariants — Major
Named failure rules lack exact triggers/outcomes and test assertions; status fields are not specified; owner lease/polling races, incomplete paging, 403 rate-limit vs permission, credential rotation mid-cycle, crash between dispatch and attempt record, and self-comment suppression need named tests.

**Actions:** Add an error/outcome table with trigger conditions and state transitions, concrete timeout/retry/backoff/interval values, documented status payload, and named offline tests with fixtures and expected outcomes for each invariant.

## Traceability Matrix

| Consolidated item | Source findings |
| --- | --- |
| B1 | Stage 5 ZoomOut #1, #3; Stage 5 Inventive #1, #2, #5; Stage 6 #1, #2; Stage 7 Design #3; Stage 7 Structural #4; Stage 7 Style #3; Stage 8 #1; Stage 9 Readiness #3; Stage 9 Codebase #1, #2 |
| B2 | Stage 5 ZoomOut #3; Stage 5 Inventive #2, #5; Stage 6 #4; Stage 7 Design #5; Stage 8 #1, #2; Stage 9 Readiness #2, #3; Stage 9 Codebase #2 |
| B3 | Stage 5 Inventive #3, #4; Stage 5 ZoomOut #? (config/profile watch); Stage 6 #3; Stage 7 Design #2, #4, #5; Stage 8 #3; Stage 9 Readiness #5; Stage 9 Codebase #2 |
| B4 | Stage 5 ZoomOut #2, #4; Stage 7 Structural #1, #2; Stage 8 #4; Stage 9 Readiness #1, #2, #3, #4, #5; Stage 9 Codebase #1, #2, #3, #4, #5; Stage 9 Style #1, #2, #3, #5 |
| M1 | Stage 5 Inventive #5; Stage 6 #1, #2, #3, #4, #5; Stage 7 Design #1; Stage 7 Structural #1, #2; Stage 7 Style #1, #2, #4; Stage 8 #5 |
| M2 | Stage 5 ZoomOut #1, #4; Stage 5 Inventive #1, #5; Stage 6 #1, #5; Stage 7 Structural #3, #4; Stage 7 Style #1, #3, #5; Stage 9 Codebase #1 |
| M3 | Stage 5 ZoomOut #2; Stage 5 Inventive #3; Stage 6 #2, #3, #4; Stage 7 Design #2, #4; Stage 7 Style #2, #3, #4; Stage 9 Codebase #2, #4 |
| M4 | Stage 5 Inventive #3, #4; Stage 6 #2, #3; Stage 7 Design #5; Stage 9 Readiness #3, #4, #5; Stage 9 Codebase #3, #4, #5; Stage 9 Style #4, #5 |

## Notes

- Stage 6 paraphrase is preserved in the raw findings: the document proposes a greenfield TypeScript/Node 26 conversational coordinator with independent reviewers, deterministic publication, monitoring watches, SQLite durability, secret pointers and dry-run no-ops; DetailedRange is a file-level implementation list for modules under `src/`, docs and tests.
- No live OpenAI/opencode-go capability probe or GitHub permission/action test was executed during this review.
