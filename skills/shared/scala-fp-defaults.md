# Functional programming checks for Scala

Prefer explicit inputs, immutable values, narrow pure functions and typed failures. Keep network, persistence and clock effects visible to their callers. Use local conventions that already express the required constraints.

* Use a parameterised algorithm when the implementation is independent of the value type. Use a type class when ordering, encoding, behaviour or laws actually vary by type.
* An abstract effect such as `F[_]` earns its cost when it enables a concrete capability, composition, reuse, law or test. Keep constraints small. A concrete effect at an adapter boundary can be sufficient.
* Distinguish representable invalid states from preferences about syntax. Check for an existing domain type or constructor before proposing another.

## Refined values

Establish the Scala major version, resolved refinement library and alias before suggesting construction. A compiler-checked literal can prove a constant on versions that support it. For runtime values, prefer a total constructor or decoder and preserve its typed failure. Verify the proposed method exists in the pinned dependency.

For the refined library, distinguish a partial validating constructor such as `unsafeFrom` from a validation bypass such as `unsafeApply`. Flag a partial constructor when compiler-checked or total construction is available, including defaults and fixtures. If a low-level implementation relies on a proven invariant, inspect that proof, the visibility of the operation and its failure contract. Do not assume syntax available in one Scala major version works in another.
