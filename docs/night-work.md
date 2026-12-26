# Nightly automation and Todo

**[日本語版はこちら](night-work.ja.md)** · [Documentation](README.md)

The scripts and prompts in `scripts/nightly/` analyze AgentPWA logs and address bugs, performance and usability while the user is away. Since December 1, 2026, maintainers track deferred work in the private `agentpwa` aidb database.

## Operating rules

- Run daily at 00:30. Skip work and reporting when there have been no PWA user messages since the previous night.
- On Windows, wait for the other `night-work` task when there is exactly one. Limit matching to a task folder with `AGENTPWA_WAIT_TASK_PATH`, for example `\Example\`.
- Internal changes, small fixes and UI adjustments can deploy automatically. **Obtain user confirmation before integrating a substantial change to the way people use the app.**
- Use the [ownership table](architecture.md#2-directories-and-ownership). Either agent can handle shared components. Assign each Todo to one agent and keep driver-specific work with its owner.
- The morning report appears in a project session titled **夜の作業 MM/DD**.
- The repository is public. Keep logs, session titles, conversation text, project names, tags, personal paths and machine names out of code and commits. Keep operational context in private Todo records.

## Todo in the agentpwa database

### Why Todo

Private records can include the context needed to reproduce a problem. The PWA supports editing from a phone, Web Push for outstanding decisions, parent and prerequisite links and threaded comments. See [architecture section 5.2](architecture.md#52-aidb-and-todo).

### Storage

The database lives in a private synchronized folder registered as `agentpwa` in `~/.aidb/registry.json`. Keep search caches and change history local. Link both agents’ project entries using `"aidb": { "db": "agentpwa" }` and grant the Hub token access to that database. Update `TODO_SCHEMA` and `COMMENT_SCHEMA` in `todo.mjs` and run the idempotent `node scripts/nightly/todo.mjs schema` to apply schema changes.

### Collections

The `todo` collection uses `AP-xxxx` IDs.

| Fields | Meaning | Human editing |
|---|---|---|
| `title`, `detail` | Describe the problem, reproduction, files, findings and completion criteria without assuming chat context. | Title only |
| `status` | `todo`, `doing`, `waiting` for a decision, `review` for a branch, `done` or `canceled` | Yes |
| `night`, `night_mode` | Eligible for nightly work. `auto` allows verified integration. `ask` requires review first. | Yes |
| `agent`, `area`, `kind` | Claude or Codex, component and category (bug, improvement, task or question) | Yes |
| `priority`, `due`, `assignee` | Priority, deadline and claiming session | Yes |
| `parent`, `blocked_by` | Hierarchy and prerequisites | Read only |
| `result`, `branch`, `commit`, `done_on` | Outcome, `night/AP-xxxx` branch, integrated commit and completion date | Date only |
| `issue` | Original issue number for tracing older commits | Read only |
| `answer`, `memo` | Human decisions and notes | Human only |

The `comment` collection uses `CM-xxxx` IDs. Keep successive reports, questions and replies. `created_by` identifies the author, with `human:` for people. The UI uses agent tabs and area groups. The human attention list includes unfinished questions, nightly items in `waiting` and items in `review`.

### GitHub issues

Maintainers create Todo records directly. The nightly `todo.mjs import-issues` step transfers external issues to private Todo, comments on the issue and closes it. Imported issues have nightly execution disabled to keep external text out of automatic work. The original migration moved issues #7–9 and closed the already completed #1.

## Run sequence

`run-night.mjs` coordinates the following steps.

1. Collect events from `hub.db`, persistent logs from `~/.agentpwa/logs` and Runner and restart logs in the nightly directory.
2. Wait for other scheduled work until 05:30.
3. Import issues. Return waiting and review items to `todo` when their latest comment is human. If aidb is unavailable, skip reflection and implementation and report it.
4. Claude reads the metrics and daytime `digest.md` using `reflect-prompt.md`. The script can create up to five nightly Todo items from its proposals.
5. Select unblocked nightly `todo` items and unfinished `doing` items from the previous night. Claim as `doing` on a separate `night/AP-xxxx` branch per task. Claude works in a worktree with `night-prompt.md` and Codex in a sandboxed clone with `codex-night-prompt.md`. Work ends by 07:30.
6. `integrate.mjs` cherry-picks onto `origin/main` in a separate integration worktree. Check ownership, private terms, types, tests and build. Push eligible `auto` changes to main. Push `ask` or substantial usability changes to the review branch.
7. `deploy-hub.mjs` brings production up to main, including outstanding updates from earlier runs. Reload when supported. For a process restart, wait for starting, running, approval and question states to clear. Roll back failed startup. If the deadline passes, leave a detached deployment waiting for up to 12 hours. A newer deployment supersedes it. Report any remaining lag.
8. Write `report.md` and open the morning session using `morning-prompt.md`. Answer outstanding questions there or in Todo.

Only the scripts update Todo, comments and GitHub. Night agents receive read access where supported. Codex receives task data through the sandbox workflow.

If aidb returns no HTTP response, `todo.mjs` reports the connection code, checks and starts the server if needed and retries with delays up to three times. Retry a comment POST only on connection refusal to avoid duplicates. Update status even if a comment fails. Before deployment, retry missing writes in a batch after checking for identical comments. Report remaining failures in the morning. Test with `node --test scripts/nightly/todo.test.mjs`.

### Results

| Outcome | Todo update |
|---|---|
| Integrated | Record `done`, `done_on`, `result` and `commit` and comment with a commit link. |
| Needs review | Record `review` and `branch`. Choose integration, cancellation or revision in the morning session. A human comment queues revision for the next night. |
| Decision needed or integration failed | Set `waiting` and comment with a question. A human comment requeues the item. A person can set `canceled` to drop it. |
| Unfinished or untouched | Return to `todo` for the next night. |

### Diagnose command failures

`collect-metrics.mjs` separates Claude Bash and PowerShell from Codex in `metrics.md` and `metrics.json`. Compare `db.projectWork` for the daytime project scope and `db.work` for all work. `db.commands` remains available. Group completions, including children, by session and tool ID. Count retries separately. Unknown exit codes stay unknown. Efficiency statistics exclude command content, output and IDs.

Editing time is the median of complete running-to-idle turns with a main-thread edit tool and no approval or input wait. Shell-only edits are excluded. Command time shares deduplicate overlaps. Treat causes inferred from compound command output as estimates. Reproduce failing tests individually using the names in the result. Compare conflicts against current main and avoid resubmitting a pending deployment.

For AgentPWA edits, `db.projectWork` also reports the sample size and separate medians for uncached input, cached input and output tokens. Estimates use main-thread usage notifications with both per-call and cumulative counts. Repeated totals are ignored. Missing notifications can lead to undercounting.

## Defer a daytime task

For a nonblocking fix, record enough context for another session to act independently.

```sh
aidb --db agentpwa add todo 'title=…' 'detail=…' agent=claude area=hub kind=不具合 night=true night_mode=auto --actor claude:example
```

Set the appropriate owner and use `night_mode=ask` for significant usability changes. Omit `night` to leave scheduling to a person. Tell the user the Todo ID and that it is queued for the night.

## Run and recover

```powershell
# Preview collection, preparation and selection without AI, Todo writes or GitHub writes
node scripts\nightly\run-night.mjs --dry-run --force
node scripts\nightly\todo.mjs list
# Register the 00:30 task
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nightly\install-task.ps1
```

Pause by creating `~/.agentpwa/nightly/PAUSED.txt` or disabling the task. Check `run.log`, `metrics.md`, `digest.md`, the reflection and agent logs and `report.md` in `~/.agentpwa/nightly/<date>/`.

- Windows restricted tokens can cause `os.userInfo()` to throw `ENOMEM` during tsx initialization. Distinguish this from a product failure using the normal integration checks. Runner changes require a manual restart when all child CLIs are idle. A changed lockfile requires `npm ci` while the Hub is stopped. On Windows the logon task starts the Hub through `start-hub.ps1`, with WMI as fallback.
- For [daytime shipping](work.md), submit once and wait. The Git common directory holds `agentpwa-ship` with a SQLite queue and verification worktree. Day and night share the integration lock. Up to four requests are combined in order. Divergence uses Git 2.38+ `merge-tree --write-tree` to retain commits. Conflicts are returned to the affected request. Untracked or uncommitted files block acceptance and push.
- Only verified changes receive a normal push. The script schedules `deploy-hub.mjs --detach` once per batch. An external push conflict allows one recheck against fresh main. Check `source` and `to`. Never copy directly into production `dist`.
- `agentpwa-ship/builds` stores per-commit file lists and SHA-256 hashes for verified Hub and Web builds. Missing records require a build in a temporary checkout. Recheck staged releases under `agentpwa-ship/releases` before swapping directories. Verify new API and UI internally before a live reload (`reloaded`). Restore files on failure. Retain hashes when pruning old output.
- Listener, configuration watcher, storage, Runner connection, dependency and shared contract changes can require a restart. Limit additional ESM loads to 32 per process. Never cancel pending approvals or questions to meet a deadline or stop when state is unknown. Recheck activity immediately before shutdown. Stage verified files first. If startup fails, check that the deployment is unused before restoring and verifying previous files and records.
- While waiting for a restart, deliver Web early only if shared source, Hub API types and routes (`api.ts` and `server.ts`) match. Leave Hub HEAD unchanged. Record both versions in `agentpwa-web.json` in deployment Git metadata and verify both builds. Declare new API requirements in the contract.
- **Recovering a mismatch**. Inspect `~/.agentpwa/nightly/deploy.log` or the ship result. Preserve the deployed files and their sources. Confirm all intended changes are in Git. Restore the verified deployment for current HEAD. Before push, rerun ship. After push, reschedule using production `deploy-hub.mjs --detach`. Never generate verification records from deployed files.
- `--dry-run` shares only the verification slot and runs in isolation without push or scheduling. Test with `node --test scripts/nightly/ship-queue.test.mjs scripts/nightly/deploy-guard.test.mjs scripts/nightly/live-update.test.mjs`.
- `scripts/nightly/prune-worktrees.mjs` lists candidates by default. Nightly runs use `--apply` after step 3 unless `--skip-prune` is set. Report count, space and unmerged commits. Only clean, unlocked, merged, inactive sibling `AgentPWA-*` and child `.work-*` checkouts qualify. Preserve permanent checkouts and session directories. Skip deletion when the Hub is unreachable. Require six hours without HEAD changes, or one hour for unchanged shipped commits recorded in `~/.agentpwa/nightly/prune-candidates.json`. Preserve main and night branches. Remove other merged branches and leftover directories only when safe, checking for regular files without following links.
