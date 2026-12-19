# Scala review

Read the [functional programming checks](../../shared/scala-fp-defaults.md) for changed Scala code. Establish the module’s Scala version, resolved libraries, supported targets and surrounding conventions before recommending syntax or APIs.

## Types, effects and boundaries

* Trace interchangeable identifiers, flags, sentinels, nested options, untyped maps, wildcard matches and string errors. Show a concrete invalid state or missing case. Check whether a local algebraic data type, validated constructor or typed error can prevent it.
* For refined values, check the exact alias and constructors available in the resolved version. Prefer verified compile-time construction for constants or a total decoder for external data. Flag a partial constructor when a supported safe path exists.
* Follow premature execution, thrown exceptions, blocking and hidden mutation to the caller. Check how cancellation and failure release resources. Recommend an abstraction only when it addresses a specific capability, reuse or testing problem.
* On hot paths inspect repeated traversal, conversions, nested lookups, recursion, per-item effects, blocking and buffering. Tie performance claims to workload evidence.

## Fit and verification

Compare naming, imports, syntax, test style and constructors with nearby maintained code. Identify duplicated validations at the contract owner. Give the consequence of a proposed design change.

Check serialisation, interoperation, validation, authentication, permissions, timeouts, retries, cancellation and regression cases at their observable boundaries. Inspect the supported formatter’s evidence for the final revision. Report unavailable checks explicitly. Use the [risk checks](review-risk-checks.md) for additional triggered surfaces and count each verified obligation once.
