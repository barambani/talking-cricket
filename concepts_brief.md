# An explicit agent harness for pull request review

* **Stage** — Concept brief for a dry-run MVP.
* **Companion documents** — [Current design](docs/designs/pr-reviewer-agent-harness.md), [brainstorm review](goldfish_brainstorm_review.md) and [design draft](design_draft.md).
* **Scope** — This brief describes intended behaviour. It makes no claim about an existing installation, codebase, service entitlement or completed verification.

## Overview

An operator asks one coordinator to review pull requests (PRs). The coordinator arranges independent reviews of the same pinned change, reconciles their findings and presents proposed comments locally. The operator confirms each initial review before it starts. A later acknowledgement records a decision about the exact result shown. It publishes nothing.

The application owns the agent loop. It constructs each model request, validates tool calls, executes permitted operations and returns evidence to the requesting agent. It also owns conversation history, reviewer scheduling, cancellation and context compaction. A configurable model backend handles transport.

A terminal user interface (TUI) and a headless command-line interface (CLI) offer the same operations. Both accept coordinator messages while reviews run. Reviewers communicate only with the coordinator.

The operator can discover eligible work or submit exact targets. For example, `review these prs <PR URL> <provider-qualified PR identifier>` resolves only those targets, including first-time reviews. Direct intake bypasses discovery filters for age and author. Every target still needs identity, access, scope and evidence checks.

All repository integrations assume Git. The harness obtains PR facts from each host and reads immutable source through a shared Git service. It bundles a small set of tools and the skills needed to use them. The role of each component should be clear from its name and responsibilities. Keep enduring design guidance in EGM documents and operational skills with the runtime.

## Analysis

### A1. Model access and API transition

Start with one OpenAI API backend. The reference profile selects `gpt-6.3-astra` with `max` reasoning for independent reviewers and every coordinator model call, including synthesis, refinement and each run’s checkpoint. Keep the profile configurable. Verify the selected account, model, effort, tools, structured outputs and effective capacity before use. Preserve earlier execution records when changing the default.

**C1 — Model compatibility.** A label in an interactive application does not establish that the same setting is available through an API. Treat an unsupported request as a configuration problem. Never silently substitute another model, effort, backend, account or billing arrangement.

The application obtains its own authorisation for the selected account and workspace. Both interfaces share explicit sign-in, status, renewal and sign-out behaviour. Keep persistent secrets in the operating system's protected credential store. On macOS, use a dedicated, local Keychain item. Never write plaintext tokens to disk, including temporary files, or include them in logs, child process arguments or diagnostic output. Keep transient sign-in material in memory. Serialise renewal per registration. If access is blocked, withhold affected model calls and leave local status and shutdown available.

Where a previous implementation delegates execution to another agent, preserve useful lifecycle, validation and persistence code. Replace the text-only execution boundary with typed model requests, tool calls and outcomes. Verify the deployed application's credential access, permissions and model capabilities independently.

### A2. Loop, backend and failure handling

Each agent works through the same basic loop.

1. Assemble the permitted instructions, retained exchanges, current task and relevant tool definitions for this agent.
2. Check authority, deadline, cancellation and request capacity. Send the complete retained input through the configured backend.
3. Validate the response. Correlate each proposed tool call with its arguments, role, evidence scope and eventual result.
4. Execute permitted calls and feed the results into the next turn. If the model submits a report, validate its evidence, required checks and outstanding gaps.
5. Finish with an explicit outcome. Distinguish a complete assessment from a partial one, a failed or cancelled run and exhausted context.

The model chooses where to investigate. Typed application code controls what may execute. Keep wire formats, authentication and SDK types in the backend. Send retained history explicitly so the loop can reconstruct the request without depending on a provider's conversation store. A model stopping does not establish exhaustive defect detection.

**D11 — Agent lifecycle and compaction.** The application starts, isolates, schedules and stops reviewers. Use one small compaction interface with a basic implementation. At a complete exchange boundary, check whether the next request leaves room for output, further tool work and a checkpoint. The reference route reserves the full verified output ceiling, including reasoning. Trigger compaction early enough to fit the checkpoint request itself.

Show **Compaction in progress**. The model writes a checkpoint for older exchanges while the application retains recent complete exchanges. Validate the replacement against the current agent and conversation before committing it. Only then discard unneeded tool-result bodies. Evidence references must still resolve to the original material. Preserve instructions, authoritative evidence, pending actions and steering outside the replaceable history. A failed or stale checkpoint leaves the prior valid context intact. Report inability to continue if the required material still cannot fit.

**Capacity estimation.** Estimate locally and compare the estimate with trustworthy input-token counts from normal responses. A missing observation provides no evidence. Keep a nonnegative correction separate from fixed reserves. Increase it immediately when a valid residual exceeds it. Initially allow a decrease only after 20 distinct, consecutive qualifying requests under compatible settings and the current revision. The window must cover the largest admitted input estimate. Limit each decrease to 10% of the correction, rounded down, and keep at least the largest observed residual. Reset the window after a capacity rejection. Retain compatible numeric state across restarts and require new evidence for decreases. These parameters are design choices, with no measured accuracy guarantee.

**Concurrency and retries.** With N configured reviewer lanes, one foreground owner can have at most N + 1 local model attempts active, including the coordinator. A retry or checkpoint uses its agent's existing slot. Allow bounded replay of an unchanged turn only while it is still owned, live and uncommitted. Use distinct attempt identities and accept at most one response. A remote attempt may outlive a disconnect. Local concurrency therefore cannot predict provider load or cost. Never lower the required reviewer count in response to pressure.

### A3. Tools and immutable evidence

**D15 — Optimise the whole review.** Choose operations by the work they save across discovery, intake, independent reviews, synthesis and follow-ups. One large response may cost more context than several focused reads. Keep predictable acquisition, pagination, parsing, joins and batching in Python. A useful tool can combine several internal methods.

| Proposed tool | Purpose | Example |
| --- | --- | --- |
| `read_review_evidence` | Read focused, batched material from an admitted review. | Obtain changed hunks and the corresponding definitions from the pinned source. |
| `search_review_evidence` | Search a declared scope and report exact matches, remaining detail or gaps. | Find callers of a changed function, including files outside the diff. |
| `load_review_guidance` | Retrieve permitted operating instructions and resources from a pinned bundle. | Read supported search syntax and how to continue a partial result. |

These are model-facing operations. Discovery, confirmation, admission, freshness checks and result commitment remain under application control. The model receives short references to evidence it may access. The application enforces the full role, assignment, revision and bundle bindings. A reference cannot expand permissions.

**D7 — Pinned source.** Use the provider API for PR metadata, discussion, changed files, comparison details and valid line anchors. Resolve the exact source and target commits and the comparison the host actually used. Fetch required Git objects into application-managed storage. Verify content identities and keep the full admitted source available without placing an entire tree in each initial prompt.

All reviewers begin with the same immutable overview and applicable instructions. Each independently requests the diff, related source, searches and evidence needed for its assessment. Results carry revision, path and line references. State whether a selector is exhausted, has further retrievable pages, contains gaps, is unsupported or failed. A failed page cannot count as a search with no matches.

Raw immutable Git content may be shared read-only. Conversations, findings, tool-result caches and mutable workspaces are private to each reviewer. A shared derived index would need a separate provenance and isolation contract. Source inspection requires neither a runnable checkout nor execution of repository code.

A local mirror incurs acquisition and storage costs. Progressive access adds retrieval turns and makes context management important. Measure the entire workflow before claiming savings.

### A4. Repository providers and persistent identity

**D13 — Git-based extensions.** A common repository format makes source access reusable. Hosts can still disagree about PR identity, comparison bases, lifecycle states, line anchors and discussion history.

| Boundary | Responsibility |
| --- | --- |
| Shared Git source service | Acquire exact objects and expose immutable trees, file contents, comparisons and source search. |
| Repository provider adapter | Resolve identifiers, discover candidates, verify the principal, collect PR facts and observe changes. Own host authentication, transport, paging and capability differences. |
| Application and tools | Combine facts into typed operations, enforce authority, bind evidence to review cycles and expose compact outcomes. |

Use direct Python adapters over each supported host's API or SDK. Keep transport and pagination hidden from agents. New hosts supply an adapter, validated capability declarations, composition wiring, evidence tests and a matching usage skill. Return explicit unsupported outcomes for unavailable capabilities. Avoid host-name switches in the model loop.

Identify a PR by provider, configured installation, canonical repository identity and provider PR identity. A URL, title, branch name or bare number alone cannot prove equality. A review cycle also fixes the comparison, source evidence, configuration, applicable profiles and reviewer count.

Preserve independent observations of PR metadata, source changes and discussion when the host provides them. A newer observation in one stream cannot establish freshness in another. Keep causal reply relationships and report missing or contradictory evidence explicitly. Recheck identity, completeness and principal when changing acquisition methods.

Carry qualified identities through histories, the last processed observations and frozen results. Where older records lack those identities, migrate only provable mappings. Require exclusive ownership during transition and prevent two versions from admitting the same work.

**Workspace and binding (Q53A and Q54A)** — Adding a Git host preserves the local workspace, history and pending decisions. The operator configures the installation, credential reference and scope. On first use, verify the authenticated identity and requested access, then bind that account automatically. Recheck it on later use. Block changed accounts, missing prior bindings or ambiguous ownership. Never scan unrelated repositories to establish a binding. Review confirmation is separate.

**Repository removal (Q55B)** — The list controls discovery and new admissions, including follow-ups. An explicit empty list selects nothing. After removal, an already admitted review remains eligible under its original definition if its authorisation, evidence, current access and lifecycle checks still hold. Use explicit cancellation to stop that work.

### A5. Self-contained skills and upkeep

**D14 — Platform and domain separation.** Each Git host supplies its own operating guide. Use reliable ownership evidence to establish mandatory requirements. Two repositories on one host can require different profiles, and the same profile can apply across hosts.

**Clarification (Q56 and Q57B)** — When review policy is unclear, the coordinator asks which checks to apply. Ask a narrower question if needed. Keep that target pending while other PRs proceed. An authorised choice establishes the applicable rules without proving ownership. Reuse it for compatible requests in the same repository and session, display the rules and obtain confirmation for each new PR. On restart ask again if the choice remains unresolved. Admitted cycles retain their recorded rules.

**D16 — Individual tool guides.** Each enabled tool that requires operating knowledge gets a version-matched guide. A search guide should explain supported patterns, escaping, scope, batching, continuation and common mistakes. If a structured query tool is added, give it its own examples and limits. An internal JSON helper does not imply that arbitrary expressions or shell commands are available.

| Skill responsibility | Contents |
| --- | --- |
| Shared review method | Evidence standards, impact analysis, counterexamples, justified findings and completion criteria. |
| Common Git practices | Revision pinning, file references, diff reading and inspection of related source. |
| Per-tool usage | Supported arguments, efficient request sequences, result interpretation and recovery from incomplete operations. |
| Per-platform usage | Host-specific comparison, discussion, lifecycle and anchor semantics as exposed through the harness. |
| Separate domain review profiles | Ownership triggers, risks, required checks, evidence standards and relevant domain references. |

A compact capability index lists what the current role can use and what is unavailable. Load mandatory review instructions and applicable domain contracts before assessment. Load detailed operating guidance before the operation that requires it. Keep equivalent mandatory guidance pinned across independent reviewers.

Build the bundle at development time. Inventory triggers and follow references to the resources actually needed. Record source revisions, content hashes, adaptations and unsupported instructions. For example, a guide about layered configuration should load only where the changed files trigger that obligation. Replace obsolete access recipes with supported harness operations while preserving the underlying review checks.

Verify local link closure, compatible examples and bundle integrity. Existing assignments retain their original bundle. The runtime never searches workstation skills or fetches new instructions to complete an active review. A skill cannot supply credentials, authorise operations or make an unavailable tool executable.

### A6. Shared workflow and operator contract

One foreground process owns a run. It offers either a TUI or a persistent headless CLI session. Both use the same typed operations for discovery, direct intake, confirmation, status, steering, results, interruption and shutdown. Headless clients receive explicit pending actions and never wait for invisible terminal input.

The CLI exchanges newline-framed JSON-RPC messages over standard streams. Use increasing integer request IDs, a high-water mark and bounded recent receipts. An expired receipt cannot authorise redispatch. Keep request IDs separate from durable review, action and result identities. A calling agent can inspect state after a missed event, relay an authorised decision and retrieve the exact result. It cannot infer operator consent from an earlier request.

**D17 — Direct batch intake.** Accept natural-language coordinator requests such as the following, with equivalent typed CLI submissions.

```text
review these prs <canonical PR URL> <canonical PR URL>
review these prs <provider-qualified PR identifier> <canonical PR URL>
```

Resolve only the supplied targets and necessary evidence. Preserve direct origin through each recheck. Bypass discovery restrictions on age and author while retaining the configured repository scope, exclusion rules, identity, access, settled reviewable state and immutable evidence requirements. Allow first-time and mixed-provider requests. Return a disposition for every entry, including invalid or inaccessible targets. Never fall back to a discovery scan.

Map aliases and duplicates to one canonical item. Reuse an equivalent pending action or active cycle only where the admission policy matches. Show the comparison, chosen rules and follow-up scope. Bind each initial confirmation to that candidate and revalidate before dispatch. A changed candidate invalidates the old action. Never silently modify a running review.

Register every required reviewer assignment before starting any. Each reviewer lane consumes a first-in, first-out queue and can start another PR as soon as its previous assignment and cleanup finish. The coordinator waits for all configured evaluations of each PR before reconciling that PR. Preserve confirmed findings even when part of the assessment remains incomplete. A clean result requires complete assessment and zero confirmed findings.

**Continuity.** Revalidate on explicit revisits and required workflow checks. For a verified change to the same PR during the authorised coordinator session, start a new follow-up cycle with fresh immutable evidence. Include commits and discussion changes. Revisit earlier findings against the new code and replies, record unresolved points and examine new risks. If nothing changed, report that and ask before a fresh review. Incomparable evidence remains unresolved. Session authority expires with the owner. There is no periodic watcher.

**Result acknowledgement.** Show proposed comments or an explicit no-comments outcome. Record the operator's no-op acknowledgement against the exact frozen result and retain it with its provenance. A historical display receipt proves presentation only. Closing a client cannot acknowledge a result.

**D12 — Coordinator steering.** Accept follow-up messages during work, keep them in session order in memory and distinguish queued, applied and unprocessed input. The coordinator applies messages at five boundaries.

1. **B1** — When idle or waiting for independent reviewers.
2. **B2** — After any required compaction and before the next model request.
3. **B3** — After a complete model response and before dispatching proposed tools. Reconsider work invalidated by new input.
4. **B4** — After the complete logical tool step, including all already-started parallel calls.
5. **B5** — Before committing a reply or final aggregate. Earlier accepted input defers completion. Later input starts a follow-up.

During compaction, queue messages outside the frozen input and defer normal cancellation until that step exits. Keep status responsive. Applied means the input reached coordinator context. Report the actual reply separately. Pending input does not survive owner loss. No message is injected into private reviewer conversations or used to bypass a confirmation.

Expose waiting reasons, blockers, recovery options and available actions after missed events. Last-observed activity gives no guarantee of current progress. Keep transcripts, private reasoning and raw tool output out of status events.

### A7. Educational boundaries, reuse and recovery

Use names that identify responsibilities. Keep model access, agent execution, tools, evidence, skills, workflow, state and interfaces distinguishable without requiring a file or class per term.

| Terms | Distinction |
| --- | --- |
| Backend and model | The backend translates requests and responses. The model is the configured inference target. |
| Agent and worker | An agent has a role, private context and tools. A worker supplies execution capacity. |
| Review cycle and agent run | A cycle covers one admitted snapshot and its aggregate. A run is one agent's assignment within that work. |
| Model turn and tool call | A turn can propose several calls, each requiring its own validation and correlated outcome. |
| Reviewer count and concurrency | The count determines required evaluations. Concurrency describes work currently in flight. |

**D9 — Python guidance.** Prefer explicit types, immutable dataclasses and closed variants for outcomes and authority. Validate invariants at boundaries. Keep policy and transformations pure where practical and place effects in adapters. Verify changes with strict type analysis in the actual development environment and tests of the affected behaviours.

**Storage (Q52A)** — Keep one versioned workflow database per operator workspace. Use separate typed interfaces for batch intake, cycles, PR observations, frozen results and delivery. Each decision spanning these records commits in a single transaction. Preserve the difference between displaying the result and an explicit acknowledgement.

Reuse validated state and report boundaries where available. Simple synthesis operations can remain narrow. Freeze execution settings per cycle. Distinguish pending assignments, interrupted work, accepted reports, finalisation and committed results. A restart may resume only work with proven identity, authority, compatibility and evidence. Preserve records showing that a run has already consumed its permission to execute. Never rerun it solely because the process restarted. Older records that fail these checks remain historical or explicitly blocked.

### A8. Design principles and review result

Let the model choose investigative steps and let deterministic code gather the evidence. A narrowly scoped operation can perform several predictable requests internally. The harness validates the result before advancing, retains the evidence needed to justify a finding and exposes uncertainty when proof is missing.

The [brainstorm review](goldfish_brainstorm_review.md) organises concerns F1–F12 around migration, request handling, operator visibility, reuse and isolation. Use them to challenge design choices. They are proposals for analysis, without independent evidence of implementation quality, performance or local verification.

**D10 — Self-contained explanations.** Explain mechanisms, constraints, alternatives and failure cases directly. A reader should be able to trace the path from an operator request to a frozen result without consulting the original design discussion.

### A9. EGM-only documentation transition

**D6 — Documentation ownership.** Keep a single current design and a concise operator entry point, backed by the brief and review record. Separate intended behaviour, verified behaviour and deferred work. For installations with older documentation, preserve useful material before retiring redundant sources. A new installation needs no legacy migration.

| ID | Existing material, where present | Treatment |
| --- | --- | --- |
| M1 | Requirements, specifications and manifests | Move enduring invariants, examples, status and evidence references into the design. |
| M2 | Change proposals and backlogs | Retain relevant rationale and unresolved risks, keeping deferred work separate from MVP scope. |
| M3 | Operator guides and diagrams | Keep setup, usage and limitations in the entry point. Maintain architecture diagrams alongside the design. |
| M4 | Format-specific schemas and authoring tools | Retire unused machinery after moving its consumers. |
| M5 | Tests tied to old document formats | Preserve assertions about real behaviour in ordinary tests before removing format checks. |
| M6 | Commands, links and dependencies | Repair references, verify remaining consumers and remove only unused dependencies. |
| M7 | Runtime skills and resources | Preserve the minimal versioned bundle needed by agents. |

For example, a test of a configured reviewer count should survive retirement of a document schema. A test that only validates the retired schema need not survive. Removing automated status checks increases drift risk. Review the design against behaviour, run relevant tests and verify links after each transition.

## Goals vs. Non-Goals

### In-scope goals

1. **G1** — Own the model and tool loop, reviewer lifecycle and basic compaction behind a configurable backend.
2. **G2** — Minimise whole-review interactions using typed Python services, extensible Git adapters and pinned evidence.
3. **G3** — Ship a minimal, self-contained set of review, Git, tool, platform and domain skills.
4. **G4** — Preserve independent reviews, coordinator refinement and local dry-run acknowledgement.
5. **G5** — Provide the same operator actions through the TUI and headless CLI.
6. **G6** — Make the architecture teachable through precise names, typed boundaries and verified behaviour.
7. **G7** — Keep enduring design and operations guidance in EGM outputs, migrating older content where necessary.
8. **G8** — Queue coordinator messages and expose delivery state at explicit steering points.
9. **G9** — Support direct single and batch submissions without discovery, including explicit per-PR confirmation.

### Out-of-scope non-goals

1. **N1** — Remote comments, approvals or repository changes.
2. **N2** — Fixed review-wide token budgets or quantitative completion thresholds.
3. **N3** — Usage dashboards, optimisation experiments and claimed savings. Local request calibration remains in scope.
4. **N4** — Multiple model backends before a concrete need.
5. **N5** — Wholesale skill copying, workstation discovery or implicit access to the host environment.
6. **N6** — Rewriting proven lifecycle behaviour solely to impose a component layout.
7. **N7** — Treating model termination as proof that every defect was found.
8. **N8** — Removing runtime skills or recreating obsolete specification machinery.
9. **N9** — Provider-managed delegation or automatic conversation compaction.
10. **N10** — Direct reviewer steering.
11. **N11** — Advanced compaction strategies, tuning or a general policy framework.
12. **N12** — Speculative provider implementations, non-Git repositories or a general plugin framework.

## Alternatives Weighed

1. **ALT1 — Delegate the loop to an existing coding agent.** This would ease integration but obscure request construction, tool control and retained context.
2. **ALT2 — Fix a token budget per review.** Predictable spending could cut off required investigation. Start with capacity checks and usage calibration.
3. **ALT3 — Add a separate coverage threshold.** Counting files or calls cannot establish that the relevant risks were assessed. Preserve the review method and explicit gaps.
4. **ALT4 — Create contracts in every directory up front.** A changing component layout would increase upkeep. Add local guidance where a concrete gap appears.
5. **ALT5 — Maintain parallel specifications.** Multiple authorities can drift. Migrate essential behaviour and checks before retiring redundant formats.
6. **ALT6 — Embed the full source tree in each prompt.** Upfront delivery repeats context. Keep all admitted source available and retrieve relevant pieces progressively.
7. **ALT7 — Delegate scheduling and compaction to the provider.** This weakens control over independence, retention and recovery. Keep both inside the harness.
8. **ALT8 — Route steering directly to reviewers.** This complicates private assignment ownership and delivery when reviewers move between PRs. Evaluate coordinator-only steering first.

## Key Decisions & Staging for Next Steps

1. **D1** — Invoke the model API directly through a configurable backend with its own protected authorisation.
2. **D2** — Keep per-PR start confirmation separate from final no-op acknowledgement.
3. **D3** — Use skill-driven stopping and calibrated request estimates without a fixed review budget.
4. **D4** — Make responsibilities easy to learn while preserving clean code and performance.
5. **D5** — Use precise terms for agents, workers, cycles, turns and calls.
6. **D6** — Use EGM for design and operations guidance. Preserve required runtime assets.
7. **D7** — Combine host API facts and pinned Git source with progressive retrieval and private reviewer analysis.
8. **D8** — Default to configurable `gpt-6.3-astra` with `max` reasoning for all roles, including checkpoints. Reject unsupported selections.
9. **D9** — Apply strict Python typing, boundary validation and relevant verification during implementation.
10. **D10** — Document the adopted mechanisms directly and explain their trade-offs.
11. **D11** — Own orchestration and implement one basic compactor behind a small interface.
12. **D12** — Queue steering only for the coordinator and report acceptance separately from application.
13. **D13** — Separate Git operations, provider-specific adapters and stable review tools.
14. **D14** — Package one guide per platform and keep domain review profiles separate.
15. **D15** — Choose tool granularity by the cost and evidence needs of the entire workflow.
16. **D16** — Provide versioned guides for enabled tools, including specialist queries where exposed.
17. **D17** — Accept direct mixed-target batches through both interfaces with independent outcomes and unchanged review obligations.

### Staging

1. **S1** — Use the brainstorm record to identify weaknesses in the proposed workflow and trace concerns to decisions.
2. **S2** — The [design draft](design_draft.md) records the technical contracts and alternatives. The [current design](docs/designs/pr-reviewer-agent-harness.md) includes implementation sections I1–I12, decision history and links to the four subsequent reviews.
3. **S3** — Where older systems exist, map retained behaviour, evidence and ownership before changing state or documentation. Keep unresolved gaps visible.

### Draft-decision agenda

1. **DQ1 (D8)** — Verify the reference model and effort, account eligibility, credential isolation, tool support and effective capacity together. Withhold an unavailable combination.
2. **DQ2 (F1)** — Specify immutable cycle settings, migration compatibility and recovery for every execution state.
3. **DQ3 (F2, D13, D15)** — Validate provider contracts, shared Git operations, evidence completeness and identity migration.
4. **DQ4 (F3)** — Define foreground ownership, client lifetime and prevention of overlapping writers during upgrades.
5. **DQ5 (F4–F5, D7, D11)** — Exercise model admission, retries, cancellation, capacity, progressive retrieval and failed checkpoints.
6. **DQ6 (F6–F8, F11)** — Check safe events, status after lost notifications, pending actions and durable acknowledgement.
7. **DQ7 (F9–F10, F12, D7, D14, D16)** — Validate component reuse, bundle closure, guide compatibility, private state and any shared derived artifacts.
8. **DQ8 (D6, M1–M7)** — Trace retained requirements and tests to their destinations and verify cleanup after migration.
9. **DQ9 (D12)** — Test message ordering, compaction, cancellation, owner loss and races with completion.
10. **DQ10 (D17)** — Test mixed batches, duplicates, active work, changed evidence, unchanged revisits and review eligibility.

These questions guide design and verification. The brief alone cannot establish that a specific deployment satisfies them.
