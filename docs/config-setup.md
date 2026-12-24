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
    "pass": { "kind": "pass", "command": "/usr/bin/pass" },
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

For the OpenAI profile use:

```json
"model_profile": { "provider": "openai", "model": "gpt-6.3-astra", "effort": "low" }
```

and add an `openai` credential pointer instead of (or alongside) `opencode-go`. Only credentials for the active provider and GitHub are required.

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

The harness resolves pointers on first use, caches successful values in memory for the process lifetime, and never writes secret values into config, logs, status or workflow state.

## 3. Validate before launch

```bash
node src/main.ts validate-config
```

Valid output includes the schema version, active profile, reviewer count, polling settings and source path. Invalid output is JSON diagnostics with code, field path, affected scope and remediation. Startup and reload are all-or-nothing; a rejected reload keeps the previous config generation.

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
```

Add `--dry-run` to record intended GitHub writes as no-ops without making remote writes. Dry-run is fixed for that process lifetime; restart without the flag to change it.

## GitHub fine-grained PAT permissions

Talking Cricket needs a fine-grained personal access token scoped to the reviewed repositories:

- **Pull requests:** Read and write — read PRs/reviews and submit reviews or replies.
- **Contents:** Read — read files at pinned refs.
- **Metadata:** Read — mandatory baseline.
- **Issues:** Read and write — read/post PR conversation comments.
- **Checks:** Read — read check runs and annotations.
- **Commit statuses:** Read — read legacy commit statuses.
- **Actions:** Read — download failed job logs to identify CI failure reasons.
- **Members (organization):** Read — only if team-based watch matching is required.

Without Checks/Commit statuses read, CI evidence is recorded as unavailable. Without Actions read, annotations still work but failed-job log excerpts are marked unavailable. Do not grant Administration, Workflows, Packages, Pages, Projects, Webhooks, Secrets, Deployments or merge permissions.

## Logging and triage

Every application instance writes structured JSON-lines logs to `talking-cricket.log` beside `workflow.sqlite` (default `~/.talking-cricket/agent/talking-cricket.log`). `status` prints the active `logPath`. Set detail with `--log-level debug` or `TALKING_CRICKET_LOG_LEVEL=debug`; levels are `debug`, `info`, `warn`, `error`.

Logged events include config load/reload, credential resolution health, capability probe outcomes, GitHub request status/duration, review cycles and reviewer outcomes, publication intents/validation/post/reconciliation, watch confirmations and polling summaries. Secrets, auth headers, payload bodies, reasoning content and raw PR text are never logged; diagnostic fields are redacted and bounded.

## Failure guide

- `config_unreadable`: file is missing or unreadable at the selected path.
- `config_invalid`: invalid JSON, unknown field or unsupported `schema_version`.
- `dry_run_not_allowed`: remove `dry_run` from config and use `--dry-run`.
- `pointer_invalid`: safe relative `pass` entry or non-empty safe Keychain service/account required.
- `profile_invalid`: use `openai` with `effort` (`low`…`max`) or `opencode-go` with effort omitted.
- `secret_empty`, `secret_timeout`, `secret_command_failed`, `secret_missing_command`: check the store entry and that the configured command exists; fix then ask the coordinator to re-resolve credentials or restart.
- `owner_active`: another foreground process owns this workspace; close it or use status-only commands.
- `capability_unsupported`: no fresh passing capability probe for the active profile; run `node src/main.ts probe` after fixing the provider credential or profile.
