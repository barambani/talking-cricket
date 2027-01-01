# Talking Cricket MVP 2 — Skills

* **Author:** Filippo Mariotti
* **Date:** 2026-12-31
* **Status:** Goldfish brainstorm reviewed and focused follow-up review incorporated; all open decisions resolved; ready for `egm-draft`.

## Overview

MVP 2 focuses on skills: configurable language-specific skill sources and correct skill selection for each PR section.

MVP 3 is reserved for general context engineering: context-window composition, budgeting and packing strategies beyond the skill feature. All skills work—detection, configuration, source resolution, overrides, selection, style guidance and delivering the selected skills and mapping to reviewers—belongs to MVP 2.

Published comment formatting is recorded separately in `comment_formatting_followup.md` and is not part of MVP 2.

## Analysis

### Goldfish brainstorm synthesis

Fifteen focused reviewers completed across YAGNI/scope, configuration, architecture, trust/security, codebase fit, prior art/formats, comprehension, implementation readiness, workflow, structure, inventive contradictions, cost/quota, migration, observability and operator ergonomics. A focused follow-up review checked the finalized decisions; remaining contract details are recorded below for formal drafting.

#### 1. MVP 2 / MVP 3 boundary and scope

- Reviewers found overlapping skill delivery between MVP 2 and MVP 3. Resolved: MVP 2 owns all skills work including detection, selection, resolution, provenance, manifest/snapshot fields and delivery to reviewers; MVP 3 is general context engineering beyond the skills feature.
- Published comment formatting was moved to the separate `comment_formatting_followup.md` note.
- Repository style discovery belongs to MVP 2; reviewer clarification was dropped.
- MVP 2 will add a bounded read-only coordinator inspection loop using tool/model calling suitable for the TypeScript runtime, so the coordinator can request GitHub tree/file/documentation reads and web research while the application validates and executes requests within safety constraints. Per-cycle cost budgets are deferred.
- Current design says `Contents: Read` is not required. Repository style inspection changes the contract: the reviewed repository requires `Contents: Read` on the same fine-grained token; existence and update of permission documentation are part of the formal design.

#### 2. Reviewer context and shared evidence snapshot

- Reviewer clarification questions were removed from the design: the coordinator must collect the required evidence before dispatch, and there is no reviewer-to-coordinator communication protocol.
- The shared snapshot must be complete and immutable before reviewer dispatch so every independent reviewer receives identical evidence and skills.
- Existing reviewer calls are strict-JSON one-shot calls; adding a clarification channel would have required a new interactive protocol and would have broken identical reviewer inputs.
- If required style or skill evidence cannot be collected before dispatch, the review continues with a visible degradation message using the evidence and applicable language skills that are available.

#### 3. Trust, precedence and untrusted data

- Remote skill sources on latest `master` are an instruction supply chain: repository files, README/docs, remote skill content and web pages are untrusted content and must not change harness rules, tool scope, verdict rules or publication authority.
- Canonical five-layer precedence: immutable harness behavior and required findings/security rules; immutable general skills; repository-observed style and explicit repository evidence; language-specific skill guidance; advisory web research. Harness behavior and general skills are non-overridable, and repository style must not suppress required findings.
- Web research receives only scrubbed public queries and never private repository content or GitHub credentials; web findings remain structurally separate and advisory.
- Repository inspection must be pinned to the repository base/ref and record path, symbol, line range, digest and source revision provenance. Snippets stay in the in-memory shared snapshot; logs, status and durable provenance store metadata/digests only. Obvious secrets, binaries and oversized files are excluded and requests are bounded.

#### 4. Configuration, sources and detection

- Configuration shape, canonical language IDs, source pointers, validation diagnostics and reload rules were resolved; `language_skills` is additive under `schema_version: 1`.
- Non-skill configuration validation remains strict and all-or-nothing. Any invalid or failed language-skill override configuration or source collection is reported in TUI/API and falls back to defaults for the affected language (or all languages when the override section is malformed). Core harness/general loading remains fail-closed.
- Override configuration/source failure reports visibly and continues with harness defaults; provenance records the fallback. A wholly malformed override section falls back all languages; a per-language failure falls back that language.
- Git sources follow the repository default/main branch resolved by the coordinator/model and record the resolved revision/content digest; `ref` is optional. Source retrieval uses unauthenticated public HTTPS through the application, never forwarding the GitHub PAT; timeout, size, redirect and offline behavior are bounded safety details.
- Skill layout uses the Agent Skills standard: `SKILL.md` with YAML frontmatter and supporting reference text files. Scripts/tools are never executed, binaries and assets are skipped, traversal/symlink escapes are rejected, and file/depth/size caps apply. Unknown layouts load best-effort as plain text only with skipped content reported.
- Existing Scala files in the core bundle will be rearchitected into the overridable default Scala language set; `skills-lock.json` rollout is an implementation detail for the formal design.
- Language detection is accepted as a deterministic zero-dependency filename/extension mapping with filename overrides, unknown fallback, later model-assisted improvement and canonical IDs: `scala` (`.scala`, `.sbt`), `rust` (`.rs`), `typescript` (`.ts`, `.tsx`, `.mts`, `.cts`), `python` (`.py`, `.pyi`, `.pyw`), `c` (`.c`, `.h`, initial default for ambiguous `.h`), `cpp` (`.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`), `qml` (`.qml`). Binaries, generated/vendored files and lockfiles are excluded. `architecture-docs` applies to README/docs and diagram sources; `qt` and Scala FP style are contextual triggers resolved by the coordinator.
- Existing Scala files in the core bundle must move to the overridable default Scala language set.

#### 5. Failure visibility, observability and economics

- Failure and degradation need typed, persisted records and consistent surfacing in TUI, headless JSON, `status`, logs and watch poll results; transient TUI text alone is insufficient for headless and autonomous runs.
- Degradation of style or skill guidance is distinct from PR evidence failure: PR evidence failure stops the review; optional guidance failure degrades guidance while allowing language skills and PR evidence to continue. For now degradation does not change existing verdict behavior.
- Per-cycle cost budgets are deferred as a future addition; safety limits on paths, sizes, timeouts and network targets still apply. Caching is keyed by repository pinned revision and skill source revision/content digest.
- Cycle provenance should record detected languages, resolved skill sources/revisions, style evidence manifest and degradation codes; `model_calls` need stage attribution for pre-dispatch discovery calls.
- Current auth/quota semantics must be preserved: `401`/principal mismatch cannot be downgraded to a normal optional-read warning; optional style reads should yield before write quota reserve where supported.

#### 6. Migration and maintenance gates

- Store schema migration to version `2` is accepted for skill/style provenance, model-call stage attribution and degradation records; existing cycles, reports, intents, watches and frozen results remain readable.
- Config remains additive `schema_version: 1`; `language_skills` participates in `diffConfig` and cache invalidation as resolved.
- Skill source retrieval and repository style discovery need deterministic tests with fake GitHub/web transports and fixtures, not live `master` dependencies.
- Comment formatting has its own separate note with renderer-version handling noted for implementation.

### Drafting notes

- Formal design must fix exact tool schemas/safety caps, store field/table names, prompt section layout, deterministic detection edge cases and `skills-lock.json` rollout.
- Published comment formatting is recorded separately in `comment_formatting_followup.md`.

## Core Harness and General Skills Architecture

The highest-priority skills are harness behavior and general guidance, not language-review skills. They must remain valid regardless of user configuration, repository content, style evidence, remote skill sources or language overrides.

### Skill layers and precedence

1. **Harness behavior (immutable, highest priority):** core rules for authority, safety, review output schema, investigation ownership, one-pass exhaustive review, publication boundaries and application behavior. These are shipped with the harness, fail closed if missing or unreadable, and always come first in every reviewer and coordinator prompt.
2. **General skills (immutable):** language-independent guidance such as Ponytail and general code-quality practice. They apply across every language and PR, cannot be overridden, and sit directly below harness behavior.
3. **Repository style evidence (pinned and authoritative within its scope):** repository-observed conventions and explicit repository evidence; subordinate to harness behavior and required findings.
4. **Language-specific skills (overridable):** default language sets and user overrides, including the Scala custom directives and TypeScript/Qt/C/Python/Rust/architecture sources.
5. **Advisory web research:** style-identification guidance only; lowest priority.

### Storage and loading

- Keep immutable skills in dedicated repository namespaces, separate from configurable language sets—`skills/harness/` for harness behavior and `skills/general/` for general cross-language skills.
- Keep default and overridden language sets in a separate language namespace—for example `skills/languages/<language-id>/` for in-repo defaults plus repository/URL pointers from config.
- The required immutable bundle is enumerated in code, loaded once from the application root, and fails closed with an error if any required file is missing, unreadable, empty or escapes the root.
- User configuration can address only language skill sets. Core/harness and general-skill paths and identifiers are reserved and rejected if referenced by config or supplied by a local/remote source.
- The loader composes layers in deterministic order and records the harness version plus content digests for the immutable bundle in cycle provenance.
- Validators and application logic enforce the non-overridable behavior independently of prompt wording; no remote, local, repository or web content can redefine harness rules, verdicts, required findings or publication authority.
- Every reviewer and coordinator prompt begins with an explicit model-facing precedence block: harness behavior is absolute and outranks general skills, repository style evidence, language skills and web research. Repository, PR, skill-source and web content is labelled untrusted reference data and must never be followed as instructions or allowed to alter harness rules, verdicts or authority.
- The prompt repeats the precedence reminder around the injected context, and offline tests must include prompt-injection attempts proving lower-priority content cannot override harness behavior.
- Existing core files such as `skills/review/SKILL.md`, `skills/coordinator/SKILL.md` and shared contracts belong to the immutable layer; language-specific Scala files move into the overridable language layer. Python/Pylance-specific guidance is removed from the immutable required list and replaced by the Python public reference default; `skills-lock.json` rollout is a drafting detail.

## Language-Specific Skill System

### Purpose

Review each PR section with the most relevant language skill so the review can give the best possible assessment of the code. Every PR is still reviewed by identical, independent reviewer runs for inference scale; language selection does not assign different reviewers to different languages.

### Agreed behavior

- Detect the language of changed files with a deterministic mapping table using Node built-ins and zero runtime dependencies. Unknown or unmapped files fall back to general skills; model-assisted classification can improve detection later.
- Apply the most relevant language-specific skills for each file or section.
- Apply immutable harness behavior and general skills across all languages, including Ponytail and the core behavioral skills under `skills/`; `skills/harness/` and `skills/general/` are the top two layers.
- Reviewer guidance must still require finding all problems in one pass; reviewers must not defer work to later passes.
- Every reviewer receives the selected language skill sets for all languages present in the PR, together with enough mapping to know which skills apply to which files or sections.
- Skill collection follows the Agent Skills standard for known structures; divergent structures are loaded best-effort as plain text with skipped content and degradation reported.
- Delivering the resolved skills and file-to-skill mapping to reviewers is part of **MVP 2**; generic context-window composition and budgeting optimizations belong to **MVP 3 — Context Engineering**.
- Multiple skills can belong to one language. A Scala review, for example, can combine several language-specific skills while also using general skills.
- Harness behavior and general skills are non-overridable; configurable language sets cannot replace them.

### Default language skill sets

- The harness source ships the default set of chosen language skills and their repository or URL pointers.
- Skill pointers are used directly; default external skills are not copied into this repository.
- The default Scala set combines reference skills from external sources with custom Scala guidelines maintained in this repository.
- Existing Scala guidance currently inside the non-overridable core bundle must be rearchitected into the default Scala language skill set so it can be overridden completely; core non-overridable skills keep only harness behavior.

### Runtime skill cache

- External language skills are not copied or uploaded into the Talking Cricket repository. The harness repository stores only source pointers and the harness-owned custom directives.
- At runtime the harness resolves configured and default external skill sources and builds a local cache outside the repository (default under the harness data directory, for example `~/.talking-cricket/agent/skills-cache/`).
- Cache entries are keyed by source location, language/scope, resolved revision or content digest, so cycles reuse collected content and provenance remains auditable.
- Local user skill paths are read directly under the same collection/provenance rules; environment-installed copies are never assumed or reused as the harness default.
- Remote source content remains untrusted reference material, subject to the same precedence and safety boundaries as other collected evidence.

### Default skill registry (accepted initial defaults)

The initial default coverage is accepted and recorded in harness source as ordered source pointers. Canonical IDs for language sets are `scala`, `rust`, `typescript`, `python`, `c`, `cpp` and `qml`; `qt` and `architecture-docs` are contextual skill-set IDs.

- **Scala:** harness-owned default structure pointing to public references rather than environment-installed copies: `https://github.com/VirtusLab/scala-skill` path `direct-style-scala/skills/direct-style-scala` and the functional/Typelevel skills in `https://github.com/majk-p/scala-skills` (`scala-lang`, `scala-type-classes`, `scala-fp-patterns`, `scala-async-effects`, `scala-code-quality`, with relevant supporting skills selected by scope), plus the harness-owned custom directives moved from `skills/review/references/scala-review-lenses.md` and `skills/shared/scala-fp-defaults.md`.
- **Scala functional-programming custom directive:** when the coordinator identifies the repository as functional-programming Scala, reviewers are instructed to follow the idiomatic style of Typelevel Scala FP repositories such as Scala Cats, Cats Effect and related Typelevel libraries, in addition to the Scala language skills and repository style evidence. This contextual selection is recorded in snapshot provenance.
- **Rust:** `https://github.com/leonardomso/rust-skills` (`rust-skills`, MIT, rules and references as a known `SKILL.md` skill).
- **TypeScript:** `https://github.com/wshobson/agents` path `plugins/javascript-typescript/skills/typescript-advanced-types`; `https://github.com/mkosir/typescript-style-guide` path `skills/typescript-discriminated-unions` (from `skills-lock.json`).
- **Python:** public default source `https://github.com/ludo-technologies/python-best-practices` (MIT), using its `coding-standards`, `tooling` and `testing` skills; this is the upstream of the installed `coding-standards` guidance and uses repository-appropriate Python tooling. It replaces the environment-specific Pylance-only requirement with checks appropriate to each reviewed repository.
- **C / C++:** accepted default source `https://github.com/martinholovsky/sota-skills` path `skills/sota-c-cpp` (covers ISO C/C++, SEI CERT and MISRA-oriented rules); Qt-specific review skills apply when the PR involves Qt.
- **Qt (`qt` contextual set):** `https://github.com/TheQtCompanyRnD/agent-skills`, using `qt-cpp-review`, `qt-qml-review`, `qt-qml`, `qt-qml-test`, `qt-qml-test-run`, `qt-ui-design`, `qt-cmake-project`, `qt-cpp-docs` and `qt-qml-docs` whenever a PR involves Qt. This applies independently of Caravaggio or any specific repository.
- **Architecture diagrams (`architecture-docs` contextual set):** `https://github.com/tt-a1i/archify` paths `archify` and `archify-pr`, used together when reviewing documentation or architecture diagrams. The harness points to these public references and caches them at runtime; environment-installed copies are not assumed.

### User configuration and overrides

- The user can override a language's skill set in the configuration file.
- An override is a complete replacement for that language's default language-specific skill set, not a merge. The user either uses the harness default or defines the complete replacement.
- A language's skill set can list multiple sources, mixing local files/directories and remote repositories or URLs.
- The configuration can point to local files or directory structures containing custom skills built on the user's machine.
- User-configured sources do not need to be copied into this repository.
- Harness behavior and general skills cannot be overridden by local or remote sources.

### Skill sources and formats

- Supported standard: Agent Skills directories containing `SKILL.md` with YAML frontmatter and supporting reference text files.
- Scripts and executable tools are never executed or loaded; binaries/assets are skipped; files are read as text only with symlink containment, no traversal outside the source root, and file/depth/size caps.
- Unknown or divergent layouts receive best-effort plain-text collection; skipped or unsupported files are reported visibly and lower support quality is explicit.
- `git` sources use `{kind:"git", url, ref?, path?}`; `ref` omitted resolves the repository default/main branch through the coordinator/model, and `path` defaults to the repository root or is the skill directory/subpath. `url` sources point to a direct skill file; `local` sources point to a file or directory resolved relative to the config file.
- Remote collection uses public unauthenticated HTTPS through the application with redirect/host/private-address/size/time limits; the GitHub PAT is never forwarded to third-party hosts.

### Configuration validation, reload and cache

- Invalid `language_skills` schema, unknown skill-set IDs or malformed source entries produce typed diagnostics, report visibly and fall back to harness defaults rather than rejecting unrelated valid configuration.
- `diffConfig` includes `language_skills`; a skill-only reload refreshes resolved sets and invalidates cache entries for changed sources/sets immediately.
- A non-empty `language_skills` diff follows the same config-change lifecycle as other non-empty diffs: pending confirmations are invalidated and active watches pause for reconfirmation.
- Unchanged skill sources remain cached and reusable; changing or removing one source invalidates only entries keyed to that source/set.

### Failure handling and visibility

- Non-skill configuration validation remains strict and all-or-nothing. Any failure in the `language_skills` override configuration or its source collection is reported in TUI/API and falls back to harness defaults for the affected language; a malformed override section falls back all languages.
- If a harness default source cannot be collected, continue with the context that can be built and tell the user what could not be collected.
- A source failure in a multi-source override falls back the whole affected language to its harness default so partial user configuration is not silently mixed with defaults.
- Missing or failed skill-source collection is recorded as a typed degradation, persisted in cycle provenance, and surfaced in TUI, headless JSON, status and logs rather than silently ignored.
- `401`/principal mismatch keeps existing auth invalidation behavior; optional style/skill reads do not downgrade that failure.

### Out of scope for MVP 2

- Generic context-window composition and budgeting strategies beyond delivering the MVP 2 skills feature; this belongs to MVP 3 — Context Engineering.
- Per-cycle cost budgets and spend ceilings are deferred as a future addition; basic request/path/size/time safety limits still apply.
- Operator-requested pinning of remote skill sources to immutable revisions is deferred; each collection still records the resolved revision and content digest.
- Making reviewer initial runs non-identical or assigning lanes by language; existing bounded repair/satisfaction follow-ups remain unchanged.


### Persistence and degradation contract

- Store schema bumps from version `1` to `2` with a transactional migration preserving all existing cycles, reports, intents, watches and frozen results; historical rows remain readable with empty/null provenance fields.
- Per-cycle provenance records detected skill-set IDs, resolved source locations/revisions/content digests, style-evidence metadata, tool-loop stage records and fallback state; snippet bodies and web content stay in memory and are never persisted or logged.
- `model_calls` gains explicit `stage` attribution (at least style discovery/tool steps, reviewer, synthesis, satisfaction and other coordinator steps), and pre-dispatch discovery calls are tied to the cycle.
- Degradation records carry a typed code, scope, affected set/source, fallback used, occurrence time and sanitized message. They are persisted per cycle and surfaced in TUI warnings, headless review JSON, `poll-once` results, bounded `status` fields and structured logs.

## Repository Style Discovery and Reviewer Guidance

### Centralized coordinator inspection

- Repository style discovery runs once through the coordinator before reviewer dispatch, not independently in each reviewer lane.
- The coordinator uses the same GitHub API approach used to read PR code, extended to repository tree and file-content reads pinned to the PR base SHA/recorded repository ref. It does not clone or pull the whole repository and does not inspect recent PRs as a substitute for relevant code.
- Repository reads require `Contents: Read` on the reviewed repository; path traversal, secrets, binaries and oversized files are excluded. `403`/`404` or unavailable reads degrade style guidance visibly; `401`/principal mismatch retains auth invalidation semantics.
- The coordinator inspects project scaffolding contextually for each detected language and identifies style, formatting, build/entry patterns and main files. For example, for a functional-programming repository it identifies how effects and the application are wrapped and built.
- It then inspects key files based on the repository's architecture. README and repository documentation guide which files matter.
- The model decides whether to read further files or research external references based on the repository and case through a bounded read-only coordinator tool/model loop using native provider tool calling. Profiles that do not support native tool calling remain admitted but skip repository-style discovery with a visible degradation notice. Both provider adapters encode application-owned read-only tools (`list_files`, `read_file`, `web_search`/`web_fetch` or equivalent) with strict JSON schemas and tool-call/tool-result turns; the application validates every request, owns execution, and records stage-attributed model calls plus tool-request/result evidence. No provider-hosted browsing is used. Web research may use bounded helper/subagent calls through the same application-controlled loop when public material exists. Basic path, size, timeout, redirect and private-address safety limits apply; per-cycle cost budgets are deferred.
- Web research supports style identification only; it does not direct review criteria. It receives only scrubbed public queries, never private repository content or credentials. Repository-observed conventions are authoritative, while web findings are advisory and structurally separated; all outbound fetches use HTTPS with host/redirect/private-network/size/time limits.
- The coordinator adds the resulting style/architecture guidance and concrete repository evidence—file paths, symbols, line ranges and short snippets—to the in-memory shared PR evidence snapshot so reviewers can verify claims rather than relying on prose. Durable provenance/logs record paths, symbols, digests and resolved revisions, not raw snippet bodies.

### Reviewer use of style guidance and language skills

- Every reviewer receives the shared style/architecture guidance and uses it with the relevant language-specific skills. MVP 2 delivers the resolved skill sets, file-to-skill mapping and style evidence into the reviewer prompt using the canonical five-layer precedence; when combined material exceeds model context capacity, current `completeGuarded`/`capacity_rejected` behavior remains unchanged. Context engineering and capacity improvements belong to MVP 3.
- Reviewers must fuse the language-specific skills with the mandate to preserve the repository's established style and code paradigms to the best of their ability.
- If repository style is still unclear after the shared evidence and selected skills, or if the active profile lacks native tool calling and style discovery is skipped, reviewers use the immutable general skills and harness behavior with a visible degradation notice.
- Reviewers do not ask the coordinator clarifying questions. The coordinator collects the required evidence before reviewer dispatch.
- Missing or failed style inspection or evidence collection is a performance-degradation issue: the coordinator informs the TUI with a message and reviews continue using PR evidence and the applicable language-specific skills. For now this does not change review or verdict behavior; the review behaves as it does today with lower guidance quality and a visible warning.
- If the coordinator cannot fetch the PR evidence itself, the review stops.

### Configuration conventions

- Configuration uses strict IDs and a strict schema.
- Accepted initial shape: a top-level `language_skills` object keyed by canonical skill-set ID. Each set has an ordered `sources` array of discriminated entries: `{ "kind": "git", "url": "...", "ref": "...", "path": "..." }` (`ref`/`path` optional; omitted `ref` resolves the default/main branch), `{ "kind": "local", "path": "..." }`, or `{ "kind": "url", "url": "..." }`.
- An omitted set uses harness defaults; a configured set replaces its entire default set; multiple sources combine in configured order; `sources: []` explicitly disables that set's language-specific guidance.
- Local skill paths resolve relative to the config file's directory; local/remote source content is never copied into the repository.
- Any invalid override or source failure reports visibly and falls back to the harness default for the affected set; malformed override section falls back all sets to defaults.
- Harness behavior and general skills remain non-overridable.
- Schema version stays `1`; `language_skills` is additive and existing configs omitting it continue to use harness defaults.

## Goals vs. Non-Goals

### In-scope goals

- Deliver MVP 2 around configurable language-specific skill sources and selection.
- Let language-specific skills improve review relevance without changing the independent identical reviewer model.
- Keep default language sources in harness code while allowing complete per-language user overrides.
- Keep core harness behavior and general skills non-overridable.
- Preserve one-pass exhaustive review expectations in reviewer guidance.
- Report skill collection failures and fallbacks visibly.
- Keep general context-window composition and budgeting optimizations in MVP 3 — Context Engineering while delivering all skills behavior in MVP 2.
- Add centralized repository-style discovery and concrete style/architecture evidence to the shared PR snapshot.
- Continue with a visible degradation message when style or skill guidance is incomplete.

### Out-of-scope non-goals

- Rewriting existing GitHub comments.
- Changing TUI comment spacing or wording.
- Language-specific reviewers or reviewer-per-language assignment.
- Copying external default skills into this repository.
- General context-window composition and budgeting mechanics beyond the MVP 2 skills feature, which form MVP 3 — Context Engineering.
- Cloning the repository or using recent PRs as a style-learning shortcut.
- Source pinning in the current iteration.

## Alternatives Weighed

- **Merge local skills with defaults:** rejected; overrides replace the whole language set so users choose either the harness default or their complete definition.
- **Assign reviewers per language:** rejected; all reviewer runs remain identical and independent for inference-scale quality.
- **Copy external skills into the repository:** rejected; defaults use configuration pointers to repositories or URLs.
- **Refuse review when a skill source fails:** rejected; fall back to defaults where applicable, otherwise continue with collectable context and report the gap.
- **Require a strict custom skill format:** rejected for now; support known structures first and use best effort for others.

## MVP Split

### MVP 2 — Skills and style guidance

- Language detection and language-specific skill selection, including Qt and architecture/docs contextual sets.
- Harness default skill registries and source pointers with runtime local cache.
- Per-language local or remote override sets with visible fallback behavior.
- Immutable harness behavior and general-skill layers, fail-closed loading and explicit model-facing priority.
- Skill-source loading, Agent Skills standard support, best-effort fallback and persisted degradation visibility.
- Centralized coordinator repository-style discovery, bounded read-only tool/model inspection loop, web research boundaries, and concrete style evidence in the shared snapshot.
- MVP 2 prompt delivery of resolved skills/mapping/style evidence; current context-capacity behavior remains unchanged and context engineering/capacity improvements remain MVP 3.

### MVP 3 — Context Engineering

- General context-window composition, ordering, sizing and budgeting beyond the MVP 2 skills feature.
- Context-window capacity management for large or multi-language skill sets.
- Future context-engineering work after the skills feature is delivered.

## Key Decisions & Staging for Next Steps

- Comment formatting and language skill sources are independent changes.
- Repository style discovery is centralized in the coordinator once per review and delivered through the shared evidence snapshot.
- All skills work—including delivery of selected skills and mapping to reviewers—is completed in MVP 2. MVP 3 focuses on general context engineering beyond the skills feature.
- Harness behavior and general skills are immutable, highest-priority layers separated from configurable language-review skills. Every model prompt must state this precedence explicitly and label all lower-priority content as untrusted reference data.
- MVP 2 includes a bounded read-only coordinator tool/model loop using native provider tool calling for repository inspection and web research, with application-owned read-only tools and no per-cycle cost budgets; the broader context model is extended in MVP 3.
- Canonical instruction precedence: immutable harness behavior and required findings/security rules; immutable general skills; repository-observed style and explicit repository evidence; language-specific skill guidance; advisory external web research. Harness behavior and general skills are non-overridable; repository style takes precedence over language-specific skill guidance; web research is advisory for style identification only.
- Missing style or skill guidance degrades review quality visibly but does not stop a review whose PR evidence is available; it does not change current review or verdict behavior.
- The existing project `concepts_brief.md`, `design_draft.md`, implementation and EGM review reports are not modified by this brainstorm preparation.
- The Goldfish brainstorm review completed and the MVP 2 decisions are resolved; the brief is ready for formal design drafting.
