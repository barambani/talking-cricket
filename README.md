# Talking Cricket

A TypeScript/Node 26 application-controlled pull request reviewer. The operator talks in natural English to a coordinator that admits GitHub PR evidence (base/head SHAs, changed-file patches, discussion and CI data), gathers independent reviewer evaluations, prepares review outcomes and posts authorised GitHub review activity through a deterministic publisher. Reviewers are read-only; the application owns context, secrets, publication authority, monitoring watches and durable state.

## Design and review record

- [concepts_brief.md](concepts_brief.md) — current normative concept.
- [design_draft.md](design_draft.md) — technical design and phased implementation plan.
- [consolidated_review_report.md](consolidated_review_report.md) — consolidated EGM Stages 5–9 review and traceability.
- [goldfish_brainstorm_review_2026-12-19.md](goldfish_brainstorm_review_2026-12-19.md) and [round two](goldfish_brainstorm_review_2026-12-19_round2.md) — brainstorm review records.
- [docs/config-setup.md](docs/config-setup.md) — local config, `pass`/Keychain setup and validation.

## Implementation status

Seven implementation phases are complete in TypeScript with Node built-ins (`node:sqlite`, `fetch`, `node:test`) and no runtime npm dependencies:

- Local versioned config, `pass`/macOS Keychain resolver, SQLite workflow store and owner lease.
- Canonical context helpers, OpenAI Responses and opencode-go chat-completions adapters, strict schema/usage/probe contracts, skill bundle loader.
- GitHub.com adapter and shared request governor, review workflow, deterministic publisher with confirmation/ledger/marker reconciliation, monitoring watch definitions/activations, and manual `poll-once` conditional polling with event claims and watermarks.
- Conversational TUI and headless CLI operations, config setup guide and offline tests.

Run tests:

```bash
node --test tests/*.test.ts
```

Strict type checking (`npm run typecheck`) requires installing the optional dev dependencies `typescript` and `@types/node`. Runtime targets Node 26 (`engines.node >=26`); type checking deliberately uses the installed `@types/node` 24.x declaration package as a lower-bound target, so avoid Node-26-only APIs unless runtime tests cover them. The application loads its skill bundle from the application root by default (`AppOptions.skillRoot` overrides it), so it can be launched from any working directory without reading skills from the reviewed repository. Live provider capability probes and GitHub permission/anchor integration checks remain deployment verification, not covered by offline tests.

## Operator entry

```bash
node src/main.ts tui
node src/main.ts probe
node src/main.ts review https://github.com/<owner>/<repo>/pull/<number>
node src/main.ts status
node src/main.ts reload-config
node src/main.ts credential-rebind
node src/main.ts reconcile-writes
node src/main.ts watch-list
node src/main.ts watch-stop <watch-id>
node src/main.ts watch-reconfirm <watch-id> [new_baseline|catch_up]
node src/main.ts poll-once
node src/main.ts validate-config
node src/main.ts --help
node src/main.ts --version
```

Add `--dry-run` to record intended writes as no-ops for the whole process lifetime. Config reload is a deterministic operator-only route (`reload-config` or the TUI `reload config` command), never a model-facing action or intent `actionKind`. Profile admission requires a fresh passing `probe` record for the active profile (30-day freshness). Every command that creates the app (including `status`, `watch-list` and `poll-once`) acquires the workspace owner lease and fails with `owner_active` (exit 3) while another process owns it; only `--help` (or `-h`), `--version`, `validate-config` and pre-App argument errors run without the lease (`tui` stream availability is checked after App creation). `poll-once` runs one polling pass over active workspace watches; as an explicit manual polling path it preserves active workspace activations across process restart and polls activations from earlier sessions instead of applying startup interruption. Polling is manual only and no automatic scheduler or polling loop is delivered in the TUI. `credential-rebind` and the conversational "re-resolve/rebind credentials" action recover an invalid GitHub binding after a `401` or principal change; restarting alone does not clear it.

Structured JSON-lines logs go to `talking-cricket.log` beside `workflow.sqlite` (shown by `status`); use `--log-level debug` for triage. Secrets, bodies and reasoning are never logged.

## Review policies

The reviewer-side method lives in [skills/review/SKILL.md](skills/review/SKILL.md), and the consolidation method lives in [skills/coordinator/SKILL.md](skills/coordinator/SKILL.md). Overlays and shared contracts remain part of the same bundle and are preloaded into every reviewer prompt; the trigger table in the review skill only selects which preloaded sections apply. The application publisher performs any authorised posting outside these skills.
