# Pull request review with an agent harness

**Current design · General edition · Implementation pending**

Read the [concepts brief](../../concepts_brief.md) for the goals and the [brainstorm review](../../goldfish_brainstorm_review.md) for the original risks. The [draft](../../design_draft.md) records the development of this proposal. This general edition describes intended behaviour. Support for a particular host or model requires separate verification.

[Overview](#overview) · [Goals](#goals) · [Open questions](#open-questions) · [User journeys](#critical-user-journeys) · [Architecture](#technical-plan-architecture) · [Alternatives](#alternatives-considered) · [Implementation plan](#detailed-implementation) · [Decision history](#decision-history) · [Review record](#review-record)

The examples assume Git, an asynchronous Python application, a configurable model backend and read-only access to pull requests (PRs). Select adapters and review profiles for each deployment. The migration sections apply only where there is an earlier installation or documentation set to preserve. The numbered decisions identify choices within this design.

## Overview

An operator works with a coordinator through a terminal user interface (TUI) or a headless command-line interface (CLI). They can discover eligible PRs or submit specific targets by identifier or URL. The coordinator resolves the exact comparison and applicable review rules, asking for clarification where needed. On confirmation, the application revalidates and pins the evidence, runs independent reviewers and combines their reports. A change to the PR or its discussion can start a follow-up in that session. A fresh review of unchanged material needs confirmation. Final acknowledgement records a local decision and publishes nothing.

The application owns the model loop, tool execution, agent scheduling and context compaction. A configurable backend handles all model requests. The reference profile selects `gpt-6.3-astra` with `max` reasoning for reviewers and the coordinator, including refinement, synthesis and each agent’s checkpoint. See I4 for qualification. Python tools assemble evidence and retrieve pinned source progressively. Evaluate their cost across a whole review, including any extra turns needed to retrieve details.

Each Git host needs a read adapter and its own operating guide. Shared review methods and optional domain profiles define what to assess. Keep operating instructions, review policy and credentials separate. Use EGM documents to explain the design and the bundled skills to guide the running agents.

## The Problem

1. **P1 — Control of model execution.** A single prompt-and-response interface hides intermediate tool calls, context growth and retries. The application needs to govern each turn and still allow a backend to change.
2. **P2 — Evidence cost.** Sending the entire repository to every reviewer repeats large inputs. Exposing raw host APIs instead makes reviewers spend turns on paging, filtering and joining results.
3. **P3 — Git host differences.** Hosts identify PRs, comparisons, discussions and lifecycle transitions differently. Direct review requests should resolve without scanning unrelated repositories.
4. **P4 — Reproducibility and automation.** A workstation's installed instructions can vary between runs. A headless controller needs the same operations and permission checks as a human operator.
5. **P5 — Durable documentation.** An installation with overlapping specifications can lose important checks when it consolidates them. Preserve useful scenarios, evidence and limits before retiring obsolete material.

## Goals

1. **G1 — Own the loop.** Run each agent, tool exchange and basic compaction step under application control. Start with one OpenAI backend and an explicit, validated model and reasoning profile.
2. **G2 — Provide reusable repository tools.** Put typed Git host adapters and shared Git access behind operations that can batch work, preserve provenance and expose missing evidence.
3. **G3 — Bundle relevant skills.** Keep the common review method, Git instructions, tool guides, platform guides and domain profiles separate. Load mandatory obligations before assessment and conditional details when needed.
4. **G4 — Preserve independent review.** Require all configured evaluations before combining reports. Retain private reviewer state, pinned evidence, findings and attributed follow-up history. Keep authorisation to start separate from the final dry-run acknowledgement.
5. **G5 — Offer equivalent interfaces.** Share typed operations for discovery, submission, confirmation, status, results, steering, cancellation and shutdown. The headless interface uses newline-framed JSON-RPC and a matching guide.
6. **G6 — Keep boundaries teachable.** Give the loop, model adapter, compactor, workflow, skills, evidence services, state and interfaces distinct responsibilities. Use validated types at boundaries and isolate effects from policy.
7. **G7 — Consolidate documentation.** Where earlier specifications exist, preserve their enduring meaning and behavioural tests before retiring obsolete documents and tooling. Keep runtime assets.
8. **G8 — Allow coordinator steering.** Accept input while work proceeds. Show when input enters the queue and when the coordinator applies it.
9. **G9 — Accept direct batches.** Resolve one or more explicit PR identifiers or canonical URLs. Bypass discovery selection while retaining authorisation, review scope and confirmation.

## Non-Goals

1. **N1:** Posting comments, approving PRs or performing other remote repository mutations in this MVP.
2. **N2:** Fixed token budgets or a new quantitative review-completeness gate.
3. **N3.** Token dashboards, performance experiments and claims of measured savings. Internal calibration using response usage remains in scope.
4. **N4:** Multiple model-provider implementations before there is a concrete need.
5. **N5:** Copying every upstream skill, depending on operator-installed skills at runtime or granting arbitrary host access through skill text.
6. **N6:** Replacing established lifecycle/persistence behavior merely to impose an educational component layout.
7. **N7:** Treating model stopping as proof that a review found every defect.
8. **N8.** Deleting necessary runtime skill assets or recreating a second requirements registry.
9. **N9:** Provider-hosted agent orchestration or automatic context compaction.
10. **N10:** Direct operator/headless-client interaction with reviewer agents or direct reviewer steering.
11. **N11:** Advanced compaction strategies, tuning, quality-based triggers or a general compaction-policy framework. Other trigger metrics may be evaluated in later MVPs.
12. **N12.** Support for non-Git hosts, a general plugin framework or a mandatory list of supported Git platforms. Each deployed host needs a verified adapter and its usage guide.
13. **N13 — T1A boundary:** A separate coordinator service, attached control clients, simultaneous TUI/headless control of one run, or automatic background-service installation.
14. **N14.** Exposing the review harness as an MCP server. Its use of JSON-RPC does not require MCP.

The review tools read evidence. Running repository code, builds or tests in a sandbox and publishing review results are outside this design. Keep source snapshots and authoritative evidence outside the replaceable model context.

## Open Questions

These questions describe what a deployment must establish. The technical plan gives the intended behaviour when a dependency or check fails.

1. **OQ1 — Backend integration (DQ1).** Can the configured model, effort, tools, structured outputs, authentication flow and capacity limits be verified together? Check access to the platform's secure credential store (TP7, TP27, T29).
2. **OQ2 — Cutover and recovery (DQ2).** Can a new owner establish exactly which work remains eligible and exclude older writers? Identify any state that cannot safely migrate (TP23, I1–I3 and I7).
3. **OQ3 — Repository contracts (DQ3).** Which host versions provide complete, revision-consistent comparisons and discussions? Verify pagination, identity, access and source acquisition for each adapter (TP8, TP15–TP17, TP22, TP26).
4. **OQ4 — Interfaces (DQ4).** Test both interfaces against the same operations, schemas, pending decisions, session lifetime, stream framing and backpressure rules (TP12, TP25).
5. **OQ5 — Model calls and context (DQ5).** Verify numerical limits, full request estimation, protected compaction, bounded retries and overlapping model requests (TP19–TP21, TP28 and I11).
6. **OQ6 — Operator contracts (DQ6).** Verify completion, partial evidence, independent evaluations, safe progress and durable acknowledgement against exact results (TP10, TP11, TP18).
7. **OQ7 — Skills and reusable evidence (DQ7).** Which resources and proof sources are actually available? Check guide closure and isolation before sharing any derived evidence (TP8, TP9 and I6).
8. **OQ8 — Documentation migration (DQ8).** If legacy sources exist, where does each enduring rule, scenario and behavioural check go (TP24)?
9. **OQ9 — Steering (DQ9).** Test queue order, cancellation, delivery receipts and finalisation races with real interface limits (TP5, TP25 and I11).
10. **OQ10 — Direct batches and continuity (DQ10).** Which explicit references and lifecycle states can each host resolve? Require verified continuity before a changed-PR follow-up (TP13–TP17).

## Critical User Journeys

### CUJ1 — Submit specific PRs

* **Given** the operator has provider-qualified PR identifiers or canonical PR URLs for supported installations.
* **When:** The operator submits `review these prs <identifiers>` to the coordinator TUI or equivalent headless operation.
* **Then:** Only those targets are resolved and their necessary evidence fetched, without a candidate scan or discovery age/author filtering. Each target has a resolution outcome or diagnostic. An unresolved choice of review rules pauses only that target. Show the effective rules on each confirmation. Initial/fresh-unchanged reviews require confirmation bound to immutable input; changed follow-ups may use T15's live same-PR/session authority. First-time targets and mixed-provider batches are supported under TP13/T14A; independent valid items can proceed despite another item's failure. An explicit revisit checks commits and discussion before reporting changed, unchanged or unverifiable.

### CUJ2 — Discover and confirm review work

* **Given:** Discovery scope and provider access are configured.
* **When:** The coordinator performs an operator-requested or scheduled discovery pass.
* **Then:** Discovery selection rules apply, eligible targets receive the same profile clarification and confirmation as direct requests, and confirmed targets enter the same immutable review workflow as direct intake. Direct intake does not silently change discovery policy.

### CUJ3 — Inspect and acknowledge a dry-run result

* **Given:** A target has admitted evidence and the configured set of independent reviewer assignments.
* **When:** The reviewers finish and the coordinator completes refinement/finalization.
* **Then:** After all configured reviewers' evaluations are durably accepted, the coordinator may converge them into a frozen result showing findings and completeness. If an evaluation cannot be obtained, the operator sees an incomplete/failure result with received reports explicitly unconverged, rather than a subset aggregate. Final acknowledgement cannot imply convergence that did not occur and confirms no publication. Neither interface communicates directly with reviewers.

### CUJ4 — Steer the coordinator during work

* **Given:** A coordinator run is active in its selected foreground interface, and the operator or headless session controller has a follow-up instruction.
* **When:** The instruction is submitted to the coordinator's steering queue.
* **Then:** Acceptance is distinguishable from application to model context and makes session-only retention clear. The message addresses the coordinator session; any PR references are interpreted in conversation rather than bound by a targeting mechanism. The coordinator consumes the instruction at a B1–B5 boundary or reports a delivery outcome under TP5. A message arriving during compaction remains queued until that protected step finishes or fails. Pending messages are not recovered after process exit/crash. No instruction is automatically broadcast into running reviewer contexts. Delivery follows acceptance order; a late message becomes a follow-up without changing a frozen result.

### CUJ5 — Operate through a headless client

* **Given:** Another agent starts and retains a foreground headless coordinator session instead of a TUI session.
* **When:** It submits work, inspects status/results, answers a pending confirmation, sends steering, or requests interruption/shutdown through the session's standard streams.
* **Then:** Each command receives a machine-readable outcome or explicit pending action through the same application operations as the TUI. The controller keeps the session available for later commands/events. No separate one-shot client attaches to a running owner, and closing the interface ends the owner run through its shutdown path.

### CUJ6 — Continue work through automatic compaction

* **Given:** An agent run is progressing and the application detects that its next request needs compaction to remain within model capacity.
* **When:** The loop reaches a complete-exchange boundary and starts its protected compaction step.
* **Then:** The TUI shows **Compaction in progress**, and headless mode emits equivalent machine-readable progress. The application triggers compaction automatically, the model drafts a checkpoint and the application validates it. No operator approval is needed. After a valid replacement commits, the run resumes automatically unless stop/cancel is pending. Failure preserves the previous context and produces an explicit outcome under the failure contract; it cannot appear as a successful review. The interface stays responsive, with steering queued and stop/cancel deferred under T3A.

### CUJ7 — Pipeline independent PR reviews

* **Given:** Multiple PRs have each passed validated authorization/admission and have all configured reviewer assignments.
* **When:** One reviewer lane finishes its current PR assignment while other lanes are still reviewing that PR.
* **Then:** Once its owned work and cleanup settle, the free lane can take its next eligible admitted PR assignment. It does not wait for the other lanes or coordinator convergence on the earlier PR. Each PR independently becomes convergence-ready only when every required reviewer's evaluation is durably accepted; another PR's reports never satisfy that barrier.

### CUJ8 — Continue a PR review after commits or discussion

* **Given:** The operator confirmed this PR in the active coordinator session and its follow-up authority remains valid.
* **When:** A supported freshness check observes current commits/comparison and PR discussion, including replies, against the previous review's pinned evidence.
* **Then:** Verified new material can start a separately pinned follow-up cycle automatically under T15, preserving all configured reviewers. The general review skill verifies prior findings and replies alongside a complete current assessment. If an explicit revisit finds no change, report the baseline/as-of observation and ask whether to run a fresh review. Incomplete evidence cannot become an unchanged claim. The conversation continues while each cycle/result remains immutable; T16A initiates additional checks on explicit revisits/instructions, alongside mandatory revalidation.

## Technical Plan (Architecture)

The TUI and headless CLI are alternative ways to run one foreground owner. That owner runs the coordinator and private reviewer coroutines, applies steering at B1–B5 and protects active compaction through its exit. TP11 defines the review queues. TP28 defines how each active lane uses the model backend. Detailed schemas, file changes and integration checks belong to the implementation plan.

### TP1 — Logical components and ownership

```mermaid
flowchart TD
    TUI[Coordinator TUI] --> Operations[Typed application operations]
    CLI[Headless interface] --> Operations
    Operations --> Workflow[Coordinator and review workflow]
    Operations --> Steering[Coordinator input queue]
    Steering --> CoordinatorRun[Coordinator agent run]
    Workflow --> CoordinatorRun
    Workflow --> Scheduler[Reviewer lane queues]
    Scheduler --> Reviewers[Independent reviewer runs]
    Reviewers -- settled run --> Scheduler
    Reviewers -- accepted evaluation --> Barrier[Per-review evaluation barrier]
    Barrier -- all N evaluations --> Ready[Coordinator work queue]
    Ready --> CoordinatorRun
    Workflow <--> State[Durable workflow state]
    CoordinatorRun --> Loop[Application-owned agent loop]
    Reviewers --> Loop
    Skills[Pinned skill catalog and bundle] --> Loop
    Context[Context and basic compaction] <--> Loop
    Loop --> Backend[Model backend]
    Backend --> Auth[OpenAI authentication adapter]
    Auth --> Keychain[Local OS credential store]
    Backend --> OpenAI[OpenAI Responses API]
    Loop --> Executor[Permitted tool executor]
    Executor --> Services[Python review services]
    Services --> Providers[Git host read adapters]
    Services --> Git[Shared Git source access]
    Git --> Evidence[Immutable revision evidence]
    Workflow --> Aggregate[Validated frozen aggregate]
    Aggregate --> Presentation[Dry-run presentation and acknowledgement]
    Presentation --> Operations
```

The coordinator steering queue connects only to coordinator execution and remains in memory for the current foreground session under T7B, separate from durable review workflow state. The loop box represents shared implementation used by separate runs, not a shared live conversation. Reviewers retain private contexts, tool executions/results and findings. Common raw repository evidence is read-only; any generated shared index still needs the explicit OQ7 isolation contract.

| Component | Responsibility | Boundary to preserve |
| --- | --- | --- |
| Application operations | Accept typed operator/headless requests and expose outcomes, pending actions and status. | Terminal presentation and transport do not own review policy or reviewer conversations. |
| Coordinator/review workflow | Resolve intake mode, validate explicit confirmation or T15 follow-up authority, admit/revalidate immutable evidence, own reviewer assignments and collect/refine results. | Preserve configured quorum, single-owner state and lifecycle/fencing guarantees. |
| Review scheduler | Own in-memory reviewer lane queues and a separate coordinator work queue. Release each lane after its own run settles and track each PR's evaluation barrier. | Dispatch handles refer to durable assignments; one PR's wait for evaluations/convergence does not hold free lanes idle. |
| Agent definition and run | Describe role instructions, model profile, permitted tools and pinned skill access; execute one private run. | Separate reusable role configuration from run-specific conversation and outcomes. No model-hosted delegation. |
| Agent loop | Construct context, invoke the backend, interpret validated outputs, execute permitted tools and continue or terminate with a typed outcome. | A final report, tool request, cancellation, error and missing evidence cannot collapse into one text-success path. Coordinator steering uses B1–B5; compaction is a protected step. |
| Model backend | Translate typed requests and outcomes for the selected API. Validate the configured model and reasoning effort. | Keep SDK objects, wire formats and credentials outside the loop and review policy. |
| Context/compaction | Manage one run's working conversation through a small boundary with one basic compactor, invoked by the application's capacity guard. | Canonical instructions, authoritative evidence and the coordinator input queue remain outside replaceable transcript state. TP20 defines sizing, retention and failure handling. T6A requires autonomous triggering and visible progress. |
| Tool executor and Python review services | Validate role/capability/revision binding, then perform useful composed operations and return typed evidence or gaps. | Tool granularity follows total workflow cost; deterministic SDK calls, pagination, resolution and joins stay in Python. No general shell or provider-write capability is selected. |
| Repository adapters and Git source | Obtain host-specific review facts and exact Git content behind stable high-level operations. | Keep provider-qualified identities, comparison semantics, resource versions, principals and evidence gaps explicit. Git object identity is not a provider observation clock. |
| Skill catalog/bundle | Pin the self-contained review, Git, per-tool, per-platform and domain guidance available to a role. | Compact discovery/detail loading cannot omit mandatory review contracts or import installed workstation access workflows. |
| State, aggregate and presentation | Retain durable review facts/outcomes, validate/freeze aggregate results and bind acknowledgement to the displayed aggregate. | A historical display receipt is not operator acknowledgement. Final approval remains a no-op. |

Terminology for subsequent contracts:

| Term | Meaning |
| --- | --- |
| Model backend | The adapter for model invocation; distinct from a repository provider. |
| Repository provider | A Git hosting/review platform and its installation-specific facts. |
| Agent definition | Role configuration: instructions, model profile, permitted tools and skill access. |
| Agent run | One execution with private conversation/context and lifecycle. A reviewer run belongs to an assigned attempt; the coordinator can manage work across review cycles. |
| Reviewer task | An application-owned coroutine executing one admitted reviewer run under T9B; distinct from a reviewer slot, model turn or operating-system process. |
| Reviewer slot / execution lane | One required reviewer contribution within a cycle / serial scheduling capacity reused across PRs. Reusing the lane executes another durably registered assignment with its own session/attempt and fresh private context. |
| Logical model turn | One request for a decision, bound to a frozen input and generation. Accept at most one eligible response. |
| Physical request attempt | One attempt to send that request. A permitted retry uses the same logical turn, input and deadline. |
| Tool call | One operation proposed by the model. The harness validates the call and returns a correlated outcome. |
| Review cycle | Work bound to admitted review evidence, the configured independent-reviewer quorum and coordinator refinement/finalization. |
| Reviewer count / execution concurrency | Required review quorum / available scheduling capacity; these are separate values. |
| Worker process | A separate operating-system process for work requiring isolation. T9B uses a coroutine for each reviewer. |

### TP2 — Loop and workflow constraints

The model/tool cycle is application-owned: assemble the current run's instructions/context and permitted tools, request a model turn, validate its returned items, execute allowed tool calls, supply their results and continue until a final report or an explicit non-success outcome. Tool implementations can issue several provider/Git reads internally without creating a separate model turn for each read. Compact results retain source/revision references and explicit completeness; necessary detail remains retrievable from pinned evidence.

The outer review attempt remains distinct from model turns. The configured reviewer count is a required quorum for a review cycle; execution concurrency is capacity, not permission to reduce it. Coordinator refinement can retain a narrow stateless model operation where appropriate rather than becoming tool-using merely to share an abstraction. TP7, TP19 and T21B define retry and cancellation rules. I11 sets initial limits. Verify the actual encoding and capacity under OQ1 and OQ5.

Discovery and direct intake must remain different admission origins throughout authorization, authoritative reread/revalidation, dispatch and relevant recovery. Direct submission bypasses discovery age/review-window/author selection, including at later revalidation points. It still validates target identity/access, evidence integrity and admission authority. Initial/fresh-unchanged reviews require confirmation; T15 permits verified changed follow-ups under a live same-PR/session grant. Represent origin and authority explicitly in typed data rather than reconstructing them from natural-language history. TP13 fixes pending/active coalescing; a direct request needs no previous review.

Represent confirmation as an inspectable action that either interface can answer. A slow operator must not prevent status reads, steering or cancellation.

### TP3 — Component reuse and extension map

When extending an existing application, look for these responsibilities. When starting fresh, each row describes a boundary to preserve.

| Existing surface | Preserve/reuse | Required extension or limitation |
| --- | --- | --- |
| Model interface | Explicit success and failure outcomes | Support a whole model turn, including ordered output items and tool calls. |
| Reviewer | Role instructions and report validation | Give each assignment its own loop and context. |
| Host evidence | Stable identities and revision checks | Implement read-only adapters and require complete paging. |
| Source cache | Exact commits and content digests | Share immutable Git objects with progressive, scoped reads. |
| Skill loader | Resource validation and reproducible snapshots | Separate review obligations from tool and platform usage. |
| Workflow | Durable assignments and lifecycle checks | Run private coroutines with bounded effects and independent queues. |
| Coordinator | Operator intent and pending decisions | Expose both interfaces over the same operations. |
| Aggregation | Findings, refinements and frozen results | Require every evaluation and bind a local acknowledgement to the exact result. |

Keep publication operations out of the review tool surface, even when a host SDK also supports writes.

### T1 — Coordinator ownership and interface lifetime: A selected

Choose one process to own the coordinator, state and reviewer tasks for an operator scope. Hold its lease for that lifetime. Do not hold a workflow lock while waiting for interactive confirmation.

**A — One active foreground interface.** One process owns the coordinator runtime and lease, using either a TUI or a persistent headless standard-stream session. B and C are retained below as considered options, not selected MVP behavior. TP12/T12B and TP25/T27A define newline-framed JSON-RPC, request IDs and bounded receipt replay. T7B fixes the steering queue's session-only lifetime.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — One active foreground interface (selected)** | Start the coordinator in either TUI mode or a persistent headless session. The headless session exchanges machine-readable commands/events over standard streams; each command has an outcome or explicit pending action. | Avoids a local service/control endpoint. Automation must retain the headless session, and interface exit ends the owner run. | Separate one-shot clients cannot control a running TUI. Lost input/output or process exit can interrupt work or leave command outcome uncertain. Concurrent attached clients would require a later scope change. |
| **B — Independent local coordinator service (not selected)** | A separately started local process owns the lease, stores and execution. TUI and finite headless commands are clients of its private local endpoint. | Coordinator lifetime is independent of either UI and supports multiple clients. Adds explicit service lifecycle, endpoint discovery/protection, versioning and command coordination. | Unavailable/stale endpoints, incompatible clients, competing actions or a crash after command acceptance require explicit diagnostics and outcome reconciliation. Client exit cannot implicitly stop the service. |
| **C — Foreground owner with client attachment (not selected)** | A TUI or foreground headless owner also exposes a private local control endpoint. Additional clients attach to that owner without constructing another runtime or taking its lease. | Permits one-shot headless control of a running TUI while retaining foreground ownership. Needs an attachment protocol and competing-client rules; owner lifetime still governs work. | Owner exit stops work and disconnects clients. Endpoint failures and uncertain command outcomes remain possible. An attaching client must not silently promote itself to owner or continue against stale state. |

T1 fixes owner and interface lifetime. T9B selects coroutines. TP25 specifies the headless protocol and TP23 governs storage compatibility. Concrete codecs and database schemas belong to implementation planning.

### TP4 — Foreground interface and command handling

Both startup modes compose the same application operations, review workflow and exclusive owner lease. Startup selects the frontend; it does not create a second workflow owner. Keep ownership acquisition before opening/using durable review state, adapting the current namespace only through the explicit migration plan. There is no attachment endpoint or independently running local service in this MVP.

In TUI mode, terminal input/output is an adapter around shared application operations. In headless mode, the launching controller retains one process and sends machine-readable commands over standard input while consuming command outcomes, pending actions and progress/events from standard output. Each operation has an explicit outcome even though the session is long-lived. TP12/T12B/T13A fix newline-framed JSON-RPC, application-version negotiation, correlation meanings, diagnostic channels and a bundled CLI operating skill. TP25 defines the entry points, application version and method contracts. The implementation plan must cover generated schemas and codecs.

Accept input while the coordinator awaits a model or host request. Keep the input reader, workflow and output writer independent so that a slow response cannot block status, steering or cancellation.

An explicit shutdown or interface closure follows the owner's fenced shutdown/cancellation path, with T3A deferring cooperative shutdown while compaction is active. End-of-input cannot mean PR-start confirmation, final acknowledgement or successful completion. The selected run does not continue as an implicitly detached service, and a later process must follow supported review-workflow recovery rather than silently replay consumed reviewer work. T7B leaves pending steering unrecoverable after process exit, whether or not acceptance was acknowledged. After a lost reply, consult TP25's session receipts where available. After owner loss, reconcile durable workflow state under TP23 before acting. A new session cannot replay an old transport receipt.

### T2 — Coordinator steering timing: A selected

**A — Apply steering at the next safe application boundary, using B1–B5 below.** Messages can be validated and accepted into the coordinator queue while model calls, tools or compaction run; acceptance does not interrupt that work. Steering is not authority to change admitted reviewer input or undo an operation already committed. Explicit cancellation/shutdown remains a separate typed control path; T3A defers its effect until active compaction exits.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Apply at the next application boundary (selected)** | Queue the message while the current coordinator model call and already-started tool work finish. Consume queued input at B1–B5. Preserve complete tool-call/result pairs. | Transport-independent behavior; no generated model work is deliberately abandoned. Operator input can wait for the outstanding step. | A slow operation delays steering. Deadlines/cancellation remain separate controls. Queue acceptance and completion must be coordinated so a late message is not silently lost or applied to an already-frozen result. |
| **B — Steer a live response (not selected)** | Use a backend with an explicit mid-turn update protocol and track its continuation. | Faster redirection where supported. | Requires a verified ordering and retry contract for in-flight updates. |
| **C — Explicit follow-up and mid-turn-steer message kinds (not selected)** | Expose separate typed inputs: follow-up uses A's boundary behavior; mid-turn steer uses B's supported-backend behavior. The operator/headless controller selects the kind. | Supports both intents without guessing urgency from natural language. Adds message-kind validation, UI/protocol guidance and ordering rules. | Has B's capability/continuation limitations plus mixed-kind ordering and pending-confirmation/tool-state cases. The distinction needs to remain clear in acknowledgements and after recovery/compaction. |

#### B1–B5 — Coordinator steering boundaries

| Boundary | Application point | Constraint |
| --- | --- | --- |
| **B1 — Idle or waiting for reviewers** | When no coordinator model/tool/compaction step is active, consume queued steering promptly. | Independent reviewer execution does not itself block coordinator steering and receives no injected message. Waiting/progress handling must not require repeated model polling. |
| **B2 — Before a model request** | Consume pending steering after any required compaction and before constructing/dispatching the next coordinator request. | Messages received during compaction remain outside its input snapshot and are appended only after the protected step exits. |
| **B3 — After a complete model response, before tool dispatch** | Recheck steering before starting newly proposed tool work; replan if the input invalidates that proposal. | No invalidated operation starts merely because the model proposed it earlier. Preserve a valid backend conversation and account for unexecuted tool calls; exact item representation remains part of the backend contract. |
| **B4 — After a logical tool step** | Recheck before further work once the high-level operation has returned; for parallel work, wait for every already-started call in that group to finish. | Internal SDK requests, pagination and partial results are not steering points. Do not inject input into a half-completed tool operation or leave unresolved call/result pairs. |
| **B5 — Before coordinator completion** | Check pending steering before committing the coordinator's final reply or final aggregate. | TP5 orders acceptance and completion. Pending input defers completion; messages after commitment are follow-ups in the open session and cannot rewrite frozen results. |

The queue can accept messages throughout an open coordinator session; these boundaries control application to model context. A message becoming part of model context is not proof that the model complied with it. T7B makes pending input session-only; TP5 defines ordered batching, application receipts and late-message behavior.

#### Protected compaction step

Compaction uses a stable snapshot of one agent's working context. While it runs, the active interface remains responsive and coordinator steering is accepted into its separate queue. Steering never changes the compactor's in-flight input, cancels it or causes a second compaction to run over partially replaced context.

Keep the last valid context until the compactor finishes and its output is validated. Replace the working context in one logical commit; a partial or invalid result cannot become active context. If no stop/cancel is pending, the coordinator then reaches B2 and can append queued steering before its next model request. Canonical instructions, authoritative evidence and queue state remain outside the replaceable transcript. The exact retained-context validation remains part of the basic-compactor contract.

On compaction failure, leave the prior context and queued steering intact. Do not mark a message as applied merely because it arrived during compaction, and do not send a model request against invalid or oversized context. If stop/cancel is pending, honour it after compaction exits and before consuming queued steering, starting another compaction episode or starting further agent work. TP19/T21B govern physical request retries within the protected episode; this does not introduce indefinite blocking, a new token budget or a new completeness gate.

Boundary-based steering works with a backend that only accepts complete requests. Mid-turn alternatives would need separate capability and delivery checks.

### T3 — Normal stop/cancel during compaction: A selected

**A — Defer normal stop/cancel until compaction exits.** Accept and record the control request without interrupting compaction. Let that step finish, fail or reach its deadline, then stop before consuming queued steering or starting further agent work. A successful validated replacement becomes the last valid context; failure retains the preceding context. Cancellation takes precedence over starting a new episode after compaction has failed. One protected episode includes its frozen request, policy-permitted physical attempts, validation and atomic replacement or terminal failure within the original phase deadline. Pending normal stop alone does not disqualify an otherwise eligible physical retry within that episode. TP19 governs the deadline and TP23 governs recovery. I11 sets the initial configurable deadline.

This is cooperative stop/cancel behavior. It cannot defer an OS-level process kill or guarantee that a remote API computation stops immediately, and it does not promise that unpersisted context/queue state survives process loss. B is retained below as a considered option, not selected MVP behavior.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Defer normal stop/cancel until compaction exits (selected)** | Record the control request, let compaction finish or fail through its normal completion/deadline path, then honour cancellation before any new agent work. | Compaction is protected from both steering and cooperative stop/cancel. The operator may wait for the active compaction. | A slow compaction delays shutdown. Its failure/deadline path must remain bounded under the chosen operation policy; no infinite wait or precise stop-latency claim is selected. |
| **B — Abandon uncommitted compaction on normal stop/cancel (not selected)** | Stop waiting for the compaction and reject its late output, preserving the prior valid context. Never activate a partial replacement or start further model work. | Allows normal stop/cancel to take effect sooner, with potential discarded compaction work. | Local abandonment is not confirmed provider cancellation. Late-result fencing and context-replacement arbitration are required; restart behavior remains under the separate recovery contract. |

T3A refines stop/cancel behavior only; it does not reopen T2A or allow steering to interrupt compaction. Pending steering remains queued and unapplied while the run stops. If the owner process exits, T7B discards it without restart recovery; if the foreground session remains open, it retains T8A's session scope and follows the delivery/control contract.

### T4 — Basic compaction representation: A selected

**A — Model-written checkpoint plus recent complete exchanges, with removal of tool-result bodies when no longer needed in working context.** Retain concise investigation progress and evidence references instead of repeatedly carrying obsolete bulk output into model requests. This is context removal, with authoritative evidence and required workflow state preserved outside the replaceable transcript. T5A restricts pruning to the validated compaction commit.

The basic compactor must preserve enough private investigation progress for the run to continue. Immutable source remains retrievable, but retrieving it again does not automatically recover a forgotten candidate finding, unresolved question or decision about what to inspect next. The choice below determines how older completed conversation is replaced, not a review token budget or a new review-completeness gate.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Model-written checkpoint plus recent complete exchanges (selected)** | Use the configured model backend to turn older completed conversation into a checkpoint of the current task, candidate findings with evidence references, unresolved questions, known evidence gaps and next steps. Retain recent complete exchanges alongside it and prune unneeded tool-result bodies only as part of the validated replacement under T5A. | Adds a compaction model call and latency. Can carry forward progress that was expressed in conversation without requiring a separate progress-recording interface. | A model can omit or distort progress; structural validation cannot prove semantic completeness. The checkpoint cannot replace authoritative evidence. If valid context cannot be produced within model capacity, retain the prior context and report explicit failure. |
| **B — Explicit progress records plus deterministic rebuilding (not selected)** | Add private structured progress records for the same task, candidate findings, questions, gaps and next steps. Keep them current during investigation; rebuild compacted context from those records and recent complete exchanges without a compaction model call. | Removes the summarization call, but adds progress-recording contracts and maintenance during the review loop. Existing workflow/outcome persistence is not an ongoing investigation record. Recording updates can add model output or tool interactions. | Unrecorded progress can be lost and require repeated investigation. Model-supplied records can still be incorrect or incomplete; deterministic rendering does not establish their truth. Records and retained exchanges can also exceed capacity and require explicit failure. |

The selected approach keeps each reviewer's progress private. Canonical instructions and authoritative application facts are reattached from outside replaceable conversation; pending coordinator steering stays in its separate queue. Applicable accepted coordinator instructions must not be silently weakened or dropped. Retained exchanges preserve valid tool-call/result relationships; compaction must not run inside unfinished tool work. TP20 defines checkpoint contents, retained history, capacity checks and insufficient-reduction handling. TP19 governs retries and deadlines. Those capacity checks do not impose a total review token budget.

The MVP implements T4A behind the small compaction boundary, without a general strategy framework or B's separate progress-recording interface. T3A applies to the whole protected compaction step, including output validation and context replacement.

#### Tool-result pruning requirements

During checkpoint compaction, remove bulk output from effective model input when it no longer needs to remain inline. Keep the useful conclusions, candidate-finding links, revision/path/line provenance, known gaps and warnings needed to continue. A compact reference must let that run retrieve the original material from preserved evidence or reproduce it from pinned inputs; querying a moving branch or current provider state is not equivalent. If necessary material cannot be recovered, retain it rather than silently lose evidence. Pruning private tool output must not expose it to another reviewer.

Never prune an unresolved tool exchange or leave a retained call without a corresponding result. Where a complete exchange remains in recent history, a pruned result needs a compact, explicitly marked reference in a backend-valid representation; where compaction replaces the entire completed exchange, preserve its relevant conclusions and references in the checkpoint. Keep exact call/item encoding in the backend contract. The next model request must actually exclude removed bulk content; retaining it implicitly through backend conversation linkage would defeat pruning.

Age or size alone does not establish that a result is unneeded. Removing output must not erase an outstanding dependency, hide missing evidence, manufacture a clean review outcome or change admitted source. Reacquisition can add tool interactions, so pruning trades inline context against possible later retrieval; no net token/latency savings are claimed without measurement. T5A fixes timing: the application validates and commits the replacement as one protected step, with no pruning between compactions. Exact retained-context fields and mechanical validation remain part of the basic-compactor contract; validation cannot prove future irrelevance or semantic completeness.

### T5 — Tool-result pruning timing and authority: A selected

**A — Prune only during checkpoint compaction.** The compactor prepares the checkpoint and retained history, including proposed tool-result removal. The application validates that complete replacement and activates it in one commit. If compaction fails or validation rejects its output, the previous working context and its tool results remain active. There is no separate release operation or pruning between compactions. The selected behavior obeys T4's evidence and complete-exchange requirements and remains protected under T3A; B is retained as a considered option.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Prune during checkpoint compaction (selected)** | Identify removable result bodies as part of building the replacement checkpoint/history. Activate pruning only when that complete replacement passes validation and commits. | Couples removal to preserved investigation progress and needs no separate model release action. Large results remain inline until compaction runs. | A checkpoint may still omit relevant progress; validation cannot prove semantic completeness. Delaying removal may carry unnecessary context through additional turns. |
| **B — Also allow earlier model-proposed release (not selected)** | In addition to checkpoint compaction, let the agent propose releasing identified completed results at safe loop boundaries. The application checks evidence recovery and exchange validity, then replaces eligible bodies with compact references. | Can remove bulk before the next compaction, but adds a typed context-control contract and model output or tool interactions to identify releases. | A model can misjudge future relevance. Unrecoverable material and outstanding dependencies must remain protected; repeated release/retrieval can cost more than retaining the body. Exact release representation has not been selected, and no tool name/schema is approved. |

T5A does not introduce automatic age-based eviction, a general retention-policy framework or deletion of authoritative evidence. Large result bodies can remain until the next compaction, and later retrieval may still be needed after removal; actual savings remain unmeasured.

### T6 — Compaction trigger and control: A selected

**A — Autonomous application capacity trigger only.** The application owns when compaction runs. The operator does not need to understand or manage this mechanism, and no model-facing checkpoint-request operation is exposed. Show a compaction progress notice, then continue automatically after a successful replacement unless stop/cancel is pending. This changes no PR-start confirmation or final dry-run acknowledgement requirement.

The loop needs a capacity guard before sending requests. It must initiate compaction while the checkpoint request itself can still fit, rather than waiting until the complete conversation is already too large to summarize. This guard addresses the configured backend/model's verified request-capacity constraints; it does not impose a total token allowance or turn limit on a review. No numerical trigger, sizing library or existing estimator is assumed here.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Application capacity trigger only (selected)** | The application initiates compaction at a complete-exchange boundary when its capacity guard requires it, preserving headroom for the checkpoint request/output and retained recent exchanges. Do not expose a model-facing checkpoint-request operation. | Keeps trigger ownership in the loop with no extra model control operation. Checkpoints occur for capacity rather than model-selected investigation transitions. | An inaccurate estimate or oversized indivisible input can still prevent admission. A conservative margin can compact earlier than necessary; exact sizing/margin and failure handling need a concrete backend contract. |
| **B — Capacity trigger plus agent-requested checkpoints (not selected)** | Use the same application guard, and also let the agent propose an earlier checkpoint at a complete-exchange boundary through a typed control operation. The application still owns validation, execution and commit. | Allows checkpoints at investigation transitions, but adds a model-facing control contract and can produce more compaction calls. | A model can request unnecessary checkpoints or fail to request useful ones, so its requests cannot replace the application guard. The same capacity and insufficient-reduction failures as A remain possible; no tool name/schema is selected. |

Check the assembled request before dispatch and again after compaction and queued steering application. Account for canonical instructions, tool definitions, retained history and the selected backend's input/output constraints, including the compactor's own request. Tool/result delivery must accommodate finite request capacity; exact evidence can remain outside the transcript behind compact references. Constructing a focused initial result is distinct from removing an already-retained result body, which remains restricted to T5A.

If mandatory input or an indivisible exchange cannot fit, report a capacity failure. A failed or insufficient replacement preserves the last valid context. TP19–TP21 govern sizing, calibration, failure and retry handling. TP5 and TP25 govern delivery receipts. An unsuccessful request assembly cannot mark queued steering as applied.

#### Compaction progress and future triggers

The TUI shows **Compaction in progress** for affected work while that step runs. Headless mode exposes the equivalent progress/state through T12B's framed event stream; exact event fields remain OQ4/OQ6. Leave the active interface responsive. Clear the in-progress state when the step exits and report its outcome without asking the operator to approve compaction, select retained messages or manage context internals. Progress does not mean completion, successful review or permission to ignore a pending stop/cancel.

Capacity is the only compaction trigger metric in this MVP. Keep the small loop/compactor boundary available for later evaluation of quality-based or other triggers, without implementing those metrics, tuning or a strategy framework now. T6A uses the one basic compactor and protected commit already selected; B remains a considered, unselected option.

### T7 — Coordinator steering-queue durability: B selected

**B — Session-only acceptance.** Keep pending steering in memory for the current foreground owner session, outside replaceable conversation. Acceptance through either interface must make that temporary retention clear. Process exit/crash loses pending messages; a new owner starts with an empty queue and does not reconstruct pending steering from historical transcripts or review state. This does not weaken existing review-state/result persistence or undo effects of an instruction already applied.

On orderly shutdown, report still-pending input as unapplied before discarding it where the output channel remains available. Do not delay shutdown to apply steering after a pending stop/cancel. Abrupt exit or a lost output channel cannot guarantee a final delivery receipt; resubmission can have an uncertain outcome if earlier work already ran. TP25 defines session correlation and command retries. A is retained below as a considered option, not selected MVP behavior.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Durable acceptance (not selected)** | Record a validated steering message in owner state before acknowledging acceptance. A later owner recovers pending messages for reconciliation with their original scope and current workflow state. Deliver only where that scope remains valid; otherwise retain an explicit disposition. | Preserves recoverability of accepted pending input, with persistence and recovery coordination. No separate service or attached client is required. | A crash between recording and acknowledgement can leave the controller uncertain; correlation/retry handling still needs a contract. Recovery does not authorise unconditional replay into a new session, changed review input or frozen result. |
| **B — Session-only acceptance (selected)** | Acknowledge explicitly that the message is retained only in the current foreground session. Pending messages are held in memory and are not recovered by the next owner after exit/crash. | Avoids queue persistence/recovery work. The controller must account for disconnection and possible resubmission. | An accepted pending instruction can be lost with the process. The session-only guarantee must be visible in the acceptance outcome; an unqualified acceptance followed by unexplained disappearance would not meet the no-silent-loss intent. |

T7B promises neither exactly-once model execution nor compliance with an instruction. T8A fixes session-wide message scope. TP5 covers ordering, application receipts and completion races. TP19 covers retries and uncertain model outcomes. No pending message is automatically injected into another agent or reviewer context. The in-memory message representation remains to be specified; no durable queue storage engine is required by this selection.

Session-only retention is independent of semantic scope. T8A separately selects session-wide steering without explicit PR/review binding.

### T8 — Coordinator steering message scope: A selected

**A — Session steering only.** Every steering message goes into the coordinator session's conversation, never directly to a reviewer. Operators may mention PRs naturally, and the coordinator interprets their intended meaning. The harness exposes no explicit PR/review targeting or message-to-cycle binding mechanism. Queue lifetime remains T7B. B is retained below as a considered option, not selected MVP behavior.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Session steering only (selected)** | Deliver each message into the current coordinator conversation. The coordinator interprets PR references in its text while application operations continue enforcing immutable admission, confirmations and frozen results. | Keeps one message scope and a simple interaction. PR-specific intent can still be expressed in natural language. | The harness cannot deterministically distinguish a general instruction from one intended only for a particular PR. Text can become stale while queued; semantic interpretation depends on the model. |
| **B — Session steering plus optional PR/review targeting (not selected)** | General messages address the coordinator session. A message can optionally identify an active PR review; the application resolves it to its admitted review cycle at acceptance and preserves that target label. Reject unavailable/ambiguous targets; if the target closes before delivery, expose an explicit outcome instead of retargeting it. | Makes intended routing explicit, with additional target selection, validation and lifecycle handling. The product names PR/review targets, not internal cycle identifiers. | Binding prevents stale queued delivery but does not guarantee semantic isolation inside a shared coordinator conversation. Retain the target label through compaction; never silently move a message to a new revision/cycle or claim that the model cannot apply its content elsewhere. Exact input syntax was not selected. |

T8A does not change running reviewer inputs or inject messages into reviewer contexts. A new review still follows immutable admission and validated authority: explicit confirmation for initial/fresh-unchanged work, or T15's live grant for verified changed follow-ups. Message receipt meanings, acceptance/closure ordering and completion outcomes follow TP5; identifying a PR in steering does not itself create a review submission or follow-up grant.

Session scope is not permission to change admitted source or a frozen aggregate. Application operations enforce those invariants independently of how the model interprets the message; the MVP makes no guarantee that natural-language PR references are semantically isolated from other coordinator work.

### TP5 — Coordinator steering delivery contract

T2A, T7B and T8A define ordered, session-only delivery to the coordinator. No separate service, persistent queue or direct reviewer channel is required.

#### Ordering and delivery

Validate submission against the current coordinator session, give each accepted message a session-scoped identity and acceptance order, and acknowledge its queued state with T7B's temporary-retention guarantee. Reject invalid submissions explicitly rather than treating them as accepted work. Exact identifier and wire-field formats remain part of the headless/application contract.

At a B1–B5 boundary, take a snapshot of the messages already waiting and deliver them in acceptance order, preserving separate message identities and text. Batch those messages into coordinator context rather than making a separate model request for each acknowledgement. Messages accepted after the snapshot wait for the following boundary. Do not silently merge, supersede, summarize or reorder still-queued instructions based on an interpretation of their intent.

Apply the request-capacity guard and required protected compaction before committing a batch into working context. If the entire snapshot does not fit, use an oldest-first prefix that does fit and leave the remainder queued. An input that cannot be delivered must have an explicit failure/disposition under the capacity contract; do not skip it silently or leave it waiting forever without an explained state. Compaction never consumes pending steering as part of its replaceable input. No numerical batch size or total review token budget is introduced.

#### Delivery status

| Outcome | Meaning | What it does not claim |
| --- | --- | --- |
| **Rejected** | The submission did not enter this session's queue; expose a reason. | No delivery or effect is promised. |
| **Queued** | The validated message is held in this session's in-memory queue and has not been included in working model context. | It is not applied, durable across exit or a completed instruction. |
| **Applied to context** | The message was included in a valid committed coordinator working context at an approved boundary. Its queue transition and context inclusion form one logical operation. | The backend need not yet have completed a request; the model has not necessarily complied or produced an answer. |
| **Not applied** | Delivery ended without context inclusion; expose the reason, such as cancellation, session closure or an unrecoverable capacity failure. | It is not a clean review outcome or evidence that the instruction ran. |

An unsuccessful context assembly must leave the message queued or explicitly not applied, never falsely applied. Retrying later model transport against already-committed context must not append that same message again. TP19 handles retries and uncertain provider outcomes. A context receipt cannot prove exactly-once execution. Delivery identities/status stay in memory for the current session so either interface can inspect them after a missed progress event, without requiring raw transcript/tool-output logs. T7B still limits what can be known after process loss.

#### Completion, follow-ups and controls

Order message acceptance and coordinator completion through the same application coordination boundary. At B5, any queued input accepted before completion can commit defers the proposed completion: include that input, let the coordinator continue, and recheck before committing a final reply or aggregate. A snapshot is not permission to ignore newer input that arrived before the completion commit. This may require another coordinator model step; it prevents committing an answer based on context that predates accepted steering.

Reply/aggregate preparation may run as a logical model/tool step, but must return an uncommitted candidate. The application freezes that candidate only at B5, ordered with message acceptance and after checking pending steering. An in-flight tool cannot hide an irreversible finalization commit before returning; this preserves B4's uninterrupted logical-step behavior without bypassing B5.

A message accepted after a reply or aggregate commits is a follow-up in the same open coordinator session, handled at B1/a later boundary. It cannot rewrite the frozen aggregate. Additional review work still follows immutable admission and configured quorum, with explicit confirmation or T15's verified changed-follow-up authority. A message receipt alone supplies neither. After session closure, new submissions are rejected rather than queued for a different session.

Stop/cancel takes precedence over starting further agent work, with T3A preserving active compaction through its exit. When that control ends current coordinator work, give still-queued input an explicit not-applied/cancelled outcome instead of automatically draining it to resume work. Order that disposition with submission: messages accepted before the stop completes receive that outcome; if the session remains open, later submissions can start new coordinator work. On orderly process shutdown, expose these outcomes where output remains available. Crash/lost-output behavior remains T7B's disclosed limitation.

While reviewers run, an idle coordinator can process new session messages without repeated model polling for reviewer progress. Applying steering does not inject it into existing reviewer contexts, lower quorum, alter admitted inputs or turn a status/steering acknowledgement into PR-start confirmation or final no-op acknowledgement.

**Tradeoff:** batching avoids a mandatory model turn per message, but does not guarantee a separate answer for each one or that conflicting instructions are interpreted as intended. Session-wide natural-language intent remains the coordinator's responsibility. This contract prioritizes explicit delivery status and frozen-result safety; semantic compliance and guaranteed review completeness are not established by queue mechanics.

### T9 — Reviewer execution placement: B selected

**B — Private reviewer coroutines in the foreground process.** Each reviewer's state has a single owner. This removes per-reviewer process creation and interprocess result handoff. Actual gains depend on the workload.

The coordinator owns reviewer assignment and lifecycle. Each reviewer executes the same application-owned loop implementation with its own context, tool results, compaction and final report. An agent run is not a worker process: choosing where the loop executes does not select a repository-code execution sandbox or change reviewer quorum.

Claim durable ownership before opening a reviewer session. Validate the assignment, session and invocation identities when accepting a report. The claim covers the complete run, including all model turns and tools.

| Option | Mechanism and reuse | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Private loop inside a worker process (not selected)** | Keep outer runner/scheduler ownership, worker registry and typed outcome handoff. Run the loop, backend and tools in the worker, adding typed progress/control communication for protected compaction. | Retains independently terminable workers and child-failure containment. Requires process startup, serialization, cross-process communication and deliberate binding of tool/provider capabilities; resource and latency costs are unmeasured. | An unchanged fixed cancellation grace can kill active compaction and violate T3A. Worker death must become an explicit failed/interrupted attempt. Foreground owner loss still follows existing fenced cleanup/recovery; this is not a promise that workers survive it. |
| **B — Private asynchronous reviewer tasks in the foreground owner (selected)** | Preserve durable assignments, run admission, validation, quorum and outcome policy. Adapt the synchronous execution boundary to owned asynchronous tasks; each task retains separate context/results. | Avoids a dedicated reviewer-process launch and cross-process result handoff, but changes more of task supervision/cancellation. Appropriately scoped transport infrastructure can be shared; private reviewer analysis cannot. Throughput, latency and memory effects require later workload measurement. | Cooperative task cancellation cannot forcibly terminate blocking/native work inside the owner. Blocking provider/Git/store work needs appropriate adapters or execution off the input/control event loop. An uncontained owner-process failure affects coordinator and reviewers; one ordinary task failure must not silently cancel siblings or reduce quorum. |

Under selected B, removing a dedicated process per reviewer does not remove subprocess ownership needed for Git or other effectful adapters. Tool capabilities and provider principals still need explicit binding. TP22 and TP26 define the tool and adapter boundaries. TP28 specifies model request scheduling within those coroutines. Considered A would have required deliberate capability binding across its process boundary.

Reject late reports as soon as a run loses authority, even while an active compaction finishes. Stopping execution and denying permission to commit are distinct. Use cooperative cancellation for ordinary stops and isolate blocking work with bounded cleanup.

Keep configured reviewer count separate from execution concurrency, preserve immutable admitted inputs and private reviewer results, and report failures/incompleteness separately from clean completion. No retry or restart may silently re-execute a consumed reviewer run. Request-level retry policy and recovery/cutover details remain separate contracts.

#### Scaling expectations

For the intended I/O-oriented reviewer workload, coroutines let runs waiting on model/provider calls yield so other runs can progress. A separate process per reviewer is unnecessary for that concurrency. Dedicated reviewer processes would provide crash containment and independent local termination, with process startup, memory and interprocess communication costs. Selected B accepts the shared-process failure and cooperative-cancellation tradeoffs described above.

Compare completed reviews, end-to-end latency and memory use as reviewer count grows. Shared resources, blocking adapters and provider throttling can limit throughput. No quantitative gain is assumed.

Model/API capacity, per-reviewer conversation memory, provider/Git operations or CPU work may still dominate total cost. Coroutines do not themselves make CPU-heavy work run in parallel, and blocking SDK calls still need owned execution off the input event loop. Keep request scheduling and private-state ownership explicit. Evaluate actual bottlenecks alongside the later metrics work; benchmarking is not an acceptance requirement for this MVP, and the coroutine choice remains B.

### TP6 — Coroutine execution and ownership contract

T9B preserves workflow ownership while moving each reviewer into a supervised coroutine. Configure timeouts and capacity separately from reviewer count.

#### Admission and task ownership

The foreground application owns coordinator and reviewer tasks for its whole lifetime. Register the configured reviewer assignment batch durably, then verify the exact run-admission claim before starting each reviewer's execution. Scheduling capacity controls when assigned reviewers execute; it never removes required reviewers. One admission authorizes one whole agent run, with potentially many model turns and tool calls. Do not start a fresh run merely to retry a model request, and do not automatically replay a consumed run after failure, cancellation or owner loss.

Keep an explicit owner and lifecycle for every task and its resources until it settles. A normal reviewer failure becomes that assignment's typed outcome rather than escaping in a way that automatically cancels sibling reviewers. Owner-wide infrastructure failure can still interrupt every run and must surface as such. A failure to persist an outcome is an explicit persistence failure, not successful durable completion.

#### Private state and shared infrastructure

Bind each run to its assignment identity, immutable admitted evidence, pinned skills, model profile and permitted tools. Each reviewer owns its conversation, tool execution/results, investigation progress, compaction state and final report. Reusable role definitions and immutable raw repository evidence can be shared. Mutable reviewer analysis and private result caches cannot. Coordinator steering enters only coordinator context under TP5.

Shared transports, connection pools or other services require safe concurrent use and explicit repository-installation/principal/capability binding. A mutable global current credential, model profile or active PR must not determine another run's authority or inputs. Skills and tool outputs cannot grant capabilities beyond those admitted by the application.

#### Loop and effect boundaries

Run TP2's model/tool cycle inside the owned coroutine. Construct typed requests from canonical instructions, private context and permitted tool definitions; apply the capacity/compaction guard; invoke the backend; validate its returned items; execute permitted tools; and incorporate the constructed model-facing results before continuing. Keep SDK/wire objects behind the backend boundary. Final reports, incomplete evidence, cancellation and execution failures remain distinct typed outcomes; narrative text alone cannot bypass report validation.

Tool calls and results retain their identities, admitted revision bindings and explicit gaps. Resolve or explicitly account for pending calls before accepting a final report or replacing completed conversation during compaction. Coordinator replanning at B3 must leave a valid call/result conversation rather than silently abandoning proposed calls. Tool adapters cannot bypass workflow admission, lifecycle fences or TP5's finalization commit.

Use asynchronous network operations where supported. Keep blocking provider, Git and persistence work outside the input/control event loop through explicitly owned adapter execution with backpressure. Every operation and result belongs to its originating run and admitted inputs. TP26 defines worker ownership. I11 sets initial transport timeouts. Verify that cleanup keeps capacity reserved until the underlying operation settles.

If an operation's waiter is cancelled or times out, retain ownership and its resource reservation until the underlying operation actually settles or is contained. Do not release capacity and launch unbounded replacements while earlier work continues. Reject late results against expired/fenced ownership. Subprocesses used by Git or other adapters retain their own lifecycle control; no untracked background operation or silent cleanup success is permitted.

#### Stopping and protected compaction

Record stop intent separately from the active execution phase. A stop/supersession fences eligibility to commit a successful reviewer report immediately, even when execution has not physically stopped. Under T3A, active compaction, including validation and context replacement, stays supervised until it finishes, fails or reaches its deadline. A valid checkpoint may become that run's last valid private context after stop was requested; this is separate from permission to publish a reviewer outcome after its lifecycle fence. Then stop before another model/tool step.

Task-scope exit must await owned protected work and cleanup rather than abandon a protected task. Outside compaction, follow the eventual cancellation/deadline contract and reject stale results. Coroutine cancellation or closing local transport does not prove that remote computation or offloaded blocking work stopped; there is no independent forced termination of a reviewer inside the shared owner process.

#### Related contracts

TP11 defines lane scheduling, TP19 governs model attempts and uncertain outcomes, and TP20–TP21 govern capacity and calibration. TP26 and TP27 cover repository access and model authentication. TP28 specifies how the owner schedules individual model requests. Preserve run ownership and private state throughout. T9 defers performance measurement.

### TP7 — Model backend and conversation contract

The loop awaits one typed model turn at a time in each lane. The following contracts keep policy in the harness and transport in the backend.

| Contract | Meaning and invariant |
| --- | --- |
| **Model profile** | Freeze the selected backend, model and reasoning effort for the run under I4. Verify support for the requested capabilities and fail explicitly if unavailable. |
| **Model turn request** | Canonical instructions, the complete retained private context supplied for this turn, permitted tool definitions and role-specific final-output contract. Preserve item order and distinguish model input from authoritative workflow/evidence state. No provider conversation ID is required by the shared contract. |
| **Conversation items** | Typed messages, correlated tool calls/results and backend continuation artifacts. Artifacts are data the application retains but does not interpret; bind them to their backend/model and compatible conversation history. SDK objects remain adapter-local. |
| **Model turn result** | Ordered returned items and an explicit completion/incomplete/refusal/failure/cancellation outcome, with safe request identifiers. A successful transport request or completed model turn is not itself a successful reviewer report. |
| **Tool request/result** | A registered capability, validated typed arguments, correlation identity and an explicit result/gap/error. Unknown or unauthorized operations cannot execute; result correlation survives replanning and context changes. |
| **Final report contract** | Validate the findings, completeness, explicit gaps, source references and anchors under TP10. An incomplete report may include confirmed findings. Keep execution failure and cancellation separate. |

#### Model access and capacity

The reference backend uses the OpenAI Responses API. Keep account selection, authentication, SDK types and wire errors inside the adapters. Validate model access, supported effort, input formats, tool calls, structured outputs, continuation items and error behaviour for the chosen route. Do not silently substitute another backend, account or model.

Use an application-specific grant when supported (TP27). Keep review state in the harness. The reference profile streams responses, disables hosted conversation storage and persistent reasoning and submits all retained context on every turn. Verify that the endpoint supports this combination. Treat a dropped stream before an accepted terminal response as an uncertain outcome under TP19.

Reserve the full verified output ceiling for the reference route, including reasoning. Verify the total window, any separate input ceiling and the output reservation before sending. Missing or inconsistent limits make the route unavailable for this profile. No per-review quota follows from a per-request capacity check.

#### Ordered continuation and final output

Preserve model output items in order, including tool calls, their identifiers and any opaque continuation items needed for replay. Never expose private reasoning or continuation data in logs. Reject an unsupported item explicitly instead of flattening it into text.

Match each result to the original call. Validate the arguments, role, pinned scope and capabilities before execution. If steering invalidates proposed work, record that the call did not run in a form the backend can replay.

Keep transport success, response completion, refusal, tool requests and a validated final report distinct. A partial stream never becomes a report. Validate the full response before accepting any action it proposes.

Keep role instructions and schemas stable during ordinary continuation. Append evidence, detailed guides and applied steering as new items. A validated checkpoint can replace older exchanges. Any benefit from prefix caching depends on the backend.

#### Transport policy and extensibility

The adapter returns a typed outcome for one awaited invocation. TP19 owns retries, deadlines and uncertain outcomes. Disable any hidden SDK retry loop or account for every attempt through the same policy.

Keep deterministic request-policy transformations separate from effectful network code. A future backend implements the same turn/capability contract and its own artifact translation, rather than adding provider-name branches to the loop. Support one OpenAI implementation in this MVP. Unsupported capabilities fail explicitly; no silent model/effort/backend substitution or text-only loss of conversation state is permitted.

### T10 — Conversation continuation ownership: A selected

**A — Supply all retained context on every turn.** The application selects and compacts history. A backend needs no stored conversation or response lineage. This makes continuation portable across backends with different state management.

Complete retained context means the input selected by the harness's current retention policy, including its checkpoint and retained complete exchanges. It does not mean resending every historical message or embedding the entire repository. Progressive evidence access, protected compaction and pruning remain as selected. Each agent run owns its separate context; T7B's pending coordinator queue remains outside that context until application.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Supply the complete retained context explicitly (selected)** | The application sends its selected retained input/history on every request, including replay-compatible output artifacts and correlated tool results. It does not depend on a provider response-lineage identifier for prior context. | Makes submitted context explicit at the application/backend boundary. Requires lossless local item retention/replay and larger request payloads; opaque artifacts still obey backend/model compatibility rules. | Dropped items, wrong order or incompatible artifacts can break continuation. Compaction must construct valid replacement history and treat prefix-dependent reasoning as potentially invalid. TP23 governs transcript lifetime and recovery. |
| **B — Provider-linked continuation with explicit rebasing (not selected)** | During ordinary continuation, send new items plus `previous_response_id`. Keep the authoritative local transcript so that compaction/pruning can start a new unlinked request containing the checkpoint and selected context. | Reduces transmitted history during ordinary continuation. Adds provider lineage/state availability and a clear reset/rebase path; local history is still necessary. | Continuing the old response ID after pruning retains that prior chain's context. Lost/unavailable lineage and unknown request outcomes require explicit handling. Rebase is an integration of supported modes, not a provider operation that edits an existing chain. |

An application that submits its own history still needs to check data handling and billing for its route. Disabling stored conversation state does not imply a particular retention period or eliminate charges for submitted input.

The shared contract supports backends without remote conversation state. A backend adapter may require its own replay-compatible artifacts, but those stay behind its translation boundary and are not assumed portable across models/providers. Cutover/recovery must handle incompatible artifacts explicitly under OQ2. Context submission and provider data-retention policy remain distinct; selecting A establishes no blanket zero-retention claim.

### TP8 — Evidence tools and platform contracts

The capabilities below describe work the model can request. TP22 groups them into three batched tools. Internal Python services may use a different granularity. Verify host behaviour before enabling an adapter.

#### Coordinator operations and reviewer capabilities

Discovery, direct target resolution, authorization/admission, status/results, steering and interruption/shutdown remain shared typed application operations used by both interfaces. Expose an operation to the coordinator model only where it needs that capability. Deterministic admission stages and headless status requests do not each require a model turn. A model request cannot supply operator confirmation, create T15 follow-up authority, mutate admitted input or bypass TP5's finalization commit.

Discovery carries its configured scope/selection rules. Direct batches carry explicit identifiers and intake origin, resolve only those targets and preserve the selected discovery-filter bypass through authoritative revalidation. Both converge on immutable candidate evidence and validated admission authority. TP13/T14A fix batch/duplicate handling; T15 adds changed-follow-up grants while preserving initial/fresh-unchanged confirmation. Remaining eligibility policies stay in OQ10.

| Candidate capability family | Model request | Composed response |
| --- | --- | --- |
| **Evidence retrieval** | Batched typed selectors for overview, changed-file diffs, source inventory, exact file ranges, selected PR sections/threads and earlier result references. | Focused evidence, stable citations, comparison/pin provenance, scoped completeness and explicit item-level gaps/failures. |
| **Evidence search** | Batched path/text queries over selected pinned revisions, paths and evidence sections, with typed matching/context options. | Matches with adjacent context, exact searched scope and honest exhaustion/remaining-detail status. |
| **Capability and guide access** | Relevant capability index or selected guide/resource references from the pinned bundle. | Available operations/versions and matching tool/platform/Git usage guides; specialist detail loaded when needed. |

Supply a compact deterministic review overview at assignment start through the same evidence service, avoiding a mandatory overview call. Include target/intent facts, comparison identity, changed-file inventory, discussion references, available capabilities and evidence gaps. Mandatory shared/domain review contracts must be loaded before assessment; optional guide retrieval cannot defer them. A shared overview must not introduce model-generated reviewer analysis or a shared interpretation of the code.

Selectors should support retrieving related implementation, neighbouring definitions, selected tests and discussion together. Python services perform resolution, joins and internal provider pagination; the model does not orchestrate raw endpoints or SDK pages. Construct focused initial payloads with references to detail rather than requiring full files/conversations in every response. This is result construction, while removing already-retained bodies remains restricted to T5A compaction. A final reviewer report remains private structured terminal output, rather than an extra mutable finding-submission tool.

#### Typed service boundaries

| Boundary | Responsibility and invariant |
| --- | --- |
| **Provider identity** | Platform plus configured installation, canonical repository ID and provider PR ID. Display names, clone URLs and branch names are attributes, not durable identity keys. |
| **Repository-provider adapter** | Resolve targets, discover candidates, acquire/revalidate complete review facts and describe supported comparison/anchor semantics. SDK calls, provider parsing, transport errors and pagination stay internal. |
| **Git source service** | Acquire app-managed immutable objects, inventory pinned trees, read blobs/ranges and search permitted content. No model-supplied shell, clone URL, credentials, worktree mutation or moving-branch fallback. |
| **Review evidence service** | Compose provider observations and pinned Git source into typed evidence requests/results. Preserve gaps and provider-specific facts; expose neither SDK objects nor one utility call per model interaction. |
| **Tool executor** | Decode/validate public schemas, enforce role/assignment/capability/pin binding and correlate outputs. Use closed request/result variants and runtime boundary validation. |

A future Git host adds a provider adapter and matching platform usage skill. Shared Git source access stays reusable. This requires neither a generic plugin framework nor host-specific branches in agent-loop control flow.

#### Pins, comparison facts and source anchors

An admitted pin retains provider-qualified identity and resource/conversation versions; source tip, target tip and the actual comparison baseline/semantics; observation/revalidation times and section digests; exact Git snapshot references; and preserved provider diff/anchor coordinates. Represent platform-specific comparison facts explicitly rather than forcing every host into two generic commit hashes.

Progressive reads use that admitted material. New live observations belong to explicit workflow revalidation and may produce a successor proposal; they cannot patch an existing assignment. A Git source location becomes a valid PR inline anchor only when validated against the admitted provider comparison and supported path/side/line coordinates. Git object identity alone establishes neither provider freshness nor conversation completeness or anchor eligibility.

#### Completeness, references and isolation

Keep acquisition completeness, selection completeness and review outcome separate. A response can fully answer its requested scope, expose remaining retrievable detail, report unavailable/unsupported material, or report inconsistent evidence. An empty successful search means no matches in the explicitly exhausted scope. Authentication failure, timeout, skipped binary/submodule content or truncation cannot silently become empty success. Complete retrieval is not proof of complete defect detection.

Focused responses retain evidence/result references, pin/scope/digests and any remaining-detail information. Retrieval by reference returns exact retained material, never a fresh unpinned provider query. Reconstruction must use the original validated selector and tool-contract version over pinned inputs and match the referenced content digest; otherwise return an explicit unavailable/inconsistent result rather than substitute new material. Evidence references and private result ownership remain valid for the run's required lifetime, including after transcript compaction. Acquisition safety limits and model-response sizing remain separate; reducing payload size cannot weaken immutable acquisition guarantees.

Share admitted immutable raw evidence; keep each reviewer's conversations, query-result ownership and findings private. A reviewer cannot dereference another reviewer's private result handle. Coordinator synthesis receives terminal reports through the workflow boundary. Shared derived indexes or generated summaries still require a separate isolation/provenance contract under OQ7; this proposal does not approve them implicitly.

Each exposed capability has bundled guidance matching its actual schema/version. Platform skills explain provider semantics, common Git guidance explains pinned source, specialist tool skills explain enabled advanced-search/query recipes, and domain profiles explain assessment criteria. A guide's presence does not enable an unavailable tool or arbitrary shell/code execution. TP9 specifies which sources to adapt and how to maintain the bundle.

#### Implementation limits

Use the same strict revision, content and scope checks for complete inventory and focused snippets. Never substitute a nearby revision for a missing path. Distinguish a missing file, a skipped binary and an empty file.

**Tradeoff.** Retaining evidence and assembling focused responses requires application code and storage. TP22's three batched tools can reduce repeated model coordination, though a later request may need to reload exact material. Savings remain unmeasured.

### TP9 — Self-contained skill bundle and loading

Bundle only the resources used by the application. Runtime reads the pinned snapshot. Development inputs are never required on the operator’s machine. Version each guide with its tool contract.

#### Skill layers and applicability

| Layer | Contents and trigger |
| --- | --- |
| **Shared review method** | Assess intent, changed behaviour, callers, regression risks, counterexamples, severity, evidence and outstanding gaps. Activate relevant language or runtime references when applicable. |
| **Common Git/source usage** | Harness-authored guidance for admitted comparisons, exact source references, progressive inspection, completeness and inline-anchor limits. Shared across repository providers. |
| **Individual tool usage** | A guide for each exposed tool requiring operating knowledge, matched to its actual schema/version. Retrieval/search/guide-access operating recipes follow TP8. Enabled specialist structural-search or jq-style query capabilities get their own guides; internal-only helpers do not need model-facing skills. |
| **Platform usage** | One guide per Git host explains efficient requests, comparison semantics, discussion history, inline anchors and actionable gaps. Leave credentials and raw API plumbing to adapters. |
| **Domain review** | Keep each profile’s criteria separate. Apply established requirements and resolve remaining uncertainty under Q56. Host identity alone cannot select a profile. |
| **Conditional overlays** | Load additional checks when a change affects layered configuration, interface contracts or skills themselves. Omit editing and installation procedures. |

All reviewer lanes in a cycle share the same pinned applicability rules, potential resource closure, versions and permitted capabilities. A reviewer may activate an already-pinned conditional guide when admitted evidence establishes its trigger. Load its requirements before the relevant assessment and revisit affected conclusions if the trigger becomes apparent later. This activation needs no successor assignment, reconfirmation or new reviewer run. Discovery, activation history and analysis remain private.

Activation cannot introduce different skill versions, tools, permissions or unsupported ownership assumptions. Actual changes to admitted source, bundle versions, role capabilities or authoritative ownership configuration follow the cutover/successor policy. Keep ownership evidence distinct from a decision to apply a profile. A verified assessment of selected checks alone cannot prove ownership.

**Q56 and Q57B** — If the applicable checks remain unclear, the coordinator asks the operator before offering a start action. Ask follow-up questions if the choice remains ambiguous. Record the answer’s origin and scope. Reuse a compatible answer only in this owner session for the same verified repository and account. Show the rules before each new PR confirmation. See I6 for expiry and restart.

#### Source selection and adaptation

Select only guidance that the supported review tasks need. For each resource, follow its required links until all dependencies are available locally. Do not bundle an entire development checkout.

| Source material | What the harness keeps |
| --- | --- |
| General review checklist | Required evidence, risk analysis, severity rules, finding format and completion criteria. |
| Language and runtime references | Only the checks triggered by the changed surface. |
| Domain review profile | Required categories, independent checks, evidence standards, exclusions and reporting rules for that domain. |
| Platform guide | Supported host operations, identifier resolution, pagination, completeness, anchors and recovery from missing evidence. |
| Tool guide | Actual request shapes, batched examples, constraints, errors and progressive retrieval. |

Replace environment-specific command recipes with equivalent harness operations. Keep explicit gaps where a recipe depended on unavailable evidence. A guide cannot grant access to another service or enable publication.

Record upstream repository/revision/path, source and adapted content digests, and an obligation disposition: preserved, adapted, replaced by harness behavior, or explicitly unsupported with the affected conclusion identified. Mandatory assessment criteria cannot disappear behind a generic adaptation label. A scan of Markdown links can help with migration. Declare the required resources in the reviewed inventory and final manifest, including dependencies that the scan cannot identify.

#### Manifest, loading and compaction

Use validated immutable manifest values for skill/resource identity, layer, supported roles/capabilities, applicability/dependencies, tool-contract compatibility, package-relative paths, digests and source provenance. Runtime control uses typed values rather than parsing prose or platform names. Content hashes establish identity/integrity; admitted package provenance establishes which content the application treats as trusted guidance.

Snapshot and validate the admitted resources before use with stable ordering and content digests. Validate package containment, regular non-symlink resources, supported encoding/size, unique identities, declared links/dependencies and capability/guide compatibility. Missing or corrupt mandatory material is an explicit configuration failure. An enabled tool lacking required compatible guidance cannot silently become an undocumented capability. These are configuration-validity checks, not a new quantitative review-completion gate.

Compose a compact role-specific catalog from actual enabled capabilities, admitted platform, available ownership evidence and pinned applicability rules. Include purpose/trigger, supported operations/versions, guide/resource references and explicit unavailable states. Initial reviewer context contains the applicable mandatory shared/domain contracts and their mandatory resources, plus concise operating guidance for the enabled core tools/platform. Do not force a separate guide-fetch model turn where the necessary operating kernel is already present in context. Load detailed or specialist resources from the same pinned bundle when relevant; required operating guidance must be present in the run context before relying on its capability.

Keeping the full admitted bundle available in application state does not require rendering every resource into every prompt. Append on-demand guide bodies during ordinary continuation, preserving stable role/tool/output contracts. Under T10A each request explicitly supplies canonical instructions and retained private context. Compaction reattaches mandatory guidance from the authoritative bundle rather than trusting a checkpoint paraphrase. Preserve loaded-resource identities; if optional operating detail is pruned, its exact pinned content remains reloadable before it is relied on again. Guidance loading grants no additional tools or permissions.

#### Preserved evidence obligations and limitations

A profile can require a disposition for every risk category, independent inspection from different starting points or evidence that particular checks ran. Preserve each required item when adapting it. Keep the owning role, trigger, supporting evidence and affected conclusion traceable.

A source-only review cannot establish execution, coverage, deployment behaviour or the results of external diagnostics. If a required check lacks a supported proof source, mark it blocked. Keep findings that have independent support. Record why a category genuinely does not apply.

If a profile depends on configuration layers, ownership mappings or runtime assumptions, verify them for the admitted revision. Report missing inputs and limit conclusions accordingly.

**Follow-up reviews.** The shared method checks prior findings, replies, new changes and regressions against the current pinned comparison. See TP14 for the boundary between review judgement and permission to start a cycle.

#### Upkeep

Update skills deliberately during development: choose the source revision, review the selected trigger/reference closure, reconcile every affected obligation and update bundled content/manifests alongside changed tool contracts. Verify manifest/link closure, compatible guide examples and package integrity through the implementation workflow's required checks and final-diff review. Do not fetch upstream guidance, discover workstation skills or replace an in-flight bundle at runtime. Existing assignments keep their original bundle. Exact file destinations and any change to the selected source baseline remain part of the reviewed implementation plan.

### TP10 — Findings, assessment completeness and evidence

Preserve confirmed findings when required proof is missing, while retaining distinct execution/lifecycle failures and the configured reviewer quorum. All N evaluations are required before coordinator convergence; T11A limits passes to that configured pool. This changes report representation and clarifies pipeline behavior, while preserving the dry-run confirmation/acknowledgement sequence and inherited profile criteria.

#### Typed report and run outcomes

| Dimension | Contract |
| --- | --- |
| **Run termination** | An accepted validated report, execution failure, or cancellation. Pending work remains workflow state. A completed model turn is insufficient to establish an accepted report. |
| **Accepted reviewer report** | Validated findings plus either complete assessment or incomplete assessment with nonempty explicit gaps. Include admitted pin/bundle/applicability identities and evidence/method records. Incomplete assessment may retain confirmed findings. |
| **Required obligation disposition** | For its declared owner/scope: assessed with evidence/finding references, justified not-applicable with exclusion evidence, or blocked/not-assessed with a reason and affected conclusion. Reports also retain their contributions to workflow-owned obligations; the workflow records those final dispositions. Profile-defined mandatory identities cannot silently disappear. |
| **Clean assessment** | Derived only from complete assessment with no confirmed findings. Empty findings alone does not establish a clean result. |

Model output and domain validation must reject inconsistent states: complete assessment with unresolved required gaps, unsupported claims of executed checks, duplicate/mismatched finding identities, invalid inline locations, or evidence references bound to another run/pin. Validate structural/provenance constraints without claiming that a ledger checkbox proves every semantic conclusion. Failed/cancelled runs do not manufacture reports; retain independently accepted reports from other runs, not partial/unvalidated model text.

Pin requirement ownership with the role/profile adaptation. A reviewer's completeness covers its own assessment obligations; workflow-owned independence/orchestration obligations are evaluated when the workflow has their actual pass records. Keep each source category identity and its contributions visible rather than deleting it or falsely marking it not applicable. Waiting for another private review's records is not itself a missing-proof claim against an otherwise complete run. The aggregate still requires every applicable run-owned and workflow-owned obligation; this separation prevents circular completion and does not waive any source requirement.

Validate the same report invariants in the model schema, decoder, domain objects, persistence and presentation. Round-trip a finding with a separate unresolved check through every layer.

#### Evidence receipts and missing proof

Bind each obligation/finding to its applicable pinned skill requirement, provider-qualified comparison/source identity and exact evidence references. Retain scope, observation/revalidation time where meaningful, content digest, acquiring tool/contract and source provenance. Inline anchors still require TP8's provider comparison validation. Source citations, provider observations and executed-check proof are distinct evidence kinds.

PR descriptions, comments, committed report files and user assertions remain attributed review material. Their contents alone do not prove that tests, coverage, static analysis, deployment checks or runtime observations occurred for the admitted revision. Required execution proof needs a supported acquisition/validation path carrying its relevant revision, tool/environment identity, scope, result and freshness. A claimed percentage cannot replace that proof.

Use evidence acquired through declared, revision-bound capabilities. Preserve the specific gap and affected conclusion whenever a required check lacks valid proof. A guide cannot grant build, production or credential access, permit arbitrary uploads or authorise following links. Preserve each applicable profile’s evidence requirements. No global percentage, iteration quota or completeness score applies.

#### Refinement, aggregation and presentation

Coordinator convergence, including cross-reviewer finding synthesis/deduplication and aggregate decisions, starts only after the workflow has durably accepted one validated final evaluation from every configured reviewer slot for the exact admitted cycle, comparison/source pin, bundle and pinned applicability rules. Match assignment/session/attempt identities; conditional guide activation history can differ privately. An empty findings list is a valid evaluation. Either complete or incomplete assessment satisfies this collection barrier, while incomplete evaluations keep overall assurance incomplete.

Failure, cancellation, invalid/fenced output or a missing report is not an evaluation. Keep terminal task/outcome accounting distinct from accepted-evaluation collection and successful complete review. Until all N evaluations arrive, received reports may be shown separately as explicitly unconverged; do not synthesize a subset aggregate. If the cycle ends without all evaluations, retain those separate reports and the exact missing/failure dispositions, with no converged aggregate and no automatic reviewer replacement or consumed-run retry.

Once the all-evaluation barrier is met, refinement may reconcile and deduplicate findings while preserving existing exact source accounting. It cannot remove a proof gap by narrative, satisfy an unperformed obligation or convert incomplete assessment into clean completion. Accepted incomplete reports contribute their findings and gaps. All N incomplete/no-findings evaluations can converge to an incomplete/no-findings result; they cannot become clean or wait forever merely because their assurance is incomplete. Method/independence obligations still require evidence rather than a reviewer count alone.

Both interfaces distinguish waiting for evaluations, unconverged terminal failure/partial reports, and legitimately converged results. Within a converged result, findings and assessment completeness remain independent. Missing evidence is not itself a confirmed code defect. The applicable profile's verdict and severity rules remain visible alongside completeness.

Freeze a legitimately converged combined result through TP5's preparation/commit boundary. Its versioned canonical identity includes finding decisions, assessment/gaps, required-obligation/evidence/method records, source/bundle identities and reviewer outcome identities. A change only to gaps or proof must change the displayed result identity; an earlier acknowledgement cannot silently cover it. Final acknowledgement binds that exact combined result and confirms the existing local no-op. It neither publishes nor clears gaps or approves code. A terminal collection of unconverged reports has a distinct typed result/identity; a receipt for its display cannot stand in for converged-result acknowledgement.

Derive the result identity from the complete validated result, including gaps and evidence. Changing only the completeness assessment must invalidate an earlier action.

### T11 — Independent sweep and fresh-context allocation: A selected

**A — Allocate within the configured reviewer count.** Use the configured N reviewer runs for the required independent orientations and any qualifying fresh-context risk check. Do not create supplemental reviewer/pass runs. All N reviewers still perform complete reviews, and an unmet profile independence/proof obligation remains explicit incomplete assurance. B is retained below as a considered option.

For example, a profile might require one reviewer to start from the patch and another to trace callers and system behaviour independently. A material risk may require a fresh assessment using raw requirements, revisions and source. Never use one reviewer's findings to plan another's independent sweep.

Separate workflow-owned independence/orchestration obligations from each reviewer's full assessment duties in the adapted skill contract, using TP10's explicit ownership/contribution records. A sweep orientation changes an independent run's investigation starting point; it cannot exempt that reviewer from required category/file/evidence assessment, falsification or final reread/saturation. The configured count remains a required baseline quorum in either option.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Allocate within configured reviewer count (selected)** | Give distinct configured runs the independent sweep orientations. Where required and available, give another configured raw-input run responsibility for the fresh-context risk check. All configured reviewers still perform complete reviews. | Keeps execution count within the configured N, with no automatic supplemental runs. Stricter profile requirements may remain blocked when the pool cannot supply qualifying independent work. | One reviewer cannot satisfy this mapping's distinct-run dual sweeps. No particular count alone proves adequate freshness, planning independence or risk-scope coverage. Insufficient contexts/proof produce explicit incomplete assurance rather than a lower quorum or invented pass. |
| **B — Application-owned supplemental pass runs (not selected)** | Preserve all N baseline reviewers, and admit additional separately owned pass runs where profile obligations need more independent contexts. Give those runs raw admitted inputs and explicit method responsibilities. | Can obtain additional independent work, with more model calls/context and a larger lifecycle/configuration surface. These are application-controlled runs, not reviewer-spawned or hosted-model subagents. | Supplemental work cannot replace baseline reviewers or silently count toward their quorum. Trigger, admission, scheduling, failure/cancellation, recovery and finalization dependencies would require an explicit policy; unresolved/failed required passes still leave assurance incomplete. |

Record each required pass's run identity, orientation, immutable source/bundle, raw-input provenance, inspected scope and explicit obligation outcome. Keep independent discovery contexts free of other reviewers' findings until their required independent work is complete. A broad fresh start or different session ID alone does not prove that a later-identified material risk received adequate independent assessment. Later fresh checks receive raw evidence rather than a findings-bearing handoff.

Do not silently raise the configured reviewer count, reduce its quorum, label a same-context reread fresh, or authorize nested delegation through skill text. The application owns the selected plan and its validity under TP6. Compaction within a run does not provide an independent peer review. This selection bounds reviewer runs per review cycle, not model turns, tool calls, compaction calls or coordinator refinement requests. Confirmed findings can coexist with blocked profile assurance under TP10, subject to its all-evaluation convergence barrier.

All N evaluations are still required before convergence, including when a profile's independent-method assurance is incomplete. Insufficient independent contexts do not invalidate a positive reviewer-count configuration or justify silently adding reviewers; expose the unmet obligation in the result.

### TP11 — Cross-PR scheduling and in-memory queues

Every PR receives an evaluation from all its configured reviewers before coordinator convergence. A reviewer lane that finishes may serve another admitted PR while the earlier PR waits for its other reviewers or coordinator. This is a per-review barrier, not a global barrier across active PRs.

Use ordered in-memory queues and durable assignment records. Queue entries are disposable handles to authoritative work. A coroutine that advances to a second PR starts with a fresh private context.

#### Admission and dispatch

After explicit confirmation or valid T15 changed-follow-up authority and authoritative revalidation, durably register the complete fixed-N assignment batch before any assignment runs. In-memory reviewer queues contain typed dispatch handles for those assignments, not authoritative copies of the review or its evidence. Queued work references the admitted cycle/pin/bundle and does not need a fully materialized model context.

Retain one ordered queue per configured reviewer lane and a separate coordinator work queue. A lane owns at most one active assignment at a time. When its own execution and owned cleanup settle, it can take its next eligible admitted assignment in FIFO order, subject to real resource capacity. It never waits merely because another lane has not finished the prior PR or that PR's coordinator convergence is pending. Starting that next assignment creates fresh private conversation, tool-result and compaction state bound to its already-registered assignment/session/attempt identities; reusing scheduling capacity does not reuse analysis or allocate replacement identities.

Admission capacity reserves room for the complete batch of queued/running tasks; it does not require every reviewer to be idle simultaneously. If an entire batch cannot be admitted, report/defer it through explicit application state rather than admitting a subset of required reviewers. Preserve backpressure and ownership of work that remains active after a waiter times out. Queue capacity and model-service admission may delay dispatch; no new numerical cap, total review token budget or guaranteed throughput is selected here.

#### Per-review evaluation barrier

Track accepted evaluations by the pinned expected slot set for each review cycle. Only one durably accepted, validated final evaluation from each distinct required slot can make that cycle convergence-ready. Revalidate assignment/session/attempt, pin, bundle and pinned applicability rules before queueing coordinator work. A valid incomplete report still supplies an evaluation; failure, cancellation, invalid/fenced output or an audited-but-unaccepted response does not.

A completed task may record failure or cancellation. Test the accepted evaluations directly. Both complete and incomplete assessments can count as evaluations. Only a complete assessment without findings can count as clean.

Queue eligible coordinator convergence work once per cycle identity and recheck eligibility when it is taken, preserving lifecycle/freshness fences. Convergence prepares an uncommitted candidate; TP5 owns the ordered final freeze. Keep coordinator capacity separate so its work cannot hold otherwise free reviewer lanes. Deterministic receipt validation/status accounting may occur as reports arrive, but no cross-reviewer model refinement, synthesis or subset deduplication occurs before the all-N evaluation barrier. Store early evaluations in workflow state rather than injecting a partial set into coordinator model context; qualified individual report display remains separate from convergence. After the barrier, construct the coordinator's immutable input from the full accepted report set.

If an evaluation cannot arrive, expose the exact missing/failure state and received reports as unconverged. Follow the selected failure policy without waiting forever, treating a terminal failure as an evaluation, adding replacement reviewers or replaying consumed runs. Unaffected lanes and other reviews can continue under their own ownership; a failed PR does not impose a global queue barrier.

#### Durability, responsiveness and recovery

The scheduling queues are in memory, while durable assignments, run-admission claims, accepted evaluations and frozen results remain the sources of truth. This is separate from T7B's intentionally session-only steering messages. After owner loss, rebuild dispatch only for valid admitted, unconsumed work under the recovery contract; do not rerun consumed reviewer assignments merely because their queue entries disappeared. Coordinator recovery follows its existing explicit claim/fencing rules rather than blindly replaying convergence.

Keep queue state transitions short and coordinated. Do not hold scheduling/input locks across model, tool, Git, persistence or protected-compaction waits. TUI/headless input and safe status remain responsive while work queues advance. Status distinguishes queued/running reviewer work, waiting for evaluations, ready/queued coordinator work, convergence in progress, converged result and terminal inability to converge; T12B fixes framing, while exact operation/event schemas remain part of the detailed interface contract.

**Example:** if reviewer lane 1 finishes PR A, it can start its already-admitted PR B run while other lanes still evaluate A. A becomes convergence-ready only when every configured lane has supplied its accepted A evaluation. The coordinator may then converge A while reviewer lanes continue B. Resource backpressure can delay these steps; the design adds no artificial wait for all active PRs to finish together.

### TP12 — Shared TUI/headless operations and delivery

The TUI and headless interface invoke the same operations, validation and lifecycle rules. A calling agent starts and drains one persistent headless process. The controller is distinct from the coordinator and reviewers. It can submit typed operations without a model call. Neither interface can manufacture consent or steer private reviewers.

Keep intent parsing and effectful application operations separate. Both frontends must validate the same action bindings before deciding or submitting work.

#### Operation families

| Family | Shared behavior |
| --- | --- |
| **Direct target intake** | Submit provider-qualified identifiers or canonical PR URLs, including mixed lists. Expose each target's resolution, admission, follow-up and confirmation outcome. |
| **Discovery** | Start a separately identified discovery operation; expose candidates and their pending confirmations without waiting inside a terminal prompt. |
| **Review profile clarification** | Show the exact PR, outstanding question, supported profiles, known requirements and session reuse scope. Support follow-up questions without blocking other PRs. |
| **Start confirmation** | Present the exact comparison, chosen rules, their origin and the follow-up scope. Revalidate the versioned candidate at admission. Answering a profile question alone cannot start a review. |
| **Follow-up authority** | Expose whether T15's same-PR/session grant is active and allow the operator to stop future automatic admissions. The initial confirmation must disclose that scope. A grant is distinct from a review cycle's exact authorization receipt and from final acknowledgement. |
| **Status and results** | Inspect operations, batches, cycles, reviewer evaluations, coordinator work, blockers, available actions and retained results under TP10/TP11. A status query does not steer a model or acknowledge a result. |
| **Coordinator steering** | Submit a session-wide message and obtain its identity/queued receipt, then inspect TP5's applied/not-applied disposition. Pending steering is session-only under T7B. |
| **Cancellation and shutdown** | Name the affected operation/cycle or owner session. Distinguish request acceptance, pending cancellation and settled outcome; T3A protects active compaction. Closing an intake item must not implicitly cancel an admitted review. |
| **Final acknowledgement** | Address the exact frozen combined result and acknowledge the local no-op. It neither publishes comments nor approves code, clears evidence gaps or confirms another review. |

#### Commands, operations and pending actions

A valid command receives one finite response: rejection, an immediate outcome, or acceptance with an operation identity for continuing work. Later progress/completion events belong to that operation rather than being additional responses to the same command. Submission accepted, awaiting confirmation, admitted/queued, running and terminal outcome remain distinct states. An authoritative status/result query can recover current workflow state after missed progress; it cannot reconstruct lost session-only steering after owner loss.

Keep command correlation separate from operation/batch, candidate, pending-action, review-cycle, steering-message and frozen-result identities. A pending action exposes its exact subject/version, allowed decisions, validity and persistence limitations. Actions remain listable from authoritative state even when their creation event was missed; any pagination must preserve complete, consistently versioned enumeration. Displaying an action or result does not consume it. A TUI convenience answer such as `yes` requires an explicitly selected pending action; headless decisions name the action. Unbound approval is rejected.

Validate the expected state/version when consuming an action. A stale action produces an explicit current-state diagnostic; repeating a consumed action cannot admit a second run, and contradictory decisions produce a conflict. Correlation identifiers are unique within the session. Reusing one cannot execute another action: return its existing receipt, a conflict, or an explicit unknown/expired outcome when the receipt is unavailable. A new correlation identifier alone supplies no semantic idempotency; target/action/cycle rules still determine whether work is repeated. TP25/T27A define increasing integer IDs and the bounded receipt cache. I11 sets initial cache limits.

After owner loss, reconcile durable review state before deciding whether work needs another submission. This does not add process attachment, event replay or durable steering. TP18/T20A persist explicit acknowledgements with valid retained evidence; historical presentation receipts remain delivery evidence, not proof of operator acknowledgement. Exact migration/storage schemas remain OQ2/OQ6 work.

#### Safe progress and stream behavior

Expose factual phase changes, meaningful queue state, observed tool/model-request activity, timestamps, blockers and whether continuation is automatic or requires an action. Distinguish waiting for all evaluations, coordinator work queued/running, frozen convergence and terminal inability to converge. Last-observed activity is not a heartbeat or a claim about a model's private work. Do not include reasoning, transcripts, prompts or raw tool outputs in routine progress. Show **Compaction in progress** without asking the operator to manage it.

Initialize the headless session with application-version negotiation and session/capability information before admitting workflow commands. Standard output contains machine records only; bounded human diagnostics use standard error. No terminal prompts, banners or colour codes appear on standard output. T12B supplies the envelope. TP25 defines version 1, the methods and their outcomes. Strict schema generation remains an implementation task.

Input processing, workflow execution and output delivery remain independent. Bound record sizes and input/output buffering. Expendable progress may be coalesced with explicit sequence-gap indication and snapshot reconciliation; do not silently discard command outcomes or pending decisions. A blocked writer cannot hold workflow locks or prevent control handling. Unusable output initiates fenced owner shutdown; delivery of final receipts cannot be guaranteed after channel loss.

End-of-input closes admission and initiates owner shutdown under TP6/T3A; it is not confirmation, acknowledgement or successful review completion. An incomplete final record is rejected without execution. Send final dispositions where output remains usable. Recoverable invalid records receive explicit errors, subject to T12B's notification rule below; unrecoverable framing/version failure closes the session without interpreting remaining bytes as commands.

### T12 — Headless envelope: B selected

**B — Newline-framed JSON-RPC 2.0.** Delimit compact UTF-8 records by newlines over the foreground process’s standard streams. TP25 defines the application schema. TP13 and T14A govern lists of PRs independently of the wire envelope.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Application-specific NDJSON envelopes (not selected)** | Define versioned command, response and event variants with explicit kind and correlation/operation identities; one JSON record per line. | Direct application vocabulary and inspection with line-oriented tools. The project owns all envelope rules, errors and interoperability fixtures. | Consumers need this application's codec; JSON parsing alone does not establish a valid command or compatible version. |
| **B — JSON-RPC 2.0 envelopes with newline framing (selected)** | Commands needing outcomes are requests with IDs; events are server notifications. A long-running request returns acceptance/operation identity once, with later progress as notifications. Negotiate the application version separately. | Standard response/error correlation and reusable compatible RPC tooling. Application method schemas, initialization, framing and workflow semantics still belong to this project. | A generic RPC client may need a custom stream/event adapter. Notification-only commands cannot provide required response receipts; arbitrary agent compatibility is not established by using JSON-RPC. |

Require a request ID for operator actions. Valid client notifications never execute those actions and receive no response. Malformed input produces a protocol error. Version the application schema independently of JSON-RPC. One submission may contain several PRs without using RPC batching.

### T13 — CLI and agent-protocol integration: A selected

**A — CLI with a bundled operating skill.** Expose the coordinator through one retained local process. No MCP server or additional agent protocol is required.

An operator or a calling agent controls the coordinator. The CLI launches the process, newlines delimit records and JSON-RPC correlates requests and replies. The review methods define what the controller can do.

#### Integration choices and their limits

| Choice | Mechanism | Tradeoffs and limits |
| --- | --- | --- |
| **T13A — CLI with a bundled operating skill (selected)** | The caller launches and retains one foreground headless CLI process. TP12 operations use T12B's newline-framed JSON-RPC; a version-matched operating skill explains the workflow. The TUI uses the same typed application operations. | Fits T1A without an MCP endpoint or network service. The application owns the operation schemas and client contract; a caller must actually support a retained bidirectional process. A CLI usage guide alone cannot give a caller that capability. No standard ACP/A2A compatibility is claimed. |
| **T13B — ACP subprocess adapter (not selected)** | Implement Agent Client Protocol session/prompt interactions over its specified subprocess transport, with an explicit mapping or advertised extension for our review operations. | Supplies a fuller interaction contract for compatible clients. Its turn lifecycle differs from TP12’s continuing operations. Adopting it would require a separate proposal for domain actions, steering receipts, results and protocol compliance. |
| **T13C — A2A service adapter (not selected)** | Present the coordinator through Agent2Agent messages/tasks/artifacts and a standard network binding. Private reviewers remain implementation details. | Supports delegation between independent agent systems. Adding a reachable network endpoint changes T1A's selected standard-stream boundary even if the server stays in the foreground. This path would first reopen that scope and require endpoint ownership, access control, lifecycle and recovery design. It does not authorize starting a service. |

T13A keeps the interface within one foreground process. T13B would require a separate capability mapping and T13C a reachable service with separate access control. Each option must preserve reviewer isolation, independent evaluations and the local dry run.

#### T13A — CLI contract

The calling agent starts the headless process, submits exact PR targets, inspects pending actions, relays the operator's authorized decisions, reads progress/results and submits coordinator steering through that retained session. The application performs deterministic command validation and dispatch; these operations do not each require a coordinator model turn. The coordinator and reviewers continue using the selected OpenAI backend inside the harness.

The caller needs the following capabilities.

1. Finite, side-effect-free help/version/schema/capability discovery describing the installed interface. Version public schemas explicitly; discoverability does not excuse incompatible silent changes.
2. One persistent machine session with typed requests, responses, safe events and explicit pending actions under TP12. Standard output contains protocol records; diagnostics use standard error. Protocol errors, rejected operations, review outcomes and session exit are separate concepts. One process exit code cannot represent each command's outcome.
3. Compact status summaries and structured result retrieval by stable identity, with explicit completeness/pagination. Routine progress excludes model conversations and raw source/tool payloads. A client can request relevant details without receiving the full transcript repeatedly; token/interaction savings remain unmeasured.
4. A bundled, version-matched CLI operating skill for the controller. It covers discovery, preserving/draining the process, commands and correlation, confirmations, steering, result retrieval, errors, safe retries and owner-loss recovery. Argument details belong in schemas rather than duplicated prose. This caller guide is separate from the internal tool, platform and domain review skills in TP9.
5. Local access to that guide and interface metadata, without automatic installation into global configuration or an assumption that every caller discovers it. The caller deliberately loads compatible guidance; neither a skill nor possession of stdin authorizes a decision.
6. Verification with at least one actual supported caller/process-control path during implementation, covering an active review plus status, pending-action response, steering and orderly shutdown. Until verified, describe it as an integration contract rather than universal agent compatibility.

#### Agent protocol alternatives

An Agent Client Protocol (ACP) adapter would need to map application actions to session requests and advertise which methods a caller can actually use. A generic prompt cannot stand in for a decision bound to a specific PR revision or frozen result.

An Agent2Agent (A2A) service could represent long-running delegated work, but it would need its own identity, access control, service lifetime and failure recovery. A task waiting for input alone does not identify the action the operator authorised. Preserve private reviewer state and expose only the coordinator's public operations.

### TP13 — Direct PR intake and batch lifecycle

Resolve only submitted targets, with no fallback to discovery. A batch may span multiple providers with independent outcomes. Require a settled, open PR and a full set of reviewer assignments for each admitted cycle. T15 governs changed follow-ups and TP18 governs acknowledgement.

#### Parse and resolve the submitted list

Recognize the TUI command `review these prs` followed by one or more complete provider-qualified PR identifiers or canonical PR URLs, separated by whitespace, including pasted newlines. Normalize command keywords/spacing separately from identifiers; retain the submitted identifier text. An empty list is a command error. Headless callers supply the equivalent typed target list through TP12/T12B, avoiding natural-language interpretation. Example input is `review these prs <PR identifier> <PR URL>`.

Validate the submission's form under selected T14A before provider resolution; the presence of both supported identifier kinds is valid. For an accepted batch, preserve input order and expose an explicit disposition for every entry, including malformed, unsupported or ambiguous identifiers. Do not repair ambiguous fragments with a model, reinterpret invalid direct input as discovery or contact an arbitrary submitted host. Resolve supported targets through their configured provider installations, using only equivalences declared by the provider adapter. Ambiguous installation binding is a diagnostic rather than an implicit choice.

After batch-form validation, target-specific parsing, access, resolution and evidence failures do not suppress independent valid targets. A failure affecting shared authority or owner safety blocks its affected scope explicitly; a batch is not a transaction that automatically starts or rolls back every PR. Acceptance of the submission is distinct from complete evidence, pending confirmation, admission or reviewer execution.

#### Canonical identity and duplicate handling

Use TP8's provider-qualified identity: platform, configured installation, canonical repository ID and provider PR ID. Keep each submitted entry mapped to its canonical target and candidate/action/cycle where available. Aliases and duplicates within a submission reference one canonical item; they cannot allocate multiple reviewer batches. Titles, branch names and clone URLs are attributes rather than proof of target equality.

Check equivalent pending/admitted work when creating a pending action and again at admission. Batch-local deduplication alone cannot prevent races between separate submissions. Identity/action/admission transitions must preserve single ownership without holding workflow locks across provider, model or output waits. Equality of a PR target is separate from equality of its full candidate/admitted material, including comparison/source, required evidence, bundle, reviewer count, execution settings and applicable admission policy. Coalescing must preserve the requested direct-intake policy; a direct request cannot inherit discovery-only confirmation/revalidation checks from an existing action or cycle. If compatible reuse cannot preserve that policy, expose an explicit conflict/direct-origin proposal under the successor contract rather than silently changing existing ownership or admitting another review.

#### Confirmation, direct origin and changed material

Support first-time targets without requiring previous findings or a completed cycle. After resolving the rules under I6, a valid candidate exposes its own pending start action bound to the exact provider-qualified target, immutable comparison/source/evidence and relevant bundle/execution configuration. Listing or submitting a target does not confirm it; the coordinator model cannot supply operator approval. Consume actions through TP12's identity/state validation and authoritative reread.

Represent direct/discovery intake origin as an explicit typed value, separate from whether work is a repeat or a new generation. Preserve it through rereads, revalidation, changed-material reproposal, admission, dispatch and recovery. Direct origin bypasses discovery age/review-window/author selection throughout those paths. It does not waive identity/access checks or evidence integrity. Do not treat discovery repository selection as an authorization boundary without an explicit review-scope policy.

Changed admitted material invalidates an old pending start action and never edits an admitted cycle. Prepare separately identified successor material and validate its exact admission authority: a new explicit confirmation, or T15's live same-PR/session grant with verified PR-change evidence. Never copy an earlier exact-cycle confirmation to claim the operator approved a later snapshot. Stale or incomparable evidence has an explicit diagnostic; a different digest alone is not proof of authoritative new material.

#### Pending, active and completed targets

| Existing state | Disposition |
| --- | --- |
| **Equivalent candidate awaiting confirmation** | Reference its existing pending action only when the bound intake/admission policy is compatible; otherwise apply the direct-origin proposal/conflict rule above. Do not present two independently consumable start actions for the same candidate. |
| **Equivalent full material already admitted/active** | Reference the existing cycle/status; do not allocate another N runs. A new command correlation ID alone does not request another review. |
| **Material differs from pending or admitted work** | Resolve the difference, prepare valid successor material and apply explicit confirmation or T15 authority. Do not edit admitted input in place or supersede existing work merely because the target was resubmitted. |
| **Previously reviewed target** | Recheck current PR commits/discussion under T15. Verified new material may use a live follow-up grant; unchanged explicit revisits report that status and ask whether to run fresh reviewers. Unknown freshness cannot become unchanged. No legacy findings-only prerequisite applies. |

A successor leaves existing admitted work intact until the new candidate is authorized and revalidated, and replacement/admission is settled through the lifecycle/fencing contract. Authorization is explicit confirmation or the applicable T15 grant/change proof. A declined or invalid successor cannot itself cancel the existing review. Supersession ordering, partial failure and recovery must be reconciled with OQ2 before implementation; this is a requirement, not current implementation evidence.

#### Busy submission, scheduling and completion

The TUI and retained headless session accept submissions and process status/actions while review work runs. Expose intake accepted, resolving, awaiting clarification, awaiting confirmation, admitted/queued, deferred and terminal dispositions through TP12. Deterministic parsing, outcome accounting and pending-action processing do not each consume a coordinator model turn. Coordinator steering remains TP5's separate session-wide queue.

Each confirmed PR independently enters TP11's complete-N durable admission and FIFO reviewer lanes when real capacity permits. A batch groups requested targets and their outcomes; it adds no global barrier across PRs and no new numerical capacity/token budget. Rejecting, declining or failing one target cannot implicitly cancel another admitted review. Cancelling an intake item is distinct from cancelling an admitted cycle and follows TP6's ownership rules for any outstanding work.

Every admitted PR follows TP10/TP11: all required evaluations precede convergence, with explicit unconverged terminal reports if that barrier cannot be met. Retrieve each exact frozen result and acknowledge its local no-op separately. Batch status/display cannot acknowledge undisplayed, future or different results or reinterpret a historical receipt.

#### Implementation consequences

Keep a submission's direct origin separate from the reason a later generation becomes eligible. Never convert a changed explicit request into a discovery scan. Reject an unbound confirmation. Revalidate before replacing admitted work.

Qualify identities with the provider and installation before deduplicating or looking up history. Preserve the order of submitted references and surface conflicting mappings. Release workflow locks before waiting for an operator.

### T14 — Mixed-provider submissions: A selected

**A — Accept references from several providers in one batch.** Resolve each PR under its own installation and access scope. Each PR needs its own admissible evidence, authority and reviewer assignments.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Allow multiple providers in one batch (selected)** | A single target list may contain identifiers and URLs for different Git hosts. Resolve and report each canonical item through its bound provider installation. | One request can span the operator's targets. The batch must preserve provider-specific access, evidence and per-item outcomes. | One provider's access failure cannot be reported as success or contaminate another provider's credentials/provenance. Failures still block the scope whose authority or ownership cannot be established. |
| **B — One provider per batch (not selected)** | Reject a mixed list before resolving any entries. | Simpler batch validation. | Forces the caller to split the request and correlate separate responses. |

**Remaining detailed contracts:** T15/TP14/T16A, TP15/T17A, TP16/T18A, TP17/T19A and TP18/T20A fix continuation, checking, eligibility and acknowledgement policy. Provider/configuration/cutover mechanics remain OQ2/OQ3 work, with exact wire/storage schemas under OQ4/OQ6.

### T15 — Review continuity and follow-up authorization

Initial PR confirmation also authorizes automatic follow-up reviews for that provider-qualified PR during the same coordinator session when freshness checks verify changed PR material. Recheck commits and discussion, including replies, rather than assuming a previously reviewed PR is unchanged. An explicit revisit that verifies no change communicates that result and asks whether the operator wants a fresh review. The coordinator conversation continues; the general review skill defines follow-up assessment.

Initial confirmation, fresh review of an unchanged PR and acknowledgement of a displayed result are distinct decisions. None authorises remote publication.

### TP14 — Follow-up evidence, authority and review method

A follow-up depends on verified change, current authority and a new immutable admission. T16A specifies when to check. TP15–TP18 define eligibility and acknowledgement. TP23 governs migration.

#### Freshness observations and the unchanged response

Use the latest qualifying completed harness review, when available, as the named historical assessment baseline, retaining its exact cycle/result and admitted PR evidence. Separately identify the authoritative admitted/frontier pin used for current change, grant and deduplication proof. The first cycle may still be running or may have failed: report absent completed history honestly, but do not block a verified follow-up solely for that absence when a valid grant and admitted comparison pin exist. Converged incomplete assessments keep their findings/gaps. Apply TP13 pending/active and current-generation rules first; an older result cannot hide a newer active, failed or unconverged cycle. Terminal execution alone is not completed convergence.

On a supported recheck, acquire authoritative current comparison/source facts and the complete supported PR discussion inventory across authors, including replies and reported edits/removals/thread-state changes. Compare stable identities/content and meaningful versions against the named comparison pin, separately retaining historical review comparisons where available. Equal source SHA, unchanged comment count, a new read timestamp or a filtered conversation subset cannot establish that the PR is unchanged. Exhaust pagination and validate completeness/consistency; provider-specific observation/version guarantees remain part of OQ3.

Represent PR freshness separately from review-profile compatibility. Report verified PR changes, verified unchanged material, or inability to verify, with the baseline, observation scope/as-of time, source references and gaps. New code/comparison or discussion can establish a positive change while other missing evidence still prevents admission. A model, skill-bundle, reviewer-count or execution-setting change alone must not be reported as a PR change or trigger automatic authority. Compare those contract identities separately under OQ2.

An explicit revisit with verified unchanged PR material says no change was found against the named review as of the check and asks whether to run fresh reviewers anyway. One immutable pending start action can be that question and normal confirmation; no extra request-then-confirm hop is needed. A user answer binds its exact candidate/profile and is revalidated before admission. New material during that wait invalidates the action; use the proper new authority/revalidation path, never reinterpret an old answer as approval of arbitrary later input.

Missing required comparison evidence, incomplete/unauthorized/truncated reads or inconsistent versions cannot become an unchanged claim. Distinguish missing historical coverage from missing proof of a new change; one does not automatically imply the other. Keep prior results explicitly historical and expose each verification gap. A current-state comparison is not proof that no transient activity ever occurred between observations. This adds neither an arbitrary cached-result expiry nor a new review score.

#### Session authority and exact cycle admission

The initial confirmation presents the PR and discloses that verified changes may start follow-ups while this coordinator session remains open. Record a typed follow-up grant bound to the real confirming action, operator/owner session, provider-qualified target and applicable admitted profile/configuration. It lives outside replaceable model context. Submission, steering/model text, result display, final acknowledgement or an old confirmation from another session cannot create or restore it. Do not silently widen its provider principal, review scope, bundle/capability or execution configuration.

Use distinct typed admission-authority variants for an exact operator confirmation and a verified changed-follow-up grant. An automatic cycle records its actual grant/change proof and newly validated immutable inputs; it does not copy an old confirmation or claim that a new operator response occurred. Recheck the grant and control/freshness fences at admission, then durably register the full N assignment batch and ordinary one-shot run claims. Unknown freshness, configuration incompatibility or missing authority is an explicit blocked/deferred disposition, not an exception inferred by a model.

Grant validity ends with its coordinator session; durable audit/history does not reactivate it after owner loss. Keep authorization records for already admitted cycles distinct from permission to admit future ones under a new session. Status exposes whether follow-ups are active, and an operator action can stop future automatic admissions separately from cancelling an admitted cycle. Operator stop/cancel also prevents automatic restart of its affected scope until explicitly reauthorized. Preserve T3A's protected compaction and TP6 cleanup/fencing; internal supersession or provider failure must not be mistaken for new operator consent.

Maintain an admission/consumption frontier in addition to the completed-review baseline. If completed A is followed by changed material B and B's cycle fails, subsequent observations of B still differ from A but cannot automatically create another cycle for B. Return B's actual disposition. Equivalent pending/active work coalesces; only genuinely new verified PR material can qualify separately. A grant authorizes changed-input work, not repeated attempts on consumed inputs. Exact retries return their recorded disposition when available, otherwise TP12's explicit unknown/expired outcome without execution.

Every authorized follow-up gets a newer immutable cycle, fresh complete-N assignments/sessions/attempts and private working contexts. Old evaluations cannot count toward its quorum. Do not patch active inputs, replay consumed runs or supersede work merely because a check ran. I10 defines successor ordering. Apply TP15 to lifecycle eligibility, TP23 to recovery and I11 to initial retry and capacity settings.

#### General review skill and a continuing conversation

Extend the bundled shared review method with follow-up assessment: verify requested fixes against the new pin; assess substantive replies and remaining questions; retain unresolved/blocked findings; investigate regressions and new issues; and account for prior items with evidence-backed dispositions. Preserve applicable source-profile categories and prior-finding requirements, including prior disputed/withdrawn status and the evidence required to reopen a rejected claim. A reply claiming a fix, a resolved-thread marker or a commit message is evidence to verify, not proof that a defect or required check was resolved.

Keep attributed prior cycle/result/finding identities, relevant discussion and reconciliation evidence in canonical history, accessible through declared evidence capabilities. Expose prior frozen combined results rather than other reviewers' private handles. The coordinator continues its conversation using that history and current recheck facts; compaction retains continuity references/obligations while authoritative history stays outside the transcript. Re-display creates no new assessment or acknowledgement; TP18/T20A persist each explicit identity-bound no-op decision. Exact format conversion and receipt storage remain OQ2/OQ6 work.

Preserve T11's independence rules when staging follow-up context. Inventory supplied prior findings/discussion before discovery in application/coordinator-owned evidence, but do not expose findings-bearing history or quoted conclusions to a required independent raw-input phase. After that required work, the same configured private runs can reconcile history and replies. If adequate independent inputs or risk-check freshness cannot be established, record incomplete assurance; a new session ID is not proof of independence. This timing/ownership adaptation belongs explicitly in TP9's source mapping.

Follow-up focus augments each reviewer's required full assessment, falsification, categories and saturation; it does not reduce N or add supplemental runs. The coordinator may discuss prior frozen results while current reviewers work, but application delivery of current-cycle private reports to model context waits for all N evaluations. Operator-pasted review claims remain attributed assertions; they cannot establish accepted-report provenance or satisfy that barrier. Continuing conversation cannot commit subset synthesis or modify an earlier frozen aggregate. Skill instructions define the method; the harness enforces evidence acquisition, grant validation, admission and control.

#### Verification cases

A revision hash alone misses new replies and edited discussions. Test equal commits with changed comments, a deleted reply, conflicting observations, a changed target branch and a failed final page. Unknown evidence cannot support an unchanged result.

Preserve newer-generation ownership, exact historical results and the last accepted observation. Verify that replayed events or late reports cannot start duplicate cycles or replace a newer result. Test loss of the active session's follow-up authority at restart.

### T16 — Initiating additional follow-up checks: A selected

**A — Check on explicit revisit/instruction.** Preserve mandatory admission/dispatch/finalization/lifecycle revalidation; genuine changes found there still use T15/TP14's authority and fencing predicates. Additional follow-up checks require an explicit revisit/instruction. B remains a considered alternative, not a periodic watcher in this MVP. Existing discovery scheduling remains a separate workflow; it cannot silently become a tracked-PR follow-up watcher.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Check on explicit revisit/instruction (selected)** | A new request to revisit a PR or check its follow-ups initiates a freshness check in the foreground owner, alongside mandatory workflow revalidation. Verified changes can then start an authorized follow-up automatically. | No periodic follow-up provider reads while idle; the operator/caller decides when to revisit. | External commits/replies may remain unnoticed until a request or mandatory workflow check. An open conversation alone does not supply continuous monitoring. |
| **B — Periodic foreground checks plus explicit requests (not selected)** | While the owner session and target grant remain active, periodically recheck tracked PRs as well as handling explicit revisits. Verified changes enter normal follow-up admission. | Detects external follow-ups without another user request, with ongoing provider I/O and additional scheduling/backoff state. | No real-time guarantee or work after owner exit. Interval/backoff/error behavior would need design. Coalesce unchanged status; a periodic no-change observation does not repeatedly ask for an unsolicited fresh review. |

Freshness acquisition/comparison uses Python-backed provider/evidence services. No model turn is required merely to read status or compare versions/digests. Report safe progress and blockers through both interfaces; keep tool granularity, complete evidence and later measurement goals unchanged. This selects no detached service, webhook or direct reviewer steering. TP15/T17A, TP16/T18A and TP17/T19A fix eligibility; TP18/T20A fix durable acknowledgement. Exact provider guarantees, migration and storage schemas remain explicit design work.

### TP15 — Provider lifecycle observations and review admission

Admit new cycles only for open, settled and reviewable PRs under T17A. Keep provider state, new admission and treatment of already admitted work distinct. A session grant never changes the actual state of a PR.

#### Interpret provider facts explicitly

Keep resource availability separate from PR lifecycle. An accessible resource can represent a closed PR, and an inaccessible one supplies no proof of closure. Map host-specific observations to typed dispositions while retaining original values and version evidence.

For settled nonterminal admission, require a supported reviewable state and a stable, complete provider comparison. A merge conflict does not by itself prohibit a source review when that comparison remains well defined. A merge in progress, unknown/unmapped state, inaccessible resource or inconsistent observation cannot silently become an eligible open PR. Return an explicit defer/unavailable/ineligible reason as appropriate; missing access is not proof of deletion. Exact provider mappings and installation guarantees remain OQ3 work.

Discovery and direct new admission require eligible open/reviewable states under T17A. Direct requests receive target-specific lifecycle diagnostics; no fallback discovery or model-manufactured state is allowed. Reading retained results/status and continuing the coordinator conversation remain separate from permission to execute a new review. A lifecycle exclusion is not a clean assessment or a finding that earlier issues were fixed.

#### Terminal observations, admitted work and reopening

Under selected T17A, a merged/closed/declined observation prevents new review admission, including changed-follow-up admission. Preserve the observed state, conversation, prior findings and properly attributed historical results; a live grant does not override ineligibility. T17B's terminal historical execution is a considered alternative, not a supported path in this MVP.

Already admitted work may finish after a merge only when reliable evidence proves that the merge contained the exact reviewed source. Interrupt on closure or changed or unknown merge source. Keep historical findings accessible under their original identities. Finishing a task alone cannot establish that its review still applies.

A provider-supported reopen requires authoritative newer lifecycle/observation evidence and settlement of applicable terminal fences. Do not revive a retired cycle, consumed run or old coverage merely because source SHA is equal. Recheck candidate material, selected lifecycle policy, live grant or explicit confirmation, duplicate/consumption frontier and full-N admission. Unknown ordering or an unsupported reopen remains an explicit gap. An observation can make a target eligible again without changing the historical identity or authority recorded for its earlier cycle.

#### Deferred historical-review alternative

T17B would require an explicit historical admission/evidence/presentation mode, exact provider PR comparison/source/discussion, compatible authority and full-N review. Current branch tips, guessed merge commits or a single open/closed flag could not substitute for that contract. No such mode is implemented by this MVP; retaining prior results does not enable new terminal-state assessments.

#### Verification cases

Use one interpretation of provider states across discovery, direct intake, tracking, dispatch and recovery. Distinguish a state that warrants continued observation from one that permits a new review.

Implementation verification must cover stable open/conflicted input; a transition during confirmation/admission; merging/unknown/unavailable observations; terminal direct-request rejection; matched-source drain versus changed-source/closed interruption; authoritative reopen without replay; and blocking new terminal follow-ups.

### T17 — Reviewable PR lifecycle states: A selected

**A — Admit only open/reviewable PRs.** Terminal observations block new initial/follow-up cycles. Coordinator conversation, status and retained results remain available under their access rules, while already admitted work follows TP15's separate drain/interruption/fencing policy. B is retained below as a considered alternative.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Admit only open/reviewable PRs (selected)** | New initial and follow-up cycles require a supported settled open/reviewable state. Terminal requests return an explicit lifecycle outcome; retained results and conversation stay available under their access rules. | Keeps new review execution focused on active PRs and preserves the existing terminal-admission boundary. | A comment added after merge/closure cannot start a new review in this MVP. Already admitted work still follows the separate drain/interruption/fencing rules above; reopening never revives old runs. |
| **B — Also allow historical terminal reviews (not selected)** | Keep discovery open/reviewable-only. Explicitly targeted merged or closed/declined PRs may receive separately pinned historical reviews when the required comparison/source/discussion is provable. Compatible scoped grants can also authorize changed terminal follow-ups. | Supports post-merge/closure investigation and conversation follow-ups, with a larger evidence/admission/proof surface. | Unsupported historical evidence is an explicit failure, never a moving-branch fallback. Initial terminal requests need confirmation; grants do not waive profile, control, deduplication or full-N requirements. |

T16A combines explicit checks with mandatory workflow revalidation. Each provider must establish whether reopening is possible and what evidence can prove it.

### TP16 — Title-based exclusions and review selection

A deployment can configure prefixes to exclude classes of automated changes. Where this rule is configured, apply it consistently to discovery, direct requests and follow-ups. Do not assume any reserved project name or default prefix.

#### Preserve facts and make policy explicit

For literal matching, compare the unmodified title with the configured prefix, case sensitively and from the first character. A leading space, different case or marker embedded later does not match. Test the exact rule declared by the profile.

Keep the title and its version as provider evidence. Classify it in application policy. A matching title does not authenticate the author or prove provenance.

Discovery, direct and follow-up admission exclude matching titles under T18A. Direct resolution returns the actual target/title and exclusion outcome rather than hiding the PR as absent or starting discovery. Explicit target intent and existing grants do not override this rule. Other permitted cycles still need normal authority, complete evidence, T17A eligibility and full-N admission/convergence.

#### Pending actions, title edits and confirmed continuity

A title edit changes observed candidate material and cannot be hidden behind a pending confirmation. Revalidate it with the authoritative resource observation, separately from Git source-ref ordering. Under selected T18A, a newly matching title makes new admission ineligible and follows applicable exclusion/interruption fences, including confirmed work originally selected through discovery.

If an unconfirmed candidate becomes excluded before valid initial admission, invalidate/refresh its action and explain the outcome. A direct resubmission remains excluded while the marker matches. Do not silently relabel discovery origin, treat an old answer as an override or leave two independently consumable actions for the same material. Other eligible items in a mixed batch remain independent under TP13.

Already admitted input stays immutable. Preserve applicable tracking exclusion, interruption, cleanup and frontier behavior when a title becomes excluded. Carry T18A through acquisition, revalidation, dispatch, tracking and recovery, rather than letting a later path accidentally bypass it. Compatible grants cannot silently change policy when code/configuration changes.

Stale/conflicting title observations cannot remove an exclusion. Removing the prefix cannot revive a retired/interrupted cycle, replay consumed runs or restore old coverage. Evaluate current authoritative material, selected policy, authority and consumption frontier for any new work. A classifier/configuration change alone is not verified PR change permitting automatic follow-up. Conversation, retained findings and historical status remain available under their existing access/provenance rules, even when execution is excluded.

#### Verification cases

Check that all admission and revalidation paths apply the same active policy to the same authoritative title.

Implementation verification must cover exact/leading-space/lowercase/embedded prefixes; exclusion of a first-time explicitly requested matching PR; a candidate renamed before confirmation; confirmed discovery/direct work renamed during execution; stale/conflicting title observations; marker removal without run revival; and excluded follow-up admission.

### T18 — Scope of title exclusions (A selected)

**A — Apply configured exclusions throughout review.** A named target receives an explicit exclusion outcome. New and continuing work remain subject to policy even when the request bypasses discovery filters.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Retain exclusion throughout review policy (selected)** | Matching titles are excluded from discovery, direct and follow-up admission. Preserve applicable exclusion interruption/fencing for active work. | Keeps the current exclusion boundary across review paths. | An explicit request cannot review an otherwise eligible matching PR. Title changes must be revalidated; retained discussion/history remains distinct from permission to execute. |
| **B — Use exclusion only for discovery selection (not selected)** | Discovery skips matching titles. Explicit direct requests and already confirmed same-PR continuity, including confirmed discovery work, are not blocked solely by that title. | Allows deliberate review of matching dependency/automation-style PRs without adding them to discovery. | Pending discovery candidates cannot silently become direct requests. Classification is not erased, and other lifecycle/access/evidence/authority/consumption requirements remain mandatory. |

The selected policy changes neither classifier spelling/case semantics nor repository access scope and adds no automatic polling. A matching title remains a selection fact rather than a trusted identity or domain-review instruction.

### TP17 — Repository selection, review scope and source acquisition

The configured repository list also limits PR-owning target repositories for every new initial/follow-up admission under T19A. Keep discovery selection, operator review policy, installation binding and actual resource permissions distinct. Neither membership, a local state namespace nor a model assertion proves provider permission. The selected policy belongs to candidate/grant compatibility; exact provider/resource boundaries remain OQ3 contracts.

#### Resolve a named target without broadening access

Resolve only the submitted PR through its supported preconfigured installation/principal. A bounded metadata point read may be necessary to establish the owning canonical repository before applying T19, particularly for an opaque identifier. An admission list must not be described as a guarantee that no metadata outside it was read. Once identity is known, enforce the selected target policy before complete source hydration/model review; outside-scope and inaccessible are distinct diagnostics.

Keep provider credentials/permissions and installation/resource limits separate from enumeration selectors. T19A adds no installations, hosts, authentication scopes, credential discovery or broad scans, and does not turn a selector into a provider permission. Resolve unknown/ambiguous installation or resource-scope binding before admission. Verify each host’s resource boundaries under OQ3. Repository membership alone cannot establish them. T19B's outside-list target path is an unselected alternative.

Use the provider-qualified canonical PR-owning repository identity for the target membership decision. Repository names, paths, clone URLs and branch labels are attributes. Accept renamed/moved aliases only through provider-validated identity within the permitted installation; an arbitrary redirect or submitted clone URL cannot choose a new credential context. Preserve TP13's ordered item outcomes and compatible duplicate handling across mixed-provider batches.

#### Source material is a separate declared acquisition dependency

Record the repositories and exact objects needed for the provider's actual PR comparison, including distinct fork-source or baseline repositories where applicable. These are acquisition dependencies of the named review, not additional PR review targets. Target-list membership alone neither authorizes arbitrary source browsing nor permits omitting required comparison content. Validate each declared dependency against installation/principal/resource access and the admitted evidence capabilities; unavailable required material remains an explicit acquisition gap.

For any permitted dynamically resolved repository, construct source descriptors from validated provider facts and admitted Git identities, not free-form model/user clone URLs. Bind cache/mirror identity and provenance to canonical installation/repository identity rather than display name. Use the existing app-managed immutable Git boundary; no moving-branch fallback, global Git configuration mutation or automatic persistence into the operator's repository list follows from submitting a PR.

Verify cross-repository access separately for each supported installation. A fork or source repository needed for the admitted comparison does not automatically become a review target.

#### Policy, confirmation and follow-up continuity

Under selected T19A, every new initial/follow-up cycle requires the PR-owning canonical repository to remain listed. An explicit outside-list request receives the scope diagnostic after necessary identity resolution; a session grant cannot override it. Discovery remains limited to listed repositories. Direct intake cannot add the target to discovery or rewrite configuration to make itself eligible.

A permitted target must also pass lifecycle, exclusion, authority and evidence checks. Follow the same all-reviewer and local acknowledgement policy on every host. Repository inclusion cannot establish domain ownership, and direct intake bypasses only the stated discovery filters.

Pin T19A and the relevant configuration with the candidate and grant. Widening the list cannot confirm a PR. Removing a repository blocks discovery and new admissions there, including follow-ups. Q55B preserves an eligible, durably admitted cycle under I5. Recheck account, access, evidence and policy changes. A list edit alone is neither a PR change nor a cancellation. An explicit empty list selects nothing. Missing or invalid configuration is an error.

#### Verification cases

Bind each listed repository to the validated host installation and canonical identity. A display name or clone URL alone can be ambiguous. Resolve aliases only when authoritative evidence proves equivalence.

Implementation verification must cover in-list admission/outside-list rejection; bounded resolution followed by exclusion; unknown or redirected installations; canonical rename/alias collisions; empty discovery/admission sets; same target under a changed scope policy; source/fork dependencies distinct from target membership; missing required source; and mixed-batch scope failures.

### T19 — Repository-list scope: A selected

**A — The list also bounds review admission.** Every new initial/follow-up cycle requires the PR-owning canonical repository to be listed. Explicit outside-list targets receive a scope diagnostic; existing grants cannot override that policy. Source dependencies and bounded metadata resolution retain their separate checks. B remains a considered alternative.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — List also bounds review admission (selected)** | Discovery and every new initial/follow-up cycle require the PR-owning canonical repository to be listed. Explicit outside-list targets receive a scope diagnostic. | Keeps a configured target-repository boundary across intake paths. | A permitted provider account alone cannot admit an outside-list target. Source dependencies and metadata resolution still need their separate validation; the list is not proof of network-level isolation. |
| **B — List bounds discovery only (not selected)** | Discovery uses the configured list. Explicit outside-list PRs may reach normal confirmation when canonical identity, preconfigured installation/principal, resource access and complete evidence are validated. Confirmed continuity follows the same scope policy. | Supports ad hoc named reviews without editing the discovery inventory. | Requires dynamic source resolution and provenance; no broad scans, credential/host discovery, automatic inventory additions or access-policy bypass. All lifecycle, title exclusion, authority and consumption checks remain. |

The selected path preserves direct no-discovery resolution and T16A checking mode. It does not make discovery selectors into provider permissions or widen a grant to another PR/repository.

### TP18 — Explicit result acknowledgement and legacy receipts

T20A preserves the exact decision across restarts. Presentation, workflow completion and operator acknowledgement are separate facts. Acknowledgement never changes findings, review authority or the prohibition on remote writes.

#### Exact-result decision and retained access

Offer a typed pending acknowledgement action for one legitimately converged result, including complete or incomplete assessment and findings or no findings. Bind it to the provider-qualified target, cycle, versioned frozen-result/content contract, allowed no-op decision and expected action state. Include the baseline/lifecycle context needed to distinguish a current result from a historical one. Unconverged terminal report collections retain their separate display/receipt type; acknowledging their display cannot imply that TP10 convergence occurred.

The operator explicitly responds through the TUI or a headless client relaying an authorized decision. Writing output, flushing a stream, reading status/results, exposing an action, unbound `yes`, model narration or merely possessing a result ID does not acknowledge it. Record the decision provenance actually established by the interface: operator/owner context, action and session/client origin, exact subject and decision time. Do not equate transport delivery with proof that a person read or agreed with the result.

The acknowledgement confirms only the local no-op. It publishes nothing, approves no code, clears no proof gaps, starts no review and creates no follow-up grant. Every newly frozen result needs its own binding even if finding text matches an earlier cycle. Waiting for the decision is application pending-action state rather than a blocked reviewer/coordinator worker; it cannot consume reviewer lanes or itself stop otherwise authorized follow-up admission. Pending/historical result status remains explicit as the conversation continues.

Later commits, discussion, lifecycle transitions or another cycle do not rewrite a frozen result. Provide exact retained-result access with applicable operator/installation identity, integrity and provenance checks, separately from current-PR coverage. Historical acknowledgement may be offered only as an explicitly historical action for that exact result; it cannot clear a newer result's pending action or claim current coverage. If an earlier current-result action no longer matches its expected workflow state, return the TP12 stale-action outcome rather than silently retarget it. Missing/corrupt or mismatched retained material cannot be acknowledged by guess.

An unavailable acknowledgement record does not require rerunning reviewers. The operator can inspect an accessible retained result and answer a new valid action under T20A. No acknowledgement or retained-history read can bypass T17A/T18A/T19A for new review admission. Replaying a known prior receipt creates no new assessment or operator authority.

#### Commit, output loss and restart

Validate the expected action and exact result, then atomically consume/record the decision in authoritative durable state before reporting success. Failed/unproven persistence cannot return durable success. T20B's session-only transition is an unselected alternative. Keep workflow locks out of output waits.

Retries of the same action return the known disposition when available and never execute a different action; mismatched/stale decisions have explicit conflict/status outcomes. Lost output can leave the caller uncertain after a successful commit. Query authoritative result/action state before retrying; when evidence is unavailable, return TP12's explicit unknown/expired outcome rather than inventing acknowledgement or indefinite receipt retention. A successful process exit is not itself a result acknowledgement.

The acknowledgement predicate uses T20A's explicit semantic records rather than incidental command/audit/output logs. Recovery cannot depend on the caller remembering an event or on a result remaining in an unpresented queue. Exact retention periods and storage schemas remain implementation/cutover work, without a promise to reconstruct deleted or corrupt evidence.

#### Legacy records and source consequences

If an older installation recorded only presentation or delivery, preserve that narrower meaning. Show a decision as unknown when there is no reliable record that the operator made it.

Preserve legacy receipt meaning and provenance rather than renaming/backfilling presented or terminal-output records as acknowledged. Legacy results remain inspectable under their original contract; migration cannot invent newer completeness/proof attestations or user consent. If an operator acknowledges a retained legacy result, the action must name the actual historical result/contract rather than silently upgrading it. Exact supported format conversion and state migration remain OQ2 work.

Verify that acknowledgement survives restart independently of output delivery and that an old receipt never approves a later version of the same comment or review.

Implementation verification must cover explicit decisions for findings/no-findings and complete/incomplete convergence; unconverged display separation; output sent without a decision; action/result mismatch; duplicate decisions and lost replies; failed/unknown writes; historical acknowledgement after a later cycle without clearing its action; and durable recovery across restart. Legacy presentation/completion/audit records must never satisfy the new acknowledgement predicate by themselves.

### T20 — No-op acknowledgement retention: A selected

**A — Durable explicit acknowledgement.** Persist actual decisions with exact result binding and established provenance. Later sessions recover them while valid evidence remains retained; restart alone does not require another prompt or review. B remains a considered alternative.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Durable explicit acknowledgement (selected)** | Persist the actual decision, established actor/session/action provenance and exact result binding with retained review state. Later sessions can recover the acknowledgement while its valid evidence remains retained. | Preserves explicit acknowledgement across owner restarts and avoids asking again solely because the session ended. Requires storage, atomicity and recovery/cutover support. | Failed durable writes cannot report success. No global forever-receipt or deleted/corrupt-state reconstruction guarantee; legacy display receipts cannot supply missing consent. |
| **B — Current-session acknowledgement (not selected)** | Keep the semantic acknowledgement in the current coordinator session. Durable review results remain available, but a new session reports no acknowledgement in that session and/or unavailable prior acknowledgement evidence. | Keeps the decision state session-scoped, with repeat acknowledgement possible after restart. | Never report that the operator never acknowledged historically. Audit logs cannot silently become the semantic store; expired acknowledgement does not authorize or require another review. |

The selected policy preserves exact-result local no-op acknowledgement without new assessment. It chooses no numerical retention period, changes neither session-only steering nor follow-up grants, and does not turn acknowledgement into review/code approval.

### TP19 — Model-turn attempts, response acceptance and local cancellation

T21B permits bounded replay of an uncertain request. A retry uses the same retained input and run authority. Request deadlines and retry policy are independent of total review cost. TP7 and TP27 define authentication and renewal.

#### Run, turn and attempt identity

Keep three typed identities distinct: the durably admitted agent run; a logical model turn bound to its committed private context generation, profile, tool/output contracts and source/bundle; and each physical request attempt made for that turn. The loop retains an immutable request snapshot while an attempt is active. Record safe correlation, dispatch/termination evidence and available provider identifiers without storing credentials or reasoning content in operational progress.

Model retries remain inside that same admitted run. They cannot create a new reviewer assignment, session, cycle or replacement pass, and cannot reopen a consumed run after owner loss. Coordinator calls and compaction calls use the same request-policy principles while retaining their separate role/phase ownership. A provider request/response identifier is correlation evidence, not application authority.

Normalize outcomes with explicit evidence: a request proven not dispatched; a received provider error; a received model response requiring validation; an indeterminate outcome after possible dispatch; cancellation/deadline; and local protocol/persistence failure. A known HTTP error response is not proof that no remote generation occurred. Generic connection/timeout exceptions cannot establish non-send. Keep retry advice separate from execution certainty, and fail invalid configuration/credentials or unsupported capabilities explicitly rather than silently switching models, effort or principals.

#### One retry owner and bounded execution

The harness owns the retry decision. Configure the SDK retry budget off and verify the selected SDK/authentication/HTTP transport does not introduce untracked generating sends through refresh, redirects or middleware. Where a supported lower layer can resend, prevent that behavior or incorporate every such send into the same declared attempt policy. If the integration cannot honor that contract, report it as unsupported rather than claim control from a single configuration flag. This chooses no new authentication mechanism or SDK instrumentation API.

Retry only cases permitted by the typed policy and backend evidence, including T21B's explicit uncertain-outcome allowance. Distinguish temporary throttling from authentication, invalid-request, unavailable-model or quota/spend failures; a status code alone is insufficient. Honor applicable provider retry timing without holding workflow locks. Per-operation attempts/backoff and the overall request/phase deadline must be finite/configured; an attempt timeout cannot silently restart the enclosing deadline. I11 gives the initial attempt and deadline settings. T21B authorizes neither unlimited retry, overlapping hedged calls nor a fresh run to evade failure.

Before a retry, recheck local ownership, cancellation/deadline and context/attempt fences under the phase's cancellation policy. Pending normal stop is deferred within T3A's protected compaction episode; it does not itself block that episode's eligible retries or acceptance. Ownership loss, expired deadlines and superseded attempts remain fences. Settle the prior local operation/cleanup and retire its acceptance eligibility before dispatching another attempt; remote completion may remain unknown. Do not release capacity merely because one waiter timed out while owned local work remains active. Safe status/input stay responsive under TP4/TP6.

#### Acceptance, tools and context changes

Accept at most one validated output candidate for the still-current logical turn, from its designated eligible attempt. Serialize that decision with cancellation, deadline and context-generation transitions. Discard/fence late, superseded or mismatched outputs before they can alter context, dispatch tools or count as a report. A successful HTTP exchange or completed response still is not TP10's accepted final reviewer evaluation.

No tool executes from a partial, invalid, discarded or unaccepted candidate. Bind accepted calls/results to their run/turn/output identities and preserve application dispatch accounting so replayed output does not invoke them twice. Provider call IDs supply correlation rather than an exactly-once effect guarantee. Once response/tool results have committed, continue from them instead of replaying the earlier turn to recover a later failure. Read-only MVP tools and their existing permission/pin validation remain unchanged.

A retry reuses the same immutable logical request snapshot; it cannot append steering, results or history again. Applying steering, compaction, profile/tool changes or different evidence requires the appropriate context/turn transition, not a disguised retry. Preserve B1–B5: steering remains queued during an owned logical model step. An accepted/resolved step or separately authorized new work may reach a valid idle boundary; retire/fence its old turn before constructing changed-context work. That transition cannot reset exhausted retry/deadline policy or revive a failed/consumed run, and steering cannot supply replacement-reviewer admission. Later coordinator conversation remains possible under TP5. Do not add a steering point inside protected compaction or an unsettled tool step.

Received malformed, refused or incomplete output is distinct from losing an unknown response. Do not call automatic schema repair, truncation recovery or another investigative model step a transport retry. No such repair procedure is selected by T21. Keep the last valid committed context and explicit failure/gap state; invalid output cannot become a clean report. This does not remove TP7's normal tool-validation feedback: a structurally accepted call that fails argument, capability or evidence validation executes nothing and receives a correlated not-executed/error result in backend-valid form. Its ordinary next logical model step is distinct from replaying a network request or automatically repairing a malformed model response.

#### Stop, deadlines and uncertain remote execution

Outside protected compaction, local stop/cancel prevents another retry/tool step and fences unwanted late output while owned local cancellation/closure/cleanup settles. Record stop intent, local transport termination and any actually confirmed provider cancellation separately. Local coroutine cancellation does not prove upstream computation or billing stopped. During compaction, retries must fit its existing phase deadline; preserve T3A's protected exit and T5A's atomic replacement/failure semantics before applying pending stop or steering.

If the request ends without an accepted model result, retain its typed disposition and available identifiers. A reviewer execution failure supplies no evaluation toward the all-N barrier; unaffected runs/reviews retain their own ownership, and TP10 reports an unconverged collection when necessary. Do not auto-replace a consumed reviewer or use TP14 follow-up authority to retry the same PR material.

#### Adapter verification

Pin and verify the client library and the chosen API route. Confirm timeout behaviour, SDK retries, streaming termination and cancellation. Map retryable transport errors, server throttling, unsupported parameters, expired credentials and unavailable quota to distinct outcomes. A stream that ends after request transmission can leave the provider outcome unknown.

The adapter must report enough evidence to distinguish a proven non-send from an uncertain result. Treat retries as potentially billable. Keep the logical turn's frozen input and permit only one accepted response.

Implementation verification must cover proven non-send versus uncertain timeout, retryable rejection versus non-retryable configuration/quota, hidden lower-layer replay, duplicate/late outputs, cancellation racing acceptance, changed context before retry, committed tools followed by request failure, request/compaction deadlines, and unknown outcomes without new reviewer identities. No provider calls or model entitlement checks were performed during this design work.

### T21 — Indeterminate model-request outcome: B selected

**B — Permit bounded application replay.** Before output commits, an indeterminate request may be retried under TP19 while the same run remains owned, live and unfenced. Keep the logical request snapshot unchanged, allocate new attempt identities and retire prior acceptance eligibility. This can duplicate remote computation/charges and does not provide provider-side deduplication. A remains a considered alternative.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Stop without replaying an uncertain request (not selected)** | End the affected model step/agent work with its explicit unknown-provider-outcome disposition and retain the last committed context/identifiers. Do not repeat it automatically under another attempt or renamed turn. | Avoids deliberately initiating possible duplicate generation. A lost response can prevent an otherwise recoverable reviewer from supplying its required evaluation. | Remote completion/cost remains unknown. No empty success, automatic reviewer replacement or same-material follow-up retry; the cycle may remain unconverged. |
| **B — Permit bounded application replay (selected)** | While the same run remains live, owned and unfenced, allow policy-controlled retries of the unchanged logical turn with new attempt identities, retiring prior acceptance eligibility. | Can recover from lost responses, with possible duplicate remote generation/charges and different outputs. Requires explicit attempt/deadline/acceptance rules. | One local accepted result does not mean one provider computation. Stop/deadline follows TP19/T3A, including deferred normal stop during protected compaction. Committed output/tools, owner loss or changed context cannot be bypassed as replay. |

I11 sets initial attempt and deadline values. The retry policy adds no whole-review budget, automatic output repair, stored-response recovery or new provider implementation.

### TP20 — Request capacity and the basic compactor

T22 selects local estimates with feedback from normal response usage. T23B specifies guardrails for adjusting the estimate and T24B defines compatible state across restarts. Set the safety margin, output reserve, recent history length and deadlines for the verified backend.

#### One small boundary and one owner

The loop owns the capacity decision and context commit. Give the basic compactor an immutable input bound to the admitted run, role/pass, context generation, model profile, source pins and skill-bundle identity. The input includes the previous checkpoint, completed history selected for replacement, the fixed history cut and the frozen recent suffix as read-only context for continuity and pruning decisions. Include that suffix in compactor-request sizing. Return a structured candidate containing the checkpoint and any explicitly identified tool-body pruning proposals, or a typed failure. Only the loop can validate, rebuild and activate the replacement; the compactor cannot edit workflow state, steering receipts, source evidence or another agent's context.

Keep deterministic partitioning, validation, local estimation, calibration and request construction as pure application policy, with model invocation and response-usage extraction at backend boundaries. These responsibilities do not require a separate class/module for every term. The basic summarization call receives the selected material and checkpoint-output contract, without investigative repository tools or a new nested reviewer. If required material is unavailable, return an explicit gap/failure rather than ask the compactor to discover replacement evidence.

#### Capacity evidence and early triggering

Bind each sizing result to the exact token-relevant request projection, backend/model profile, estimator/adapter-contract versions and calibration revision. Distinguish a local estimate with its correction/margin, a validated actual input-count observation and unavailable/unsupported sizing as typed outcomes. Estimate canonical instructions, ordered retained items, opaque artifacts where supported, loaded guidance, tool definitions and output-schema configuration. An estimate must never be labelled an exact count. Identical immutable retries may reuse the raw local calculation, but must reapply the current compatible correction and recheck admission before dispatch. Changed input, schemas, guidance, artifacts or profile invalidate the corresponding raw sizing evidence.

Validate the configured backend's separate maximum input, maximum output and combined context constraints. Reserve one output allowance covering reasoning, visible output and applicable formatting; do not add reasoning a second time. Reasoning effort `max` does not predict consumption. Capacity settings limit an individual admissible request/exchange, without setting a cumulative token or model-turn allowance for a review. Unsupported or unverifiable model capabilities remain explicit integration blockers rather than permission to substitute a model.

Before another investigative model/tool exchange, check both the assembled request and sufficient conservative headroom for the next permitted complete exchange and a subsequent compaction request/output. Include the compactor's own instructions and checkpoint schema in that headroom. Bound model-facing tool-result construction and already-started parallel groups so their finite envelopes can be accounted for. These are request/result construction bounds, not permission to reduce the reviewer quorum or skip required source access. The future-growth allowance is conservative policy, not an exact prediction of future reasoning or tool output.

Trigger compaction at a complete-exchange boundary while its request can still be admitted. Estimate the assembled compactor request and the proposed resumed request as well. If the compactor request, mandatory instructions or an indivisible required exchange cannot fit, report a typed capacity failure; do not recursively compact the summarizer input, silently truncate it or send a known oversized request. Calibrated estimation cannot guarantee future growth or successful generation. Unexpected capacity rejection leaves an explicit failure, never a clean review.

Construct new tool results as focused finite envelopes with completeness/gap information and references to exact retained material. This initial construction is distinct from deleting an already-retained body: appending a bulk body and immediately replacing it is pruning, still restricted to T5A. Large source/evidence remains progressively retrievable through the approved tools. Do not split or remove an unresolved tool-call/result group merely to fit context.

#### Local-estimator calibration from response usage

Local estimation controls request admission. Compare it with each available trustworthy actual input count from ordinary model responses, including compactor responses, and adjust future estimates automatically. Make no additional counting API calls or background probes. This is internal capacity correction, without dashboards, billing reconciliation, optimization experiments or new user decisions during operation. T23B fixes the guarded update rule; T24B fixes durable compatible snapshots and owner-restart handling.

Keep three quantities separate: the raw local input estimate, a learned nonnegative correction and the configured safety margin. The guarded input estimate is their sum; output allowance and future-exchange/compaction headroom are separate. Derive a sample's observed underestimation from the positive part of actual input minus its stored raw estimate, rather than actual input minus the margin-inclusive admission total. Otherwise learning can consume the margin it is meant to preserve. This basic policy adjusts the correction, preserving the baseline estimator and configured margin; automatic lowering of either is not authorized by T23B.

| Typed value | Meaning and boundary invariant |
| --- | --- |
| **Calibration key** | Backend/model profile, supported input family and estimator/adapter-projection versions. Only compatible numeric observations inform the same correction. A profile/contract change cannot silently inherit incompatible learned state. |
| **Estimate snapshot** | Exact immutable request identity/projection, calibration key/revision and the raw estimate, correction and margin used for admission. Record the admission revision for each physical attempt, preserving the logical request's frozen payload and original raw estimate across retries; do not reconstruct that baseline later under changed settings. |
| **Actual input-count observation** | Validated nonnegative total input count, source semantics and exact run/turn/attempt/request binding. An absent count is distinct from zero. A count is neither a reviewer evaluation nor authority for tools or workflow transitions. |
| **Calibration state** | Revisioned correction and only the bounded numeric evidence required by the selected update rule. Validate nonnegative finite token quantities and compatible identities at boundaries; keep private messages, candidate findings, tool bodies and source evidence out of shared calibration state. |

The backend validates and extracts input-count metadata; a pure application function pairs it with the original estimate and proposes the numeric update. Require the adapter's no-silent-truncation contract: usage for provider-trimmed or otherwise differently projected input cannot calibrate the original full request. Use total input including cached input, without subtracting cached tokens or adding them twice. Do not substitute output/reasoning totals, estimated spend, account aggregates, undocumented error-message numbers or a different request's usage. In particular, output and reserved future headroom cannot become false evidence that the input estimate was too large.

Usable count metadata is independent of model-output schema/report success: a refusal or incomplete response can supply an observation only when its input-count semantics and exact request binding are independently valid. A timeout, unknown outcome or missing/invalid usage supplies no sample. Accept at most one observation per logical request; repeated metadata/retries cannot inflate support for an adjustment. Ignore observations from fenced/superseded attempts in this basic policy. This does not accept their output, reopen a run or grant an additional retry.

Serialize compatible state updates. Advance the calibration revision only when the effective correction changes; estimator/adapter-contract changes establish a different compatible key. Adding a sample to a bounded decrease-evidence batch does not itself advance that revision or invalidate the batch. Before dispatch or retry, reapply the latest correction to any reusable raw calculation and recheck capacity. Already-dispatched requests retain their frozen content and identities. If the refreshed estimate no longer admits an unchanged retry, use the existing typed capacity/failure path; do not modify that retry's input, reset its deadline or mint another reviewer. Calibration updates create no steering boundary and do not interrupt protected compaction.

With no established compatible calibration, use the configured conservative baseline and margin with zero learned correction. Missing usage leaves the current correction intact; it does not lower it or prove fit. Unknown/unsupported input types remain explicit sizing outcomes: learning a correction does not create an exact tokenizer or an opaque-artifact size rule. Actual counts arrive after dispatch, so they cannot prevent a first underestimate or guarantee unseen requests fit. TP21/T24B fix numeric-state persistence and restart handling; they restore neither in-flight work nor execution authority.

#### Deterministic history partition and checkpoint contents

Before invoking the compactor, freeze a contiguous completed prefix to replace and a contiguous recent suffix to retain. The approved basic rule retains a configured positive count of the most recent complete exchanges, or all available exchanges if fewer exist. A complete exchange contains the model output and every correlated result for its proposed tool group, including explicit not-executed results where required. Do not choose disconnected messages or move the cut after generation. If the required suffix cannot fit or no replaceable prefix/checkpoint can produce an admissible continuation, report capacity failure rather than silently shorten the suffix or invoke a compactor with nothing useful to replace; adaptive retention is later work.

Summarize the previous checkpoint together with the intervening replaced prefix, so repeated compaction does not silently forget earlier progress. The checkpoint represents progress through the frozen cut; the recent suffix remains ordered subsequent context rather than being absorbed into the checkpoint. Pruning proposals identify only supplied results and explain which conclusions/references must survive; application code constructs any replacement bodies. The structured checkpoint must carry:

1. **CP1 — Task and progress:** current objective, completed investigation, established conclusions and relevant discarded hypotheses.
2. **CP2 — Candidate findings:** private findings, uncertainty, source/anchor references and evidence still needed; a checkpoint finding is not an accepted reviewer report.
3. **CP3 — Remaining work:** unresolved questions, next steps, required review obligations, known evidence gaps and warnings.
4. **CP4 — Operative coordinator instructions:** applicable instructions already delivered to this context, with original message references; pending queue entries are excluded.

Reattach canonical role instructions, mandatory guidance, source/profile/bundle identities, authority and current workflow facts from application-owned state. Preserve the original applicable user-instruction text/references needed to avoid relying on the model's paraphrase as authority. A checkpoint cannot weaken these requirements, invent a grant, acknowledge a result or declare quorum complete. If mandatory material cannot fit, fail explicitly. Reviewer checkpoints remain private under the same evidence and peer-isolation rules as their original context.

Retain the selected recent exchanges in order, subject only to validated tool-body substitutions under T5A and backend artifact compatibility. Never decrypt or summarize opaque reasoning artifacts as text. Apply artifact-compatibility checks separately to the differently constructed compactor request and the rebuilt continuation; neither can blindly replay artifacts against a changed prefix. Visible completed history can be summarized without interpreting encrypted reasoning. Replacing the prefix starts a new context generation: ordinary replay compatibility is insufficient to prove that an artifact remains valid after that change. Retain only artifacts the adapter can establish as compatible with the relevant request prefix; unsupported continuation must be explicit, not disguised as preserved reasoning.

#### Validation, pruning and atomic replacement

Validate the candidate's schema, run/generation/source/bundle binding, frozen history cut, resource identities, reference scope and ownership before activation. Application code checks that referenced material exists and remains retrievable, constructs any compact tool-result reference substitutions, and preserves complete backend-valid call/result relationships. Recover the original output from retained material or the original selector/tool contract and pinned inputs with matching content identity; a fresh query against moving provider state is not equivalent. Required unrecoverable evidence stays inline or causes failure.

Do not infer that output is unneeded from age or size alone. Preserve outstanding dependencies, gaps, warnings and finding provenance. Structural checks cannot prove semantic completeness, future irrelevance or that every private investigative judgment survived summarization; this remains a limitation of T4A's model-written checkpoint. The checkpoint supplements authoritative evidence and does not establish a successful review.

Build and size the whole replacement request before committing it. Commit the checkpoint, retained exchanges, permitted result-body substitutions and new context generation in one logical transition against the expected old generation. Failure leaves the previous valid context active, with no partial pruning or false steering receipt. A successful replacement must satisfy the capacity policy with enough continuation headroom; mere token reduction is insufficient.

After the protected episode exits, apply pending stop first under T3A. Otherwise reach B2 and apply TP5's ordered fitting steering prefix before the next coordinator model request, then recheck its complete request. Do not use pending steering as summarization input or silently skip an oversized oldest message. A sizing operation is not a new steering boundary or a reason to commit stale context: changed snapshots require fresh sizing, while messages accepted after a boundary snapshot retain TP5's following-boundary ordering.

#### One bounded episode, explicit outcomes

One episode includes request preparation/sizing, one frozen logical checkpoint request with TP19/T21B's permitted physical attempts, validation and replacement or terminal failure, all within the original phase deadline. Pending normal stop remains deferred throughout that episode and alone neither prevents an eligible physical retry nor fences a valid replacement. Once it exits, stop takes precedence over any new episode, queued steering or investigation. Owner loss, hard termination, expired deadlines and stale generations still prevent acceptance.

Malformed/refused/incomplete checkpoints, invalid references, an unadmittable checkpoint request or insufficient continuation headroom end this episode explicitly. Do not add a recursive compactor, automatic output-repair loop or repeated requests to make the same checkpoint shorter. Replaying the same frozen request after an indeterminate transport outcome under T21B is distinct from requesting a revised checkpoint. A later compaction after genuine new investigation/input is separate; renaming the same failed work cannot reset its lifecycle policy.

Expose **Compaction in progress** and the terminal outcome through TUI/headless progress while keeping input/status responsive. No user approval or retention management is required. A failed reviewer that never supplies an accepted evaluation remains missing at TP10/TP11's all-N barrier; capacity/compaction failure cannot manufacture an incomplete accepted report. Other owned runs retain their independent progress.

#### Usage and counting assumptions

Verify whether the backend reports full input usage for the exact submitted request, including cached input, tool schemas and continuation items. Only a compatible, trustworthy total can calibrate the estimate. Missing counts are unknown. Separate output and reasoning usage from the observed input count.

The implementation must validate the route's capacity guarantees, safety margin, output allowance, compaction headroom and calibration key. A separate counting endpoint is unnecessary for this design.

### T22 — Input-sizing authority: calibrated local estimation selected

Use a calibrated local estimate. Adjust future estimates from reliable counts already returned by the model. Do not issue separate counting requests. Apply the guardrails in T23B and the restart rules in T24B.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Calibrated local estimate (selected as amended)** | Apply a local baseline, learned correction and configured margin. Pair trustworthy response-usage input counts with their exact original estimates to update future sizing. Revalidate under current compatible calibration before dispatch. | Adds no counting API calls and learns from normal traffic. Requires correlation, compatibility and update rules; conservative cold-start estimates still matter. | Feedback arrives after dispatch and can be absent. Estimation can still misjudge fit; unsupported inputs and unexpected capacity rejection remain explicit outcomes. No verified exact tokenizer or automatic lowering of the baseline is implied. |
| **B — Provider input count before generation (not selected)** | Count materially changed request projections through the native counting operation before dispatch, reusing only exact unchanged counts. | Supplies a documented exact input count for supported requests, with additional calls, latency and counting-service availability dependency. | Counts do not reserve capacity or predict output. This considered policy is not an allowed fallback or a required backend capability under A. |

Periodic counting probes are also out of scope. Local estimation does not change the configured reviewer count, output reserve or retry policy.

### T23 — Automatic learned-correction direction: B selected

**B — Guarded decreases.** Start with a window of 20 suitable samples and reduce the correction by at most 10% at a time. These values are design parameters, with no measured accuracy or savings implied.

Both options retain TP20's raw local baseline and configured safety margin, learn only from compatible validated normal-response observations and start with zero learned correction when no established state exists. The nonnegative observed residual is actual input minus that request's original raw estimate, floored at zero. Neither option lowers the baseline or configured margin; either can still misjudge unseen input.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Increase learned correction only (not selected)** | After each valid observation, set correction to the larger of its current value and the observed residual. | Simple, idempotent and independent of observation order. Responds immediately to a larger measured underestimate. | An outlier can leave a lasting large correction and earlier compaction for that state's lifetime. Overestimation does not reduce it; there is no guarantee for larger/different unseen requests. |
| **B — Also permit guarded decreases (selected)** | Increase immediately on a larger residual. Decrease only under G1–G7 below, using fresh compatible response counts, request-size coverage and a capped step. | Can remove excess correction learned from earlier underestimates while retaining fixed reserves. Adds a bounded numeric sample window and reset rules. | Samples can still be unrepresentative. Size coverage can delay or prevent decreases after a large request. Only learned correction can fall toward zero; an initially high baseline remains high. |

#### Guardrails for option B

1. **G1 — Protect fixed reserves.** Learn only a nonnegative integer correction. Represent token quantities, including the raw estimate, observed residual and margin, as nonnegative integers; conservatively round fractional estimator/margin calculations upward before freezing an admission snapshot. Never lower the baseline estimator, configured safety margin, model-output allowance or future-exchange/compaction headroom. Unknown input kinds remain unsupported, irrespective of past sample counts.
2. **G2 — Require fresh evidence.** The initial window is **20 distinct, consecutive qualifying logical requests**, using their actual counts from compatible physical attempts admitted under the current calibration revision. Every residual must be below the current correction. Keep only the latest window of qualifying numeric samples; duplicate/retried or older-revision observations cannot provide decrease support. Missing/invalid usage supplies no support. An equal current-revision residual resets the window. Recording samples does not advance calibration revision.
3. **G3 — Check request-size coverage.** Track the largest raw input estimate admitted under the compatible calibration key during that state's lifetime. At the decrease commit, the qualifying window must include a trustworthy count from a request at least that large. Recheck against any larger admissions made while gathering evidence. Short-request samples alone cannot lower correction after a larger request has been admitted. Keep this numeric check within the existing key; introduce no size buckets or learned grouping framework.
4. **G4 — Cap each decrease.** Let `correction` be the current integer correction and `residual` the window's largest residual. The initial maximum decrease is **10% of correction**, rounded down to whole tokens: `drop = min(correction - residual, correction // 10)`. Apply `new_correction = correction - drop` only when `drop > 0`. Never lower below the largest observed residual or zero, and consume the window after a completed eligible evaluation so every further decrease needs fresh samples. No implicit one-token minimum may exceed the cap; a correction below 10 tokens therefore remains unchanged under this rule.
5. **G5 — React upward immediately.** Any independently valid count from an eligible attempt whose residual exceeds correction raises correction to that residual without the downward cap, even if its admission revision predates the current correction. Clear decrease evidence and advance revision. This compares actual input with the baseline plus correction, before the safety margin; the margin must not be used up before the estimator reacts. A new qualifying window must then come from attempts admitted under the new revision.
6. **G6 — Pause decreases after a capacity rejection.** A verified input-capacity rejection clears the matching key's decrease evidence and requires a new qualifying window from attempts admitted after that rejection. It supplies no invented numerical residual without trustworthy usage; preserve correction in that case. Authentication, quota and unrelated transport failures are not input-size observations. Existing retry/deadline/run-consumption rules apply; do not generate requests merely to gather calibration evidence.
7. **G7 — Commit changes atomically.** Put each physical attempt's admission snapshot, largest-raw-input update and ordering relative to rejection resets in the same per-key ordering as observation validation, size-coverage checks and correction changes. Record its current correction/revision and whether admission follows the latest rejection before starting network work; recheck capacity there, without holding the critical transition across network I/O. Already-dispatched payloads remain frozen. A decrease consumes its evidence and advances revision only when correction actually changes; bookkeeping alone must not make sequential evidence impossible to collect. Calibration adds no steering point and cannot interrupt protected compaction.

The 20-sample window and 10% step are **initial engineering settings**. They provide **no measured threshold or confidence guarantee**. The size check is deliberately conservative: one large request, especially with missing usage, can prevent decreases while traffic remains smaller. Request size alone does not capture content/shape differences, and future larger or different inputs can still be underestimated. A stalled decrease leaves the existing correction active and does not trigger a probe, user prompt or altered review-completeness requirement.

The sample count and cap are initial design parameters. They require validation against real usage. The window is independent of reviewer count and deadlines. Persist only compatible numeric state under T24B.

### TP21 — Calibration-state lifetime and owner restart

T24B retains compatible numeric snapshots independently of review results, steering and run ownership. This needs no additional service, model request or operator action.

#### Common state and restart rules

Use the existing foreground owner and state namespace. Within that owner, keep calibration under its compatible backend/model/input-family and estimator/adapter-contract key, shared only as the numeric application state allowed by TP20. Include the versioned T23B policy/settings in compatibility checks. A different model/profile, projection, estimator or guard policy cannot silently reuse incompatible state. A validated new key uses TP20's conservative baseline/margin and zero learned correction; this is a new calibration domain, not permission to rerun consumed agent work.

The correction and G3's largest-admitted-raw-input watermark belong to one coherent state. Never preserve a learned correction while silently resetting its size coverage within that state's selected lifetime. Keep the revision and schema/key identity needed to validate that state. Token values remain nonnegative integers; private conversation, source evidence, model output and raw tool results are not calibration records. Pending sample windows are bounded temporary evidence, not a second review history.

Every new foreground owner starts with an empty decrease-evidence window and new owner-local admission/rejection ordering. Do not recover pending observations or accept late attempts from the preceding owner. When B restores a compatible correction, another decrease requires a fresh complete 20-sample window admitted under the new owner's current compatible revision and G3 size coverage. Persisting calibration never restores steering messages, follow-up grants, reviewer admission or execution authority.

#### T24A — Foreground-owner memory: considered, not selected

Under considered A, correction, size watermark, revision and pending numeric samples would remain in memory for the foreground owner's lifetime. They could serve compatible reviewer/coordinator work throughout that owner; this would not reset after each PR or model turn. Orderly exit or process loss would end that calibration state. A later TUI or headless owner would start cold, without reconstructing calibration from retained reviewer reports or private transcripts. Existing durable review/acknowledgement state would remain governed by its separate contracts.

This avoids calibration storage/migration work, but a short headless invocation or frequent restart repeatedly loses learning. It may never collect enough compatible evidence for a decrease. Cold start is still a heuristic, not evidence that previously observed underestimation disappeared or that the first new request will fit.

#### T24B — Durable compatible snapshots: selected

Store a versioned numeric snapshot in application-owned durable state under the existing namespace/owner discipline. Bind the correction, largest-admitted-raw-input watermark, compatible key/guard-policy identity and revision together in one atomic record. Do not persist partial decrease windows, pending attempts, private content or provider conversation state. Reuse existing persistence boundaries where suitable; no particular table/file schema or replacement database is selected here.

Restore only a validated compatible snapshot. A recognized first use/new compatible domain starts cold; unexplained loss, corruption or an invalid/incomplete expected record is an explicit recovery/persistence outcome, not proof of zero correction or permission to retain only part of the record. Do not silently downgrade B to memory-only behavior. Compatibility proves only that the saved rule can be applied; it does not prove that the provider or future request distribution is unchanged.

Commit changed correction/watermark state durably before subsequent affected admissions rely on it. In particular, persist a new largest-input watermark before launching that request, so a crash cannot preserve correction while forgetting an admitted large request. Keep network I/O outside the state transition. A failed/unproven required write blocks affected new model admissions with an explicit persistence outcome; keep the prior valid state and ownership/cleanup rules. Do not roll back to zero, invent saved success or launch a replacement reviewer to continue. Only numeric state that actually changes requires a new durable snapshot; ordinary unchanged estimates and sample-window bookkeeping do not add mandatory calibration writes.

B carries learned correction across owners, together with a potentially restrictive historical size watermark. It adds schema/cutover, atomicity, recovery and availability obligations. Exact storage integration must establish expected absence versus invalid/missing state, namespace ownership and compatibility validation before implementation readiness. This contract selects no expiry, automatic deletion, cross-installation sharing or manual reset interface.

### T24 — Calibration-state lifetime: B selected

**B — Durable compatible snapshots.** Restore validated numeric calibration under TP21 while requiring fresh decrease evidence in every new owner. A remains a considered alternative. Both preserve TP20/T23B, use only normal-response counts and restore no consumed agent run.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Foreground-owner lifetime (not selected)** | Keep calibration in memory across compatible work in the active TUI/headless owner; a new owner starts with baseline/margin and zero learned correction. | Adds no calibration persistence/cutover work. Relearns after each owner exit, including short headless runs. | Restart loses correction and size coverage together. Sparse/short sessions may never accumulate a qualifying decrease window; first requests can still be underestimated. |
| **B — Durable compatible snapshots (selected)** | Restore a validated atomic correction/watermark/key/revision snapshot in the next owner; start its decrease window empty. | Retains learning across restarts, including prior large-request conservatism. Adds durable-write, compatibility, migration and recovery work. | Missing/corrupt expected state or failed required writes blocks affected admissions; no silent cold reset or memory-only fallback. Restored calibration can still be wrong for future traffic. |

Restoring a calibration snapshot confers no authority to resume previously consumed work. Transcript recovery and credential access require separate checks.

### TP22 — Concrete MVP repository evidence interface

T25A defines three model tools, `read_review_evidence`, `search_review_evidence` and `load_review_guidance`. Each uses typed application services, pinned inputs and matching guides. Verify the tool schemas and host capabilities before deployment.

#### Scope binding and batches

The application supplies short evidence-scope references in the initial overview and authorized coordinator workflow state. Each resolves to an already-admitted immutable comparison/read view and the role's permitted material. The executor checks it against the current owner, run, capability and source/bundle identity. A reference does not supply review admission or permission to inspect another reviewer's private material. Candidate discovery/resolution, confirmation, live revalidation and final result commitment remain workflow operations under TP12–TP18, not investigative read selectors.

An evidence batch contains one `scope_ref` and a nonempty ordered collection of operations from its focused tool family: reads for `read_review_evidence`, searches for `search_review_evidence`. A call may contain several batches from that same family, so an authorized coordinator can request independent material for several admitted reviews without repeating full identifiers or URLs or making a model turn per PR. A reviewer remains bound to its own assignment. `load_review_guidance` instead accepts nonempty pinned guide/resource references under the caller's admitted bundle/role binding; it does not need or invent a PR scope before review admission.

These are closed request variants with explicit typed fields and boundary validation, not arbitrary dictionaries, shell strings or provider-method names. On the wire, validated discriminators select the variants; the Python core uses immutable typed values. Correlate results by call, batch position and operation position. Grouping cannot conceal a dependency: a selector needing an unknown search result normally follows in a later model turn. Python coalesces overlapping reads, batches known selectors and handles internal provider pages; it does not run an extra agent inside a tool.

Validate the entire outer call's shape, typed arguments and role/capability/scope/pin bindings before dispatch. Invalid arguments or an unauthorized item produce TP19's correlated not-executed/error result for that call; do not partly execute a call that failed admission validation. Once admitted, independent operations retain separate operational data/gap/failure outcomes. Guidance required to formulate an operation must already be in the model's context when it proposes that operation; loading the guide alongside it cannot satisfy that prerequisite retroactively. Independent guidance, read and search requests may appear as separately correlated tool calls in the same model response under selected T25A; mixed operations within one call belong only to considered T25B.

#### Operation catalog

| Operation | Typed request content | Model-facing result |
| --- | --- | --- |
| **Read change context** | Admitted paths and selected diff/source-context sections, with finite before/after line context. | Captured comparison diffs, associated source ranges and provider anchor facts for those paths, composed together where available. No repeated discovery/overview request is needed. |
| **Read source ranges** | A pinned revision role (`source`, `target` or admitted comparison `baseline`), exact paths and validated inclusive line ranges. | Exact identified source with line coordinates, content identity and explicit unavailable/non-text cases. A revision role resolves through the pin; it is not a moving branch name. |
| **Read tree inventory** | A pinned revision role plus exact-path or directory-prefix filters. | Stable path/type/object inventory and remaining-detail information. This complements the changed-file inventory already supplied at assignment start. |
| **Read PR context** | Selected captured metadata/description/discussion sections or exact thread references. | The admitted facts and supported discussion content, including relevant replies, versions and omissions. This does not fetch a newer conversation into an existing assignment. |
| **Read retained evidence** | An exact evidence/result reference, including continuation references where applicable. | Original retained material under its original scope/contract, or explicit unavailability/inconsistency. Earlier combined-result access still follows TP14's staging; peer-private handles remain inaccessible. |
| **Search paths** | A pinned revision role and typed exact/prefix/name filters. | Matching inventory entries with the exact searched scope and exhaustion/continuation state. Unsupported path-matching syntax is an error, not empty success. |
| **Search text** | A permitted pinned source scope, path filters, one or more patterns, literal/POSIX-extended mode, case/whole-word options and finite adjacent-line context. | Matches already paired with useful context, exact locations, omitted-content facts and exhaustion/continuation state. Batched patterns remain separately correlated. No semantic call-graph or language-server guarantee is implied. |
| **Load guidance** | References from the pinned capability/skill index to tool, Git, platform or conditional domain resources. | The permitted matching resource bodies/version identities and load disposition. Mandatory assessment contracts remain loaded before assessment under TP9; this operation cannot defer them. |

Source search uses the app-managed pinned Git material and an owned bounded implementation; it never searches the workstation checkout or executes repository code. The selected MVP modes match the fixed-string and POSIX-extended modes of Git search. Do not promise optional PCRE features, external grep flags or arbitrary jq expressions. The tool guide teaches the selected dialect, escaping, scoped batch recipes and result meanings. Internal helpers that perform predictable JSON selection stay Python implementation details; any later exposed specialist capability needs its own versioned schema and guide under TP9. No additional shared semantic index or generated summary is selected; one would need TP8's isolation/provenance contract before use.

Git invocations use validated arguments and application-controlled configuration; no model-provided commands, pager, text-conversion/filter program, external diff driver or repository hook may execute. Keep expensive search and subprocess cleanup off the foreground input loop under TP6. Binary, submodule, symlink and unsupported-encoding handling must remain explicit in the searched/read scope; neither following them into unrelated content nor silently counting them as inspected is allowed. No build/test execution capability is added.

#### Result envelope, finite delivery and continuation

Each operation returns its short scope/resource reference, contract version, typed disposition and focused data/citations. Keep canonical long provider/repository/pin identities in the retained manifest, using compact references and exact source/anchor coordinates in repeated payloads. Compaction must retain enough reference identity to recover that manifest; compactness cannot erase provenance or make a source location a validated inline anchor.

Distinguish **complete for the declared selector scope**, **more retained detail**, **available data with explicit gaps**, **unsupported/unavailable**, **inconsistent evidence**, and **operation failure**. A more-detail result carries an opaque continuation/reference bound to the exact run visibility, scope, selector, contract and content identity. It resumes the retained selection, not a live provider page or a new interpretation of the original request. Terminal completion must establish exhaustion of the requested scope. A limit, timeout, skipped content or failed page cannot become no matches/empty success.

The service constructs finite focused model-facing results under TP20's request/result bounds while retaining/reconstructing exact detail. Do not equate complete acquisition with inline delivery of the whole result. Do not silently drop later operations in a batch to fit: return a per-operation disposition and retained continuation where possible, or an explicit construction/capacity failure. Acquisition limits and source completeness remain independent of model-facing sizing. An already-retained body is removed only through approved compaction, not by relabelling it as a new focused response.

A call's batches and operations retain per-item correlation; B4 occurs only after the complete logical tool step has settled, including every batch in the outer call and every already-started sibling call in its group. Internal batch boundaries, pagination and partially produced output are not steering points. B3 can reject proposed tool work before execution with correlated not-executed results. After call admission, per-item operational failures preserve successful independent items and precise gaps, without implying a successful reviewer evaluation. Cross-reviewer isolation and the all-N final-report barrier remain enforced outside the catalog.

#### Provider scope and guarantees required by the interface

All enabled Git hosts must meet the same evidence guarantees. Do not assume that hosts expose the same resources or version fields. Resolve each difference inside the relevant adapter.

| Concern | Required host evidence | What the harness verifies |
| --- | --- | --- |
| Target | Installation, canonical repository, PR identity and permission to read | A submitted identifier or URL resolves unambiguously under the intended principal. |
| Comparison | Source and target repositories, exact commits, comparison baseline and diff semantics | The review and all citations use the same pinned comparison, including forks. |
| Discussion | Paged threads, replies, edits, resolution and deletion evidence where available | A partial listing or missing page can never establish unchanged discussion. |
| Source | Immutable objects, trees and changed paths | Git objects agree with the admitted commits. No moving branch is a fallback. |
| Anchors | File side, line, path and revision mapping supported by the host | A source location can support a finding even when an inline anchor is unavailable. |
| Revalidation | Lifecycle, revision and conversation versions or equivalent consistency checks | A racing update produces an explicit retry or stale observation, never a mixture of versions. |

Test each adapter against complete, paged, truncated, inconsistent, inaccessible and unsupported inputs. If the host lacks a required proof, expose that limit and block any dependent conclusion.

### T25 — Model-facing evidence-tool grouping: A selected

**A — Three focused batched tools.** Both selected A and considered B expose TP22's same operations and finite per-item outcomes, support independent batching and require the same tool/platform guides. They change model-facing grouping, not internal service granularity, provider permissions or review workflow. A fixed MVP catalog is not a claim that its tool count is optimal or a restriction on future measured changes.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Three focused batched tools (selected)** | Expose `read_review_evidence`, `search_review_evidence` and `load_review_guidance`. Read/search calls accept their typed scope batches; guidance accepts pinned resource references. | Separates request schemas and usage recipes by purpose. Known independent calls can still share one model response, with separately correlated tool results. | Mixed read/search/guide work can require several tool calls, although not necessarily several model turns. Smaller individual schemas do not establish lower total context/cost. |
| **B — One mixed batched tool (not selected)** | Expose `inspect_review_context`, accepting a closed sequence of read batches, search batches and guidance batches. Dispatch to the same typed services inside Python. | Can package known mixed operations into one call/result envelope. Requires a larger union schema and clear per-operation validation/result correlation. | One wrapper does not remove data dependencies or justify an internal agent loop, partial-error hiding or arbitrary dispatch. A larger schema may offset wrapper savings; no reduction is measured. |

Publish strict wire schemas and version-matched guides for the three named tools. Their availability stays stable for the admitted role and run. None grants a shell, a remote write or a channel between reviewers.

### TP23 — Restart recovery and the legacy-state transition

Restarting the same harness and upgrading a legacy installation require different checks. Preserve exact execution definitions, authority and result meanings. Never replay a consumed run. Require evidence of compatibility before migrating unfinished work.

#### Immutable execution definition

Persist the semantic definition needed to validate a cycle: provider-qualified target and bound principals; intake origin and exact admission-authority record; comparison/source and retained evidence identities; expected reviewer slots/run identities; pinned bundle/applicability and role definitions; backend/model/effort; tool/capability/output contracts; and the selected execution/compaction policy versions. A digest identifies this definition but does not replace its retained content. An installed version or changed configuration cannot silently supply missing values from its current defaults.

Freeze the policies and required review semantics, not every evolving runtime value. Private context generations, committed tool results and TP20's compatible learned correction may evolve inside the authorized run. Scheduling/resource capacity can delay work without reducing configured N. Credential refresh under the same validated principal is distinct from changing authority. This selects no hot-reload facility; a new owner must be able to honor the original definition and current permission/control fences before dispatch.

Changing model, mandatory skills, review obligations or source/comparison creates a different candidate/execution definition rather than modifying an admitted cycle. A configuration change alone is not a PR change or automatic follow-up authority. New work follows TP13–TP17 and the actual consumption frontier; do not relabel an old failed run or allocate new identities merely to continue it.

#### Recovery matrix for the new harness

Acquire the applicable exclusive owner lease before inspecting mutable operational state, then validate storage/schema, identity and integrity. Reconstruct in-memory queues from durable registration/order, not from incomplete logs. Fresh authoritative provider checks precede reconstructed execution and apply the original work's existing lifecycle/control policy. Do not replace its pinned evidence with current data or impose a blanket open-PR rule that removes TP15's permitted exact-merge draining behavior.

| Durable state | Restart treatment |
| --- | --- |
| **R1 — Pending candidate, clarification or confirmation** | Recover trustworthy recorded facts and exact bindings. Revalidate pending actions. Retire a start action that depends on an expired session answer and ask again if the rules remain unresolved. Never treat a pending action as admission authority or transfer an old session command ID. |
| **R2 — Registered, provably unconsumed reviewer assignment** | Rebuild the same original dispatch handle/run identity and queue order only when the full assignment set, exact executable definition, original cycle authorization, retained evidence and current lifecycle/control checks remain valid. This includes eligible work on a removed repository under I5 and already admitted follow-ups. The original authority applies to that cycle alone. |
| **R3 — Consumed unfinished or uncertain reviewer run** | Fence its execution and record the known interrupted/unknown disposition. No transcript replay, replacement reviewer, automatic fresh same-input cycle or inferred final evaluation. Preserve separately accepted sibling reports without claiming all-N convergence. Missing reports/queue entries/transcripts do not prove non-consumption. |
| **R4 — Durably accepted reviewer report** | Retain its original slot/cycle contribution, findings, completeness, gaps and evidence bindings. Do not rerun it merely because the owner changed. Missing/corrupt required records cannot be invented from narrative or a task-completed marker. |
| **R5 — All N reports accepted; convergence run provably unconsumed** | Rebuild only the original compatible convergence work with the complete exact report set and original run/claim identities, subject to finalization/freshness fences. Collection completeness is not permission to replay a consumed coordinator model run. |
| **R6 — Consumed coordinator run; no frozen result** | Preserve durable committed state and explicit interruption/uncertainty. Do not repeat generation under a new owner/run. A retained uncommitted aggregate candidate is not a frozen result. Deterministic recovery may finish storage bookkeeping only for an already durably proven B5 commit decision with valid ownership/freshness fences; it cannot invent that decision from the candidate or the new owner's empty steering queue. |
| **R7 — Frozen result and acknowledgement** | Recover their exact original identity, provenance and decision meanings under TP18/T20A. Legacy display/delivery receipts remain those receipts, not explicit consent or new completeness proof. Present old coverage as historical until the workflow establishes otherwise. |
| **R8 — Session context and grants** | Start a new coordinator owner/session without old pending steering or future-cycle grants. Retained history can support explicit inspection; it cannot automatically redeliver old queued steering, revive consumed work or supply current authority. A durably admitted cycle's original authorization remains distinct from permission to admit another cycle. |
| **R9 — Calibration** | Restore only TP21/T24B's compatible atomic correction/watermark/key/revision state. Start decrease evidence empty. Invalid/missing expected calibration and failed required writes retain their approved affected-admission failure semantics. |

Do not require an expired follow-up grant to remain live for an already admitted original cycle, and do not manufacture a new grant from that cycle's stored authorization. Explicit operator stop/cancel, supersession and ownership fences still apply. When evidence cannot distinguish unconsumed from consumed execution, expose uncertainty and block that execution. Reviewer failures/missing evaluations do not become accepted incomplete reports; the all-N barrier remains exact.

An operator can make a new request under the existing workflow rules. Where a fresh review is eligible, a new exact confirmation can authorize a new full-N cycle; it does not replay the old consumed run. A new coordinator conversation follows TP5/TP19 and cannot retroactively complete a failed synthesis or turn an old candidate into a frozen result merely by renaming the work.

Working model/tool transcripts, opaque reasoning artifacts and uncommitted compaction output need not be restored to execute this matrix: a run that began investigation has consumed its claim and cannot resume after owner loss. Retain authoritative source/evidence, validated final records and lifecycle/authority proofs for their required lifetimes. This section selects no new private-transcript archive or reconstruction from provider-linked history.

#### One-time transition for an existing installation

Preserve recognized legacy schemas and their original meanings through a dedicated read-only historical path. Do not invoke the old application initializer, startup repair or scheduler to display history. In particular, legacy clean/no-comments results do not acquire TP10's new assurance fields or T20A acknowledgement proof merely by being decoded into a newer display format.

Check for older startup logic that automatically schedules fresh work after an incomplete run. Such recovery must never bypass a consumed assignment or restore expired authority. Qualify any bare legacy identity before trusting it in a multi-host installation.

Selected T26B uses a new explicitly versioned operational format/namespace, preserves the legacy source as validated history and prevents competing dispatch owners for overlapping scope. Before opening/recovering overlapping legacy state, contend on the applicable existing canonical lease identities or reject unsupported coexistence. Acquire any required multiple leases in deterministic order. Keep source history and an inactive migration target separate from dispatchable operational state. Do not publish a partial target or infer new claims/acknowledgements from missing data. Considered A shares these ownership/history constraints but would not import unfinished assignments.

Stage and validate the selected transition under exclusive ownership, then publish one authoritative new operational state. An interrupted transition must be recognizable and restartable without treating both source and target as active. Exact manifests/checkpoints and publication mechanics belong to the concrete storage plan; this is not a general migration framework. A source format or authority record that cannot be interpreted remains explicitly historical/unavailable rather than guessed.

Rollback is also an ownership/state transition. The old binary must never open the new format. Once new work has been admitted, an untouched old queue can lack newer consumption/frontier facts; restarting it automatically is not a supported rollback. A marker understood only by the new code is insufficient protection. The concrete startup/cutover path must prevent accidental old-state recovery or explicitly refuse unsupported rollback; it must not claim that a shared lease alone prevents a later old-binary restart. No reverse migration or mixed-version dispatch is selected. Preserve both histories and report the required compatibility/ownership action rather than discard new state or invent a safe old execution position.

### T26 — Legacy operational-state transition: B selected

**B — Explicit migration.** Preserve work only where the new owner can prove compatibility. Historical records remain available independently of any eligibility to run.

**Scenario:** The first new-harness launch finds an old queued PR, an interrupted review and completed historical results. Both options preserve validated history and fence consumed work. They differ in whether any old unfinished records may become executable under the new harness. This choice does not change the normal new-format restart matrix above.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — New operational state; legacy history only (not selected)** | Start the new versioned operational namespace without importing unfinished assignments. Expose validated legacy records only through the historical reader. A later review needs normal current candidate validation and actual admission authority. | Avoids translating legacy execution semantics. Old queued work does not automatically continue and may need a fresh operator confirmation under the new profile. | Legacy incomplete/failed work stays visibly historical; it cannot silently become new successful work. History access must not trigger old recovery, and old/new startup exclusion still needs implementation evidence. |
| **B — Explicit migration of compatible unfinished state (selected)** | Map canonical identities and migrate only records whose exact definition, authority, non-consumption, evidence and ordering can be preserved. Compatible unconsumed work retains its original identity/authorization; unsupported records remain historical or explicitly blocked. | May retain queued work without unnecessary reconfirmation. Adds typed mapping, integrity, interruption-safe copy and authoritative publication/recovery work. | Provider-qualified IDs alone establish no execution compatibility. A legacy record created with different inputs or tools cannot be assumed equivalent. Consumed runs never qualify. |

Only migrate provably compatible work. On a fresh installation there is no earlier queue to import.

### TP24 — EGM-only documentation and verification transition

For an installation with older documentation, consolidate design decisions into EGM without losing the tests or operational knowledge that support them. A new installation can start directly with these roles.

#### Target documentation

Keep the concepts brief, the historical brainstorm review and a single current design. The design records scope, contracts, rationale, diagrams, migration, verification and deferred work. Preserve the coverage and limits of earlier review evidence when revising the design.

The operator entry point should explain verified setup, both interfaces, discovery and direct intake, confirmations, steering, cancellation, progress, results and the local no-op. Derive runnable examples from the installed CLI. Link to architecture explanations instead of keeping multiple diagrams current. Keep proposals distinguishable from shipped behaviour.

#### Source-to-destination disposition

| ID | Where the content goes | Before retiring an earlier source |
| --- | --- | --- |
| M1 — Requirements | Put enduring invariants, examples and limitations in the design. | Account for every important requirement and explain superseded behaviour. |
| M2 — Proposals | Retain useful rationale, risks and deferred topics. | Separate actual commitments from possible later work. |
| M3 — Operator guides and diagrams | Explain operation in the entry point and show the agent loop, queue ownership, state and recovery in the design. | Validate navigation, commands and diagram meaning. |
| M4 — Format tooling | Carry forward needed runtime schemas independently. | Check every consumer before removing a legacy format. |
| M5 — Tests | Move behavioural assertions to the application test suite. | Confirm they still run and fail on the same regressions. |
| M6 — Commands, links and dependencies | Update developer workflows and references. | Check remaining consumers, including shared dependencies. |
| M7 — Runtime skills | Keep the versioned guidance bundle, manifests and supporting assets. | Never classify a required runtime input as obsolete based on its extension. |

#### Superseded assumptions and deferred work

Replace assumptions about single-turn agents, per-reviewer processes, eager full-tree prompts and workstation-installed skills. Document that a restart cannot restore session-only authority. Keep future delivery, additional hosts, advanced compaction and performance measurement separate from dry-run behaviour.

#### Behavioural verification

A documentation test may also verify real defaults, retention or configuration. Isolate those assertions and exercise actual behaviour through independent tests. A document format check alone cannot show that the mapped scenario ran. Do not remove a validation dependency still needed by runtime schemas.

#### Migration order and verification

1. **DM1** — Inventory responsibilities, unresolved risks and verification evidence.
2. **DM2** — Write the replacement explanations, operator instructions and diagrams.
3. **DM3** — Preserve applicable behavioural tests and confirm that the suite discovers them.
4. **DM4** — Retire superseded material and update consumers only after confirming replacement coverage.
5. **DM5** — Check links, commands, tests, compatibility claims and the final change set.

The main risk is losing automated checks for drift. Keep behavioural tests and explicit review of differences between documented and implemented behaviour. A second specification registry would recreate the maintenance problem.

### TP25 — Headless CLI methods, schemas and receipt handling

A controller launches and retains the headless process. It uses T27A’s increasing request IDs and bounded receipts while the coordinator and private reviewers run internally. The interface requires no attachment endpoint or additional service.

#### Entry points and initialization

Provide a single application entry point with `tui` and `headless` modes. Both accept the same validated settings and repository selection. Commands in this section describe the intended interface. A distribution chooses its executable name and exposes the matching instructions in its installed guide.

Provide finite `--help`, `--version`, `schema`, `capabilities` and `guide` discovery. Schema/capability metadata describes the installed build/contract, not live provider permission or model entitlement. These metadata-only paths do not acquire owner leases, initialize/migrate state, load credentials, contact providers or start models. Schemas/capabilities are machine-readable JSON; guide/help are explicitly labelled textual output. The persistent `headless` mode alone uses the standard-stream wire profile below. The bundled CLI guide matches its application/schema version and is available locally without installation into the calling agent's global configuration.

In headless mode, accept `session.initialize` before admitting workflow commands or dispatching reconstructed review/model work. Negotiate **application schema version 1**, separately from the JSON-RPC `2.0` envelope. The request carries supported application versions and bounded client name/version metadata. Return the selected version, owner-session identity, schema/guide identities, supported/configured capability states and protocol limits. Client labels describe origin; they are not credentials, proof of human consent or authority to change review policy. Unsupported versions fail before workflow effects. Repeated compatible initialization returns the same immutable session metadata and never resets request-ID tracking, grants, pending actions or operational state.

All later method parameters include the current `session_id`. The physical connection remains bound to that one owner; a mismatched session is rejected. This catches accidental old-session input and does not create process attachment. Workflow capability status distinguishes installed/configured support, verified availability and explicit unavailability/unknown integration evidence; initialization does not invent a successful entitlement check. The only MVP execution/write behavior remains dry-run; no mode-changing or remote-publication method is exported.

#### Method catalog

Parameter/response names below define the selected public contract; strict generated schemas and codecs remain implementation deliverables. Each method maps to a typed application operation shared with the TUI; request decoding, authority/state checks and workflow dispatch do not require a coordinator model turn.

| Method | Essential typed parameters beyond `session_id` | Finite initial response and inspectable state |
| --- | --- | --- |
| **`reviews.submit`** | Ordered `targets`: provider-qualified identifiers or canonical PR URLs, with an installation reference where needed to resolve configured scope unambiguously. | Accepted `operation_ref`/`batch_ref`, or explicit rejection. Every input position gets its own resolution/coalescing/busy/invalid/ineligible/pending-action disposition under TP13. Submission does not confirm a review. |
| **`reviews.discover`** | Configured `discovery_scope_ref`. | Discovery operation reference and later candidate/action references. It uses discovery rules and does not reinterpret a direct batch as a scan. Existing configured periodic discovery is separate from this explicit request. |
| **`workflow.status`** | A closed `subject` reference variant for session, operation, batch, cycle, reviewer slot, steering message or historical-output listing; optional snapshot cursor. | A versioned snapshot of phase, dispositions, blockers, expected/accepted reviewer slots, currentness/coverage, follow-up authority and available action/review-result/public-reply references. Include listing so callers can find retained outputs without knowing their IDs in advance. |
| **`actions.list`** | Declared subject scope and optional snapshot cursor. | Complete consistently versioned enumeration of current pending actions, each with identity/version, exact subject, allowed decisions, concise decision scope and lifetime limitations. A profile question includes the target, known requirements, allowed choices and reuse scope. Start actions show the effective rules and their origin. |
| **`actions.decide`** | `action_ref`, `expected_action_version` and a closed decision variant allowed by that action kind. | Exact accepted/already-decided/stale/conflicting/rejected disposition and relevant operation/result reference. Profile selection, start confirmation and explicit no-op acknowledgement are separate variants. There is no generic authorisation flag. |
| **`results.get`** | An exact closed `output_ref` variant for a review result or committed coordinator reply, selected summary/detail sections and optional content cursor. | For review results: frozen contract/identity, source/bundle provenance, convergence/completeness, findings, gaps and separately versioned acknowledgement state. For public replies: committed reply identity, body and input-message/context association. Both have immutable content continuation; replies/unconverged collections cannot masquerade as converged reviews. |
| **`steering.submit`** | Nonempty bounded `text`. | Session-scoped `message_ref` and queued receipt. This is the coordinator's ordinary message/follow-up channel while idle or busy; status exposes applied/not-applied disposition under TP5. No reviewer target field exists. |
| **`followups.stop`** | Exact target/grant reference and expected state version. | The revocation/current-state disposition. It stops future automatic admissions without implicitly cancelling an already admitted cycle. |
| **`work.cancel`** | A closed intake/operation/cycle/coordinator-work subject reference. | Requested/pending/settled or unavailable disposition. Scope is explicit; cancelling an intake item does not silently cancel separately admitted review work. |
| **`session.shutdown`** | The current session reference only. | Finite shutdown acceptance, then supervised stop and final available dispositions. Protected compaction may keep shutdown pending until that episode exits. |

An action reference selects application-owned authoritative bindings; the caller cannot replace its subject by supplying a different URL, result or permission flag. The calling agent relays only decisions it is authorized to convey. Record the actual input channel/client origin; do not fabricate a locally witnessed human approval from a client label. The application still validates operator access, exact decision scope/version, source/lifecycle fences and semantic duplicate rules.

#### Wire messages, errors and finite outcomes

Use compact UTF-8 JSON with one complete JSON-RPC message per newline record. JSON string newlines are escaped. Accept standard JSON-RPC batch arrays as one bounded record and return their ordinary response array, omitting responses to notifications; an empty/invalid batch follows protocol error rules. Elements are separate protocol requests: one element's invalid parameters do not roll back another accepted request. A record rejected for a whole-record limit executes no elements. A direct PR batch remains `reviews.submit`'s ordered application data, with its own per-target semantics. Structurally valid target entries with malformed identifiers/unsupported hosts receive item-level dispositions; malformed method parameter structure is instead an invalid-parameters error. RPC batching supplies no implicit transactional or data-dependency ordering. Initialize successfully before sending workflow commands, including workflow batch elements.

For T27A, reserve new sequence IDs in input-record/array order, independently of asynchronous completion order; callers send increasing IDs but need not wait for each response before sending the next. Each response echoes its request ID. Server events are notifications without IDs, carrying `session_id`, increasing `event_sequence`, subject reference, state/snapshot revision and bounded factual phase/detail. Client notifications execute no operator actions and receive no response, including when their method/parameters are invalid. Protocol parsing/invalid-envelope errors retain their standard handling.

Successful RPC dispatch returns a closed method-specific result: **rejected with typed reason**, **immediate outcome**, or **accepted with operation identity**. Accepted work later becomes inspectable through status/events; a long review does not leave its initial RPC request waiting for reviewer completion. Valid domain outcomes such as stale actions, ineligible PRs, missing retained results or incomplete reviews remain explicit application results, not successful clean reviews or generic transport failures.

Use standard protocol error codes for malformed JSON, invalid envelopes, unknown methods, invalid parameters and internal protocol errors. Reserve stable application protocol errors for not-initialized/version mismatch, invalid/conflicting request IDs, receipt unavailability, incompatible session and closing/overloaded transport state. Use I11’s numeric mapping and a closed `error.data` schema. Preserve no-dispatch guarantees where applicable. Do not expose credentials, raw parameters, provider stack traces, prompts or source bodies in diagnostics.

Bound record size, RPC batch size, outstanding command bookkeeping and cached receipt bodies. Advertise the finite settings during initialization and in installed schemas/guide. A limit failure must not silently drop later targets/actions or execute an invalid partial request. Standard output contains only protocol records in headless mode; bounded human diagnostics use standard error. Both channels must be drained by the caller. Slow/unusable output follows TP12's backpressure/fenced-shutdown contract; no workflow lock may wait indefinitely for delivery.

#### Correlation receipts and semantic state

Treat a typed request ID as distinct from operation/action/cycle/message/result references. T27A allows only positive integer request IDs. Reject strings even if they look numeric. After envelope/ID validation, reserve the eligible ID and a canonical bounded method/parameter-JSON fingerprint before method lookup, parameter validation or workflow effects. A method-not-found/invalid-parameters outcome with a usable ID consumes that ID too; it cannot later name a different action. Canonicalization ignores object-key order/irrelevant JSON whitespace while preserving value types and array order. Identical retries while their receipt is retained return that original receipt without redispatch; a changed payload under a retained ID conflicts. A duplicate still waiting for its original finite receipt joins that owned receipt computation instead of starting another application operation.

After a receipt body expires, report explicit unavailable/expired state rather than reconstructing a success response from memory of a similar operation. A request's original initial receipt is a snapshot, not current status. Durable exact action decisions, admitted cycles, accepted reports and no-op acknowledgements keep their own approved retention/identity rules even when transport receipts are gone. The client reconciles semantic state before taking another action; a new request ID is never authority to repeat an effect blindly. Owner loss ends correlation receipts, while TP23 determines durable recovery.

Selected T27A detects old/ineligible IDs after bounded receipt eviction through its high-water mark; initialization cannot reset it. Unknown/expired receipt state means no execution of that incoming retry; it does not prove that the original operation never ran. Malformed/mismatched parameters are rejected without starting workflow work. Cache capacity/expiry and maximum outstanding requests are finite integration settings rather than review token, turn or reviewer-count limits. The growing full-session identity ledger in considered T27B is not selected.

#### Snapshots, events and the caller journey

Action/status enumeration cursors bind their declared scope and a stable snapshot revision. If that snapshot is no longer retained, return an explicit stale/restart disposition rather than silently switch pages. Result cursors bind exact frozen content; historical acknowledgement state is separately versioned rather than rewriting result bytes. A caller must follow continuation before claiming it obtained the whole result/action set. Status excludes private reviewer transcripts and unvalidated working analysis. Eligible operator retrieval may expose durably accepted individual reports as an explicitly unconverged collection under TP10; it cannot inject that subset into coordinator model context or label it a converged result.

Publish ordinary coordinator answers only after TP5's B5 commit, as immutable public-reply records in a bounded owner-session output store. Register the content/reference before exposing its committed event; failure leaves an explicit uncommitted/infrastructure outcome rather than a fictional delivered reply. Status lists reply references and the applied input-message references present in their context. One reply may cover several messages; inclusion proves neither that every instruction was followed nor that each message received a separate answer. Safe events announce the reference, while `results.get` retrieves the body through bounded pages after a missed event.

Advertise public-reply retention/capacity alongside protocol limits. Expired/unavailable content has an explicit disposition and is never regenerated as a transport retry; retain sufficient workflow disposition to avoid silently presenting a committed-but-expired reply as pending or never produced. This adds neither a private reasoning/transcript archive nor a cross-owner reply-durability promise. Review results and no-op acknowledgements retain their separate durable semantics. Reading a public reply is not acknowledgement of a review result or permission for another review.

Progress events may be coalesced with visible sequence gaps; authoritative status recovers state, not an event replay stream. Show **Compaction in progress** as a factual phase. Queued steering is not applied steering, and an event is not evidence of model compliance or heartbeat. End-of-input closes admission and begins supervised shutdown; an incomplete final record never executes. Loss of a response/output channel can leave an uncertain outcome, so final delivery is not guaranteed even when a durable decision committed.

The version-matched caller guide teaches this concrete sequence:

1. Load the installed schema/guide, launch and retain `headless`, drain both output channels, and initialize the application version/session.
2. Submit the exact targets and use the returned operation and batch references to inspect every disposition and pending action.
3. Relay any profile question first. Show the effective rules and follow-up scope, then present the separate start action. Relay each authorised decision with its exact action reference and expected version.
4. During review, inspect status and submit coordinator messages through `steering.submit`. Distinguish queued, applied and unapplied messages from committed answers. After a missed event, use `workflow.status` to discover a reply reference and `results.get` to read it. Show protected compaction progress.
5. Retrieve each exact final result through all requested pages. Relay an authorized explicit no-op acknowledgement for that result, then inspect its durable action state.
6. Request shutdown, drain remaining available dispositions and wait for owner exit. Exit alone acknowledges no result. After owner loss, initialize a new owner and reconcile durable state instead of replaying old requests or grants.

Verification must cover this journey through at least one real supported caller/process-control path under T13A, plus duplicate/conflicting/expired IDs, failed initialization, notification/batch errors, public-reply retrieval/expiry after missed events, stale action/snapshot pages, output failure, EOF and stop during protected compaction. No CLI implementation, protocol execution or interoperability test is claimed by this draft.

### T27 — Request-ID and expired-receipt policy: A selected

**A — Increasing integer IDs.** The high-water mark and bounded recent receipts enforce the selected session correlation/replay rule. B remains a considered, unselected alternative; no arbitrary-ID ledger is required by the MVP.

**Scenario:** A caller sends a confirmation command, then loses its response. A later retry must not execute a different action under that old ID, even if the bounded response cache no longer contains it. The same method/action/cycle state remains authoritative under both options; this choice changes the client's ID contract and the session's bookkeeping cost.

| Option | Mechanism | Tradeoffs | Failure conditions/limits |
| --- | --- | --- | --- |
| **A — Increasing integer request IDs (selected)** | New IDs are strictly increasing positive integers in the interoperable range 1 through 9,007,199,254,740,991. Keep a high-water mark and bounded recent ID/fingerprint/receipt records. A retained matching ID replays its receipt; a conflicting payload fails; any uncached ID at/below the mark returns unavailable/out-of-order without dispatch. | Constant-size high-water bookkeeping plus bounded receipts. The client allocates IDs in send order and tracks the current session; responses can still complete out of order. | A skipped/lower ID is no longer eligible even if never executed, so an expired/out-of-order response cannot claim prior execution. Reject exhaustion rather than wrap. Generic clients must support this profile instead of arbitrary IDs. |
| **B — Flexible IDs with complete session identity tracking (not selected)** | Accept bounded nonempty string IDs or integers whose absolute value is at most 9,007,199,254,740,991. Retain every admitted typed ID and canonical-payload fingerprint until owner exit, while receipt bodies use the bounded cache. Retained identity plus expired body returns unavailable; a changed payload still conflicts. | Fits callers that generate UUIDs/other IDs and permits new IDs out of order. Requires identity metadata growing with distinct commands for the whole session; it is not constant-space or a last-N-only cache. | Never evict identity metadata while keeping the session dispatchable. If required bookkeeping cannot be preserved, stop command admission and fence/shut down under existing ownership rules rather than forget IDs. No durable cross-owner receipt promise. |

Positive increasing integers in the stated range are an application policy. Reject fractions, null and out-of-range values without dispatching work. Check client number handling at the boundary.

### TP26 — Repository adapter composition and acquisition

Use native Python adapters for the supported Git hosts. Each adapter implements the shared evidence contract and ships a usage skill. Adding a host leaves the model loop and coordinator operations unchanged.

#### Common composition and authority

Compose a read adapter for each explicitly configured installation. Bind it to the provider kind, endpoint, repositories and validated principal. Never infer credential scope from an untrusted link. Include installation and account in access-scoped cache and evidence keys. Keep the local workspace stable when adding hosts. Under I2 and I3, verify the first authenticated account and requested access before automatic binding. A different principal or ambiguous prior ownership blocks the affected scope.

Provider adapters perform network reads. Application and domain code handle pure request planning, normalization, comparison and completeness checks. Keep SDK and HTTP objects, credentials and pagination cursors inside the adapters. Pass typed results and provider-qualified provenance to the evidence service. It assembles immutable review inputs, retains exact evidence and constructs TP22's focused results. The model has no direct access to authentication, individual REST requests or shell commands.

Keep host API access separate from read-only Git transport. Resolve each source repository within the granted acquisition scope. Pin the exact commits indicated by the host and fail explicitly on inaccessible objects. Scope connections and caches by principal and installation.

Acquire every required page. Track resource, source, comparison and discussion versions separately when the host changes them independently. Revalidate any observation subject to a race. A late response, skipped page or unsupported deletion marker cannot establish freshness.

#### Execution and cancellation

Bound simultaneous adapter operations independently of reviewer count. Await asynchronous I/O and isolate blocking SDK operations in a bounded pool. A cancelled request loses permission to commit its output. Keep tracking the underlying operation until cleanup is complete. Share immutable evidence, never private reviewer analysis.

#### Reuse and extension

A new adapter must demonstrate stable identity, access checks, complete paging, revision pinning, anchor validation, ordering and lifecycle mapping. Supply representative fixtures and a short guide to efficient evidence requests. Change the common interface only when a real evidence requirement cannot be expressed through it.

### T28 — Acquisition transport (A selected)

A direct PR request first resolves its canonical identity. The same adapter captures the comparison and discussion and later revalidates the observation.

| Option | Mechanism | Trade-offs and limits |
| --- | --- | --- |
| **A — Native Python adapters (selected)** | Use an SDK or HTTP client behind a typed read interface. | Removes an external executable and repeated subprocess handoff. The application must verify paging, retries, authentication and consistency. |
| **B — Private command adapter (not selected)** | Invoke a finite local query command and validate its structured output. | Can reuse an existing reader. Requires a compatible binary, explicit subprocess cleanup and evidence that the output covers every required page. |

Verify version compatibility, cancellation, credential binding, equivalent comparison semantics, truncation detection and diagnostics. Keep raw network calls and credentials out of the model tool interface.

### TP27 — Model sign-in for the TUI and headless CLI

An operator signs in explicitly for the review application. Later, an authorised controller can launch the headless interface under that operator's local account. Both modes use the same verified model registration. Host and Git credentials stay separate.

#### Explicit setup and normal use

Provide three finite commands outside the ongoing coordinator session. Return bounded, machine-readable outcomes that identify the next operator action without exposing secrets.

| Command | Behavior |
| --- | --- |
| `auth login` | Start explicit authorisation for the intended account and workspace. Verify the returned identity and grant before activating credentials. Cancellation or an identity mismatch leaves a valid existing registration intact. |
| `auth status` | Inspect local availability without prompting, refreshing, contacting a provider or invoking a model. Report a safe registration label, whether a usable record is present, whether renewal or sign-in is needed, or whether the store is unavailable. Local status alone cannot establish current entitlement. |
| `auth logout` | Stop use of the selected grant, attempt supported revocation and clear local credentials. Report local removal and remote revocation separately. Never claim remote success when the outcome is unknown. |

TP25's offline discovery commands remain credential-free. Ordinary TUI and headless reviews never start interactive login or prompt for a secret. Show current access blockers in the TUI and `workflow.status` without rewriting the original `session.initialize` receipt. Keep authorized status, saved results, cancellation and shutdown available on loss of model access. No authentication method is added to the review RPC protocol.

Check known access blockers before consuming a new run claim, including during recovery. Missing sign-in, unavailable storage, inadequate permission and exhausted quota have distinct outcomes. A blocker prevents affected model dispatch. An error after consumption follows TP19 and TP23, including the rule against replacing a consumed reviewer. Signing in again cannot restore expired steering, follow-up authority or a consumed run.

#### Registration, renewal and ownership

Bind each session to one registration. Store a non-secret reference in the execution definition. Verify issuer, subject, client and workspace as applicable. Email alone is insufficient. Never import credentials from a calling agent or switch identity silently during recovery.

Use a single foreground owner per local workspace and check overlapping provider scopes. Independent workspaces may share a model registration. Coordinate renewal per registration independently of repository leases.

* Allow concurrent reviews to use a valid grant. Serialize renewal per registration, reread the latest saved generation after acquiring the renewal lock and skip redundant refreshes. Only the authentication adapter may rotate credentials. Keep review locks out of network waits.
* Record renewal in progress durably before sending a rotating refresh request. Replace the complete credential set and clear that pending state atomically on success. If the outcome is uncertain or the replacement cannot be saved, block reuse of the old refresh token across restarts. Preserve evidence of temporary failures and distinguish them from confirmed revocation. Renewal never authorizes an untracked inference retry.
* Require exclusive access for interactive login or logout that would change a registration in use. Return a busy result while a foreground session holds it. Ordinary renewal can run during a review. If explicit reauthorization becomes necessary, close affected sessions cleanly, sign in and restart. TP23 governs recovery. This simpler setup costs the current session's pending steering and authority for future automatic follow-ups.

Verify concurrent renewal, interruption during rotation, denial, failed revocation, missing sign-in after restart and unattended operation without prompts. Document which failures require a new interactive sign-in.

### T29 — Local storage of model credentials (B selected)

**A — Owner-only plaintext file (rejected).** File permissions restrict access but leave readable secrets on disk. This is unacceptable even for a temporary file or a recovery copy.

**B — OS credential store (selected).** Store the complete token set in one encrypted, non-synchronising record per registration. On macOS use Keychain. Verify equivalent behaviour on another platform before enabling it. Disable fallback to files or another application's credential cache.

#### Credential access and failure handling

* Use an opaque reference for lookup. Never put tokens into labels, searchable attributes, settings, environment variables, command arguments, subprocesses, logs, diagnostics or journals.
* Store credential generation, rotation status, binding and expiry with the secret record. Keep one-use login material in memory. Omit reusable tokens from sign-in URLs and browser history. Revalidate the returned identity even if the account picker reappears.
* Ordinary reviews and status checks must access the store without interaction. If locked, denied, unavailable or awaiting a prompt, block affected requests and explain why. Keep status and orderly shutdown available. Never sign in implicitly or retry an uncertain rotation with stale tokens.
* Verify access control using the actual executable and launch context in both interfaces. Check record size, interrupted replacement, noninteractive denial and synthetic secret leakage. A package name alone cannot establish process isolation. If the store cannot meet these requirements, report that deployment as unsupported.

### TP28 — Model requests within the review queues

Use TP11's existing allocation of one active assignment per reviewer lane and a separate, serial coordinator queue. Each active lane can own one local inference request at a time. The coordinator can own one more for conversation, refinement or convergence. The model backend serves these callers concurrently. It adds no separate queue or fixed limit shared by all reviewers.

For example, with three configured reviewers, up to four local inference attempts can be active in one foreground process. If two reviewers are reading Git and the third is compacting its context, only the compactor and possibly the coordinator are using the model. A lane that finishes its assignment and cleanup can move to the next PR while the first PR waits for its remaining evaluations. TP11 still requires all evaluations for that PR before convergence.

* The owner checks current authority, credential availability, request size, cancellation and deadline before dispatch. A retry rechecks eligibility under TP19, preserves the frozen request and waits for prior local cleanup. Backoff holds no open stream. The lane remains assigned to its run.
* Compaction uses the requesting agent's lane after a complete exchange. It creates no extra concurrent model call. T3A protects the episode, including any wait for access, under the original deadline. Ordinary stop takes effect on exit. Input, deterministic status and steering receipts stay responsive throughout.
* TP27 serializes token rotation only for the affected registration. Other callers awaiting that renewal keep their own deadlines. A caller timing out cannot discard another caller's renewal or cause a second rotation. Recheck the saved generation and relevant admission conditions before sending.

This bounds locally owned attempts to at most `N + 1` per foreground owner. Other owners and remote work that outlives a disconnected request can add provider load. Increasing the reviewer count can increase contention and throttling. Follow TP19's bounded retry policy and report exhausted or unavailable service explicitly. There is no throughput guarantee, cross-process model scheduler or review-wide token quota.

Verify with overlapping reviews, a compaction during steering, a shared renewal, a throttled request and a cancellation during stream cleanup. Check that no lane overlaps its own attempts, a free reviewer can advance to another admitted PR, and coordinator convergence always waits for every required evaluation of its own PR.

## Alternatives Considered

These eight options correspond to [Alternatives Weighed](../../concepts_brief.md#alternatives-weighed). Their dispositions refer to this design. They are independent of any deployment's implementation status.

### Who controls a model turn?

**ALT1 — Delegate the entire review to another local agent**

A local agent can reuse its own execution and sign-in path. A prompt-and-response handoff, however, hides intermediate requests and tool execution. The harness needs to select each request's context and determine which response it can accept.

TP7 and T10A retain the conversation in the application and isolate transport behind a configurable backend. This adds responsibility for authentication, streaming and uncertain outcomes (TP19, TP27, T29).

**ALT7 — Delegate reviewer creation and automatic compaction to the model provider**

The harness needs to assign every independent evaluation, keep each reviewer's work private and control when a checkpoint replaces earlier exchanges. Delegating those decisions would make the workflow depend on the provider's scheduling and retention rules.

The harness runs reviewers as coroutines. The coordinator waits for every assigned evaluation before combining the findings for a PR. A free reviewer can begin a different PR. Compaction uses the agent's existing request slot and releases old tool results only after the replacement context passes validation. This puts supervision, cancellation and recovery in the application. Scaling gains remain unmeasured (TP6, TP11, TP20, TP28).

### How much evidence does a review need?

**ALT2 — Set a fixed token budget for each review**

A fixed allowance would impose a stopping rule before review costs have been measured. It would make token use more predictable at the risk of cutting off an investigation while required checks remain open.

TP20 checks whether each request fits and calibrates its local estimate against normal response usage. Capacity pressure triggers compaction. Total review cost remains variable. Broader measurement and optimisation are later work.

**ALT3 — Add a separate coverage threshold for completion**

Outside the agreed scope. A count of files opened could show progress while missing the question that matters, such as whether a caller handles a changed return value. The review skills already define the required checks. TP10 preserves findings alongside gaps, and TP11 requires every assigned evaluation. A reviewer who stops with no findings and a missing required check has an incomplete assessment.

**ALT6 — Put the full source tree in every reviewer's initial prompt**

Superseded by D7. Upfront delivery avoids later reads, but repeats the same source across reviewers and consumes context before any reviewer has identified relevant files. Provider APIs supply PR facts and discussion. The harness pins the Git source so reviewers can independently search and read the same revisions in batches (TP8, TP22, TP26).

For example, a reviewer can follow a changed function into an unchanged caller. If a search returns only the first page, the reviewer can request the rest. If a required file is unavailable, the reviewer must record the gap. Extra retrieval turns can offset smaller prompts, so any savings must be measured over the full review.

### Who receives follow-up instructions?

**ALT8 — Let the TUI or headless client steer individual reviewers**

Deferred until coordinator steering has been evaluated. Direct delivery could reach a busy reviewer sooner. It would also require deciding which private run receives a message when a reviewer finishes one PR and starts another.

Both interfaces queue input for the coordinator. Acceptance means the message is held in the current session. The coordinator applies the message at the next safe boundary. If it is compacting its context, the message waits until compaction exits. Reviewers communicate only with the coordinator (T2A, T7B, T8A, TP5).

### Where should the project record its contracts?

**ALT4 — Bootstrap a README contract in every directory**

A guide in every directory would be premature while component boundaries are changing. TP24 keeps an operator entry point and the EGM design. Reconsider local guides if a concrete navigation or maintenance problem emerges.

**ALT5 — Maintain a second requirements system alongside EGM**

Keeping two current specifications would require reconciling every change across both. Retiring an earlier format can remove automated drift checks. TP24 protects enduring scenarios and useful behavioural tests before retiring obsolete documents or tooling. Runtime skills remain part of the application.

## Detailed Implementation

This is an implementation plan. The module names describe responsibilities in a proposed Python package. Adapt an existing component where it already fulfils that role. The checks describe evidence to collect before claiming support.

### I1 — Workflow storage and crash recovery (Q52A)

Use one versioned SQLite database, `workflow.sqlite`, per local operator workspace. Keep five typed store interfaces for batches, review cycles, PR observations, frozen results and delivery. A single connection and transaction must cover all participating stores for a decision. Merely changing their connection paths would still allow independent commits to disagree.

Consider a crash after all reviewers finish. If the coordinator has prepared a candidate but has yet to commit it, recovery needs the execution claim. If the result was committed but the TUI has yet to display it, recovery needs the pending delivery. Neither situation establishes that the operator acknowledged a result.

| Component | Responsibility |
| --- | --- |
| Configuration, ownership and startup | Resolve the workspace, acquire the relevant leases, then inspect state. Check database and sidecar ownership, paths and links. Keep read-only historical inspection separate from any operation that creates files or changes permissions. |
| `workflow_database.py` | Own schema validation, connections, transaction lifetime and explicit write outcomes. Refuse an unknown, partial or incompatible installation before exposing work. |
| Batch and cycle stores | Retain ordered input positions, exact admission authority, immutable execution definitions, the complete assignment set, claims and accepted evaluations. |
| PR tracking | Store independent lifecycle, comparison and discussion observations with their identities. Reject stale or incompatible versions at the decision boundary. |
| Finding coordination and completion | Prepare an uncommitted candidate. Preserve contributors, evidence, assessment gaps and exact result identity through finalisation. |
| Local delivery and recovery | Track presentation and the later explicit decision independently. Rebuild handles from committed work using TP23. |

#### Commit boundaries

1. **Admit a PR.** Fetch and revalidate evidence outside the transaction. Check expected versions, authority and consumption inside it. Commit the cycle, all required assignments, queue order and batch binding together. Other eligible PRs can proceed independently.
2. **Claim and evaluate.** Persist the exclusive run claim before execution. Accept a validated evaluation once for its expected slot and generation. A later transaction can claim convergence only after reading every required evaluation in the same database view. A failed output write does not release a consumed claim.
3. **Freeze at B5.** Complete external checks before taking the coordinator boundary. Order steering acceptance and finalisation together. Earlier accepted steering still awaiting application defers completion. Recheck ownership, generation, lifecycle, cancellation and contributors. Commit the decision, result, completion and pending display together, even with no comments. Release the boundary before rendering output.
4. **Acknowledge.** Record delivery independently. Validate the exact frozen result and action version, then consume the action and persist the operator’s decision with its origin. Report success only after commit. If the reply is lost, reconcile the action and result by identity.

Roll back on both typed failures and exceptions. A participating store may neither commit independently nor leave a live transaction open across an asynchronous wait. Keep Git, model, credential, network and operator waits outside transactions. If commit status is uncertain, settle the write and inspect durable identities before retrying or releasing the lease. Block dependent work while uncertainty remains.

Persist compatible numeric calibration state separately within the same namespace. Commit a changed size watermark before sending the request. Bind retained Git evidence by immutable reference. Keep credentials in protected storage. Pending steering, reusable profile answers, partial calibration samples and future follow-up grants end with the session.

Separate databases would require a recovery protocol for partial commits. A shared database can delay unrelated writers. Keep transactions short and test contention. Inject failures after each participating write, during schema creation, before and after B5, before display and after acknowledgement but before the reply. Reopen the database and verify each decision is complete or absent.

### I2 — Operator identity across Git hosts (Q53A)

Adding a verified account on another Git host preserves the same local workspace, database, review history and pending decisions. This local workspace has a different identity and lifetime from the workspace selected during model sign-in. Migrating older storage remains subject to TP23 and I7.

| Identity | Stable facts | Required checks |
| --- | --- | --- |
| Local workspace | An opaque ID recorded once with the local operator’s ownership record | Verify owner, ID, database binding and exclusive lease on every open. A changed path, missing file or reordered provider list cannot silently create a replacement. |
| Provider binding | Provider kind, canonical installation, resource scope and verified account | A credential profile locates credentials. Revalidate the authenticated account and permissions on use. |
| PR and review | Canonical repository and PR identity, admitted account, comparison, authority and execution definition | Recheck access for retained results and eligibility for new work separately. A shared database grants no cross-account visibility. |

Resolve the workspace from trusted local operator state. Distinguish creation from reopening. Allow one foreground owner per workspace across both interfaces. Before accessing mutable state, acquire workspace, overlapping provider-scope and migration leases in deterministic order at canonical locations independent of configurable data roots. Release partial acquisitions on failure. Check durable ownership as well as running processes. Resolve aliases against authoritative identities and reject overlapping claims or a mismatched database.

Keep an omitted or offline provider bound. Preserve its history and pending actions, withhold protected material and block affected dispatch. Independently authorised providers can continue if workspace ownership is sound. Revalidate returning accounts before use. Restoring connectivity cannot revive a previous session’s grant.

Separate identity validation in `operator_identity.py`, lease management in `operator_process_lease.py` and database checks in `workflow_database.py`. Test reversed configuration order, an added host, simultaneous launches with overlapping scopes, interrupted binding, a profile alias, one offline provider and a changed account. Verify the same checks for both interfaces, including history, audit and Git storage.

### I3 — Automatic Git account discovery and binding (Q54A)

The operator configures a provider, installation endpoint, credential reference and permitted scope. The first successful verification binds the account automatically. No account ID entry, account confirmation or unrelated discovery scan is required. Review confirmation remains a separate action.

1. Resolve the installation only through operator configuration. A PR URL or message cannot add an endpoint or choose arbitrary credentials. Offline metadata commands remain offline.
2. Establish workspace ownership and check for overlap independently of the supplied account. Use durable ownership, migration and review records to distinguish a new scope from a lost binding. Never reconstruct a missing identity from current credentials. Wait for compatible session initialisation before headless workflow effects.
3. Ask the adapter for an authenticated stable account identity and access to the requested repository. A local profile, display name or successful anonymous read is insufficient.
4. Read only the requested targets and necessary evidence. Reuse a complete, consistent response when it already proves access. A denied target cannot establish a binding. Another authorised target on the same host may do so.
5. Serialise competing first requests per workspace and installation scope. Keep network I/O outside the write. Recheck configuration, identity and ownership, then atomically record the verified binding. Expose it only when the ownership record and database agree.
6. Revalidate before protected reads, resumed work and dispatch. Check identity before and after acquisition. Discard material acquired across an account change. A renewal for the same principal preserves the binding. A different principal blocks that scope even after restart.

Automatic selection can bind an unintended but valid account. Show a safe account label, installation and recovery guidance through both interfaces. Never display credentials or private claims. A manual first-use prompt would add a setup decision to every new scope.

Keep the provider I/O in adapters and the decision in `provider_binding.py`. Test conflicting simultaneous requests, an interrupted commit, renewal, credential changes during acquisition, a denied target next to an eligible one and a direct request with no enumeration.

### I4 — Configurable model for reviewers and coordinator (D8)

The reference profile requests `gpt-6.3-astra` with `max` reasoning. Treat this as a configuration choice subject to verification. Resolve the backend, model and effort once for each admitted run. Use the same selection for every reviewer, coordinator conversation, interpretation requiring a model, refinement, synthesis and checkpoint. Status, access checks, tool execution and typed decisions remain deterministic application operations.

Validate the account, workspace, model access, effort, streaming, structured outputs, tools and capacity before dispatch. If the exact combination cannot be used, expose the blocker. Never silently change the model, account, effort or billing route. Where a previous launcher enforces another profile, replace those checks when switching backends.

Include the profile in capacity estimates and calibration keys. Start fresh unless the entire compatibility key matches. Preserve stored execution definitions. A default change alone neither starts a follow-up nor permits replay of incompatible continuation items.

Capture requests with a fake backend. Verify the reference selection across every role, a supported configuration change, an unavailable profile and recovery of work pinned to an earlier definition.

### I5 — A queued review after repository removal (Q55B)

A PR is confirmed and the full assignment set is committed. The process exits before dispatch. On restart the repository is absent from the list. Honour the exact prior admission if its original evidence, authorisation, access and execution definition remain valid. The operator can cancel that work explicitly.

| State | Required behaviour |
| --- | --- |
| Discovery, new submission, unconfirmed action or follow-up | Block new admissions outside the list. A session grant cannot override the list. |
| Durably admitted cycle | Recover only the original eligible assignments, order, intake origin, account, comparison, discussion, rules, bundle, reviewer count and execution profile. |
| Accepted reports or consumed claims | Keep accepted reports. Do not retry a consumed or uncertain run or replace a missing slot. Require all evaluations before convergence. |
| Access lost, different account or incomplete validation | Block the affected work with the specific reason. A stored repository descriptor grants no access. |
| PR material changed | Preserve the admitted snapshot, report the change and apply TP14–TP16. The unlisted repository remains ineligible for a successor. |
| Frozen result | Retain authorised inspection and exact-result acknowledgement. Neither authorises new work. |

Load admitted work by trusted cycle identity and prove eligibility at admission. Use bounded point reads to recheck installation, principal, permissions, source, discussion and lifecycle. Verify retained immutable evidence. Repeat the applicable checks at the invocation claim, convergence and B5. A caller cannot supply a bypass flag. Show the prior confirmation, current list status, disposition and any available cancellation action.

An explicit `repositories: []` permits status, results, cancellation and eligible recovery. Discovery returns no candidates without contacting a provider. Missing, unreadable or malformed configuration is an error. Test each case, including a removed last repository, a new reply, a changed commit, unavailable evidence and a cancellation racing dispatch.

### I6 — Bundled skills and repository ownership (Q56 and Q57B)

Select the platform guide from the registered adapter and tool guides from the role’s capabilities. Resolve review policy independently. Keep established obligations, an explicit choice of general checks only, and unresolved applicability distinct. Hosting platform, repository name, PR text and model suggestions cannot prove organisational ownership.

#### Proposed bundle layout

These resources describe the intended bundle. The [general review policy](../../skills/review/SKILL.md) and its conditional checks are portable instructions. Other guides depend on the enabled hosts and tools. Each installation ships only the resources it needs.

| Resource | Purpose |
| --- | --- |
| `manifest.yaml` | Role, activation condition, version, dependencies, supported tool contract, provenance, digests and disposition of inherited obligations. |
| General review method and selected references | Independent assessment, evidence standards, risk checks, severity, prior fixes and replies, and coordinator handoff. |
| Shared references | Common evidence, configuration and language checks loaded on their declared triggers. Report unavailable verification explicitly. |
| Individual domain profile and its references | Separate domain obligations and evidence requirements for each supported profile. Keep retrieval procedures outside the profile. |
| Conditional review overlay | Conditional checks for changes such as layered configuration or the skill bundle itself. |
| Common Git guide and one guide per host | Explain pinned Git objects once. Give each host its own efficient access patterns, identifiers, comparisons, discussions and anchor rules. |
| Individual guides for reading evidence, searching and loading guidance | Explain batching, search modes, result handles, limits and continuation. Include essential instructions with each enabled tool. |
| Headless client guide | Teach the external caller how to use TP25. Keep this guide outside reviewer context. |

Load immutable snapshots from package resources. Validate the entire selected dependency set. Remove any requirement for an installed skills directory. A missing mandatory guide is a configuration failure. Capture profile provenance, required evidence, obligations and bundle identity at admission.

#### Ask before confirmation

Two PRs arrive together. One has a configured profile and can proceed. The other needs clarification.

> **Coordinator** — Which checks should I apply to PR 42? I can use general checks alone or include the public API compatibility checks. I’ll reuse this choice for this repository during this session.
>
> **Operator** — It changes a library.
>
> **Coordinator** — Does the library expose a supported public interface?
>
> **Operator** — Yes, include the compatibility checks.
>
> **Coordinator** — I’ll apply the general and compatibility checks to PR 42. Shall I start the review and follow up on changes during this session?

The actual start action specifies the installation, repository, PR and exact comparison. Bind the question to the operator, target, intake origin, candidate version, evidence and allowed choices. Keep that item pending without occupying a reviewer lane. Ask a narrower question when the answer is unclear. Silence and a bare affirmation cannot select among profiles. Allow cancellation.

Headless callers inspect `workflow.status` and `actions.list`, then relay a specific profile decision through `actions.decide` with the expected version. Use the coordinator conversation for explanations. Steering alone cannot consume the action. Recheck eligibility, source, discussion and required guidance before offering a distinct start confirmation.

#### Reuse during the session

Keep the answer in owner memory outside model context. Bind it to the operator, installation, verified principal, canonical repository, decision reference and policy version. For another compatible PR in the same repository, display the selected rules and their origin before asking for its own confirmation. Existing requirements take precedence. An answer cannot widen access or transfer a follow-up grant.

Serialise concurrent answers with candidate changes. Replace obsolete questions with separate versioned start actions where appropriate. A late reply cannot overwrite the current choice. On restart, revalidate unconfirmed candidates. Retire a start action based on an expired selection and ask again if the rules remain unresolved. Keep the profile pinned to an admitted cycle.

Test a mixed batch, duplicate aliases, independent declines, a conflicting answer, a changed mapping and identically named repositories under different accounts. Restart with one admitted and one pending PR. Only the unresolved pending PR needs another answer.

### I7 — State migration and component boundaries

Give the new database its own schema version and workspace identity. Use foreign keys and enforce uniqueness of action decisions by identity and version, run claims, accepted evaluations by cycle and slot, finalisation decisions by generation and acknowledgements by frozen result. Validate positive counts, nonnegative generations and compatible variants at construction and decoding.

Where earlier state exists, inventory it through a read-only `legacy_state.py` adapter. Include committed sidecar data, source schema versions, ownership, snapshot digests and record counts. Never run old startup repair during inspection. Under the ordered leases, stage proven records in an inactive migration. Reconcile every source identity and disposition. Activate the validated schema, migration identity and review history in one transaction. Resume only from matching source evidence. Exclude old writers before activation and prevent automatic downgrade.

| Earlier responsibility | Preserve in the workflow database |
| --- | --- |
| Review batches | Ordered positions, aliases, exact targets, actions, admitted cycles, successors and queue order. Several positions can refer to one review. |
| Review cycles | Versions, execution definitions, slots, claims, authorisations, outcomes, interruptions and merge evidence. Apply TP23 per assignment. Keep incompatible model executions historical. |
| PR tracking | Canonical targets, comparison and discussion history, independent provider clocks and the latest consumed inputs. Reject ambiguous mappings. |
| Frozen results | Original result, generation, contributors, decision and known assurance limits. |
| Delivery | Results with or without comments, presentation receipts and proven explicit decisions. Never create an acknowledgement from a display or an earlier intent. |

Keep action kind, exact subject, version, provenance and outcome with the relevant batch or result. Retain the original admission evidence independently of expiring grants. Store compatible calibration separately under TP21. Diagnostic retention cannot delete workflow evidence. Leave historical material intact. Test unsupported versions, partial records, interrupted activation and conflicting owners.

### I8 — Agent loop, model access and context

An **agent definition** fixes the role, instructions, tools, output contract and model profile. An **agent run** owns one private conversation, generation, task and cancellation state. A **model turn** requests one decision. A **request attempt** sends a frozen request. The **harness** validates calls, schedules runs and commits workflow changes.

Use immutable typed values, explicit outcomes and pure functions for policy and validation. Place network and storage effects in adapters. The following modules are proposed boundaries for the Python implementation.

| Component | Contract and checks |
| --- | --- |
| `agent_loop.py` and model response types | Construct a complete request from pinned inputs and private context. Check capacity, await the backend and validate the whole result. Execute an authorised tool group and append correlated outcomes, or validate the role’s final output. Test repeated tools, refusal, cancellation, missing outputs and invalid mixed completions without a review-wide turn limit. |
| `model_attempts.py` | Apply TP19. Freeze each turn once. Keep the generation and original deadline across attempts. Test throttling, definite rejection, uncertain dispatch, late completion and duplicate usage. Retrying a request cannot allocate another reviewer run. |
| `openai_responses.py` | Translate ordered items, opaque continuation data, tools and strict schemas at the backend boundary. Assemble streamed items before execution. Use synthetic responses for interleaved deltas, refusal, incomplete streams, usage and transport resends. |
| `openai_auth.py` and the credential store | Keep registration, callback validation, identity checks, renewal and revocation separate from protected storage. Test concurrent refresh, uncertain replacement, wrong workspace, inaccessible storage and incomplete sign-out with synthetic secrets. Qualify the actual launcher separately. |
| `context_capacity.py` and `calibration.py` | Size the supported wire representation. Pair eligible usage with the original estimate. Apply T23B’s seven guardrails and commit TP21’s compatible state through I1. Test rounding, equality, larger inputs, revision races, resets, missing usage, persistence failures and restart. |
| `compaction.py` | Freeze the complete recent suffix, earlier history cut and previous checkpoint. Use the same backend without investigation tools. Validate CP1–CP4, references, pruning and resumed capacity, then commit once. Test no progress, invalid cuts, repeated summaries, failed validation and protected cancellation. |
| `steering.py` | Keep a private ordered queue of session, sequence, identity, text and disposition. Apply TP5 at B1–B5. Test fitting the oldest messages, concurrent arrivals at finalisation, retries, stop and owner loss. Commit context inclusion and delivery state together. |
| `reviewer_agent.py` | Record independent work under T11, inspected evidence, counterexamples and gaps. Test private contexts, prior findings, incomplete assessments with findings and unsupported claims that checks ran. |
| `finding_synthesis.py` and coordinator | Use the same loop for conversation, interpretation, refinement and convergence. Bind synthesis to the full evaluation set. Preserve attribution, disagreements and unavailable proof. Check intervening steering. Only the application can commit results. |

Generate strict schemas from the same closed variants used by the codecs. Reject undeclared fields and illegal combinations. Validate the admitted run, source, assessment status, findings, obligation outcomes, evidence and gaps independently of any echoed IDs. A complete assessment with no findings is clean. Execution failure and cancellation have distinct outcomes. Checkpoints require the frozen cut, all four sections, retained references and explicit pruning proposals.

### I9 — Repository adapters, evidence and tools

The workflow performs live reads. Reviewers request focused details from admitted snapshots. A new Git host supplies a read adapter, a compatible usage guide and evidence that the shared contracts hold. Adding a platform never selects a domain profile.

| Component | Contract and checks |
| --- | --- |
| `repository_provider.py` | Define typed discovery, exact resolution, identity, permissions, comparison, discussion, lifecycle, anchor and revalidation operations. Distinguish an empty complete result from unavailable, inconsistent or partial evidence. Test another synthetic host without changing the agent loop. |
| Per-host adapters | Keep authentication, paging and wire translation private. Await asynchronous transports, and use bounded workers for blocking SDKs. Test account changes, redirects, truncation, duplicate pages, edited or removed replies, independent source and metadata versions, and comparison anchors. Expose read operations only. |
| `review_evidence.py` | Assemble attributed comparisons, source, baselines, discussion from all authors and available proof. Preserve versions and digests. Recheck before and after acquisition. Enforce TP14’s separation of prior conclusions from independent review. |
| Git mirror and process control | Scope storage by verified installation, repository and access. Keep required objects reachable and read exact trees and blobs. Bound output, time and child lifetimes. Cover concurrent fetches, moved references, missing objects and cancellation. Never run hooks, filters, builds or tests from reviewed repositories. |
| `git_search.py` | Support literal and POSIX extended searches of permitted pinned objects. Return exact locations, context, omissions and continuation. Cover ambiguous paths, unsupported patterns, binary data, symlinks, submodules and partial reads. |
| `review_tools.py` | Register the three TP22 tools below. Validate the schema against the pinned guide, batch independent reads and preserve result order. Test direct intake with deterministic provider doubles and rejection of references from another run. |

#### Wire projection for TP22

| Tool | Closed request variants | Result and continuation |
| --- | --- | --- |
| `read_review_evidence` | Ordered nonempty `batches` containing a `scope_ref` and nonempty `operations`. Select by `kind`. Use `changes` with paths and before/after line counts, `source` with revision role and inclusive ranges, `tree` with role and path filters, `discussion` with PR section or thread references, or `retained` with an evidence reference. | Preserve call, batch and operation order. Return the sections with pin, path, location and anchor evidence where available. Reference exact retained material for later detail. |
| `search_review_evidence` | Same batch envelope. Choose `paths` or `text` by `kind`. Both take a revision role and path filters. Text also takes patterns, matching mode, case, whole-word and adjacent-line options. | Include searched scope and completeness for each pattern, context and exact locations. Distinguish no matches from unavailable content. |
| `load_review_guidance` | Ordered nonempty `resource_refs` from the caller's pinned skill catalog. Limit selection to its permitted role, version and applicability. | Return the requested resource versions, bodies or exact sections and load dispositions. Loading a guide cannot grant a tool. |

Use `source`, `target` or `baseline` for the revision role, positive one-based line numbers and nonnegative context sizes. Validate the whole outer call before dispatch. Include `call_id` and a separate outcome per position with evidence identity, completeness, explicit gaps and optional continuation. Keep successful data when another admitted operation fails. Bind opaque continuations to the run, scope, request, resource version and next position. A later page uses the same immutable source, even after compaction. Withhold an inline anchor when its comparison cannot be proved.

### I10 — Intake, scheduling and completion

| Workflow | Responsibilities and verification |
| --- | --- |
| Proposal and dispatch | Keep direct and discovery origin distinct. Preserve input order, aliases and per-item outcomes. Apply only the permitted discovery bypasses. Resolve profile questions before confirmation, recheck the exact candidate and register every slot together. Test mixed submissions and simultaneous requests. |
| Eligibility and tracking | Apply TP14–TP17 consistently. Keep title exclusions, author selection, source, comparison, lifecycle and discussion facts distinct. Test conflicting observations, merge in progress, exact-source merge, closure, reopening, rename and unknown state. |
| Revalidation | Separate discovery, active-work safety checks and explicit revisits. Test empty and changed repository lists, a reply without a commit and unknown freshness. Add no idle follow-up watcher. |
| Scheduler and `reviewer_tasks.py` | Run one FIFO per reviewer lane and a separate serial coordinator queue. Each lane can start another eligible admitted assignment after cleanup. Reserve one local inference attempt per active lane and one for the coordinator. Track cancelled I/O until settlement. Test fairness, slow peers, late callbacks, protected compaction, shutdown and cancellation. |
| Cycle and report validation | Keep cycle, slot, run, generation, turn and attempt identities distinct. Allocate T11 checks within the configured count and report missing independence evidence. Test duplicate claims, wrong generations and incomplete reports retaining findings. |
| Convergence | Require one validated evaluation per expected slot. Synthesis preserves attribution, evidence, remaining gaps, prior findings and disagreements. A failed run leaves an unconverged collection. Race B5 with steering and a competing successor. |
| Delivery | Separate convergence, display eligibility, delivery and acknowledgement. Exercise lost replies, historical results, duplicate decisions and results with or without comments. Check that the local decision has zero remote effects. |

**Successor ordering** — Fetch current evidence outside the transaction. Compare it with both the latest consumed input and the named historical result. Reuse compatible pending or active work. Ask before starting a fresh review when unchanged. A verified change needs a compatible live grant or a new start decision. Recheck predecessor, action or grant, lifecycle and comparison versions together. Register the successor and prevent superseded work from committing in the same transaction. Reject late outputs. A failed preparation or lost race cannot by itself cancel the previous cycle. Reconcile an uncertain commit before dispatch. Keep capacity reserved until prior work settles.

### I11 — Foreground interfaces and operational settings

Use a single package entry point for `tui`, `headless`, TP27’s explicit authentication commands and offline discovery. Help, version, schema, capabilities and guide lookup must work without opening mutable workflow state, reading credentials or contacting a service. Both modes use the same validated settings and repository selection.

* **Application actions.** Keep action identities, typed decisions, expected versions and session profile choices in `workflow_actions.py`. Order competing answers, admission, cancellation and acknowledgement through shared operations. Exercise aliases, access changes and expiry without a model.
* **Terminal.** Parse direct submissions and keep selected actions separate from conversation. Show progress and confirmation scope, including a reused choice. Preserve responsive input during work and compaction. Keep history scoped to the operator and prevent terminal control effects from submitted text.
* **Headless.** Use `headless_protocol.py` and `headless.py` for schemas, codecs and transport. Generate discovery data from the definitions used to validate TP25. Test the complete caller journey with controlled adapters, including missed events, slow readers, invalid input, EOF, protected stop, restart and expired receipts.
* **Events and audit.** Correlate safe progress with subject and sequence. Keep terminal output off the machine stream. Record actual outcomes, identities, durations and redacted diagnostics. Exclude credentials, callback data, private reasoning, raw tool bodies and conversation transcripts. Verify rotation and failure handling.
* **Configuration.** Keep settings and repository selection separate. Each installation has a stable local reference, provider kind, verified endpoint, credential reference and permitted scope. Each repository refers to an installation, canonical identity and optional policy mapping. Keep Git dependencies separate from review targets. Reject unknown variants, nonpositive limits and capacity below a full reviewer batch. Never save session answers to configuration.

#### Protocol and initial settings

Use application schema version 1 over the TP25 envelope. Require declared fields, types and bounds. Reject extra fields, duplicate keys, malformed numbers and incompatible versions. Keep standard protocol errors and typed workflow outcomes distinct from these application errors.

| Code | Meaning | Code | Meaning |
| --- | --- | --- | --- |
| `-32001` | Session not initialised | `-32005` | Receipt unavailable |
| `-32002` | Incompatible version | `-32006` | Wrong session |
| `-32003` | Invalid request sequence | `-32007` | Session closing |
| `-32004` | Conflicting request ID | `-32008` | Overload |

Questions expose the exact target, action identity, version, choices and reuse scope. Bind a start decision to the candidate, profile and follow-up scope. Bind an acknowledgement to the frozen result. Publish committed coordinator replies separately. Keep private content out of notifications.

The following starting values bound individual operations and retained transport data. They imply no measured performance, cost or accuracy guarantee and impose no cumulative review budget.

| Boundary | Initial setting and failure behaviour |
| --- | --- |
| Model I/O | Allow 10 seconds to connect, 300 seconds of inactivity and 600 seconds overall per logical turn, including retry and backoff. A compaction episode has one 600-second deadline across attempts. Use the earlier applicable deadline. A pending stop during compaction can therefore wait up to the remaining episode deadline plus cleanup. Permit at most two physical inference attempts per turn under TP19, including at most one replay after uncertain dispatch. Delay an eligible retry by at least one second and honour longer provider guidance only if it fits. A replay can duplicate charges. |
| Authentication and repository I/O | Use 10 seconds to connect, 60 seconds for a read and 300 seconds for one retrieval including pagination or one Git operation. Start with four blocking adapter workers. Apply the same connection and read bounds to authentication exchanges. Allow one retry for transient revocation failure within a 150-second deadline. Never blindly repeat an uncertain rotating refresh. A deadline fences acceptance while cleanup retains capacity. |
| Context sizing | Retain the last two complete exchanges. Start with a safety margin of 10% of the raw input estimate rounded up, in addition to TP20's correction. Use a qualified local tokenizer for the selected model and a versioned allowance for framing and supported opaque items in the complete input projection. Verify its coverage against representative requests, including tool schemas and continuation items. Block unsupported projections. Reserve the full verified output ceiling under TP7, plus TP20's future growth and checkpoint requirements. |
| Tool delivery | Start with a 32 KiB encoded content allowance per logical tool group, alongside separately sized correlation and continuation metadata. Plan the complete group before starting tools. Return focused sections and continuations. If even mandatory metadata or an indivisible item cannot fit, report a capacity gap. Never limit the assessed diff to the first page. |
| Headless transport | Use 1 MiB per newline record, up to 32 batch entries and 64 in-flight commands. Bound each input and output buffer to 4 MiB. Check response space before accepting grouped requests, page bulky content and coalesce only expendable progress under TP12. Do not discard an accepted command to fit later traffic. |
| Session retrieval | Keep up to 256 completed request receipts or 8 MiB, whichever fills first. Keep up to 128 committed public replies or 8 MiB on the same basis, until eviction or exit. Evict oldest completed entries first. Never evict pending work to hide an outcome. Preserve the ID high-water mark, expiry dispositions and independently durable workflow decisions. |

Use three reviewers, six outstanding tasks, six pending dispatches and one day of diagnostic retention as example starting settings. Keep the limits configurable. Show effective public limits at initialisation. Test immediately below, at and above each boundary. Check for partial dispatch, truncation, duplicate acceptance, reset deadlines and failure to admit a whole batch after changing the reviewer count. Verify the supported caller separately from simulated transport tests.

### I12 — Cutover, verification and documentation

#### Retire superseded paths

Where an installation replaces earlier software, transfer each supported behaviour and regression test before retiring its previous implementation. Check callers, imports, dependencies, fixtures, configuration and entry points after each transfer.

| Earlier behaviour | Destination and evidence |
| --- | --- |
| Separate launchers, preview modes and operator setup | I2, I3 and I11. Verify one owner, equivalent access checks and shared actions. |
| Delegated model execution and individual worker processes | I8 and I10. Preserve retry, cancellation, isolation and cleanup coverage. |
| External repository commands and workstation skills | I6 and I9. Move complete, partial and indeterminate examples to deterministic adapter fixtures. Verify the installed bundle offline. |
| Alternate prompt interpretation, delivery and historical writers | I1, I7 and I11. Preserve explicit operator decisions and read-only access to supported history. Remove parallel policy or publication paths. |

#### EGM documentation transition

Keep a concise operator guide, one current design, its brief and the review record. Use the guide for verified setup, credentials, command discovery, both interfaces, confirmation, steering, compaction, recovery and limitations. Keep runtime skills as versioned application resources. The draft and historical reports record design development and cannot supersede the current design.

Apply TP24 to earlier specifications and diagrams. Preserve the agent and tool loop, queue ownership, isolation and recovery flows, with text equivalents. Map each enduring scenario to its destination and move meaningful behavioural assertions into ordinary test discovery. Verify defaults, logging and retention independently of any previous document format. Check links, dependencies, launch commands and coverage before retiring obsolete format checks or duplicate documents. Record any lost automated drift detection.

#### Evidence required at handoff

1. **Offline workflow.** With synthetic transports and a controlled clock, exercise a mixed batch through both interfaces. Verify one session clarification, separate confirmations, a slow reviewer, another PR progressing, protected compaction, queued steering, all required evaluations and no-op acknowledgement. Repeat with a reply, unchanged revisit, stale decision, cancellation and restart. Check command and model-call counts against actual transitions.
2. **Failure isolation.** Interrupt each commit, credential exchange, transport attempt, tool group and shutdown step. Verify immutable evidence, current access, session expiry, no duplicate execution, no unauthorised disclosure and no remote writes. Include removed repositories and missing mandatory guides.
3. **Integration.** Qualify the model grant and limits, credential storage, retry control, host adapters, Git dependencies, caller process and upgrade exclusion. Mark specific missing evidence and withhold affected capabilities.
4. **Repository checks.** Apply strict typing and boundary validation to Python changes. Run the project’s tests and static checks against the actual workspace. Verify packaged guide dependencies, documentation links and final dependencies. Record unresolved evidence and review the exact final changes after the last edit.

These are proposed implementation and verification steps. No deployment, data migration, credential change or deletion follows from this document.

## Decision history

The following choices describe the reference design. They confer no access or permission to operate a deployment.

| Decision | Scope |
| --- | --- |
| T1–T10 | One foreground owner runs the TUI or CLI. The harness owns the loop, explicit request history and independent reviewer coroutines. Apply coordinator steering at B1–B5. Compact automatically with visible progress, a protected model-written checkpoint, recent complete exchanges and validated pruning. Pending messages expire with the session. |
| T11–T14 | Collect all required independent evaluations before combining them. A free lane can advance to another PR. Expose a persistent, newline-framed JSON-RPC CLI and caller guide. Resolve mixed lists of exact targets independently. |
| T15–T20 | Confirmation can grant follow-ups for verified changes during the same session. Check explicit revisits and required workflow transitions. Preserve lifecycle, selection and repository checks. Final acknowledgement records a local no-op. |
| T21–T25 | Bound uncertain replay per request. Calibrate local estimates against ordinary usage, applying guarded decreases and compatible durable snapshots. Offer three batched evidence and guidance tools. |
| T26–T29 | Migrate only provably compatible unfinished work. Use increasing request IDs and bounded receipts. Read PRs through scoped provider adapters and pinned Git source. Keep model credentials in the protected operating-system store. |
| TP24 and TP28 | Preserve useful checks when moving documentation into EGM. Allow one local model request per active reviewer lane plus one for the coordinator, including retries and compaction. |
| Q52A–Q54A | Share one transactional workflow database in a stable local workspace. Bind the first verified account automatically within its permitted scope. |
| D8 amendment | Select the configurable reference model and effort in I4 for every role. Existing work retains its original execution definition. |
| Q55B–Q57B | Removing a repository blocks new admissions. Preserve eligible admitted work. Clarify uncertain rules with the operator and reuse a compatible answer within one session. Confirm each new PR separately. |
| Q58A and Q59A | Record the twelve implementation sections and identify this document as the current design. The initial limits are proposals for integration tests. |

## Review record

The Elephant–Goldfish Model (EGM) separates drafting, independent review and decisions about the findings. These reports adapt earlier reviews to a general audience. Their ratings describe the revisions reviewed. A recommendation becomes a design choice only after a separate decision.

| Stage | Report | Focus |
| --- | --- | --- |
| 5 | [Initial Zoom Out](../../zoom_out_report.md) | Architecture, reuse and operating risks |
| 6 | [Comprehension](../../comprehension_report.md) | What a reader can infer and which decisions are ambiguous |
| 7 | [Critic review](../../critic_report.md) | Feature contract, structure and wording |
| 8 | [Intermediate Zoom Out](../../intermediate_zoom_out_report.md) | Interactions between the feature contract and implementation plan |

The implementation readiness test is still pending. No runtime, credential, migration or performance claim follows from these reports.

*Drafted with EGM · General edition*
