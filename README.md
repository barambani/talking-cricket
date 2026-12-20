# talking-cricket

A design for an application-controlled pull request reviewer. One coordinator gathers independent evaluations, pins repository evidence, reconciles findings; the application publisher posts authorised GitHub review activity under supervised or autonomous monitoring watches.

## Design

The [concepts brief](concepts_brief.md) is the current normative concept: GitHub.com repository backend, OpenAI and opencode-go model backends, local `pass`/Keychain credential pointers, supervised reviews, monitoring watches, review-only publication and a process-wide dry-run launch mode.

The [Goldfish brainstorm review](goldfish_brainstorm_review_2026-12-19.md) records the first focused review round, and the [round-two review](goldfish_brainstorm_review_2026-12-19_round2.md) records the follow-up 15-reviewer pass against the cleaned brief.

## Review policies

The [general review method](skills/review/SKILL.md) supplies the reviewer-side evidence and assessment rules. It links to specialist checks when a change affects a particular surface. The [runtime configuration](skills/overlays/runtime-config/SKILL.md) and [skill audit](skills/overlays/skills-audit/SKILL.md) overlays contribute evidence to the same review. Keep the references together with the skills.

Implementation and the local config setup guide are pending; this repository currently contains the design and review method only.
