# Implementation Readiness Report

**Target:** [design_draft.md](design_draft.md), Detailed Implementation (`## Detailed Implementation`, lines 198–256)  
**Context:** [concepts_brief.md](concepts_brief.md), [README.md](README.md), [docs/config-setup.md](docs/config-setup.md), `src/`, `tests/`  
**Stage:** 9 — Implementation Readiness Test  
**Date:** 2026-12-31  
**Flow:** EGM Stage 9 direct dispatch (isolated Goldfish reviewers)  
**Result:** 3/3 reviewers completed; no missing or failed reviewers. Findings are review proposals; no files were edited during review.

## Reviewer Status

| Reviewer | Status | Raw findings |
| --- | --- | --- |
| `egm-implementation-readiness` | completed | 8 |
| `egm-codebase-details` | completed | 12 |
| `egm-style` | completed | 13 |

## Consolidated Findings

### 🔴 Blockers

#### B1 — Phase/file inventory is incomplete, internally inconsistent and not buildable in order

**Sources:** `IR-01`, `CD-02`, `CD-03`, `ST-01`, `ST-02`

**Affected scope:** `design_draft.md` lines 198–256, especially 200–214 and 216–238.

**Findings:** The phase plan omits files that are required by actual imports and tests: `src/json.ts`, `src/log.ts`, `src/findings.ts`, `src/activity.ts`, `src/tui.ts`, `Makefile`, `tests/json.test.ts`, `tests/log.test.ts`, `tests/findings.test.ts`, `tests/tui.test.ts`, the `skills/**` bundle assets, and `diagrams/*.svg`. Phase 1 cannot be green because `config.ts` imports `json.ts` and `secrets.ts`/`log.ts` import `log.ts`/`findings.ts`. Phase 2 cannot be green because `providers.ts` imports `readResponseTextWithSignal` from `github.ts`, which is assigned to Phase 3. Phase 5 imports `findings.ts`, `log.ts` and `activity.ts`, none assigned. Phase 7 omits `tui.ts` despite importing it from `cli.ts`. Phase 4 claims publisher verdict mapping, while verdict derivation belongs to `review.ts` in Phase 5. Phase checkpoints are unverifiable noun lists ending in “tests green” and omit the delivered revision scope (streaming, satisfaction/follow-up, TUI/activity/findings, CI evidence, coordinator follow-up).

**Required fix:** Assign every source, test, skill bundle, Makefile and documentation/diagram deliverable to an explicit phase. Reorder or split phases so each checkpoint is buildable with only earlier-phase dependencies (for example, introduce `json.ts`/`log.ts` in Phase 1 and move shared HTTP response reading before `providers.ts`). Correct the Phase 4 verdict-mapping ownership claim. Replace checkpoints with observable commands/conditions (`make check`, test files, expected behaviours) and include the 2026-12-23 revision scope in the owning phases or a separate delivered-revision record.

#### B2 — Configuration and secret-pointer implementation plan contradicts or omits actual validation rules

**Sources:** `CD-01`, `CD-06`, `CD-07`, `IR-03` (config/secrets parts), `ST-11`

**Affected scope:** `design_draft.md` lines 220–221, 242–246.

**Findings:** The plan describes `model_profile.model` as an arbitrary string, but `validateConfig` enforces closed provider/model pairs: `openai/gpt-6.3-astra` and `opencode-go/deepseek-v4.1-flash`. It shows Keychain `service?/account?` as optional even though both are mandatory. It describes pointer grammar with the `pass` entry regex as if universal, but Keychain service/account use a different rule (non-empty, no leading `-`, no leading whitespace, max 512, control characters rejected, internal spaces/# allowed). It names polling keys only as “base/active/max” instead of `base_seconds`, `active_seconds`, `max_idle_seconds` with defaults `300`, `60`, `3600`, positive-integer checks and `active_seconds <= base_seconds <= max_idle_seconds`. It omits reserved store names (`__proto__`, `prototype`, `constructor`), store-name grammar, `store_dir` being `pass`-only, and `diffConfig` ignoring reserved polling/`github.teams` fields. It also omits that unused provider credentials are allowed while only GitHub plus the active provider are required.

**Required fix:** Make the `src/config.ts` and `src/secrets.ts` bullets match the implemented literal schema and validation rules: supported model pairs, mandatory Keychain fields, distinct pass/keychain grammars, polling keys/defaults/bounds, reserved names, `store_dir` restriction, role rules and `diffConfig` behaviour. Remove or correct contradictory wording in verification cases.

#### B3 — Module API contracts, rendering/logging design and coordinator/publisher responsibilities are underspecified

**Sources:** `IR-02`, `IR-03` (module-contract parts), `CD-04`, `CD-05`, `ST-06`

**Affected scope:** `design_draft.md` lines 220–233, 240–251.

**Findings:** Line 231 groups `activity.ts`, `findings.ts`, `tui.ts` and `log.ts` into one summary with no exported event kinds/payload fields, findings types/helpers, renderer rules, TUI API, wrapping/ANSI/OSC 8 rules, logger API or redaction patterns. `src/governor.ts` lacks public API signatures and concrete defaults (`writeReserve` 10, fallback 60-second block, 86,400-second retry-after cap, key format). `src/review.ts` omits `runReviewCycle(ReviewRunInput)`, `ReviewRunResult` variants/failure-reason union, `validateSynthesisDraft`, `evaluateEvidenceCompleteness`, satisfaction validation, delegated-investigation guard/log event and replaces the nonexistent “frozen result identity/digest” with publisher/GitHub ownership; legacy report mapping is gated by `options.allowLegacy === true` and must not apply live. `src/watches.ts` omits `WatchManager` methods and `PollOnceInput`/`PollOnceResult`/`WatchReviewRequest`/`PollGitHub` shapes. `src/coordinator.ts` omits `App` method return types and `ConversationAction`/`PendingAction` unions, and refers to an undefined “unmatched-intent write block” that does not exist (actual mechanisms are `blocked_write_scopes` and unresolved-intent publisher checks).

**Required fix:** Split grouped module bullets into one concise entry per file with exported types, function/method signatures, constants/defaults and edge-case rules; move detailed normative rules to Technical Plan where possible. Correct `review.ts` digest ownership and legacy-validation gate, remove or define the undefined coordinator “unmatched-intent write block”, and document the actual publisher/blocked-scope mechanisms.

#### B4 — Verification plan is thematic, incomplete, and conflicts with current CLI/documentation behaviour

**Sources:** `IR-04`, `IR-05`, `CD-08`, `ST-03`

**Affected scope:** `design_draft.md` lines 240–256; `README.md` lines around `review`; `src/cli.ts:207–241`.

**Findings:** Verification cases are broad themes rather than concrete scenarios/assertions and omit required cases for skills bundle resolution, log redaction, deterministic JSON, config `null`/reserved names/diff semantics, secrets cache/timeout/stdout limits, Unicode/OSC 8/TUI sanitization, lease/status limits, pending-confirmation invalidation, and stale-claim/auth-failure watch paths. The case list conflates headless CLI with conversational repository sweeps: `validateCommandArgs` accepts only a PR URL for `review` and rejects repository URLs/`owner/repo` before App creation, while repository multi-PR review exists only in the conversational coordinator. `README.md` repeats the false CLI claim. `Event claim dedup exactly-once` is contradicted by documented retry release; the invariant is single claim insertion per activation/event with controlled release/retry. Offline CLI smoke checks include `probe` while live capability probes are stated as outside offline gates, and the two adjacent verification headings do not make the release gate explicit.

**Required fix:** Merge verification into one explicit release-gate contract; map concrete positive/negative cases and expected outcomes to each test file; add missing skills/log/json cases; replace “exactly-once” with the actual claim/retry invariant; mark `probe` as fixture-based in offline smoke or move live probe outside the offline gate. Resolve the CLI contract: either implement repository sweeps in headless `review` with tests, or correct `design_draft.md` and `README.md` to state that only conversational mode handles repository URLs and CLI rejects them.

### 🟡 Major findings

#### M1 — Implementation plan tense and file-entry metadata are stale relative to delivered state

**Sources:** `ST-04`, `ST-05`, `IR-06`, `IR-07`, `CD-10`, `CD-11`, `ST-07`, `ST-13`, `ST-12`

**Affected scope:** `design_draft.md` lines 5, 61, 198–238; companion docs.

**Findings:** Status says delivered changes, but file entries remain prospective (“Create/Modify”, “once implemented”). `README.md` and `docs/config-setup.md` bullets understate their actual contents; README has no links to design/review documents, does not mention the current `design_draft.md`/review records, and the docs bullet omits probe gating, lease/exit rules, permissions, logging/triage, status limits and recovery guide. `src/main.ts` is described as transport wiring, while it only delegates to `runCli` and sets exit handling; wiring lives in `cli.ts`/`coordinator.ts`. Glossary execution/context epoch definitions are compressed and inconsistent with the brief's defaults (`${cycleId}:exec:1`, `${cycleId}:ctx:1`, revision `0`); “Local acknowledgement” lacks a local glossary entry; capitalization/hyphenation inconsistencies exist (“CI-evidence” vs “CI evidence”, sentence capitalization after semicolon). File-list formatting varies between source entries and test list.

**Required fix:** Use present-tense delivered-record wording (or explicitly label phases historical and add a delivered-state inventory); update README/config-setup bullets to actual contents and links; correct `main.ts` ownership; align and separate epoch glossary entries with defaults; define local acknowledgement or reference the brief; apply capitalization/hyphenation consistency and one consistent file-entry pattern.

#### M2 — README/status/watch claims exceed what `AppStatus` and watch watermarks actually provide

**Sources:** `CD-09`, `CD-12`

**Affected scope:** `README.md` watch and status descriptions; `src/coordinator.ts:168–218`, `src/watches.ts:600–620`, `src/github.ts:1774–1801`.

**Findings:** README says a watch records CI state and that `status` shows recent reviews. `pr_activity` watermarks store head SHA, match reason and file/discussion/review stream snapshots; CI data is not persisted or included in the external activity digest. `AppStatus` has no recent-review/cycle list; status prints model-call records only.

**Required fix:** Correct README to say watches record head commit, comparison and discussion/review state (CI is fetched for review evidence but not persisted in watermarks), and state that `status` shows workspace, credential/binding, watches/activations, write intents/blocks, model-call provenance and counts rather than recent reviews.

#### M3 — Terminology, duplicated normative rules and defensive caveats cause maintenance drift

**Sources:** `ST-08`, `ST-09`, `ST-10`, `ST-12`

**Affected scope:** `design_draft.md` lines 28, 58, 72, 74, 82, 112, 117, 119–120, 152, 168, 175, 179, 223, 230, 244, 248–254.

**Findings:** Compaction is described as “recent complete exchanges”, “last two complete messages” and “last two messages”; “lane” and “slot” are not defined separately; repeated rules appear in multiple sections (non-atomic lease check, file permissions, manual polling/team settings, no runtime dependencies, dry-run flag, compaction); defensive caveats duplicate non-goals or state internal process jargon (“no hidden daemon or horizontal scaling promise”, “after consolidated EGM review resolution”, “all historical review reports remain unchanged”, “never publishes”, “gate production profile admission”). Some verification wording is compressed/ambiguous (`store/probe errors`, `frozen result digest`, `deterministic publisher failure`, `5 reviewers -> 5 slots`) and lacks units for provider capacities.

**Required fix:** Use one exact compaction rule and define reviewer slot/lane once; give each normative rule a single home and reference it elsewhere; apply DROP/CALIBRATE/RELOCATE actions (remove process jargon and redundant caveats; state context revision is 0; state profile admission gate precisely); add token units/field labels for provider capacities and tighten ambiguous verification phrases.

#### M4 — Remaining minor documentation and style inconsistencies

**Sources:** `ST-11`, `ST-12`, `ST-13`, `IR-08`

**Affected scope:** `design_draft.md` lines 5, 126, 221, 224, 242–250, 216–238; skills bundle entries.

**Findings:** `skill_bundle_incomplete` required skill files are not enumerated or marked as pre-existing inputs; `invalidated by label generation` is undefined; “kill child group” wording is clipped; verification phrases lack expected diagnostics/outcomes; file list mixes source and test syntax.

**Required fix:** Enumerate required `skills/**` paths or declare them pre-existing; replace “label generation” with actual invalidation conditions; use “kill the process group on timeout”; make verification outcomes explicit; use one file-list pattern with delivered-state classification.

## Traceability Matrix

| Consolidated item | Raw reviewer findings |
| --- | --- |
| B1 | `IR-01`, `CD-02`, `CD-03`, `ST-01`, `ST-02` |
| B2 | `CD-01`, `CD-06`, `CD-07`, `IR-03` (config/secrets), `ST-11` |
| B3 | `IR-02`, `IR-03` (contracts), `CD-04`, `CD-05`, `ST-06` |
| B4 | `IR-04`, `IR-05`, `CD-08`, `ST-03` |
| M1 | `ST-04`, `ST-05`, `IR-06`, `IR-07`, `CD-10`, `CD-11`, `ST-07`, `ST-12`, `ST-13` |
| M2 | `CD-09`, `CD-12` |
| M3 | `ST-08`, `ST-09`, `ST-10`, `ST-12` |
| M4 | `ST-11`, `ST-13`, `IR-08` |

## Raw Reviewer Findings Index

### `egm-implementation-readiness`
- `IR-01` Blocker — Phase file lists incomplete/non-buildable in order.
- `IR-02` Blocker — Phase 7 grouped module bullet leaves API/rendering/logging decisions open.
- `IR-03` Major — Core module contracts/defaults underspecified.
- `IR-04` Major — Test plan thematic and missing required cases.
- `IR-05` Major — Verification conflates headless CLI with conversational repository sweep.
- `IR-06` Minor — Docs scope omits required operational content.
- `IR-07` Minor — `src/main.ts` responsibility overstated.
- `IR-08` Nit — Required skill-bundle assets not enumerated.

### `egm-codebase-details`
- `CD-01` Blocker — Config schema contradicts validation (model pairs; mandatory keychain fields).
- `CD-02` Major — Phase plan non-buildable and omits source/test files.
- `CD-03` Major — `Makefile` missing from file allowlist/phases.
- `CD-04` Major — `review.ts` assigned nonexistent frozen digest; legacy mapping gating omitted.
- `CD-05` Major — Coordinator “unmatched-intent write block” undefined/no implementation.
- `CD-06` Major — Secret pointer grammar described as universal but is pass-only.
- `CD-07` Major — Config polling schema names/defaults/bounds omitted.
- `CD-08` Major — README/Verification imply headless `review` accepts repo URLs; CLI rejects them.
- `CD-09` Major — README says watch watermarks record CI state; they do not.
- `CD-10` Nit — `src/main.ts` described as transport wiring; only invokes `runCli`.
- `CD-11` Nit — README modification deliverable links not fully met.
- `CD-12` Nit — README says `status` shows recent reviews; `AppStatus` has none.

### `egm-style`
- `ST-01` Blocker — Phase/file inventory omits delivered artifacts and skill bundle/diagrams.
- `ST-02` Blocker — Phase checkpoints are non-verifiable and omit revision scope.
- `ST-03` Blocker — Verification sections lack test mapping; exactly-once and offline probe ambiguity.
- `ST-04` Major — Implementation plan tense conflicts with delivered-record status.
- `ST-05` Major — Companion documentation file entries stale.
- `ST-06` Major — File bullets are unreadable API inventories and duplicate normative rules.
- `ST-07` Major — Execution/context epoch glossary entry ambiguous/conflicts with brief.
- `ST-08` Major — Compaction and reviewer lane/slot terminology inconsistent.
- `ST-09` Major — Normative rules repeated across sections.
- `ST-10` Major — Defensive caveats repeat and some make non-actionable claims.
- `ST-11` Minor — Precision/units/jargon defects in implementation entries and verification cases.
- `ST-12` Minor — Copyedit capitalization, hyphenation and missing glossary entry.
- `ST-13` Minor — File inventory heading/formatting inconsistencies.

## Notes

- Review was executed by three isolated reviewer sessions; all completed. No missing inputs or failed reviewers.
- No target or context files were edited during review.
- Live capability probes and GitHub permission/anchor/thread integration checks were not part of this document review.
