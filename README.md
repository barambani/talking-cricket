# Talking Cricket

A TypeScript/Node 26 application-controlled pull request reviewer. The operator talks in natural English to a coordinator that pins GitHub PR evidence, gathers independent reviewer evaluations, prepares review outcomes and posts authorised GitHub review activity through a deterministic publisher. Reviewers are read-only; the application owns context, secrets, publication authority, monitoring watches and durable state.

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
- GitHub.com adapter and shared request governor, review workflow, deterministic publisher with confirmation/ledger/marker reconciliation, monitoring watches and adaptive polling.
- Conversational TUI and headless CLI operations, config setup guide and offline tests.

Run tests:

```bash
node --test tests/*.test.ts
```

Strict type checking (`npm run typecheck`) requires installing the optional dev dependencies `typescript` and `@types/node`. Live provider capability probes and GitHub permission/anchor integration checks remain deployment verification, not covered by offline tests.

## Operator entry

```bash
node src/main.ts tui
node src/main.ts probe
node src/main.ts review https://github.com/<owner>/<repo>/pull/<number>
node src/main.ts status
node src/main.ts --help
```

Add `--dry-run` to record intended writes as no-ops for the whole process lifetime. Profile admission requires a fresh passing `probe` record for the active profile (30-day freshness).

Structured JSON-lines logs go to `talking-cricket.log` beside `workflow.sqlite` (shown by `status`); use `--log-level debug` for triage. Secrets, bodies and reasoning are never logged.

## Review policies

The reviewer-side method lives in [skills/review/SKILL.md](skills/review/SKILL.md), and the consolidation method lives in [skills/coordinator/SKILL.md](skills/coordinator/SKILL.md). Overlays and shared contracts remain part of the same bundle; the application publisher performs any authorised posting outside these skills.
