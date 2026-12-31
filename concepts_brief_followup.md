# Talking Cricket MVP 2 — Skills and Context Engineering

* **Author:** Filippo Mariotti
* **Date:** 2026-12-31
* **Status:** Draft preparation for review; Goldfish review not yet run.

## Overview

MVP 2 focuses on skills and context engineering: configurable language-specific skill sources, correct skill selection per PR section, and the context composition needed to deliver those skills to reviewers.

This brief records the requirements agreed so far for MVP 2:

1. A configurable language-specific skill system for review context.
2. The related context-engineering work needed to compose selected skills into reviewer context.

A small published comment formatting adjustment was also agreed during the same brainstorming discussion and is recorded below for completeness.

## Published Comment Formatting

### Agreed behavior

- Applies only to inline and PR-level GitHub comments published after the change.
- Existing published comments are not rewritten.
- Remove the blank line immediately after each of these labels:
  - `Explanation:`
  - `If unresolved:`
  - `Minimal proposed fix:`
- Keep the blank line before each label.
- The published comment must still visually show the body on a new line below each label. Use HTML if Markdown does not provide the required line break.
- Paragraph breaks inside the body remain unchanged.
- A body field must never begin with an empty line; leading blank lines are removed before rendering.
- Preserve existing content, sanitization and TUI formatting behavior; TUI review output stays unchanged.

### Out of scope

- Editing or reformatting existing GitHub comments.
- Changing comment wording, criticality labels, anchors or marker behavior.

## Language-Specific Skill System

### Purpose

Review each PR section with the most relevant language skill so the review can give the best possible assessment of the code. Every PR is still reviewed by identical, independent reviewer runs for inference scale; language selection does not assign different reviewers to different languages.

### Agreed behavior

- Detect the language of changed files using established state-of-the-art language detection.
- Apply the most relevant language-specific skills for each file or section.
- Apply general harness skills across all languages, including Ponytail and the core behavioral skills under `skills/`.
- Reviewer guidance must still require finding all problems in one pass; reviewers must not defer work to later passes.
- Every reviewer receives the selected language skill sets for all languages present in the PR, together with enough mapping to know which skills apply to which files or sections.
- Context composition is best effort: known skill structures are loaded according to their standard layout, while divergent structures are handled as well as their content allows.
- Context-window composition and budgeting are part of MVP 2 and will be designed in the context-engineering portion of this MVP.
- Multiple skills can belong to one language. A Scala review, for example, can combine several language-specific skills while also using general skills.
- Core harness skills in `/Users/p2501/src/talking-cricket/skills` define harness behavior and cannot be overridden by user configuration.

### Default language skill sets

- The harness source ships the default set of chosen language skills and their repository or URL pointers.
- Skill pointers are used directly; default external skills are not copied into this repository.
- The default Scala set combines reference skills from external sources with custom Scala guidelines maintained in this repository.

### User configuration and overrides

- The user can override a language's skill set in the configuration file.
- An override is a complete replacement for that language's default language-specific skill set, not a merge. The user either uses the harness default or defines the complete replacement.
- A language's skill set can list multiple sources, mixing local files/directories and remote repositories or URLs.
- The configuration can point to local files or directory structures containing custom skills built on the user's machine.
- User-configured sources do not need to be copied into this repository.
- Core harness skills cannot be overridden by local sources.

### Skill sources and formats

- Known skill formats and common consolidated layouts are supported first; for example skill directories containing `SKILL.md` and supporting files.
- Unknown or divergent skill layouts receive best-effort context composition.
- Support quality is expected to be lower for non-standard structures.
- Remote defaults currently track the latest `master` branch; pinning is not required for this iteration.

### Failure handling and visibility

- If user-configured options fail for any reason, fall back to the harness defaults and report the failure in a TUI message or CLI response.
- If a harness default source cannot be collected, continue with the context that can be built and tell the user what could not be collected.
- Missing or failed skill-source collection must be visible to the user rather than silently ignored.

### Out of scope for this iteration

- Pinning remote skill sources to immutable revisions.
- Making reviewer runs non-identical or assigning lanes by language.

## Goals vs. Non-Goals

### In-scope goals

- Deliver MVP 2 around configurable language-specific skill sources and context engineering.
- Let language-specific skills improve review relevance without changing the independent identical reviewer model.
- Keep default language sources in harness code while allowing complete per-language user overrides.
- Keep core harness behavior and general skills non-overridable.
- Preserve one-pass exhaustive review expectations in reviewer guidance.
- Report skill collection failures and fallbacks visibly.
- Design context composition for selected skills as part of this MVP.

### Out-of-scope non-goals

- Rewriting existing GitHub comments.
- Changing TUI comment spacing or wording.
- Language-specific reviewers or reviewer-per-language assignment.
- Copying external default skills into this repository.
- Context-window engineering beyond what MVP 2 requires for skill context delivery.
- Source pinning in the current iteration.

## Alternatives Weighed

- **Merge local skills with defaults:** rejected; overrides replace the whole language set so users choose either the harness default or their complete definition.
- **Assign reviewers per language:** rejected; all reviewer runs remain identical and independent for inference-scale quality.
- **Copy external skills into the repository:** rejected; defaults use configuration pointers to repositories or URLs.
- **Refuse review when a skill source fails:** rejected; fall back to defaults where applicable, otherwise continue with collectable context and report the gap.
- **Require a strict custom skill format:** rejected for now; support known structures first and use best effort for others.

## Key Decisions & Staging for Next Steps

- Comment formatting and language skill sources are independent changes.
- The existing project `concepts_brief.md`, `design_draft.md`, implementation and EGM review reports are not modified by this brainstorm preparation.
- The next EGM step is a Goldfish brainstorm review of this brief; it has not been run yet.
