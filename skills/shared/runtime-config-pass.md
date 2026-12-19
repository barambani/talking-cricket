# Effective configuration pass

1. **Map the change.** Identify the component that reads the value and the version that supplies it. Trace each affected service, environment variant and dependent consumer. Reuse earlier evidence only when these identities and assumptions still match.
2. **Trace precedence.** Follow declared defaults, shared settings, overrides, generation, packaging, startup arguments and application validation. Check names, types, units, ports, resource bounds, feature flags and references to secrets. Never include secret values in the report.
3. **Prove the effective value.** Exercise the distinction between absent, empty, zero, false and explicitly set values. Check merge behaviour for nested maps and lists. For example, an override of zero may be silently replaced by a truthiness-based default. Verify which value actually reaches the consumer.
4. **Check compatibility.** Compare old and new readers with old and new producers. Trace rollout order, restarts, fallback and rollback. Identify required companion changes and the affected contract owner.
5. **Account for evidence.** Keep checked-in intent, rendered artefacts and observed runtime state separate. If the required mapping or deployment evidence is unavailable, state the gap and the conclusion it limits. Never assume a change was deployed or initiate deployment as part of review.

Report a defect proved by the changed code directly, even when its deployment impact is unknown. For example, a reader that replaces a valid zero with a default violates its input contract. A missing rendered artefact limits which deployments can be identified.

Use one result for each cross-component compatibility check. Record `verified` when the required evidence supports compatibility, `coordinated update needed` when another change is necessary, `gap` when evidence is insufficient, or `not applicable` when the change cannot affect the contract. A material gap prevents a complete assessment.
