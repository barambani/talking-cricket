# Goldfish Brainstorm Review — Round 2 (focused, 15 reviewers)

**Date:** 2026-12-19  
**Target:** [concepts_brief.md](concepts_brief.md), cleaned current normative concept  
**Mode:** Brainstorm  
**Status:** Completed; 15/15 focused reviewer instances returned findings. Findings come from document review only. No live GitHub, OpenAI, opencode-go, `pass` or Keychain verification was performed. Resolved and implementation-detail findings were folded into the brief or discarded after triage.

## Resolved decision

### R2-6 — How an autonomous watch selects the GitHub review event
Resolved in favor of a deterministic verdict-to-event rule. A confirmed blocking finding or an incomplete assessment posts a comment-only review and never approves. A complete assessment with no blocking findings may approve when the cycle/watch authority permits approval; otherwise it posts a comment-only review. The harness does not post `REQUEST_CHANGES` events for now (no blocking reviews). The model supplies findings/content and the application derives the event from the validated verdict.

## Closed during triage

| Finding | Disposition |
| --- | --- |
| R2-1 terminology/action list | User rejected user-facing command vocabulary; natural-English conversation retained, typed actions remain internal audit state. |
| R2-2 config schema/validation | Accepted concrete local JSON config contract, validation matrix, diagnostics, headless parity and setup-guide requirements; folded into brief. |
| R2-3 credential cache/rotation | Accepted Pi-style cache rules, explicit re-resolve, `401` eviction/block and principal-change rebind fence; folded into brief. |
| R2-4 secret lookup subprocess/setup detail | Over-detailed; concept-level rule already agreed (pointers only, memory-only secrets, never logged, prompt/stdin setup). |
| R2-5 GitHub permission detail | Already agreed least-privilege PAT and account-change behavior; corrected permission list (`Issues` access and conditional organisation `Members: read`). |
| R2-7 model tool/freeze schema | Implementation detail; authority boundary and deterministic publisher already agreed. |
| R2-8 marker/retry/stale-head mechanics | Implementation detail; stale-before-post rule, indeterminate reconciliation and no blind retry already agreed. |
| R2-9 watch state/frontier/predicate mechanics | Implementation detail; typed proposal, operator confirmation, stop/reconfirm and frontier choice already agreed. |
| R2-10 polling transaction/pagination/bucket mechanics | Implementation detail; governor, conditional reads, adaptive intervals and atomic state are implementation tasks. |
| R2-11 migration/GC/ownership policy | Implementation detail; schema-versioning, retention principles and definition/activation separation already agreed. |
| R2-12 status/usage/event schema | Implementation detail; safe status contents, usage records and no limits were already agreed. |
| R2-13 provider header/probe details | Implementation detail; fail-closed capabilities, live probe, stateless context and strict validation already agreed. Strict schema treated as required for both profiles. |
| R2-14 context compatibility/reserve/reference mechanics | Implementation detail; compatibility key, token efficiency and compaction contract already agreed. |
| R2-15 TUI/headless confirmation envelopes | Implementation detail; conversation-first interaction and TUI/headless parity already agreed. |
