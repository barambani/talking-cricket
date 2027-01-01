# Talking Cricket Follow-up: Published Comment Formatting

* **Author:** Filippo Mariotti
* **Date:** 2026-12-31
* **Status:** Separate follow-up note, not part of MVP 2 — Skills.

This small formatting change was agreed separately from the skills MVP.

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
- Renderer-version and payload-digest compatibility for pending confirmations or unresolved intents created before deployment; this is handled when the change is implemented.
