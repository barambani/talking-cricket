---
name: runtime-config
description: Check how a reviewed change affects effective runtime or deployment configuration, including overrides, generated settings and rollout compatibility. Use as a read-only overlay for affected services.
---

# Review effective configuration

Use this overlay when a change alters a setting, its reader, a default, a generator, a deployment artefact or an operational assumption. Limit the review to affected components and the approved evidence. No environment access or configuration edits follow from this skill.

Apply the [configuration pass](../../shared/runtime-config-pass.md). For each affected key, identify its owner, source revision, precedence, runtime consumer and an observable consequence. Cover the state before and after deployment and the rollback path. Preserve the difference between intended, generated and observed values.

Return the compatibility status, evidence, confirmed issues and remaining gaps to the primary review. A missing deployment record is a gap. Do not present it as a reproduced failure.
