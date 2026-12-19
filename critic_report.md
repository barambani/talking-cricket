# Goldfish Review Report

**Stage 7 · Critic review · Round 1**

**Scope.** This report adapts a historical review of the feature specification, ending before Detailed Implementation. Section references point to the [general design](docs/designs/pr-reviewer-agent-harness.md). The ratings describe the earlier revision. Some editorial findings no longer apply to the general wording.

**Result.** The review identified **15 distinct open findings, comprising 0 blockers, 10 major issues and 5 nits**. The principal questions were whether the coordinator could combine every valid set of reports, finish under sustained steering and establish who could authorise a headless decision.

## Reviewer status

| Historical review | Status | Blocker | Major | Nit |
| --- | --- | ---: | ---: | ---: |
| Design | Completed | 0 | 5 | 1 |
| Structure | Completed | 0 | 1 | 2 |
| Style | Completed | 0 | 4 | 4 |
| Before consolidation | | 0 | 10 | 7 |

Three reviewers independently examined the same feature specification. Findings 6 and 13 each combine two observations. Both IDs remain visible and the higher rating applies where they differ. The review proposed changes without applying them.

## Prioritised findings

### 1. Valid reports can exceed synthesis capacity — Major

**Design · `design-1-1`** · TP3, TP10, TP11 and TP20

In the historical example, four reviewers each return 76 inline findings, all on distinct files. Each report fits a limit of 100 findings. If every finding must appear exactly once and groups cannot span files, synthesis needs 304 groups. The example allows only 300.

**Recommendation.** Establish which limits apply. Once all evaluations arrive, split synthesis while preserving exact source accounting, or retain every report and record a capacity failure without an aggregate or final acknowledgement. Test both the example and a set too large for one model request or response.

### 2. Continuous steering can prevent completion — Major

**Design · `design-1-2`** · TP5, TP11, TP25 and TP28

At B5, each message accepted before finalisation can defer the commit. One arrival during every response can keep a second ready PR waiting indefinitely, even with just one message queued. A deadline on each request leaves the sequence unbounded.

**Recommendation.** Specify when to pause or visibly reject new input before issuing a queued receipt. Honour accepted messages in order and keep stop and status available. Test whether two ready PRs can finish under continuous steering.

### 3. The headless controller’s authority is unclear — Major

**Design · `design-1-3`** · T13A, TP14, TP18 and TP25

A caller can obtain the session, action, version and permitted choices through `session.initialize` and `actions.list`. It can send the same `actions.decide` request whether or not it consulted the operator. A start decision may also permit automatic follow-ups.

**Recommendation.** Define how the application establishes trust in a controller authorised to relay decisions. Record such decisions as caller-reported. If independent verification is required, specify the additional evidence and the outcome when a well-formed request lacks it.

### 4. PR content can be mistaken for instructions — Major

**Design · `design-1-4`** · TP7, TP9, TP10, TP20 and TP22

A comment imitating operator steering could become an instruction in a checkpoint and influence another PR. Restricting tool access alone leaves this risk open.

**Recommendation.** Preserve the origin and authority of quotations through review, compaction, coordination and caller guidance. Check CP4 references against messages actually applied to that context. Test misleading text in source and discussion across a mixed batch.

### 5. Account bindings and session choices need separate restart rules — Major

**Design · `design-1-5`** · TP9, TP17, TP23 and TP26

Adding a host should preserve the workspace. The earlier decisions called for binding the first verified account automatically and blocking changed identities or ambiguous prior ownership. Separately, under Q57B a profile choice made because ownership was unclear expired on restart. A pending start might still depend on that choice.

**Recommendation.** State which bindings persist, when to ask again and why an admitted cycle retains its pinned rules. Test adding a host, changing accounts and restarting between profile selection and start confirmation.

### 6. The glossary conflates a turn with a request attempt — Major

**Structure · `structural-1-1` (Major) · Style · `style-1-5` (Nit)** · TP1 and TP19

Defining a turn as one backend invocation suggests that each retry starts another turn.

**Recommendation.** Define logical model turn, physical request attempt and tool call separately. Several attempts may reuse one frozen request. Its context remains unchanged and at most one eligible output can be accepted.

### 7. Automatic compaction still requires a model request — Major

**Style · `style-1-1`** · CUJ6, T4A, TP7 and TP20

The journey could imply that compaction needs no model request. The earlier wording also gave conflicting accounts of who writes the checkpoint.

**Recommendation.** Explain the sequence. The application triggers compaction and shows progress. The model drafts the checkpoint in one logical request. The application validates and commits the replacement or preserves the previous context on failure. No operator approval is needed.

### 8. An incomplete assessment can contain confirmed findings — Major

**Style · `style-1-2`** · TP7 and TP10

A summary listing clean, findings and incomplete as alternatives could lead a reader to discard confirmed defects whenever an assessment has gaps.

**Recommendation.** Describe findings and completeness separately. An incomplete assessment must identify its gaps and may include findings. Only a complete assessment with no findings qualifies as clean.

### 9. Two headless instructions can cause invalid requests — Major

**Style · `style-1-3`** · TP25 and T27A

1. **Request IDs.** The earlier comparison of `"1"` and `1` left both looking eligible. The general draft explicitly rejects numeric strings. Retain the requirement for increasing positive integers.
2. **Reply lookup.** After a missed event, use `workflow.status` to list available reply references. Pass the selected `output_ref` to `results.get`. That method already requires the reference the caller is trying to discover.

### 10. Verified ownership is presented as the only route to review rules — Major

**Style · `style-1-4`** · TP9, TP22, TP25, Q56 and Q57B

Where the design permits profile clarification, requiring verified ownership for every check can leave a review blocked after an authorised answer.

**Recommendation.** Explain how verified ownership or a compatible operator choice can establish applicable rules. Record the choice’s origin and scope separately from proof of ownership and start confirmation. State what coverage the reviewer can claim while ownership remains uncertain.

### 11. Attributed rejections may need a decision reference — Nit

**Design · `design-1-6`** · T29 and Alternatives Considered

The earlier review could not establish whether a rule requiring evidence for a maintainer’s rejection applied. It found no demonstrated violation.

**Recommendation.** Keep the technical reasons. This concern falls away where the general text omits personal attribution. If attribution matters, cite the qualifying decision.

### 12. A citation omitted the authentication retry branch — Nit

**Structure · `structural-1-2`** · TP19

An earlier library citation ended before the replayability check, authentication failure handling and retry. The general draft omits that citation.

**Recommendation.** If reintroducing an example, include the complete branch and identify the authentication mode it covers. Verify the selected route independently.

### 13. Goals and calibration rules share identifiers — Nit

**Structure · `structural-1-3` (Nit) · Style · `style-1-7` (Nit)** · Goals, T23 and TP21

G3 can refer to bundled skills or to the largest input the estimator has admitted.

**Recommendation.** Qualify calibration references as `T23.G1` through `T23.G7`, including references to the largest admitted input in TP21.

### 14. Prefix changes may discard reasoning items — Nit

**Style · `style-1-6`** · TP7 and TP20

For the model examined historically, the guidance described dropping reasoning items after a changed prefix. The general design allows different backends, so the precise behaviour depends on the selected model and compaction method.

**Recommendation.** Document known behaviour for the chosen backend. Check compatibility separately for the checkpoint request and the rebuilt continuation.

### 15. Repeated drafting caveats obscure operator instructions — Nit

**Style · `style-1-8`** · TP24 and TP25

Repeated inventories of unperformed work interrupted the earlier migration and caller walkthroughs.

**Recommendation.** Keep one statement of evidence limits, identify the proposed CLI at its entry point and retain concrete integration checks. Remove repetitions where they add no decision or verification requirement.

## Review coverage

The historical design and structural reviews applied the feature specification standard. The style review examined wording and consistency. Reviewers sampled supporting material and earlier implementation examples. Detailed Implementation, runtime behaviour, integrations and live documentation were outside the review. The examples are proposed checks. The historical ratings establish no independent review or implementation status for this general edition.
