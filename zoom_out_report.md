# Pull request review with an agent harness · Stage 5 initial Zoom Out review

**Target** · [General design](docs/designs/pr-reviewer-agent-harness.md)

**Historical result** · No blockers, seven major findings and two minor findings.

The highest priority was the risk of disclosing a saved result after access changed. Two further questions affected the coordinator's ability to deliver a trustworthy review. When can a reviewer see earlier conclusions? How can the coordinator finish if the operator keeps sending instructions?

This report adapts an earlier architectural review. The findings describe design risks. The proposed checks have no recorded execution results in this edition.

## Reviewer status

| Review lens | Historical scope |
| --- | --- |
| Skeptical architect | Examined the full design, component boundaries and opportunities for reuse. Raised ZO1–ZO6. |
| Inventive catalyst | Examined architectural alternatives and their operating costs. Raised advisory findings IC1–IC3. |

## Blockers

Neither reviewer identified a blocker at this stage. Implementation readiness requires a separate assessment.

## Major findings

### ZO1 · Replaying a receipt can disclose findings after access changes

**Scope** · TP25, T10A, I2–I3

A caller retrieves a protected result, changes Git accounts and retries the same request ID. TP25 promises the saved response. I3 requires a current identity check. The coordinator could also reuse protected material when answering a question about another repository.

**Proposal.** Record which access scopes contributed to each receipt, reply and retained context. Recheck access before disclosure or reuse. Withhold restricted content while keeping the request ID consumed. Rebuild the coordinator's context if restricted material cannot be isolated.

**Check.** Change accounts, retry the original request, fetch another page and ask about an unrelated repository. Verify that restricted text stays hidden, the original operation runs only once and authorised work remains available.

### ZO2 · The loop cannot tell when independent investigation has finished

**Scope** · TP9, T11, TP14, TP22, I8–I9

A reviewer must investigate independently before seeing earlier findings, then reconcile them within the same run. A loop accepting only tool calls and final reports lacks an explicit transition. A quoted reply can reveal the earlier conclusion prematurely.

**Proposal.** Accept a typed intermediate assessment. Validate its assignment, evidence and obligations before releasing history. Apply the phase restriction to discussions, quotations, saved references and subsequent pages. Preserve the reviewer slot.

**Check.** Read a thread quoting an earlier finding before and after the transition, including through an old reference. Compact the context. Verify that the independent assessment survives and the final report accounts for the earlier finding.

### ZO3 · A new data directory can hide an existing ownership claim

**Scope** · I2–I3, I7

One workspace binds a repository and exits. A second workspace opens an empty database elsewhere. A process lease alone cannot reveal an earlier claim once its owner exits.

**Proposal.** Where storage locations can vary, retain one authoritative ownership record per operator and canonical scope independently of those locations. Serialise claims and define recovery when the record and workspace disagree.

**Check.** Interrupt the first binding, then restart with a different storage location and an account alias. Resolve the existing owner or report the conflict before registering work.

### ZO4 · Discovery could invalidate a direct review of the operator's own PR

**Scope** · TP13, TP15, I10

Direct requests bypass discovery's author filter. A shared tracking service could still treat discovery's exclusion as evidence that an active direct review must stop. The original implementation-specific concern carries over wherever both intake paths share lifecycle observations.

**Proposal.** Share author and revision facts. Apply each cycle's selection policy before recording an interruption. Preserve common access, repository and lifecycle checks.

**Check.** Confirm a self-authored PR directly, run discovery, restart and observe a merge of the exact reviewed source. Discovery should skip its candidate while the direct cycle follows its original policy.

### ZO5 · Recovery leaves a changed reviewer count ambiguous

**Scope** · TP11, TP23, TP28, I5, I11

Three assignments survive a restart. The new owner has two or four execution lanes. Separating required contributions from concurrency leaves a further question about which configurations can recover those assignments.

**Proposal.** Hold only the affected cycle until the count matches, or specify how to schedule immutable slots across a different number of lanes. Preserve identity, order and quorum.

**Check.** Exercise both count changes with one accepted report and another runnable PR. Verify that no slot disappears, runs twice or receives a replacement reviewer.

### IC1 · Continuous steering can prevent the coordinator from finishing

**Scope** · TP5, TP28, I1, I11

One accepted message before each final commitment at B5 can defer completion indefinitely. Limiting transport buffers still allows a caller to submit one message at a time. Other PRs can wait behind the same coordinator.

**Proposal and cost.** Limit pending message count and bytes. After repeated deferrals, temporarily reject new steering with a retryable busy outcome while the coordinator processes accepted input and commits. Keep status and cancellation available. Callers may need to retry.

**Check.** Submit a message before every attempted commitment. Verify an outcome for each accepted message, eventual completion and resumed acceptance afterwards.

### IC2 · A usage limit can reach one lane without stopping the others

**Scope** · TP7, TP19, TP27–TP28

Where a model backend can report a shared usage limit during generation, another lane or owner may claim a one-use assignment before learning of the restriction. A temporary failure to check usage may require different handling.

**Proposal and cost.** Share a pause for the affected registration. Check it before claiming work and sending requests. Define what evidence permits resumption. Synchronisation adds recovery work. An unnecessarily broad pause delays unrelated reviews.

**Check.** Inject a late limit error while a second owner has an unclaimed assignment. Verify that it waits, another registration remains usable and temporary unavailability follows the bounded retry policy.

## Minor findings

### ZO6 · Reuse strict JSON validation

**Scope** · I8, I11

Earlier adapters duplicated checks for repeated keys and non-finite numbers. Where multiple adapters decode JSON, share those checks while preserving each interface's schema and permitted root shapes. Submit identical malformed inputs to reviewer, synthesis and headless boundaries. Verify that valid batch arrays remain accepted where supported.

### IC3 · Collect all reports before splitting oversized synthesis input

**Scope** · TP11, TP20, I8

Once every required evaluation arrives, consider grouping oversized findings by compatible file and revision. Keep PR-wide findings separate. Account for every contribution before one B5 commitment. This costs additional calls and validation. Test a mixed set and an indivisible group that exceeds capacity. The latter must produce an explicit capacity failure.

## Evidence and limits

The historical reviewers examined the earlier design and selected supporting material. Their work included architectural inspection and consideration of reuse. It established no deployment capabilities, measured savings, runtime failures or successful fixes. The checks above remain proposals for implementations adopting the relevant contracts.
