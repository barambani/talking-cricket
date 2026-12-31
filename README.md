# Talking Cricket

Talking Cricket reviews GitHub pull requests using independent AI reviewers and application-controlled publishing. You can run a review from the terminal or command line, inspect the proposed comments, and choose whether to post them. You can also configure a watch that reviews matching pull requests and posts within actions you have explicitly approved.

Reviewers read a fixed snapshot of the pull request and its CI evidence. The application validates their reports, coordinates consolidation and follow-up checks, derives the verdict, and uses a separate deterministic publisher for any GitHub write.

## Main capabilities

- **Independent review at scale.** Run multiple reviewer inferences in parallel. Each reviewer receives the same evidence and guidance, but never sees the other reviewers' reports. You can set a default count in configuration and request a different count for an individual review in natural language.
- **Evidence-based comments.** Reviews use the exact commits, changed files, discussion and CI results for the pull request. Missing or incomplete evidence is recorded as a gap rather than treated as a clean result.
- **Validation and bounded follow-up.** Reports are checked for completeness and valid structure. Missing or invalid reports can be repaired with the affected reviewer, and the coordinator can request focused revisions. Follow-up is limited to two rounds.
- **Controlled publishing.** Supervised reviews show the proposed comments and wait for confirmation. Watches and dry-run mode follow separate, explicit rules.
- **Autonomous watches.** A confirmed watch can review pull requests where you are a requested reviewer and post within its approved repositories, actions and model profile.

## Independent reviewers at scale

Review quality improves when a change is examined from several independent perspectives. Talking Cricket treats each reviewer as a separate inference run over the same fixed pull request snapshot.

- **Configurable reviewer count.** Configuration sets the default count; the built-in default is three, and there is no fixed upper limit. You can override the count for one review, or for every pull request in a repository sweep, with a natural-language request such as “review this PR with 5 agents”. The override does not change the saved configuration.
- **No shared context between reviewers.** Each lane receives the same evidence and review instructions, but not the other reviewers' reports or conversation. This prevents one reviewer's conclusions from steering the rest.
- **Parallel execution.** Reviewer lanes run concurrently. Each report is validated independently, and repair requests go only to the affected lane.
- **One consolidated result.** Accepted reports are combined into one review. The coordinator resolves duplicates and conflicting priorities, checks the draft against the evidence and reports, and requests targeted revisions when needed.

Each additional reviewer is another model call over the same snapshot, so the reviewer count sets a direct trade-off between coverage and cost.

## Autonomous review with watches

A watch is a durable rule, confirmed by the operator, for reviewing pull requests where you are a requested reviewer in selected repositories. You choose the repositories, the permitted actions (`comment`, `approve`, `reply`, `resolve_thread`) and the active model profile. Once confirmed, the watch may review matching pull requests and publish within that scope without asking for separate confirmation on each pull request.

Autonomy is bounded by explicit rules:

- **Only new activity is reviewed.** Each watch records the head commit, comparison, and discussion/review state it has already processed. CI evidence is fetched for each review but is not persisted in watch watermarks or included in the activity digest. Events are claimed before review, and comments posted by Talking Cricket are excluded so a watch does not react to its own writes.
- **Each pass is explicit.** There is no background daemon or automatic scheduler. A pass runs when you call `poll-once` (or `app.pollOnce()` from your own automation). One pass checks currently open matching pull requests, reviews new activity, publishes within the watch's authority, and reports any errors.
- **Manual polling preserves active watches.** Headless `poll-once` keeps active workspace watches running across process restarts. Other commands pause active watches on startup until you reconfirm them.
- **Stopping and reconfirmation are explicit.** A stopped watch is terminal. A paused watch can be reconfirmed with either a fresh baseline or catch-up behaviour. Unsupported filters such as title, author or label rules are declined rather than interpreted loosely.
- **Publishing checks still apply.** Before an autonomous write, the publisher rechecks the pull request pin, comment anchors, permissions, blocked scopes, unresolved writes and dry-run mode. Uncertain or failed checks stop the write and record the reason. Indeterminate writes are not retried blindly.
- **A natural next step.** After a supervised live review is posted successfully, Talking Cricket offers to create a watch for that repository with all four review actions, unless an active watch already covers it. The watch exists only if you confirm the offer.

## System architecture

![Talking Cricket system architecture: the TUI and CLI drive one deterministic harness with a durable SQLite ledger, read-only reviewer and coordinator model calls, and a single publisher write path to GitHub through a scoped adapter](diagrams/talking-cricket-architecture.svg)

Talking Cricket runs as one foreground application. The terminal interface and command line accept requests, confirmations and status commands. The application core owns configuration, credentials, confirmations, policy and review state. The review engine coordinates evidence and reviewer runs; the watch manager handles monitoring; and the publisher is the only component allowed to write to GitHub.

A local SQLite database records reviews, reports, write attempts, watch progress and watermarks. A secret resolver reads credentials from `pass` or macOS Keychain when needed. Model backends are external services, and GitHub is the only external code host.

## Review and publish workflow

![Talking Cricket review and publish workflow: request, preflight, pinned evidence, independent review, consolidation and satisfaction, freeze, then authorised publish, with bounded repair loops and safe stops for blocked, unconverged, or unsafe writes](diagrams/talking-cricket-review-workflow.svg)

A review proceeds in two phases.

**Read-only review.** Talking Cricket checks configuration, the workspace lease, model admission and GitHub identity, then captures a fixed snapshot of the pull request: commits, changed files, discussion and CI results. Reviewer lanes examine that snapshot and return structured reports. Invalid or missing reports receive bounded repair requests. The coordinator combines accepted reports into a draft, then checks the draft against the evidence and reports. Unsatisfied drafts receive focused revisions. Both follow-up loops are limited to two rounds.

**Authorised publishing.** The application derives the verdict, freezes the result and establishes authority: operator confirmation for a supervised review, or the confirmed scope of a watch. The publisher then rechecks the pull request pin, inline anchors, permissions, unresolved writes and dry-run mode before writing. Failed checks stop publication and record the reason. A cycle that cannot produce a valid result is recorded as failed or unconverged and is never published.

## Reviewers, coordinator and application

![Talking Cricket agent communications: the operator asks the app to review a PR, the app fetches evidence, dispatches independent reviewer lanes, runs synthesis and satisfaction with the coordinator model, freezes a result, takes authority, and hands a revalidated write to the publisher](diagrams/talking-cricket-agents.svg)

Talking Cricket separates model work from application control.

- **Reviewer lanes** are independent and read-only. Each receives the same evidence and review guidance, then returns structured findings with criticality, explanation, consequences if unresolved, a minimal fix and supporting evidence. Reviewers run in parallel, never see each other's reports, and have no credentials or write capability.
- **The coordinator model** consolidates accepted reports and performs a satisfaction check on the draft. It can merge duplicates, adjust criticality and ask specific reviewers for corrections. It cannot choose repositories, targets, credentials or actions on GitHub.
- **The application** validates every structured response, fixes the review snapshot, limits follow-up rounds, derives the final verdict and freezes the result.
- **The publisher** executes authorised writes and records intents, attempts and outcomes.

## Review safeguards

**Evidence.** Reviews begin with a fixed pull request snapshot: commits, changed files and patches, discussion, and CI checks for that commit. Missing or unreadable information is recorded as a gap, not treated as clean. Prompts stay within the selected model's context limits. Private model reasoning and raw provider responses are not displayed or logged.

**Follow-up.** Reports are validated before they are accepted. A missing, failed or invalid report receives one repair request containing the reason and that reviewer's previous report. If the consolidated draft fails the satisfaction check, targeted reviewers receive feedback and revise it. The total is capped at two follow-up rounds before the cycle is marked unconverged.

**Review output and verdicts.** A completed review lists the proposed comments with criticality (`critical`, `important`, `medium`, `minor` or `nitpick`), explanation, consequences if unresolved, and the smallest useful fix. Coverage limits and dry-run details are available on request. The model does not choose the GitHub review event: a critical finding, incomplete assessment or incomplete evidence produces a comment-only review, while a complete and clean review may become an approve when authority permits it. Talking Cricket never requests changes and never merges, closes, labels, assigns, edits or deletes anything on GitHub.

**Authority.** You start reviews, create or stop watches and confirm publishing. The conversational model may propose a draft or pending action, but the application shows the exact scope and waits for your answer. A supervised confirmation is tied to the exact review, pull request and GitHub account. A watch pre-approves only its configured repositories, rule, actions and model profile.

**Dry-run and reconciliation.** Dry-run runs the same pipeline and records intended writes as no-ops without changing GitHub. Dry-run is fixed for the life of the process; publishing requires restarting in live mode and reviewing again. Indeterminate writes are never retried blindly: `reconcile-writes` checks GitHub and resolves only what it can prove, leaving anything uncertain blocked and visible.

## Quick start

```bash
make run
node src/main.ts probe
node src/main.ts review https://github.com/<owner>/<repo>/pull/<number>
```

- `make run` starts the terminal interface. Use `make dry-run` (or `make run dry_run=true`) for dry-run mode.
- `probe` verifies that the configured model supports the required structured responses.
- `review` accepts one pull request URL. In the conversational TUI, you can also provide a repository URL or `owner/repo` to review every open pull request; live publishing confirmations are queued one pull request at a time.
- Add `--dry-run` to headless commands to record intended writes as no-ops for that process.

### Command line

```bash
node src/main.ts probe
node src/main.ts review https://github.com/<owner>/<repo>/pull/<number>
node src/main.ts status
node src/main.ts reload-config
node src/main.ts credential-rebind
node src/main.ts reconcile-writes
node src/main.ts watch-list
node src/main.ts watch-stop <watch-id>
node src/main.ts watch-reconfirm <watch-id> [new_baseline|catch_up]
node src/main.ts poll-once
node src/main.ts validate-config
node src/main.ts --help
node src/main.ts --version
```

- `--dry-run` fixes the process in dry-run mode; `--config <path>` selects a configuration file; `--log-level` controls log detail.
- `reload-config` validates a new configuration as a whole and reports any problems. A non-empty field change pauses active watches, invalidates pending confirmations, and refreshes cached credentials or client state where needed.
- `credential-rebind` clears cached credentials, verifies the GitHub account again, and clears write blocks caused by permission failures.
- `status` shows the current workspace, credentials and GitHub binding, watches and activations, write intents and write blocks, and model-call provenance and counts. Only one process can own a workspace at a time; a second process exits with `owner_active`.
- `poll-once` runs one polling pass over active workspace watches and exits non-zero when errors are recorded.
- `reconcile-writes` checks GitHub to resolve unresolved writes where possible. It exits non-zero if unresolved intents remain or reconciliation fails.

### Configuration and secrets

See [docs/config-setup.md](docs/config-setup.md) for the complete setup guide.

- Configuration defaults to `~/.talking-cricket/agent/config.json`. It contains the model profile, credential references and reviewer count, never secret values.
- Credentials are read from `pass` entries or macOS Keychain items through configured references. Secret values are resolved only when needed.
- GitHub access is bound to the verified account. If the account changes or access is revoked, work pauses until you rebind and reconfirm watches.
- Secrets are not written to logs, errors, prompts or workflow storage. Logs are structured, redacted JSON lines stored beside `workflow.sqlite`.

### GitHub permissions

Use one fine-grained personal access token restricted to the repositories you want reviewed. The minimum permissions are:

| Permission | Why |
|---|---|
| **Pull requests: Read and write** | Read pull request evidence and submit reviews and inline comments |
| **Issues: Read and write** | Read and post pull request conversation comments |
| **Metadata: Read** | Resolve repositories and pull requests |
| **Checks: Read** | Read check runs and annotations for CI evidence |
| **Commit statuses: Read** | Read commit statuses for CI evidence |
| **Actions: Read** | Read bounded excerpts from failed job logs |
| **Members: Read** | Only when requested teams must be evaluated for watch matching |

`Contents: Read` is not required: evidence is read through the GitHub API rather than by cloning the repository.
