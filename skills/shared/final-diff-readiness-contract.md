# Final-diff readiness handoff

Use when the requested deliverable is an independent readiness assessment for a specific change. The author owns edits. The reviewer reports findings and evidence without applying fixes.

1. Establish the final scope and snapshot. Include all relevant staged, unstaged and untracked work for a local change. Identify unrelated changes separately. For a PR use the exact comparison and revision.
2. Identify the repository checks required by the touched scope. Verify evidence of formatting, static analysis, compilation, tests or documentation checks as applicable. Record what actually ran, where, on which snapshot and with what outcome. Distinguish a missing result from a known failure.
3. Independently reread the exact final change after the last edit. Trace affected consumers and tests. Do not rely solely on an implementation summary. Return blockers to the author with stable finding IDs.
4. Any subsequent edit invalidates the result. Re-establish the snapshot, refresh applicable checks and obtain a fresh review.

Report findings first, then one state with the scope, evidence freshness, checks and unresolved gaps.

| State | Evidence |
| --- | --- |
| `blocked` | A required check or review failed, is known to be unavailable, or found an unresolved blocker. |
| `unverified` | No established blocker, but required evidence or the independent review is missing, stale or incomplete. |
| `ready` | All required checks passed after the final edit and a fresh review of that exact snapshot found no blocking issue. |

A draft may describe pending work. A claim of completion or resolution requires current evidence. This handoff grants no permission to publish, modify a review or merge code.
