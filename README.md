# talking-cricket

A design for an application-controlled pull request reviewer, with portable review policies. One coordinator gathers independent evaluations, reconciles findings and presents proposed comments locally. The planned workflow is a dry run. Acknowledgement has no remote effect.

## Design

Start with the [current design](docs/designs/pr-reviewer-agent-harness.md) for the agent loop, evidence tools, reviewer scheduling, context management and implementation plan. The [concepts brief](concepts_brief.md) explains the goals. The [brainstorm report](goldfish_brainstorm_review.md) and [draft](design_draft.md) preserve earlier reasoning.

## Review policies

Use the [general review method](skills/review/SKILL.md) for a bounded change or a follow-up. It links to specialist checks when the change affects a particular surface. The [runtime configuration](skills/overlays/runtime-config/SKILL.md) and [skill audit](skills/overlays/skills-audit/SKILL.md) overlays supply evidence to the same review. Keep the references together with the skills.

## Design review record

The Elephant–Goldfish Model (EGM) uses independent readers to test a proposal. These reports preserve historical findings and proposed checks. They do not establish that the implementation exists or has passed verification.

| Stage | Report |
| --- | --- |
| 5 | [Initial architecture review](zoom_out_report.md) |
| 6 | [Comprehension test](comprehension_report.md) |
| 7 | [Critic review](critic_report.md) |
| 8 | [Intermediate architecture review](intermediate_zoom_out_report.md) |
