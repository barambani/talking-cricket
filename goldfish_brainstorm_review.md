# Goldfish Brainstorm Review Report

This report adapts a historical EGM review of a proposed pull request (PR) review harness. It preserves the review sequence, findings and limits. The [concepts brief](concepts_brief.md) and [design draft](design_draft.md) are generalized companion documents. The reviewers assessed earlier revisions. Their conclusions establish neither approval of these copies nor verification of an implementation.

**Handoff.** The original brainstorm closed after D17, when direct batch requests entered scope. Open questions below refer to that point. The [current design](docs/designs/pr-reviewer-agent-harness.md) records later decisions on the D8 model profile, workflow storage, host identity, removal of a repository and operator clarification. The historical review did not evaluate these later changes.

**Changes after the last review round.** D8 resolved the choice of reasoning effort by specifying a supported API setting for all model calls, including coordinator refinement. D11 gave the application responsibility for reviewer lifecycles and basic context compaction. D12 directed steering messages to the coordinator and required the terminal user interface (TUI) and headless command-line interface (CLI) to distinguish acceptance from delivery. The original reviewers did not assess these amendments.

- **D13 — Git host support.** Separate common Git source access from each host's PR API. A provider must expose its own comparison, identity and completeness rules through the shared application interface.
- **D14 — Operating skills and review policy.** Ship usage guidance for each host. Keep the common review method, Git guidance, individual tool instructions and domain review profiles distinct. Select the relevant combination using verified ownership, role and capability.
- **D15 — Whole-review efficiency.** Use Python to perform deterministic joins, filtering, pagination and evidence collection. Count the cost of follow-up requests and repeated context when evaluating the granularity of tools.
- **D16 — Tool guidance.** Provide a matching usage guide for each enabled specialist tool. A guide can explain supported search or structured filtering operations without granting shell access.
- **D17 — Direct batch intake.** Accept requests such as `review these prs <PR URLs>` or `review these prs <provider-qualified PR IDs>`. Resolve only the supplied targets. Skip discovery and its age and author filters. Preserve access checks, immutable evidence, per-PR confirmation, independent reviews and local dry-run acknowledgement in both interfaces.

**Review sequence.** Seven reviewers assessed the baseline. Three fresh reviewers then examined D6, the transition to EGM documentation for an existing installation. After an editorial revision, two further reviewers examined D7–D10, covering source access, the model profile, Python guidance and self-contained design explanations. C1 records the model compatibility question raised during that last round.

**Scope.** This is a brainstorm report. It describes decisions that can affect observable behavior, the evidence available to each reviewer and limits on what can be inferred. It does not authorize implementation, migration or deletion.

## Outcome

No reviewer reported a concept-level blocker. Combining overlapping baseline findings yielded **eight major drafting risks and four smaller proposals**. A major risk identifies behavior the design could lose. The smaller proposals identify possible reuse, operating concerns and trade-offs. Neither group imposes new approval gates.

The simplicity review found no major case of needless complexity. The inventive review found no false compromise and proposed no additional pattern. Neither conclusion implies a need for a general plugin system, another service or speculative infrastructure.

The baseline retained D1–D5.

1. **D1.** The application owns the model and tool loop. Use a configurable model backend, initially the OpenAI API.
2. **D2.** Confirm each review before starting. Acknowledge the displayed outcome separately. The dry run publishes nothing.
3. **D3.** Skills govern review obligations and stopping. A fixed token budget for each review could cut an investigation short. Failures and evidence gaps remain explicit.
4. **D4.** Make responsibilities easy to learn where this improves clarity without needless overhead.
5. **D5.** Give the coordinator, reviewer, model backend, tools and workflow precise names.

**D6 and G7.** For installations replacing an existing specification system, move enduring requirements, rationale, scenarios and useful checks into their new homes before removing redundant documents and tooling. G3's skills and resources remain runtime inputs. The documentation reviewers added no new finding to the existing transition inventory.

**D7–D10.** The next round retained immutable source with progressive access, configurable inference, typed Python boundaries and direct explanations. It added no new concept finding. F1, F5 and F12 still require care when a different execution model or evidence policy affects a running review.

**C1.** The original reasoning-effort label had no verified match in the cited API options. The review treated that as a major compatibility risk. A later explicit selection resolved the naming decision. Each deployment still needs to establish which model, effort, tools, structured responses and account permissions are available. No model access or efficiency gain was demonstrated.

## Baseline reviewer status and required-input coverage

Each reviewer received a fresh conversation, the complete baseline concept, its assigned role, the shared integration and execution guidance, and the EGM brainstorm instructions. Reviewers used the default model and did not receive one another's findings or later API research. The historical record does not establish whether the host supplied other local instructions. Formal design-review criteria were outside this phase.

| Review lens | Question examined | Historical outcome |
| --- | --- | --- |
| Architecture and economics | Where do request volume, context growth and evidence reuse interact? | Completed with two major risks and one optional proposal |
| Operational debuggability | How can an operator tell what happened and what to do next? | Completed with three major risks |
| Simplicity and reuse | Which existing boundaries can survive the change? | Completed with two smaller proposals |
| Operator ergonomics | Can someone distinguish waiting, failure, acknowledgement and publication? | Completed with one major risk and one smaller proposal |
| Migration and compatibility | Can old and new records, owners and results coexist safely? | Completed with three major risks and one smaller proposal |
| Maintainability | What must stay consistent across upgrades and skill updates? | Completed with one major risk and one smaller proposal |
| Inventive catalyst | Does the design assume a trade-off that can be avoided? | Completed with no additional pattern proposed |

The operational reviewer later recorded the scope of the original supporting reads without expanding it. The table counts reports before deduplication.

## D6 delta review status

Three independent reviewers read the complete revised brief, their assigned roles and the common brainstorm guidance. They also inspected build targets, dependencies, operator documentation, requirements, the prior specification format and selected tests.

| Review lens | Historical outcome | Limit |
| --- | --- | --- |
| Documentation migration | Completed with no additional finding | No compatibility layer or change in scope proposed |
| Documentation maintainability | Completed with no additional finding | No readiness decision for removal |
| Documentation simplicity | Completed with no additional finding | Retained the risk of losing automated drift detection |

All assigned inputs were available. The bounded source review below explains what remained outside the inspection.

## D7–D10 delta review status and coverage

Two further independent reviewers read the revised brief in full with their roles and the shared guidance. They examined different supporting evidence.

| Review lens | Supporting evidence | Historical outcome |
| --- | --- | --- |
| Source access architecture | Source admission, evidence delivery and the initial reviewer prompt | Completed with no additional finding. Retained retrieval, storage and C1 concerns. |
| Source and model migration | Model settings, startup recovery and earlier findings F1, F5 and F12 | Completed with no additional finding. C1 was already explicit. |

The first reviewer worked from the brief and selected supporting material. The second also inspected relevant portions of the prior report. Both treated API capabilities as evidence supplied in the brief. Neither tested live access or selected a migration mechanism. Their review predates the later changes summarized above.

## Prioritized drafting risks and proposals

### F1 — Major risk in execution semantics across recovery and cutover

**Evidence.** Migration and maintainability examined A2, A3 and A6. A stored cycle can contain the revision, review inputs, reviewer count and observation times while startup supplies the currently installed skill bundle. An unfinished assignment may therefore run under a different policy from an already accepted result.

**Risk.** Combining work across model, tool or skill changes can produce a plausible aggregate with no consistent execution definition.

**Proposal.** Pin the relevant model profile, tool contracts, evidence, skills and reviewer assignments for each cycle. Classify waiting assignments, consumed or interrupted runs, accepted reports, pending synthesis and frozen results separately. Preserve historical results and prevent a consumed assignment from being dispatched a second time. Require a fresh cycle when the original guarantees cannot be restored.

**Disposition.** The reviewers suggested a versioned execution definition. The schema and recovery matrix remained open for drafting.

### F2 — Major risk in persisted identity across Git hosts

**Evidence.** The migration review of A4 followed repository and PR identifiers through tracking, stored review cycles and frozen findings. Existing installations may have no host or installation key in those records.

**Risk.** Two installations can both have a PR numbered 42. Qualifying only new API requests leaves historical findings and the last processed revision ambiguous.

**Proposal.** Carry host, installation, canonical repository and PR identity through every linked record. Map a legacy record only when its origin is established. Make missing ordering information explicit. Define what interruption, rollback and unsupported schemas mean before modifying stored state.

**Disposition.** The mapping, supported deployments and upgrade mechanics remained open. A new installation can adopt qualified identities from its first record.

### F3 — Major risk to exclusive ownership across interfaces and versions

**Evidence.** The migration review of A6 examined how account scope and state location determine the coordinator lock. A new namespace can change the lock name while retaining access to overlapping records.

**Risk.** An old runtime and a new one could both acquire apparently valid locks and advance the same review. Launching another interface could introduce a second writer.

**Proposal.** Establish one owner for each overlapping scope before opening mutable state. Define how an upgrade, rollback and both interfaces respect that owner. If versions cannot coordinate, make that limitation explicit before either writes.

**Disposition.** Ownership was required. The brainstorm left process layout and client transport open.

### F4 — Major risk in shared API capacity and retry ownership

**Evidence.** Architecture examined A2, A6 and A7. Coordinator synthesis for one PR can overlap reviewer calls for another. A single assignment can involve many model and tool requests.

**Risk.** Independent retries at several layers can multiply requests during throttling and delay coordinator progress. A reviewer count alone gives too little information to predict load.

**Proposal.** Give request admission, retry policy and cancellation explicit owners. Respect the enclosing deadline during backoff. Preserve independent reviewer scheduling and wait for every required evaluation before combining findings. Report exhausted attempts without quietly lowering the reviewer count.

**Disposition.** The original review measured neither service limits nor workload. Exact concurrency and retry settings were drafting decisions. No fixed token budget per review was proposed.

### F5 — Major risk in confusing source availability with context capacity

**Evidence.** Architecture examined A2 and A3. A source snapshot may pass a byte or file limit at admission. Repeated searches, tool outputs and model replies can still exhaust the model's context.

**Risk.** Replaying every result can crowd out instructions and recent work. Silently trimming results could hide the only evidence supporting a finding.

**Proposal.** Store the immutable source independently. Return focused results with stable references, explicit continuation and visible gaps. Preserve enough private context for the reviewer to resume the investigation and retrieve supporting detail. Keep context exhaustion and unavailable evidence distinct from a clean assessment.

**Disposition.** The review established the separation of responsibilities. It left indexing, retention and compaction mechanisms open and made no savings claim.

### F6 — Major risk in reporting model turns and tool progress

**Evidence.** Operations examined A2. A record of when a review began and ended does little to explain a long wait inside a model turn.

**Risk.** A slow provider response, an active source read and a rejected tool call can look identical. Logging raw requests to resolve the ambiguity could expose private content or credentials.

**Proposal.** Correlate a cycle, attempt, model turn and tool call with a small set of safe local events. Record the observed stage, time, identifiers, outcome and evidence gaps. Label the last observed event accurately. A past event cannot establish that a worker is currently responsive.

**Disposition.** A local event contract remained open. The review proposed no distributed tracing or token telemetry service.

### F7 — Major risk when failure messages omit the next action

**Evidence.** Operations and ergonomics examined A1–A4 and A6. An adapter can safely classify a failure yet lose that distinction before the message reaches the operator.

**Risk.** A generic “stopped” state gives no indication whether to wait, fix credentials, restore evidence or request recovery.

**Proposal.** Persist a safe category, failing stage, correlation identity, automatic continuation policy and available operator action. Show those facts through both interfaces. Distinguish provider failure, application or tool failure, exhausted context, unavailable evidence, cancellation, incomplete assessment and completion. Keep raw provider errors out of operator output.

**Disposition.** Diagnostic detail and retry behavior remained open. These distinctions preserve the existing meaning of a result.

### F8 — Major risk when clients miss events

**Evidence.** Operations and ergonomics examined A6. Event delivery can stop when an interface disconnects. Durable state may outlive the process that emitted the last event.

**Risk.** A client returning after a disconnect might repeat a decision or confuse pending confirmation with an active review, required recovery or final acknowledgement.

**Proposal.** Expose a current snapshot through the shared application interface. Include the admitted revision, required and received evaluations, last observed activity, blockers and the identity and purpose of each pending action. Bind the final action to the exact displayed result. Keep the original start confirmation separate.

**Disposition.** State inspection was the requirement. Transport, action references and ownership remained drafting choices.

### F9 — Smaller proposal for skill reuse and upkeep

**Evidence.** Simplicity and maintainability examined A5. A bundle loader may already check resource references, ordering, integrity and rendering while still relying on locally installed skills. Source instructions may also combine review policy, access and publication.

**Proposal.** Preserve useful validation while replacing environment-dependent loading. Pin a source revision and record which instructions are preserved, adapted or unsupported. Verify referenced resources and operating examples together when a tool changes.

**Trade-off.** Provenance and reference checks take work. The supporting review sampled source material and did not verify every resource or the feasibility of reusing a loader unchanged.

**Disposition.** Optional reuse proposal. Exact packaging remained open.

### F10 — Smaller proposal for report and synthesis boundaries

**Evidence.** Simplicity examined A2. Report validation can already distinguish findings, incomplete assessment and clean results. Synthesis can use a narrower model interface than exploratory review.

**Proposal.** Keep validation of the final report, pinned skills and evidence independent from execution of the conversation loop. Give each coordinator operation only the capabilities it requires.

**Trade-off.** Existing schemas may still need changes, particularly when a reviewer has confirmed findings and an unresolved gap. Capability and failure handling need explicit integration.

**Disposition.** Optional reuse proposal. The reviewer found no major case for replacing all existing boundaries.

### F11 — Smaller proposal for explicit local acknowledgement

**Evidence.** Ergonomics and migration examined A6. A display receipt may suppress redisplay without recording any operator decision.

**Risk.** A button labelled “Approve” could imply remote PR approval. Converting an old display receipt to acknowledgement would invent consent.

**Proposal.** Show the exact result and the local effect together. For example, use “Acknowledge dry run” and explain that no comments will be posted. Preserve the separate decision to start a review and decide how older results appear when no acknowledgement exists.

**Disposition.** The dry-run effect was fixed. Wording and retention remained open.

### F12 — Smaller proposal for reusable evidence with independent analysis

**Evidence.** Architecture examined A3. Reviewers can read the same frozen source and skills while their conversations and requested tool results remain private.

**Proposal.** Evaluate a shared, read-only snapshot tied to the exact comparison. Consider a deterministic index only if its provenance and isolation can be established. Keep queries, responses, work in progress and findings private to each reviewer.

**Trade-off.** Indexing and retention consume resources. An overly broad cache can expose another reviewer's investigation or stale provider data. Permission to share source alone cannot authorize sharing derived results.

**Disposition.** D7 later accepted shared immutable source. Generated indexes and shared tool output still required a separate decision. No performance improvement was measured.

## Inventive result and pattern mapping

The inventive reviewer found no false compromise. A compact evidence response can still identify what was searched and what remains unread. Supporting a configurable backend does not force several implementations. Educational boundaries can follow actual responsibilities, and adapted skills can remain portable.

The target remains a typed model and tool loop, deterministic repository operations, skill-guided investigation and common operator actions across interfaces. The synthesizer used the following vocabulary to relate existing ideas. The mapping introduced no additional findings or architectural commitments.

| ID | Idea under discussion | Pattern | Secondary cost |
| --- | --- | --- | --- |
| P1 | Reuse immutable source or an index under F12 | Preliminary action | Preparation, retention, revision checks and isolation |
| P2 | Retain skill validation while changing acquisition under F9 | Extraction | Mapping compatibility, provenance and upkeep |
| P3 | Both interfaces call the same application operations under F8 | Inversion | Explicit status, pending actions and ownership |

## Deduplication and retained differences

1. **Architecture and economics** contributed F4, F5 and F12. Capacity, context growth and optional evidence reuse require separate decisions.
2. **Operational debuggability** contributed F6, F7 and F8. Progress, failure details and current state answer different questions.
3. **Simplicity and reuse** contributed F9 and F10. These suggestions carry no requirement for a new class hierarchy.
4. **Operator ergonomics** contributed F11 and F7, with waiting-state concerns also informing F8. Unclear recovery instructions carry a greater cost than an ambiguous label alone.
5. **Migration and compatibility** contributed F2, F1, F3 and F11. Historical identity, execution semantics, exclusive ownership and the meaning of old receipts can fail independently.
6. **Maintainability** contributed F1 and F9. A versioned execution definition and a record of skill adaptations are possible mechanisms.
7. **Inventive catalyst** found no false compromise. Optional reuse proposals from other reviewers did not change that result.

## D6 transition assessment and open tradeoffs

The documentation reviewers found the original M1–M7 inventory sufficient to raise four concerns. Apply these to installations with legacy material. A new installation has no legacy state to remove.

1. **DT1 — Drift detection.** Retiring a specification system may remove checks that compare human-readable requirements, implementation status and mapped evidence. DQ8 should explain which guarantees will be lost and how EGM review and behavioral checks cover the important cases. Recreating every legacy format check would defeat the simplification.
2. **DT2 — Behavioral tests.** A test suite tied to a document format can also contain valuable checks on reviewer counts or data retention. Decide which behaviors still matter and move their checks before retiring format-specific machinery. A test runner that only dispatches other tests and checks their results has a different purpose from the tests it invokes.
3. **DT3 — Meaning and status.** Preserve enduring intent, examples and rationale. Distinguish current guarantees from assumptions, superseded constraints and planned work. For example, direct model calls may replace a previous execution path without resolving every recovery, isolation or delivery concern.
4. **DT4 — Bounded cleanup.** Map operating guidance and diagrams to their new homes. Inspect build targets, links, tests and dependency consumers before removal. Skills and resources required at runtime remain essential. A literal search alone cannot rule out dynamic dependencies.

These observations help plan the transition. They grant no authority to remove files and provide no evidence of a completed migration.

## Supporting source-read coverage

This inventory records the kinds of evidence available in the historical review. It omits identifying paths and line references. A search establishes less coverage than reading a complete document. Where output was truncated, only the recovered material supported the findings.

### Architecture and economics

The reviewer inspected selected operator and requirements material, model response handling, application composition, backend behavior and plans for later work. Targeted searches clarified imports and call sites. API limits, pricing, runtime behavior and external skill sources were outside the review.

### Operational debuggability

The reviewer examined selected descriptions of audit, status and recovery, the model interface, application composition, event categories, backend error handling and production plans. Keyword searches covered additional entry points and storage. Some broad output was truncated. The review claimed no full-file coverage for those portions and no inspection of upstream skills.

### Simplicity and reuse

The reviewer inspected parts of the operator guide and requirements, earlier specification guidance, design proposals, command entry points, application wiring, skill validation, report decoding and synthesis. Additional symbol matches helped locate responsibilities. The review did not test runtime behavior or externally supplied skills.

### Operator ergonomics

Selected descriptions of dry-run presentation, confirmation and status were sufficient to assess the operator-facing language. The reviewer did not inspect application code or run an interface.

### Migration and compatibility

The reviewer examined selected lifecycle requirements, recovery plans, configuration and namespace construction, tracking keys, stored results and cycle decoding. Searches helped locate related state and ownership logic. The findings relied on bounded reads where larger searches were incomplete.

### Maintainability

The reviewer read the operator guide, model interface and selected material on skills, execution, cycle ownership and prompts. A sample of upstream review instructions exposed overlap between access and policy. The review did not follow every optional resource or establish compatibility of the complete skill bundle.

### Inventive catalyst

The reviewer needed only the baseline concept and required role and workflow guidance. The question was whether the stated constraints forced a needless compromise. No implementation evidence was examined for this lens.

## D6 delta source-read coverage

All three documentation reviewers read the revised brief and the common instructions in full. Each inspected the build targets, dependency list, operator guide and overview of the prior specification process. Their additional evidence differed.

### Documentation migration

The reviewer read selected current and planned requirements and parts of both behavior and schema tests. Targeted rereads recovered incomplete output. Diagrams, individual specifications and the complete dependency graph remained outside the inspection.

### Documentation maintainability

The reviewer sampled requirements, test contracts and schema checks, then searched headings and status labels in the surrounding plans. The review established where important information might be duplicated. It did not verify every link, resource or diagram.

### Documentation simplicity

The reviewer compared configuration assertions with format-specific checks. Searches identified test names, dependency references and status labels in diagrams. Those matches gave no assurance about the diagrams' complete visual content.

### Synthesizer's transition inventory evidence

The synthesizer examined build and dependency declarations, specification guidance, selected operating material and test behavior. A file inventory and bounded searches suggested likely consumers of the prior format. They could not establish complete reference closure or reveal every dynamically loaded dependency.

This round was read-only. No files were deleted, tests or builds run, credentials inspected or services contacted. An editorial revision later moved detailed evidence into the report without adding another independent review.

## Post-review research addendum and remaining limits

After the baseline was frozen, separate research compared a previously used model profile with the provider's published API capabilities. It considered structured outputs, tool calling, reasoning effort and the request interface. The baseline reviewers did not receive that research.

The durable lesson is to validate the selected backend, account, model and reasoning effort as a combination. A label in a user interface cannot establish the API value or the account's eligibility. Historical documentation cannot establish the capabilities available to a deployment today.

## Accepted-direction and model-profile addendum

These decisions and later research describe how the original direction evolved. They do not expand the review coverage of the earlier rounds.

1. **D7 — Source access.** Provider adapters collect PR facts, diffs, discussion and anchors. Pin the source and target revisions and the provider's comparison semantics. The harness acquires and verifies the Git objects. Each reviewer receives the same overview and independently requests detail. Reviewers need no branch management, Git credentials, writable checkout or build execution. Keep raw source read-only and analysis private.
2. **D8 and C1 — Model profile.** Resolve the earlier label mismatch by explicitly configuring a supported reasoning effort for reviewers and all coordinator model calls, including synthesis and refinement. Verify the exact combination and fail clearly when it is unavailable. Never silently substitute another model, effort, account or backend.
3. **D9 — Python guidance.** Use explicit types, dataclasses and closed sets of outcomes where they prevent invalid states. Validate data at boundaries. Keep policy transformations pure and place network and storage effects in adapters. Source and analysis checks belong to implementation.
4. **D10 — Self-contained explanations.** Describe the model cycle, tool behavior, operating guidance, configuration and operator boundaries directly. A reader should be able to understand the architecture from the design.
5. **D11 — Agent lifecycle and compaction.** The application creates reviewers, collects results and manages cancellation. The loop decides when to compact private context. A basic compactor returns validated replacement context or an explicit failure. Preserve canonical instructions, authoritative evidence, outstanding obligations and the coordinator queue outside any replaceable transcript. Advanced compaction policies remain later work.
6. **D12 — Coordinator steering.** Both interfaces submit messages and expose delivery status. A queued message becomes applied only when the coordinator consumes it at a defined boundary. The design must handle ordering, recovery, finalization races and compaction without silently changing an admitted review. No direct reviewer steering or broadcast is implied.
7. **D13 — Extensible Git adapters.** Stable application operations sit above shared Git reads and host-specific PR adapters. A new host implements those contracts and reports unsupported capabilities explicitly. Identity, installation and comparison semantics stay visible. F2 and F3 apply to existing persisted data.
8. **D14 — Platform usage and domain policy.** Each host supplies operating guidance on batching, detail retrieval, completeness and errors. Common Git practices and individual tool guides remain reusable. Select appropriate domain review profiles through verified ownership. Pin their required resources before assessment and expose missing obligations.
9. **D15 — Python-backed operations.** Combine deterministic work in the application when it cuts needless exchanges. Choose model-facing operations according to the full investigation. One large response can cost more than a compact result followed by a focused read. Keep provider-specific helpers behind the interface.
10. **D16 — Individual tool guidance.** Explain specialized syntax, capabilities and result limits for each exposed tool that needs them. A compact index can point to detailed guides. Internal helpers need no model-facing guide. Mandatory review instructions must remain available even when optional guidance loads on demand.
11. **D17 — Direct requests.** Accept provider-qualified PR identifiers or canonical PR URLs, including first-time targets, through the coordinator and equivalent headless operations. Define duplicate, busy, mixed-provider, partial-failure and repeat behavior. A request grants no permission to publish comments or alter another admitted review.

### D17 current-intake verification

The earlier intake path inspected during research supported a narrow repeat request. It could resolve a known repository and PR without scanning for other candidates. An unchanged repeat could still depend on an earlier completed review with findings. Changed evidence followed ordinary admission.

That history illustrates why the first-time case matters. A direct request should also work without previous findings or an existing review record. The original research used bounded source reads. It did not contact a provider, execute the application or establish any behavior in this repository.

### D14 bounded source research

The supporting review found several ways access instructions and review policy can become entangled.

- A general method can accidentally take responsibility for provider selection and remote publication. Retain the review obligations and leave effects with the application.
- A domain profile may mix compatibility rules with command recipes. Move supported operations into the host or tool guide and preserve the criteria in the profile.
- A skill may require evidence from a specific connector. Describe what evidence is required and how to report gaps independently from the transport.
- Workstation setup and broad credential instructions do not belong in portable review criteria.

The researchers sampled primary guidance, selected profiles and related material. They did not resolve the full source history, every reference or an exact packaging layout. No skill workflow or credential operation was executed.

### D15 bounded Python utility research

The historical review examined examples of repository resolution, default-branch lookup, PR selection, ambiguity handling and diff aggregation. These examples show how a Python operation can hide a sequence of provider requests.

Reuse still requires careful validation. A fixed page limit cannot prove exhaustion. A moving branch name cannot guarantee the same comparison on the next call. Summing per-commit changes can count lines subsequently reverted and therefore disagree with the net PR diff. Bind comparisons to immutable revisions, handle pagination explicitly and make missing evidence visible.

The research did not run those utilities, copy code or establish a runtime dependency. Mutation helpers have no role in a dry-run review. The evidence supported an approach to composing operations without selecting the final tool catalog.

F5 remains relevant to context growth. F12 permits shared immutable source under D7 while leaving derived artifacts subject to explicit isolation rules. F1 and DQ2 remain relevant whenever a changed model or source contract affects unfinished work.

**Verification limit.** The historical reviewers examined documents and selected source material. Their work did not establish runtime correctness, service access, complete skill coverage, performance, token savings, successful migration or implementation readiness. The generalized report preserves those limits.
