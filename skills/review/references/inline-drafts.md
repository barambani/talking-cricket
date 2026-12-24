# Local proposed inline comment drafts

Use this format when a reviewer proposes a PR inline comment. A reviewer's private evidence record and the application's assessment status remain independent. A proposal is never authorisation to publish; the coordinator consolidates proposals and the application publisher handles any confirmed or autonomous posting.

## Check the destination

1. Resolve the file, side, line and revision against the actual comparison. Deletions use the old side (`LEFT`), additions the new side (`RIGHT`), and context lines use a supported side. Check both names after a rename. Keep a separate proposal for each affected line.
2. Use full repository-relative file names. Keep machine-specific paths and credentials out of drafts.
3. If the file is verified but the line cannot be anchored, keep the finding in the review and note the location in evidence instead of inventing an inline position. If the file is unverified, preserve the finding internally and explain why no inline comment was proposed.
4. Suppress only the precise occurrence already covered by an equivalent open thread. A resolved thread may describe a defect that still exists. Recheck the latest pinned code before crediting a fix.

## Required proposal fields

Every finding and proposed inline comment must carry:

- **Criticality** — reviewer proposal on the five-point scale: `critical`, `important`, `medium`, `minor`, `nitpick` (nice to have / nitpick). The coordinator may change it after consolidating all reviewer reports.
- **Title** — short description of the problem.
- **Explanation** — what is wrong and why; detailed enough to understand without being verbose.
- **Implications if unresolved** — the concrete consequence of leaving the finding unresolved.
- **Minimal proposed fix** — the smallest concrete, state-of-the-art correction and a proportionate check.
- **Location** — file path, side and line for inline comments, plus supporting evidence references.

## Reviewer proposal format

```markdown
**Comment <ID>** · <Inline PR comment or General PR comment>

**Criticality** — <Critical | Important | Medium | Minor | Nice to have / nitpick>

**File** — <full repository-relative file name>

**Location** — <old side or new side and line number, or PR level>

**<Title>**

**Explanation** — <what is wrong and why>

**Implications if unresolved** — <concrete consequence>

**Minimal proposed fix** — <smallest concrete correction and check>

**Evidence** — <reachable case, changed behaviour and evidence reference>

---
```

The application adds the direct file-line link when displaying the consolidated proposal. The coordinator may merge duplicates, adjust criticality, and consolidate the explanation, implications and minimal fix from all accepted reports. When a finding cannot be anchored to a changed line — for example a failed CI check whose cause is in job logs — the coordinator uses the PR-level format with the same criticality, title, explanation, implications and minimal fix fields instead of forcing an inline location.
