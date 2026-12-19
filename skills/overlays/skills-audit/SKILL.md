---
name: skills-audit
description: Audit skill definitions, references and selection rules for conflicting guidance, ambiguous triggers or missing dependencies. Use on skill changes or for an explicitly scoped skill audit.
---

# Review skill routing

For a PR, examine only the affected skills, callers and overlapping routes. For a requested catalogue audit, define the selection scope before comparing entries. Keep the audit read-only.

1. Compare each entry’s name, description, invocation policy, stated purpose, exclusions, inputs and outputs with the actual instructions. Check the catalogue and interface metadata when present.
2. Trace a representative positive request, a nearby request that should not select the skill and a case that needs an overlay. A secondary check can share a trigger when the primary still owns the outcome.
3. Follow each required reference from the packaged skill. Check that the selected version is available, examples match the declared capability and optional references cannot override binding rules. Identify hidden dependencies on the author’s environment.
4. Check decision boundaries. A handoff must preserve the actual authorisation, scope and freshness. A tool description or example cannot grant access. Identify conflicting instructions, missing stop conditions, duplicate work and lost evidence.
5. Separate textual claims from demonstrated behaviour. When the evidence permits, exercise the routing on representative inputs without external side effects. Include unavailable checks as gaps.

Return severity-ordered findings with stable IDs, the owning skill, location, triggering request, observed impact and smallest repair. Call out intentional overlap separately. During a PR review, return these results to the primary reviewer without starting a second review or changing the package.
