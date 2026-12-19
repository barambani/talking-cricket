# Pull request review with an agent harness · Comprehension review

This report adapts a historical EGM comprehension review for the [general design](docs/designs/pr-reviewer-agent-harness.md). The reviewer identified **five major findings and four nits**. The original ratings are retained, including where a particular example no longer applies.

## What this proposes

An operator would run one foreground coordinator through a terminal interface or a persistent headless command-line session. The coordinator could discover eligible pull requests (PRs) or resolve named targets directly. It would pin the evidence and applicable rules before assigning independent reviewers.

The application would control model requests, tools and context compaction. The coordinator could combine findings only after accepting every required evaluation. The result would retain unresolved evidence gaps.

Initial confirmation could authorise follow-ups on verified changes during that session. Acknowledging a frozen result would record a local decision and publish nothing. The design also covers durable state, model access, bundled review guidance and documentation.

## How the earlier system worked, as described in the review

The historical review concerned a foreground application with exclusive ownership of local review state. It acquired PR evidence, retrieved exact Git source, loaded separately installed guidance and delegated individual reviews to worker processes.

Reviewer lanes could advance independently across PRs. Confirmation could delay lifecycle processing, and direct repeat reviews depended on prior findings. Reports distinguished findings from incomplete assessments. Recording that a result had been displayed established no explicit operator decision.

These details explain the migration questions. A new installation need not reproduce the earlier storage layout, process model or dependencies.

## Findings

### C1 — Major — The transition from independent investigation to reconciliation is missing

**Scope** · TP9, T11, TP14, TP22, I8–I9

The same reviewer must first investigate without seeing prior conclusions and later reconcile previous findings and replies. The earlier loop described tool calls and final reports as reviewer outputs. A reader could not identify the event that would release the withheld history.

Show who validates the independent assessment and how the evidence available to that run changes. Walk through a reply quoting an old finding. An early read must protect independence. A later read must support reconciliation, including after context compaction.

### C2 — Major — Operator-selected review rules have two eligibility conditions

**Scope** · TP9, TP22, I6

The operator selects a specialist profile because ownership evidence is unavailable. One rule allows the selection to establish which checks apply. Another requires verified ownership for profile applicability. Even when all selected checks have evidence, the permissible coverage claim remains unclear.

Carry one example through selection, loading, assessment and final reporting. Identify what the operator chose, what ownership evidence establishes and which checks the reviewers completed. Repeat it with another PR in the same repository during the session. Show which answer can be reused and which confirmation is still required.

### C3 — Major — First launch assumes an existing workspace identity

**Scope** · TP25, I2–I3, I11

The launcher needs trusted local state to resolve a workspace and distinguish first creation from missing records. The account-binding procedure begins after those checks. A reader still needs to know where the initial ownership record comes from.

Describe a clean launch, a later launch selecting the same workspace and a restart after partial record loss. Identify the authoritative record in each case. Explain when the application can create a workspace and when it must stop to avoid a competing claim.

### C4 — Major — A queued review has no clear outcome after an excluded repository changes

**Scope** · TP13–TP14, TP23, I5, I10

An admitted review can remain eligible after its repository leaves the configured list. Suppose a new reply arrives before restart. The original input remains pinned, a successor is ineligible and dispatch requires fresh checks.

Does the owner start reviewers on the earlier discussion, hold the cycle or interrupt it? Show the dispatch decision and the operator-visible outcome. Repeat the example with a changed source commit. Distinguish the effect of removing the repository from the effect of observing new material.

### C5 — Major — An unchanged revisit can have two reference points

**Scope** · CUJ8, TP14, TP23, I10

Review A completed. New material led to cycle B, which failed. An explicit revisit now finds the same material as B. The PR has changed since A and remains unchanged since the last admitted attempt.

Show both comparisons and B's failure outcome in one response. State whether the coordinator offers a new confirmation for fresh reviewers. Verify that a repeated observation alone cannot start another attempt on B's input. An unqualified claim of no change would obscure what the last completed review actually covered.

### C6 — Nit — The glossary conflates a model turn with a physical request

**Scope** · TP1, TP19, I8, I11

The earlier glossary defined a model turn as one backend invocation. The retry policy allowed two physical attempts within one logical turn and assigned the deadline to that turn.

Define both terms together. Show a timed-out first attempt followed by an eligible retry. The activity record should identify one logical decision, two physical attempts and the original deadline.

### C7 — Nit — Profile choices rely on unexplained domain vocabulary

**Scope** · Overview, TP9, I6

The earlier examples used specialist names and configuration terminology without explaining the relationships an operator needed to assess. Those particular names no longer apply to the general edition.

The underlying question remains relevant wherever a deployment offers specialist profiles. Give each profile a short description and an example of the evidence it requires. For a layered configuration change, show how a shared default and a component override determine the effective value.

### C8 — Nit — The documentation review process is identified only by an acronym

**Scope** · Overview, TP24, I12

The historical migration plan identified which documents to retain and which automated checks would disappear. A newcomer could still struggle to distinguish the review report, the author's decision and a later implementation assessment.

Introduce EGM at first use and explain what each stage produces. A reader should be able to identify which document records proposed behaviour, where review findings appear and what evidence would establish implementation readiness. This distinction also matters for installations with no earlier documents to migrate.

### C9 — Nit — A calibration reference points to the wrong section

**Scope** · Goals, TP20, T23B, I8

The earlier implementation guidance referred readers to “TP20 G1–G7”. The seven calibration guardrails appeared under T23B. The goals also used identifiers beginning with G1.

The specific error applies only where the earlier reference survives. Point directly to the guardrails under T23B or give them distinct identifiers. Follow the reference from the implementation guidance and verify that it reaches the conditions for reducing a learned correction.

## Coverage

The historical comprehension review covered the earlier feature description, implementation proposals and decision history. It assessed what a reader could understand from the document. Linked sources and deployed behaviour were outside its scope. This adaptation preserves the questions and their original priorities without assessing implementation readiness or establishing approval of the general edition.
