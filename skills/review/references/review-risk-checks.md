# Conditional risk checks

Apply only sections triggered by the changed behaviour or its consumers. Include executable examples and operational commands in documentation. Identify the relevant invariant, inspect the reachable path and record the evidence or gap.

## Contracts, permissions and destructive changes

* Follow external input through parsing, defaults, validation, nested fields and effective policy. Exercise empty, false, zero, null, unknown and conflicting values. Compare actual consumers with both old and new representations.
* Trace identity and permission checks to the point of use. Check resource selectors, path handling, process boundaries and disclosure through errors, metrics and logs. Verify that losing access prevents reuse of cached material.
* For deletion, overwrite, cleanup, migration or retention changes, establish exactly which records are selected. Check authorisation, partial failure, auditability, recovery and rollback using supplied evidence. Do not execute destructive commands during review.

## Concurrency and resilience

* Distinguish blocking before work is handed off from work that continues after a waiter times out. Trace ownership of connections, tasks and buffers through startup, cancellation, shutdown and exceptions.
* Evaluate total concurrency, backpressure, retries, deadlines, idempotency, duplicate suppression and partial batches across callers. Check when a cursor can advance, who owns replay and whether a disabled feature still schedules work.
* Separate a wired health endpoint from evidence that workers are healthy. Follow alerts and metrics to consumers, including label cardinality and a concrete failure condition. A declared signal alone cannot establish delivery.
* Use the [protocol guide](runtime-protocol-review-lenses.md) for ordering, fallback, restart and persistent state.

## Performance and configuration

Trace per-item, per-partition and per-retry work. Check repeated reads, nested traversals, memory growth, buffering and loss of streaming. Establish the workload and relevant bound before recommending additional machinery. Report an unmeasured speedup as a hypothesis and propose a representative comparison.

Follow configuration through defaults, overrides, generation, packaging and actual consumption. Verify changed rollout ordering, compatibility of mixed versions and rollback. Use the [configuration overlay](../../overlays/runtime-config/SKILL.md) when the effective setting affects the outcome.

## Data processing and resource pools

* Trace input projections, schema ordering, null handling, time zones, lazy evaluation, filtering, dropped records and output commitments. Compare clean bootstrap with recovery from partial state.
* Where processing is distributed, inspect driver collection, partition skew, shuffle, broadcast, serialisation, client creation and per-record instrumentation. Use an observed execution plan before claiming a particular optimisation occurs.
* For pooled resources, check startup and acquisition deadlines, quotas, abandoned reservations, reuse after a failed attempt and cleanup when no session was established. Verify fallback against the actual configured artefact. Keep access to list resources distinct from access to read them.

## Test evidence

Derive expected outcomes independently of the changed implementation. Cover one relevant negative control, failure and recovery alongside normal operation. Match any measured result to the reviewed revision, workload and environment. Describe missing operational evidence as a gap.
