# Pull request review with an agent harness · Stage 8 intermediate Zoom Out review

**Scope.** This report adapts a historical architecture review covering the feature specification and Detailed Implementation. Section references point to the [general design](docs/designs/pr-reviewer-agent-harness.md).

**Result.** This pass recorded **0 blockers, 5 major findings and 1 nit**. The highest priority was deciding what happens when the source changes but a replacement review cannot start.

**Reviewer.** The historical sceptical architect completed this pass. The IDs continue the Stage 5 series. ZO7 develops a case from the comprehension test. Advancing to Stage 8 left earlier ratings and decisions unchanged.

## Major findings

### ZO7 · A source change can invalidate a review before its replacement is authorised

**Major** · TP13, TP14, I5 and I10 · Extends [C4](comprehension_report.md)

An open PR moves from commit A to B. The repository has left the permitted scope, so B cannot start. A rule protecting A when successor preparation fails could still let A start or finish as current. An expired grant or insufficient evidence to review B raises the same question.

**Proposal.** Record the verified change independently of authorisation to start B. Prevent stale dispatch or finalisation and preserve A’s evidence and historical results. Resubmission or declining an unchanged repeat gives no reason to interrupt A. Define the effect of discussion-only changes separately.

**Check.** Observe B before dispatch, at B5 and across restart. Withhold permission to start B. Both interfaces should explain A’s status and why B did not start.

### ZO8 · Terminal history can retain session-only steering

**Major** · T7B, I2 and I11

A reader that records input before classification can save a cancelled message or profile answer. Even if the queue expires, a later history suggestion or audit record could reveal the text.

**Proposal.** Classify input before recording it. Save only explicitly safe reusable commands. Apply audit exclusions at the same point, retaining necessary identifiers and outcomes. Store authorisation for an admitted cycle separately from raw input.

**Check.** Queue distinctive text, cancel before delivery, answer a profile question and restart. Inspect history, suggestions and audit output for the text. Confirm permitted commands remain available.

### ZO9 · A pasted list can split into separate terminal commands

**Major** · TP12, TP13 and I11

A line-at-a-time reader may submit the first line of `review these prs` and interpret later lines independently. The batch parser cannot reassemble commands already dispatched.

**Proposal.** Collect a complete paste before deliberate submission. Offer explicit multiline entry where the terminal cannot recognise a paste. Require a separate interaction to answer pending actions.

**Check.** With a confirmation selected, paste the command followed by a supported PR URL, `yes` and a qualified PR identifier on separate lines. Expect one ordered batch with three outcomes, two target resolutions, no discovery and no confirmation.

### ZO10 · Steering may require compaction while calls are pending

**Major** · B3, TP5, TP6, TP20 and TP22

At B3, one queued message could change a proposed tool plan but require compaction to fit. The compactor needs complete exchanges. The model cannot reconsider the plan while its calls lack results.

**Proposal.** Before dispatch, settle the entire proposed group with one correlated “not executed” result per call. Compact the complete exchange. Honour pending stop first on exit. Otherwise apply steering in order at B2, recheck capacity and replan. If replacement fails, keep the message queued or report its explicit disposition.

**Check.** Propose two calls. Expect neither to run, one matching result per call, uninterrupted compaction and one delivery of the message on successful resumption.

### ZO11 · Coordinator backlog can leave reviewers idle

**Major** · TP11, TP28, I10 and I11

Suppose reviewer and coordinator work share six places. One running and three queued coordinator tasks leave two places. A new batch requiring three reviewers must wait even if all reviewers are idle.

**Proposal.** Account for reviewer batches and coordinator work separately. Preserve whole-batch admission. Use durable evaluations to identify reviews awaiting convergence. Bound the active queue and explain how sustained overload appears to the operator.

**Check.** Delay convergence across several completed PRs. Admit an eligible batch when reviewer capacity permits. Verify that the coordinator picks up each waiting review exactly once when it resumes.

## Nit

### ZO12 · Reuse compatible database schema checks

**Nit** · I1 and I7

The historical review identified several stores that inspected expected objects and owned tables, trimming surrounding whitespace from schema definitions. Reuse depends on what an installation already provides.

**Proposal.** Share read-only inspection where compatible. Keep expected objects, normalisation and compatibility rules specific to each schema version. Inspection must never initialise or migrate a database.

**Check.** Detect missing owned objects and unexpected triggers in current and historical schemas. Leave historical files untouched.

## Comparison with earlier reviews

The [initial architecture review](zoom_out_report.md), [comprehension test](comprehension_report.md) and [critic review](critic_report.md) examined the same historical revision. No intervening edits were available for regression checks.

| Earlier observations | What the fuller plan clarified | What remained open |
| --- | --- | --- |
| ZO2 and C1 · Independence | TP14 requires an independent pass before prior conclusions become visible. | I8 needs an observable transition allowing the same reviewer to inspect earlier findings and quoted replies safely. |
| IC1 and `design-1-2` · Steering | I1 orders finalisation against accepted messages. | Decide when to pause acceptance while keeping stop and status available. |
| IC3 and `design-1-1` · Synthesis | I8 requires all reports. The historical example needs 304 groups against a limit of 300. | Handle sets exceeding one request or response after all evaluations arrive. |
| ZO3, C3 and `design-1-5` · Identity | I2, I3 and I6 cover workspace stability, first account binding and expiry of a dependent unconfirmed start. | Explain these rules in the feature contract and define workspace creation and recovery after storage moves or disappears. |
| C2 and `style-1-4` · Profiles | I6 illustrates operator selection when ownership is unclear. | Reconcile applicability rules with that choice and define what coverage can be claimed. |

The historical reviewer found no evidence of resolution for ZO1–ZO5. ZO6 remained a reuse opportunity. IC1–IC3 remained open recommendations. Earlier reports retain the other observations and their severities.

## Evidence and limits

The reviewer examined the full historical design, earlier reports and selected material on execution, identity, storage, recovery, scheduling, terminal input, audit and Git access. The search identified no complete replacement for the proposed model loop, credential handling, calibration, compaction or headless protocol.

The scenarios are proposed checks. No application, integration or test was run during that review. It established no implementation behaviour or independent verification of this general edition.
