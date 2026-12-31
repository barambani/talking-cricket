# Local Config Setup

Talking Cricket keeps its configuration in a local operator directory. Fresh repository checkouts contain no configuration, and the harness never reads configuration from the repository being reviewed.

Default path:

```text
~/.talking-cricket/agent/config.json
```

Use `--config <path>` to select a different file.

## 1. Create the config directory and file

```bash
mkdir -p ~/.talking-cricket/agent
chmod 700 ~/.talking-cricket/agent
touch ~/.talking-cricket/agent/config.json
chmod 600 ~/.talking-cricket/agent/config.json
```

The following example uses `pass` for the active model credential and macOS Keychain for GitHub:

```json
{
  "schema_version": 1,
  "model_profile": {
    "provider": "opencode-go",
    "model": "deepseek-v4.1-flash"
  },
  "secret_stores": {
    "pass": { "kind": "pass", "command": "pass" },
    "keychain": { "kind": "keychain", "command": "/usr/bin/security" }
  },
  "credentials": {
    "github": {
      "store": "keychain",
      "service": "talking-cricket-github",
      "account": "token"
    },
    "opencode-go": {
      "store": "pass",
      "entry": "talking-cricket/opencode-go"
    }
  },
  "reviewer_count": 3,
  "polling": {
    "base_seconds": 300,
    "active_seconds": 60,
    "max_idle_seconds": 3600
  },
  "github": { "teams": [] }
}
```

`polling` and `github.teams` are reserved compatibility settings. They are validated, but current manual-only polling and watch matching do not consume them. Changes confined to those fields do not interrupt watches or invalidate confirmations.

A `pass` store accepts two optional fields. `command` defaults to `pass`; use the absolute path from `command -v pass` if the fixed minimal lookup `PATH` cannot find it. `store_dir` sets `PASSWORD_STORE_DIR` for a non-default password store, for example `"/Users/you/.password-store-work"`. `store_dir` is valid only for `pass` stores; Keychain stores reject it.

For the OpenAI profile, use:

```json
"model_profile": { "provider": "openai", "model": "gpt-6.3-astra", "effort": "low" }
```

`effort` is optional for OpenAI and defaults to `low` when omitted. When supplied, it must be `low`, `medium`, `high`, `xhigh` or `max`. The `opencode-go` profile rejects an `effort` field. Add an `openai` credential reference instead of, or alongside, `opencode-go`. Only credentials for the active provider and GitHub are required.

Configuration does not accept `dry_run`. Dry-run is selected with the `--dry-run` launch flag.

## 2. Store secrets without putting them in argv or history

Use prompt- or stdin-based insertion. Do not pass a token as a shell command argument.

For `pass`:

```bash
pass insert talking-cricket/opencode-go
```

For Keychain, the command prompts for the secret when `-w` has no value:

```bash
security add-generic-password -a token -s talking-cricket-github -w
```

The harness resolves credentials on first use and caches successful values in memory for the life of the process. Secret values are never written to configuration, logs, status or workflow state.

A store's `command` is optional. It defaults to `pass` for a `pass` store and `/usr/bin/security` for a Keychain store. Validation requires a non-empty string without ASCII C0 control characters or DEL, and the command is spawned without a shell. Absolute paths are recommended.

A bare command name without `/` is looked up on the fixed minimal `PATH`: `/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`. A relative command containing `/` is resolved by `spawn` against the process working directory rather than that minimal `PATH`. For `pass` stores, `store_dir` must be a path string without ASCII C0 control characters or DEL and is passed as `PASSWORD_STORE_DIR` to `pass show`.

Configuration file permissions are not enforced by the harness. The recommended `700` directory and `600` file modes are operator hygiene.

## 3. Validate before launch

```bash
node src/main.ts validate-config
```

Successful output includes the schema version, active profile, reviewer count, polling settings and source path. Validation checks the schema version, unknown fields, profile structure, pointer grammar, store declarations, reviewer count and polling bounds. Omitted optional fields use defaults; explicit `null` for any polling bound or for `github.teams` is rejected rather than treated as omitted. Validation does not check file permissions or require absolute store command paths. Invalid output is reported as JSON diagnostics with a code, field path, affected scope and remediation.

After editing the configuration, apply it with `node src/main.ts reload-config` or the TUI `reload config` command. Both use the deterministic operator-only reload route, which is never exposed to the model as an action or intent `actionKind`. Startup and reload are all-or-nothing; a rejected reload keeps the previous configuration generation. Headless `reload-config` prints the result as JSON and exits `2` when rejected or `0` when accepted. The TUI route reports each rejection diagnostic's code and field path.

A successful reload with a non-empty field diff invalidates cached credentials for changed or removed credential references. A diff involving `secret_stores` clears all cached credentials and the cached GitHub client; a change to the GitHub credential reference also drops the cached GitHub client. The reload invalidates pending confirmations and moves active watch activations to `interrupted_pending_reconfirmation`. In the TUI, a non-empty diff also resets pending conversation actions and refreshes the interpreter. A reload with no field changes advances only the generation.

## 4. Record a capability probe

Profile admission requires a fresh passing capability probe for the active provider, model, effort and adapter contract version. The probe is valid for 30 days. After setting the provider credential, run one live strict-schema probe:

```bash
node src/main.ts probe
```

This makes one small provider call, records the result in the workflow database and prints the outcome. Reviews, polling and the TUI refuse to start with `capability_unsupported` until a passing probe exists; a failed probe exits non-zero. Run the probe again after changing the profile, endpoint, model, effort or adapter version.

## 5. Run

```bash
make run
node src/main.ts review https://github.com/<owner>/<repo>/pull/<number>
node src/main.ts status
node src/main.ts reload-config
node src/main.ts credential-rebind
node src/main.ts reconcile-writes
node src/main.ts watch-list
node src/main.ts watch-stop <watch-id>
node src/main.ts watch-reconfirm <watch-id> [new_baseline|catch_up]
node src/main.ts poll-once
```

`make run` starts the TUI; `make dry-run` (or `make run dry_run=true`) starts it in dry-run mode. For headless commands, `--dry-run` records intended GitHub writes as no-ops without making remote writes. Dry-run is fixed for the process lifetime; restart without the flag to change it. The skill bundle loads from the application root by default, independent of the current working directory; `AppOptions.skillRoot` overrides it.

Every command that creates the App — including `status`, `watch-list` and `poll-once` — acquires the workspace owner lease and exits `3` with `owner_active` while another foreground process owns the workspace. Only `--help`/`-h`, `--version`, `validate-config` and pre-App argument errors exit without the lease. Missing `tui` streams are checked after `App.create`, so that invocation can exit `3` first.

Headless live `review` prints JSON containing `cycleId`, `summary`, `inlineCommentCount`, `prCommentCount`, `complete`, `blocking` and `payloadDigest`, then asks `Publish this exact review? [y/N]` on stdin. Only `y` or `yes`, optionally followed by trailing periods or exclamation marks and surrounding whitespace, confirms. Full comment bodies and anchors are shown only in the TUI result. Headless `review --dry-run` instead prints a single-line JSON result `{status:"frozen", verdict, publication}`, where `publication` contains `outcome:"dry_run_noop"` and the recorded `intentId`; it asks no confirmation.

`poll-once` runs one polling pass against active workspace watches. It preserves active activations across process restart and polls earlier-session activations as an explicit manual-polling exception to startup interruption. A pass handles conditional open-PR lists, requested-reviewer matching, event claims and review/publishing for matches, and exits `4` if errors are recorded.

Polling is manual only: there is no automatic scheduler or background loop in the TUI. `pollOnce` runs only when invoked through `poll-once` or `app.pollOnce()`. Reconfirmation stores the requested frontier: `new_baseline` or `catch_up`. Headless `watch-reconfirm` defaults an omitted frontier to `new_baseline`, and new watch creation stores `new_baseline`; conversational reconfirmation requires an explicit `new_baseline` or `catch_up` choice. `pollOnce` scans currently open matching PRs without applying frontier filtering.

## GitHub fine-grained PAT permissions

Talking Cricket needs a fine-grained personal access token scoped to the reviewed repositories:

- **Pull requests: Read and write** — read PRs and reviews, and submit reviews or replies.
- **Metadata: Read** — mandatory baseline.
- **Issues: Read and write** — read and post PR conversation comments.
- **Checks: Read** — read check runs and annotations.
- **Commit statuses: Read** — read legacy commit statuses.
- **Actions: Read** — download failed job logs to identify CI failures.
- **Members (organization): Read** — needed only when a pull request requests teams and the operator login is not directly requested.

When team matching is needed, polling loads user teams at most once per pass through up to 20 `/user/teams` requests of 100 entries each. If that cap is reached, membership is incomplete and team-required matches are `unevaluable`. Team matching requires organization-qualified identities (`organization/slug`); missing organization information also makes the match `unevaluable`. Polling ignores `github.teams` and stored predicate teams. Current operator watch proposals do not create team predicates, and `github.teams` is stored but not consumed.

Review evidence uses PR metadata, the paginated `/pulls/{n}/files` endpoint (up to 30 pages or 3000 files before being marked incomplete), discussion and review endpoints, and CI endpoints. It does not fetch Git objects, compute a merge base, check fork or private source repository access separately, or read repository contents, so `Contents: Read` is not needed by the current review path.

Without Checks or Commit statuses access, CI evidence is recorded as unavailable. Without Actions access, annotations still work, but failed-job log excerpts are marked unavailable. Do not grant Administration, Workflows, Packages, Pages, Projects, Webhooks, Secrets, Deployments or merge permissions.

## Logging and triage

Every application instance writes structured JSON-lines logs to `talking-cricket.log` beside `workflow.sqlite`, by default `~/.talking-cricket/agent/talking-cricket.log`. `status` prints the active log path. Set verbosity with `--log-level` or `TALKING_CRICKET_LOG_LEVEL`; valid levels are `debug`, `info`, `warn` and `error`.

Logged events include configuration load and reload, credential resolution health, capability probe outcomes, GitHub request status and duration, review cycles and reviewer outcomes, publication intents and reconciliation, watch confirmations and polling summaries. Secrets, authorization headers, payload bodies, reasoning content and raw PR text are never logged; diagnostic fields are redacted and bounded.

The log appends without built-in rotation or pruning, and the workflow database has no automatic pruning. Log and database retention are operator-managed. Rotate or archive logs and prune obsolete rows externally, but never delete records still needed for reconciliation, deduplication or audit.

## Configuration diagnostics

- `config_unreadable`: the file is missing or unreadable at the selected path.
- `config_invalid`: invalid JSON, unknown field, unsupported `schema_version`, invalid `reviewer_count` (must be a positive integer), or invalid `github.teams` (must be an array of non-empty strings; explicit `null` is rejected).
- `dry_run_not_allowed`: remove `dry_run` from configuration and use `--dry-run`.
- `pointer_invalid`: a safe relative `pass` entry, a non-empty safe Keychain service and account, or a declared secret store reference is required.
- `profile_invalid`: use `openai` with `gpt-6.3-astra` and optional `effort` (defaults to `low`; valid values are `low` through `max`), or use `opencode-go` with `deepseek-v4.1-flash` and no `effort` field.
- `store_invalid`: `secret_stores` must be an object of `pass` or `keychain` declarations with a non-empty command containing no ASCII C0 control characters or DEL. `store_dir` is valid only for `pass`. Store names `__proto__`, `prototype` and `constructor` are reserved.
- `polling_invalid`: `base_seconds`, `active_seconds` and `max_idle_seconds` must be positive integers satisfying `active_seconds <= base_seconds <= max_idle_seconds`. Omitted fields use defaults; explicit `null` is rejected.

## Recovery and failure guide

- **Secret lookup failures** (`secret_empty`, `secret_timeout`, `secret_command_failed`, `secret_missing_command`): check the store entry and verify that the configured command exists and works. Failed lookups are not cached, so retry the operation to resolve again. The `lastFailure` status field remains visible until a later lookup succeeds or the cached failure is cleared by reloading a changed pointer or running `credential-rebind`. A reload with no field changes does not re-resolve credentials; use `credential-rebind`, or ask the coordinator to re-resolve credentials and confirm the pending action.
- **`credential_unconfigured`**: add or fix the credential reference in configuration, then reload or rebind. Invalid references are rejected earlier by configuration validation as `pointer_invalid`.
- **`credential_unresolved`**: the GitHub binding is invalid or the credential cannot be resolved. Update the secret or reference, then run `node src/main.ts credential-rebind`, or ask the coordinator to re-resolve credentials and confirm the pending action. Rebind clears cached credentials, verifies `/user` again, updates the binding, invalidates pending confirmations and pauses active watches until reconfirmed. Restarting does not clear an invalid binding.
- **`principal_changed`**: the GitHub reference now resolves to a different `<numeric-id>:<login>` principal, either a different account or a login rename for the same numeric ID. Restore the original token, or explicitly rebind to the intended account and reconfirm watches. New work remains blocked while the binding is invalid.
- **`owner_active`**: another foreground process owns this workspace; close it. Every App command, including `status`, `watch-list` and `poll-once`, acquires the owner lease and exits `3`. Only `--help`/`-h`, `--version`, `validate-config` and pre-App argument errors do not.
- **`capability_unsupported`**: no fresh passing capability probe exists for the active profile. Fix the provider credential or profile, then run `node src/main.ts probe`.
- **`review_error`**: an unexpected error interrupted a review cycle. Inspect the log and retry. Failed cycles record `synthesis_failed`, `synthesis_invalid`, `satisfaction_check_failed`, `satisfaction_invalid`, `review_not_satisfied` or `review_error` with details; nothing is posted on failure.
- **Watch errors** (`watch_invalid`, `watch_already_active`, `watch_not_found`, `watch_inactive`): fix the watch request, or stop the overlapping active watch for that repository and session before creating another. A `stopped` watch is terminal and cannot be reconfirmed (`watch_inactive`); create a new watch instead. Only a watch in `interrupted_pending_reconfirmation`, caused by restart, credential or authentication failure, or configuration reload, can be reconfirmed. The TUI reports watch failures conversationally. Headless `watch-stop` and `watch-reconfirm` write App errors as JSON to stderr: an unknown watch ID yields `{"error":"app_invalid","message":"app_invalid: watch <id> not found"}`, while other watch failures are wrapped as `{"error":"command_failed","message":"<code>: ..."}`; all exit `4`. A missing or blank watch ID is rejected earlier as a pre-App usage error, printed as plain text (`watch-stop requires a watch id` or `watch-reconfirm requires a watch id`) and exits `2`.
- **Unresolved writes**: check `status` for unresolved write intents (`not_dispatched` and `indeterminate` outcomes), fix access, then run `node src/main.ts reconcile-writes`. Reconciliation verifies the GitHub principal before searching markers or retrying thread state. It handles live unresolved intents for both outcomes, except a non-thread `indeterminate` intent with no matching marker: that case remains unresolved by design to avoid duplicate writes. The command exits `4` with an `app_invalid` error listing any intents that remain unresolved. Under `--dry-run`, it only records that reconciliation is disabled and leaves intents untouched. To recover a no-marker intent, first confirm on GitHub that no marked write exists, then back up `workflow.sqlite` and set that `write_intents` row to `outcome = 'failed'` with a current `updated_at`, optionally appending a `write_attempts` row recording `manual_recovery`.
- **Status limits**: `status` returns `watches` without a limit. The activation, unresolved intent and write intent lists show at most the most recent 20 records each, and model calls show at most the most recent 5; `activationCount`, `unresolvedWriteIntentCount` and `modelCallCount` provide the totals, so older unresolved intents may exist beyond the listed entries. `blockedWriteScopes` lists repository write blocks caused by permission denial; a successful `credential-rebind` clears them after verifying the replacement credential.
