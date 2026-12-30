# Local Config Setup

Talking Cricket keeps its config in a local operator directory, like Pi’s local agent directory. Fresh repository checkouts contain no config and the harness never reads config from a repository checkout.

Default path:

```text
~/.talking-cricket/agent/config.json
```

Override with `--config <path>`.

## 1. Create the config directory and file

```bash
mkdir -p ~/.talking-cricket/agent
chmod 700 ~/.talking-cricket/agent
touch ~/.talking-cricket/agent/config.json
chmod 600 ~/.talking-cricket/agent/config.json
```

Example `~/.talking-cricket/agent/config.json` using `pass` for the active model and macOS Keychain for GitHub:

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

`polling` and `github.teams` are reserved compatibility settings: they are validated, but current manual-only polling and watch matching do not consume them, and changes confined to those fields do not interrupt watches or invalidate confirmations. The `pass` declaration's optional fields: `command` defaults to `pass` when omitted (use the absolute path from `command -v pass` if the fixed minimal lookup `PATH` does not find it), and `store_dir` sets `PASSWORD_STORE_DIR` for a non-default password store directory (for example `"store_dir": "/Users/you/.password-store-work"`). `store_dir` is only valid for `pass` stores; keychain stores reject it.

For the OpenAI profile use:

```json
"model_profile": { "provider": "openai", "model": "gpt-6.3-astra", "effort": "low" }
```

`effort` is optional for `openai` and defaults to `low` when omitted; when supplied it must be `low`, `medium`, `high`, `xhigh` or `max`. The `opencode-go` profile rejects an `effort` field. Add an `openai` credential pointer instead of (or alongside) `opencode-go`. Only credentials for the active provider and GitHub are required.

Config rejects `dry_run`; dry-run is the `--dry-run` launch flag.

## 2. Store secrets without putting them in argv or history

Use prompt/stdin-based insertion. Do not put a token in a shell command argument.

`pass`:

```bash
pass insert talking-cricket/opencode-go
```

Keychain (the command prompts for the secret when `-w` has no value):

```bash
security add-generic-password -a token -s talking-cricket-github -w
```

The harness resolves pointers on first use, caches successful values in memory for the process lifetime, and never writes secret values into config, logs, status or workflow state. A store's `command` is optional: it defaults to `pass` for a `pass` store and `/usr/bin/security` for a Keychain store. Validation only requires a non-empty string without ASCII C0 control characters or DEL, and the command is spawned without a shell. Absolute paths are recommended; a bare command name (no `/`) is looked up on the fixed minimal `PATH` (`/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`), while a relative command containing `/` is resolved by `spawn` against the process working directory, not the minimal lookup `PATH`. A `pass` store may also set optional `store_dir` (a path string without ASCII C0 control characters or DEL), passed as `PASSWORD_STORE_DIR` to `pass show`; `keychain` stores reject `store_dir`. Config file permissions are not enforced by the harness; the `700` directory and `600` file modes are recommended operator hygiene.

## 3. Validate before launch

```bash
node src/main.ts validate-config
```

Valid output includes the schema version, active profile, reviewer count, polling settings and source path. Validation checks schema/version, unknown fields, profile structure, pointer grammar, store declarations, reviewer count and polling bounds; omitted optional fields use defaults, while explicit `null` for any polling bound (`base_seconds`, `active_seconds`, `max_idle_seconds`) or for `github.teams` is rejected rather than treated as omitted. Validation does not check file permissions or require absolute store command paths. Invalid output is JSON diagnostics with code, field path, affected scope and remediation.

After editing the config, apply it with `node src/main.ts reload-config` or the TUI `reload config` command; both use the deterministic operator-only reload route and are never exposed to the model as an action or intent `actionKind`. Startup and reload are all-or-nothing; a rejected reload keeps the previous config generation. Headless `reload-config` prints the reload result as JSON and exits `2` when the result is `rejected` (`0` when `ok`); the TUI `reload config` route reports the rejection and each diagnostic's code and field path. A successful reload with a non-empty field diff invalidates cached credentials for changed/removed credential pointers; a diff that includes `secret_stores` clears all cached credentials and the cached GitHub client, and a GitHub pointer change drops the cached GitHub client. It also invalidates pending confirmations, moves active watch activations to `interrupted_pending_reconfirmation`, and resets pending conversation actions/refreshes the interpreter. A reload with no field diff only advances the generation.

## 4. Record a capability probe

Profile admission requires a fresh passing capability probe for the active provider/model/effort and adapter contract version (valid for 30 days). Run one real strict-schema probe after setting the provider credential:

```bash
node src/main.ts probe
```

This makes one small live provider call, records the result in the workflow database and prints the outcome. Reviews, polling and the TUI refuse to start with `capability_unsupported` until a passing probe exists; a failed probe exits nonzero. Re-run after changing profile, endpoint, model, effort or adapter version.

## 5. Run

```bash
node src/main.ts tui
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

Add `--dry-run` to record intended GitHub writes as no-ops without making remote writes. Dry-run is fixed for that process lifetime; restart without the flag to change it. The skill bundle loads from the application root by default (`AppOptions.skillRoot` overrides it), independent of the current working directory.

Every command that creates the App (including `status`, `watch-list` and `poll-once`) acquires the workspace owner lease and exits `3` with `owner_active` while another foreground process owns it; only `--help` (or `-h`), `--version`, `validate-config` and pre-App argument errors (unknown command, invalid flags/values, missing `review` URL, missing or invalid `watch-stop`/`watch-reconfirm` arguments) exit without the lease. Missing `tui` streams are checked after `App.create`, so that invocation can exit `3` first.

Headless live `review` prints JSON with `cycleId`, `summary`, `inlineCommentCount`, `prCommentCount`, `complete`, `blocking` and `payloadDigest`, then asks `Publish this exact review? [y/N]` on stdin. Only `y` or `yes` (optionally followed by trailing periods/exclamation marks and surrounding whitespace) confirms; full comment bodies and anchors are shown only in the TUI result. Headless `review --dry-run` instead prints single-line JSON `{status:"frozen", verdict, publication}` where `publication` has `outcome:"dry_run_noop"` and the recorded `intentId`, and asks no confirmation.

`poll-once` runs a single polling pass against active workspace watches, preserving active activations across process restart and polling earlier-session activations as an explicit manual-polling exception to startup interruption (conditional open-PR lists, requested-reviewer matching, event claims, review/publish for matches) and exits `4` if errors are recorded. Polling is manual only: there is no automatic scheduler or background loop in the TUI, and `pollOnce` runs only when invoked via `poll-once` (or `app.pollOnce()`). Reconfirmation stores the requested frontier (`new_baseline` or `catch_up`): the headless `watch-reconfirm` command defaults an omitted frontier to `new_baseline`, and new watch creation stores `new_baseline`; conversational reconfirmation requires the interpreter to supply an explicit `new_baseline` or `catch_up` choice (a chat request without one yields no action). `pollOnce` scans currently open matching PRs without applying frontier filtering.

## GitHub fine-grained PAT permissions

Talking Cricket needs a fine-grained personal access token scoped to the reviewed repositories:

- **Pull requests:** Read and write — read PRs/reviews and submit reviews or replies.
- **Metadata:** Read — mandatory baseline.
- **Issues:** Read and write — read/post PR conversation comments.
- **Checks:** Read — read check runs and annotations.
- **Commit statuses:** Read — read legacy commit statuses.
- **Actions:** Read — download failed job logs to identify CI failure reasons.
- **Members (organization):** Read — needed only when a PR requests teams and the operator login is not directly requested; polling then loads user teams at most once per pass, paginated up to 20 `/user/teams` requests (100 per page; if the 20-page cap is hit, membership is incomplete and team-required matches are `unevaluable`). Polling ignores `github.teams` and stored predicate teams; current operator watch proposals do not create team predicates, and `github.teams` is stored but not consumed.

Current review evidence uses PR metadata, the paginated `/pulls/{n}/files` endpoint (up to 30 pages / 3000 files, then marked incomplete), discussion/review endpoints and CI endpoints. It does not fetch Git objects, compute a merge base, check fork/private source repository access separately, or read repository contents, so `Contents: Read` is not needed by the current review path.

Without Checks/Commit statuses read, CI evidence is recorded as unavailable. Without Actions read, annotations still work but failed-job log excerpts are marked unavailable. Do not grant Administration, Workflows, Packages, Pages, Projects, Webhooks, Secrets, Deployments or merge permissions. Team matching uses only the single per-pass `/user/teams` load described under Members above.

## Logging and triage

Every application instance writes structured JSON-lines logs to `talking-cricket.log` beside `workflow.sqlite` (default `~/.talking-cricket/agent/talking-cricket.log`). `status` prints the active `logPath`. Set detail with `--log-level debug` or `TALKING_CRICKET_LOG_LEVEL=debug`; levels are `debug`, `info`, `warn`, `error`.

Logged events include config load/reload, credential resolution health, capability probe outcomes, GitHub request status/duration, review cycles and reviewer outcomes, publication intents/validation/post/reconciliation, watch confirmations and polling summaries. Secrets, auth headers, payload bodies, reasoning content and raw PR text are never logged; diagnostic fields are redacted and bounded.

The log appends without built-in rotation or pruning, and the workflow database has no automatic pruning; log and database retention are operator-managed. Rotate or archive `talking-cricket.log` and prune obsolete rows externally, without deleting records still needed for reconciliation, deduplication or audit.

## Configuration diagnostics

- `config_unreadable`: file is missing or unreadable at the selected path.
- `config_invalid`: invalid JSON, unknown field, unsupported `schema_version`, invalid `reviewer_count` (must be 1–16), or invalid `github.teams` (array of non-empty strings; explicit `null` is rejected, not defaulted).
- `dry_run_not_allowed`: remove `dry_run` from config and use `--dry-run`.
- `pointer_invalid`: safe relative `pass` entry, non-empty safe Keychain service/account, or declared secret store reference required.
- `profile_invalid`: use `openai` (model string; `effort` optional, defaults to `low`, valid values `low`…`max`) or `opencode-go` with effort omitted.
- `store_invalid`: `secret_stores` must be an object of `pass`/`keychain` store declarations with a non-empty command without ASCII C0 control characters or DEL; `store_dir` is only valid for `pass`, and store names `__proto__`, `prototype` and `constructor` are reserved.
- `polling_invalid`: `base_seconds`, `active_seconds` and `max_idle_seconds` must be positive integers with `active_seconds <= base_seconds <= max_idle_seconds`; omitted fields use defaults, and explicit `null` is rejected rather than defaulted.

## Recovery and failure guide

- `secret_empty`, `secret_timeout`, `secret_command_failed`, `secret_missing_command`: check the store entry and that the configured command exists and works; failed lookups are not cached, so retry the operation to resolve again (the `lastFailure` status field remains visible until a later lookup succeeds or reload/invalidation of that pointer clears the cached failure state, for example a config reload changing or removing the pointer or `credential-rebind`). Reloading config with no field changes does not trigger re-resolution; use `credential-rebind` (or ask the coordinator to re-resolve/rebind credentials and confirm) to force cache invalidation and verification.
- `credential_unconfigured`: add or fix the credential pointer in config, then reload or rebind. Invalid pointers are rejected earlier by config validation as `pointer_invalid`.
- `credential_unresolved`: the GitHub binding is invalid or the credential cannot be resolved. Update the secret/pointer, then run `node src/main.ts credential-rebind` or ask the coordinator to re-resolve/rebind credentials and confirm the pending action. Rebind clears cached credentials, re-verifies `/user`, updates the binding, invalidates pending confirmations and interrupts active watches until reconfirmed. Restarting does not clear an invalid binding.
- `principal_changed`: the GitHub pointer now resolves to a different `<numeric-id>:<login>` principal (a different account, or a login rename for the same numeric ID); restore the original token or explicitly rebind to the intended account and reconfirm watches. New work is blocked while the binding is invalid.
- `owner_active`: another foreground process owns this workspace; close it. Every App command (including `status`, `watch-list` and `poll-once`) acquires the owner lease and exits `3`; only `--help` (or `-h`), `--version`, `validate-config` and pre-App argument errors do not.
- `capability_unsupported`: no fresh passing capability probe for the active profile; run `node src/main.ts probe` after fixing the provider credential or profile.
- `review_error`: an unexpected error interrupted a review cycle; inspect the log and retry. Failed cycles record `synthesis_failed`, `synthesis_invalid`, `satisfaction_check_failed`, `satisfaction_invalid`, `review_not_satisfied` or `review_error` with detail; nothing is posted on failure.
- `watch_invalid`, `watch_already_active`, `watch_not_found`, `watch_inactive`: fix the watch request or stop the overlapping active watch for that repository/session before creating another. A `stopped` watch is terminal and cannot be reconfirmed (`watch_inactive`); create a new watch instead. Only a watch in `interrupted_pending_reconfirmation` (from restart, credential/auth failure or config reload) can be reconfirmed. The TUI reports `WatchError` failures conversationally. Headless `watch-stop`/`watch-reconfirm` write App errors as JSON to stderr: an unknown watch id yields `{"error":"app_invalid","message":"app_invalid: watch <id> not found"}` because App watch lookups throw `AppError("app_invalid")`, while other watch failures are wrapped as `{"error":"command_failed","message":"<code>: ..."}`; all exit `4`. A missing or blank watch id argument is rejected earlier as a pre-App usage error, printed as plain text (`watch-stop requires a watch id` or `watch-reconfirm requires a watch id`) and exits `2`.
- Unresolved writes: check `status` for unresolved write intents (`not_dispatched` and `indeterminate` outcomes), fix access, then run `node src/main.ts reconcile-writes`; reconciliation verifies the GitHub principal before searching markers or retrying thread state, and handles unresolved live intents for both `not_dispatched` and `indeterminate` outcomes except a non-thread `indeterminate` intent with no matching marker: that case stays unresolved by design to avoid duplicate writes. To recover it, first confirm on GitHub that no marked write exists, then back up `workflow.sqlite` and set that `write_intents` row to `outcome = 'failed'` with a current `updated_at` (optionally appending a `write_attempts` row recording `manual_recovery`). `status` returns `watches` unbounded; these status lists are bounded: `activations`, `unresolvedWriteIntents` and `writeIntents` show at most the most recent 20 records each, and `modelCalls` shows at most the most recent 5; `activationCount`, `unresolvedWriteIntentCount` and `modelCallCount` give the totals, so if `unresolvedWriteIntentCount` exceeds the listed `unresolvedWriteIntents` length, older unresolved intents are not shown. `blockedWriteScopes` lists repository write blocks caused by permission denial; a successful `credential-rebind` clears them after verifying the replacement credential.
