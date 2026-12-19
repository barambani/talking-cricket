# Runtime protocol review

Use this pass for changes crossing a process, durable store, network, replica, deployment or time boundary.

1. **Contract.** Identify the authoritative record, readers, writers, units, identities, version and clock for each observation.
2. **States.** Trace initial creation, no baseline, normal operation, stale and partial state, restart, scaling, upgrade and rollback. Include empty and zero-valued settings.
3. **Ordering.** Check stable identity, pagination, ties and ordering evidence. Never compare unrelated wall clocks as a single sequence. A newer observation in one stream cannot establish freshness in another.
4. **Commit.** Identify the first durable fact that permits a cursor, watermark, checkpoint or delivery state to advance. Interrupt before and after that write. Consider a lost acknowledgement with an already committed effect.
5. **Failures.** Trace timeout, retry, uncertain dispatch, partial success, primary failure, fallback and return to normal service. Check whether each fallback has a valid baseline and proper authority.
6. **Replicas.** Consider two overlapping writers, a delayed callback, a restarted owner and a different worker count. Verify duplicate handling and the rule preventing stale commits.
7. **Observability.** Trace configuration to the effective deployment. Verify operators can distinguish skipped, blocked, stale, unavailable, corrupt and recovered states.
8. **Tests.** For each changed invariant, identify an ordinary case, a counterexample and a recovery check. Record the expected state on both sides, including unaffected work.

Potential findings include a cursor advancing before durable success, a selection of the latest item that ignores later pages, or a stale writer overwriting a newer decision. Show the actual reachable sequence and consequence before reporting a defect.
