# Goldfish Annotated Review Report

**Target:** `design_draft.md` (`Detailed Implementation`, lines 198–256, with companion documentation references)

**Status:** resolved

## Prioritized Findings & AI Suggestions

### [Issue 1] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Blocker
*   **Affected Scope:** [Lines 200-238](design_draft.md#L200-L238) (`Phases and checkpoints`, `Files (Create/Modify)`)
*   **Discrepancy Description:** The phase plan omits required files and tests, leaves earlier phases unbuildable (`src/config.ts` imports `json.ts`; `src/secrets.ts`/`src/log.ts` need `log.ts`/`findings.ts`; `src/providers.ts` imports `readResponseTextWithSignal` from `src/github.ts`), omits `Makefile`, `src/tui.ts`, `src/activity.ts`, `src/findings.ts`, `src/log.ts`, `src/json.ts`, the four matching test files, `skills/**`, and diagrams. Phase 4 assigns verdict mapping to the publisher although verdict derivation is in `src/review.ts`; phase checkpoints are not observable commands and omit the delivered revision scope.
*   **Rationale:** An implementer following the plan cannot build or verify phases in order, and the document does not fully record the delivered revision.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The missing ownership and dependency inversion are confirmed by current imports and file layout.
*   ***Proposed Edit:***
    *   Location: `### Phases and checkpoints` (lines 200–214)
    *   Change: Replace the phase list with:
      - **Phase 1 — Foundation.** Files: `package.json`, `tsconfig.json`, `Makefile`, `src/json.ts`, `src/findings.ts`, `src/log.ts`, `src/config.ts`, `src/secrets.ts`, `src/store.ts`, and the matching `tests/{json,findings,log,config,secrets,store}.test.ts`. Checkpoint: those test files and `npm run typecheck` pass.
      - **Phase 2 — Evidence, context and model adapters.** Files: `src/activity.ts`, `src/context.ts`, `src/governor.ts`, `src/github.ts`, `src/providers.ts`, `src/skills.ts`, and the matching `tests/{context,governor,github,providers,skills}.test.ts`. Checkpoint: those tests and typecheck pass.
      - **Phase 3 — Publication.** Files: `src/publisher.ts`, `tests/publisher.test.ts`. Checkpoint: publisher tests and typecheck pass; publisher validates targets/anchors and enforces the already-derived verdict.
      - **Phase 4 — Review workflow.** Files: `src/review.ts`, `tests/review.test.ts`. Checkpoint: review tests and typecheck pass, including verdict derivation, follow-up bounds, versioned validation and model-call accounting.
      - **Phase 5 — Watches and polling.** Files: `src/watches.ts`, `tests/watches.test.ts`. Checkpoint: watch/polling tests and typecheck pass.
      - **Phase 6 — Coordinator.** Files: `src/coordinator.ts`, `tests/coordinator.test.ts`. Checkpoint: coordinator tests and typecheck pass, including pending confirmations, review/report flows and conversation handling.
      - **Phase 7 — TUI, CLI, documentation and assets.** Files: `src/tui.ts`, `src/cli.ts`, `src/main.ts`, `tests/tui.test.ts`, `tests/cli.test.ts`, `docs/config-setup.md`, `README.md`, `diagrams/*.svg`; `skills/**` are pre-existing required skill assets. Checkpoint: full `make check` passes and the delivered 2026-12-23 revision behaviours are covered (streaming phases, review output, findings renderer, CI evidence and coordinator follow-up).
    *   Location: `### Files (Create/Modify)` (lines 216–238)
    *   Change: Add `Makefile`, `src/json.ts`, `src/findings.ts`, `src/log.ts`, `src/activity.ts`, `src/tui.ts`, the four matching test files, `skills/**` (pre-existing input, not created), and `diagrams/*.svg` to the inventory; amend the `src/review.ts` bullet to assign verdict derivation there and remove “frozen result identity/digest”; state that `src/publisher.ts` owns pin/payload digests and enforces the derived verdict. Correct `src/main.ts` to say it is a thin entrypoint delegating to `runCli` and sets process exit handling.

### [Issue 2] [`egm-codebase-details`, `egm-implementation-readiness`] - Severity: Blocker
*   **Affected Scope:** [Lines 220-221](design_draft.md#L220-L221) (`src/config.ts`, `src/secrets.ts`)
*   **Discrepancy Description:** The planned config/secret schema contradicts actual validation: model strings are closed provider/model pairs (`openai/gpt-6.3-astra`, `opencode-go/deepseek-v4.1-flash`), Keychain `service` and `account` are mandatory, keychain fields use a different grammar from pass entries, and polling keys/defaults/bounds are missing (`base_seconds`, `active_seconds`, `max_idle_seconds`; `300`, `60`, `3600`; `active_seconds <= base_seconds <= max_idle_seconds`). Reserved store names, store-name grammar, pass-only `store_dir` and ignored `diffConfig` behavior for polling/`github.teams` are also missing.
*   **Rationale:** The literal contract would reject or accept different inputs than the implementation and tests.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The current `src/config.ts`, `src/secrets.ts` and `tests/config.test.ts` are the source of truth and confirm the omissions.
*   ***Proposed Edit:***
    *   Location: line 220 (`Create src/config.ts` bullet)
    *   Change: State the exact schema: closed model pairs; credentials roles `github`, `openai`, `opencode-go` with GitHub plus active provider required; pass pointer `{store, entry}` and keychain pointer `{store, service, account}`; polling keys/defaults/bounds; reserved store names and store-name grammar; `store_dir` pass-only; `diffConfig` ignores polling/`github.teams` changes. Keep diagnostics list unchanged.
    *   Location: line 221 (`Create src/secrets.ts` bullet)
    *   Change: Replace universal pointer grammar with separate pass-entry and keychain field rules (pass safe relative path; keychain non-empty, no leading `-`, no leading whitespace, max 512, no control/DEL; internal spaces/# allowed), and replace “kill child group” with “kill the process group on timeout”.

### [Issue 3] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Blocker
*   **Affected Scope:** [Lines 226-233](design_draft.md#L226-L233) (`src/github.ts`, `src/governor.ts`, `src/publisher.ts`, `src/review.ts`, `src/watches.ts`, `src/coordinator.ts`, grouped modules)
*   **Discrepancy Description:** Module entries omit concrete API contracts and edge-case rules, group four modules into one unreadable bullet, omit governor defaults, omit review/watch/coordinator public interfaces, and refer to a nonexistent coordinator “unmatched-intent write block”. `src/review.ts` is assigned a nonexistent frozen result digest and omits the `allowLegacy` validation gate. `src/activity.ts`/`findings.ts`/`tui.ts`/`log.ts` have no exported-contract definitions.
*   **Rationale:** An implementer still has to make many public-interface decisions, contrary to the implementation-readiness standard.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** All required APIs and defaults exist in current source/tests; they can be recorded concisely instead of left to implementation.
*   ***Proposed Edit:***
    *   Location: lines 226–233
    *   Change: Add concise contract details to each existing bullet: `src/governor.ts` (`beforeRequest`, `observeHeaders`, `observeRateLimit`, `state`, `singleFlight`; defaults `writeReserve 10`, 60-second fallback block, retry-after cap 86400, key `${credential}:${resource}`); `src/review.ts` (`runReviewCycle`, `ReviewRunInput`, `ReviewRunResult` frozen/unconverged/failed + reason union, `validateReport` with `allowLegacy` only for stored legacy records, `validateSynthesisDraft`, `evaluateEvidenceCompleteness`, satisfaction/delegated-investigation rules; remove any review digest ownership); `src/watches.ts` (`WatchManager` create/confirm/stop/reconfirm/markRestart/list methods and `PollOnceInput`/`PollOnceResult`/`WatchReviewRequest`/`PollGitHub`); `src/coordinator.ts` (App method surface and `ConversationAction`/`PendingAction` unions; replace “unmatched-intent write block” with `blocked_write_scopes` and publisher unresolved-intent checks).
    *   Location: line 231
    *   Change: Split into one entry each for `src/activity.ts` (`ReviewerPhase`, `ActivityEvent` kinds/payloads, `ActivityListener`), `src/findings.ts` (criticality/comment types and renderer/helpers), `src/tui.ts` (`runTui`, wrapping/OSC 8/sanitization/palette and status behaviour), and `src/log.ts` (`createLogger`, `parseLogLevel`, `logLevelFromEnv`, `Logger`, default path, redaction and event fields).

### [Issue 4] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Blocker
*   **Affected Scope:** [Lines 240-256](design_draft.md#L240-L256) (`Verification cases`, `Verification`) and [README.md](README.md#L90)
*   **Discrepancy Description:** Verification is thematic and lacks concrete inputs/assertions and coverage of skills, logging, JSON, config null/reserved/diff semantics, secrets limits, TUI sanitization, lease/status limits, watch retry/auth paths. It conflates headless CLI with conversational repository sweeps: CLI `review` accepts only a PR URL and rejects repository URLs/`owner/repo` before App creation; repository sweeps exist only in the conversational coordinator. README repeats the false CLI claim. “Event claim dedup exactly-once” conflicts with documented retry release; `probe` appears in offline smoke while live probes are excluded.
*   **Rationale:** The release gate cannot be verified consistently and documentation promises unsupported CLI behaviour.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Code and tests confirm the CLI contract and the actual claim/retry invariant.
*   ***Proposed Edit:***
    *   Location: lines 240–256
    *   Change: Merge into one “Verification contract” section: keep `make check` as the offline gate; map concrete cases to each test file (`config`, `secrets`, `store`, `json`, `findings`, `log`, `context`, `providers`, `skills`, `github`, `governor`, `publisher`, `review`, `watches`, `coordinator`, `cli`, `tui`) with explicit expected outcomes; replace “exactly-once” with “single claim insertion per activation/event, with claim release on retryable failures and processed marking on terminal outcomes”; state offline `probe` uses fixture transports and live probes are outside the offline gate.
    *   Location: lines 247–249 and `README.md` review description
    *   Change: State that headless `review <url>` accepts only a PR URL and rejects repository URLs with exit `2`; repository-wide open-PR review is available through the conversational coordinator. Add a CLI rejection case and correct README’s `review` description accordingly.

### [Issue 5] [`egm-style`, `egm-codebase-details`, `egm-implementation-readiness`] - Severity: Major
*   **Affected Scope:** [Lines 5, 61, 198–238](design_draft.md#L198-L238); [README.md](README.md); [docs/config-setup.md](docs/config-setup.md); [src/main.ts](src/main.ts)
*   **Discrepancy Description:** The plan uses prospective “Create/Modify” language despite documenting a delivered revision, file bullets understate actual README/config-guide contents, README lacks design/review links and has inaccurate status/watch claims (status shows model-call provenance, not recent reviews; watch watermarks do not persist CI state or include CI in the event digest), `main.ts` description overstates transport wiring, epoch glossary entries are compressed/conflicting, and local acknowledgement lacks a glossary definition.
*   **Rationale:** Readers cannot tell delivered state from planned state or trust companion-document claims.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The implementation and current documents confirm these mismatches; correcting them also removes documentation drift.
*   ***Proposed Edit:***
    *   Location: design_draft lines 198, 216, 237
    *   Change: Label Detailed Implementation as the delivered implementation record; use present-tense file descriptions; update `docs/config-setup.md` and `README.md` entries to their actual current scope and add explicit README links to `design_draft.md`, `concepts_brief.md`, and the review records only if keeping a documentation-links section; otherwise remove the stale “link design/reviews” claim.
    *   Location: design_draft line 61
    *   Change: Split glossary entries for execution epoch (`${cycleId}:exec:1`), context epoch (`${cycleId}:ctx:1`) and context revision (`0`), and add `Local acknowledgement` (operator-local choice, never persisted/never authorises a write).
    *   Location: README watch/status text
    *   Change: State that watch watermarks record head commit, comparison and discussion/review state (CI is fetched for review evidence but is not persisted in watermarks or part of the external-activity digest); state that `status` shows workspace/config, credentials/binding, watches/activations, write intents/blocks, model-call provenance and counts, not a recent-review list.

### [Issue 6] [`egm-style`, `egm-implementation-readiness`] - Severity: Major
*   **Affected Scope:** [Design draft lines 28, 58, 72, 74, 82, 112, 117, 119–120, 152, 168, 175, 179, 223, 230, 244, 248–254](design_draft.md)
*   **Discrepancy Description:** Terminology is inconsistent (“recent complete exchanges” vs “last two complete messages”; lane vs slot undefined); normative rules repeat across sections; defensive caveats duplicate non-goals/process jargon; several verification phrases lack units/expected outcomes (`store/probe errors`, `frozen result digest`, `deterministic publisher failure`, `5 reviewers -> 5 slots`); capacity numbers lack field/unit labels; “label generation” and “kill child group” are unclear.
*   **Rationale:** Repeated and undefined rules raise maintenance drift and make verification ambiguous.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The intended rules are already clear in the implementation and companion brief; consolidating and standardizing them is safe.
*   ***Proposed Edit:***
    *   Change: Use one exact compaction rule (“keeps the last two messages”) in goal/glossary/implementation/verification; define `reviewer slot` and `reviewer lane` once; keep each normative rule in one home and reference it elsewhere; remove internal process jargon and duplicate caveats (relocate lease atomicity to transactions section; state context revision is `0`; keep one file-permissions statement; state profile admission gate for all cycles). Add units/field labels for provider capacities (`contextWindow` and `maxOutputTokens` in tokens) and tighten ambiguous verification phrases; replace “label generation” with changed/removed pointer or `secret_stores` invalidation, and “kill child group” with “kill the process group on timeout”.

### [Issue 7] [`egm-style`, `egm-codebase-details`] - Severity: Minor
*   **Affected Scope:** [Lines 126, 216–238, 250](design_draft.md#L216-L238); `skills/**`
*   **Discrepancy Description:** Required skill-bundle paths are not enumerated or declared pre-existing; file-list syntax is inconsistent between source and test entries; copyedit issues remain (`CI-evidence` vs `CI evidence`, capital letter after semicolon, missing local-acknowledgement glossary entry); grouped module bullets remain unreadable.
*   **Rationale:** Fresh implementers cannot tell whether skill assets are inputs or compile-time deliverables, and inconsistent formatting slows scanning.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** These are low-risk editorial corrections consistent with the codebase and the standards.
*   ***Proposed Edit:***
    *   Location: skill-bundle references and file inventory
    *   Change: Enumerate the required `skills/**` paths as pre-existing inputs with `loadSkillBundle` ownership; standardize “CI evidence”; fix sentence capitalization; use one file-entry pattern and delivered-state labels for every file; include the local-acknowledgement glossary entry from Issue 5.

### [Issue 8] [`egm-style`] - Severity: Nit
*   **Affected Scope:** [Lines 61, 74, 175, 230, 254](design_draft.md)
*   **Discrepancy Description:** Residual duplicated/process-oriented phrasing (“after consolidated EGM review resolution”, “no hidden daemon or horizontal scaling promise”, “all historical review reports remain unchanged”, “never publishes”, “gate production profile admission”) and small investigative wording issues.
*   **Rationale:** These phrases add noise or internal context without changing implementer decisions.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** The substantive wording fixes are covered by Issue 6; remaining process phrasing is low-risk editorial polish. Apply only if desired.
*   ***Proposed Edit:***
    *   Location: lines 5, 74, 175, 230, 254
    *   Change: Optional deletion/calibration of process-oriented duplicate phrases.
