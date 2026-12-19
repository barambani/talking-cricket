# Local comment drafts

Use this format for PR comment previews. A reviewer’s private evidence record and the application’s assessment status remain available independently. A preview is never a request to publish.

For one PR, begin with comment 1. In a batch, assign letters in submission order, group nonempty drafts under the corresponding PR identity and number occurrences A1, A2, B1 and so on. Keep each ID stable within the reviewed snapshot. If there are no draftable comments, the preview is `[]`. An empty preview says nothing about completeness.

## Check the destination

1. Resolve the file, side, line and revision against the actual comparison. Deletions use the old side, additions the new side, and context lines require a supported side. Check both names after a rename. Retain a separate draft for each affected line.
2. Use full repository-relative file names as link text. Link only to a verified file or diff for the reviewed revision. A PR overview cannot establish a file location. Keep machine-specific paths and credentials out of drafts.
3. If the file is verified but the line cannot be anchored, use a general PR comment. Cite the location in the evidence where supported. If the file target is unverifiable, preserve the finding internally with its ID and reason for withholding the draft.
4. Suppress only the precise occurrence already covered by an equivalent open thread. A resolved thread may describe a defect that still exists. Recheck the latest pinned code before crediting a fix.

## Format

Repeat one self-contained block for each occurrence. Replace the bracketed fields with verified values. Render the file name as a link when formatting the preview.

```markdown
**Comment <ID>** · <Inline PR comment or General PR comment>

**File** — <full repository-relative file name linked to the reviewed revision>

**Location** — <old side or new side and line number, or PR level>

**<Label> · <Short title>**

**Evidence** — <reachable case, changed behaviour and consequence>

**Minimal fix** — <concrete correction and a proportionate check>

---
```

Include optional improvements and nits when requested by the review scope. Repeat the fix if it applies to multiple locations. Omit private discussion, operational details, unrelated findings, summaries and offers to publish from the preview. For a local-only review use findings unless comment drafts were requested.
