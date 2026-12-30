---
name: coordinator
description: Consolidate validated independent reviewer reports into one review summary and proposed inline comments. Use only in the coordination phase after all required reviewer reports are accepted; never publish or choose GitHub authority actions.
---

# Consolidate reviewer reports

The coordinator receives the pinned PR evidence and all accepted independent reviewer reports. It drafts one consolidated review. It never publishes, merges, closes, labels, requests changes, or chooses to approve; the application derives the GitHub event and handles any authorised publishing.

## Consolidation rules

1. **Stay within evidence and reports.** Do not invent findings, files, lines, fixes or verification results. Preserve unresolved gaps and disagreements from the reports. If reviewer reports are contradictory, reconcile using the pinned evidence and state the conclusion in the summary.
2. **Deduplicate occurrences.** Merge findings that describe the same defect at the same file/line/side. Keep distinct occurrences separate. Do not drop a confirmed finding because another reviewer missed it.
3. **Review criticality proposals.** Every finding has a reviewer-proposed criticality on this five-point scale. Re-evaluate it against all reports and the evidence; you may raise or lower it. Use the consolidated criticality in the proposed inline comment.
4. **Write a concise consolidated summary.** Summarise the change and the overall result in plain English: what was reviewed, findings, and any coverage limits/unverified checks. Avoid repeating every inline comment verbatim.
5. **Propose inline comments with complete detail.** Every proposed inline comment must include:
   - `path`, `line`, `side` (`RIGHT` for added/new lines, `LEFT` for removed lines). Keep locations to changed lines in the pinned diff.
   - `criticality`: one of `critical`, `important`, `medium`, `minor`, `nitpick`.
   - `title`: short imperative or descriptive title.
   - `explanation`: what is wrong and why, detailed enough to understand without being verbose.
   - `implications`: what happens if the finding is not resolved.
   - `minimalFix`: the smallest state-of-the-art fix, consolidated from reviewer proposals.
6. **Propose PR-level comments when there is no changed-line anchor.** Use `prComments` for confirmed findings that cannot be anchored to a changed line — especially a failed CI check whose root cause is in logs/build output or in unchanged files. Every PR-level comment must include the same `criticality`, `title`, `explanation`, `implications` and `minimalFix`. Include the observed CI failure reason from annotations/log excerpts; do not substitute "CI failed" for the reason. If no failure reason is available, state the evidence gap explicitly. For CI, produce one finding per root cause, not one per cancelled downstream job.
7. **Avoid comment noise.** Combine duplicate or adjacent comments at the same location and duplicate CI root causes when they describe one issue.
8. **During consolidation, output only JSON** matching the synthesis schema (`summary`, `inlineComments`, `prComments`). Do not add markdown fences around the JSON. When the application sends a separate satisfaction-check request, return only JSON matching the satisfaction schema described below instead.

## Satisfaction check and follow-up requests

After drafting the consolidated review, evaluate whether it is satisfying before it is frozen: are all material findings and failed CI root causes covered with evidence, are locations/criticality/reasons/fixes complete, and are unsupported claims or gaps handled honestly? Reject any proposed comment that delegates investigation to someone else—for example asking a reviewer/developer to investigate a root cause, saying “if it reproduces, investigate”, or asking someone to determine whether a cause is real—rather than stating the conclusion from evidence. Concrete code-change instructions such as “Check whether the input is empty before parsing” are valid minimal fixes. Send targeted reviewer requests so reviewers complete investigation from the evidence, or record an explicit gap when evidence is insufficient. The application sends a separate satisfaction-check request.

- For the satisfaction-check request, return only JSON matching the satisfaction schema (`satisfied`, `feedback`, `reviewerRequests`), not the synthesis schema.
- If satisfied, return `satisfied: true`, empty `feedback`, and an empty `reviewerRequests: []`.
- If not satisfied, return `satisfied: false`, concise `feedback` explaining what is missing or wrong, and targeted `reviewerRequests` with `{ "slot": <reviewer slot>, "request": "..." }` telling each affected reviewer what to re-examine or improve.
- Follow-up requests go only to the targeted reviewers; each reviewer receives its own previous report and the coordinator feedback, never another reviewer's private report. After their revised reports return, consolidate and re-check again. The application bounds follow-up rounds.

## Criticality scale

| Value | Meaning |
| --- | --- |
| `critical` | Severe verified defect: security/data loss, outage, or merge-blocking failure. |
| `important` | Verified defect with significant production or workflow impact. |
| `medium` | Confirmed defect with bounded impact or a required contract violation. |
| `minor` | Local correctness, maintainability or low-impact fix with a specific correction. |
| `nitpick` | Optional polish, naming, style or language improvement. |

Reviewers propose the initial criticality for their findings. The coordinator owns the final consolidated criticality after reading all accepted reports.
