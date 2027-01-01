# Codex Driver

**[日本語版はこちら](README.ja.md)** · [Documentation](../../docs/README.md)

`@agentpwa/driver-codex` implements the shared `AgentDriver` contract over `codex app-server` stdio. This guide describes the versions exercised by the project. See the [protocol](../../docs/protocol.md), [authentication guide](../../docs/codex-auth.md) and [version-specific verification notes](README.ja.md) in Japanese.

## Idle memory release

Local sessions check available memory every 15 seconds. A safe idle point requires no active child work, outstanding replies or restoration in progress. The driver normally releases app-server after 5–20 minutes of inactivity, after 60 seconds below 768 MiB free or after 30 seconds below 512 MiB. A missing Windows sandbox helper shortens the delay to about one second once safe. The next send rechecks the default local executable location. Failed commands are never replayed automatically.

The Hub session remains idle. On the next send, the driver authenticates again and resumes the saved thread ID. Process-local state is lost and restoring history takes time. The original request is never resent. If the process went away before its first turn, the same Hub session can start a new thread and report its new ID. On Hub relaunch this fallback is restricted to sessions with only startup, settings and shutdown records. Preserve existing conversations on resume errors. For a concurrent writer conflict, close the conversation in the other app and retry.

## Usage

```ts
import { createCodexDriver } from '@agentpwa/driver-codex';

const driver = createCodexDriver({ codexPath: 'codex' });
const auth = await driver.checkAuth();
if (!auth.ok) throw new Error(auth.detail);
const session = await driver.start({
  sessionId: 'hub-session-id',
  cwd: '/path/to/project',
  permissionMode: 'ask',
}, console.log);
await session.send({ type: 'send', text: 'Explain this project.' });
await session.stop();
```

## Hub instructions (v13)

Append a nonempty `StartOptions.hubGuide` to the effective `config/read` value of `developer_instructions` with a blank line between them. Supply the result as `developerInstructions` on `thread/start` and `thread/resume`. Rebuild it each time to avoid accumulating copies. Omit the field when no guide is provided. Keep peer message text intact in ordinary `send` actions.

The common guide asks for fewer routine updates. It leaves answers, tool use, questions and approvals unrestricted. Mode-specific developer instructions and thread instructions have separate scopes. The original guide integration was checked against Windows CLI 0.171.0-alpha.13.2.

## Initial title

When the Hub requests an initial title, `thread/start` receives the `agentpwa_title` dynamic tool. Only the main thread can send a title via `item/tool/call`. The callback is bound to the Hub session. Resume relies on the saved tool definition. We checked the [App Server reference](https://developers.openai.com/codex/app-server/), generated types and an isolated `thread/start` with Linux CLI 0.180.0 on December 25, 2026.

新規のローカルセッションには Hub の委任窓口 `agentpwa_operation` も登録します。Linux の Codex CLI 0.180.0 の生成型と新規セッションで、読み取り専用の追加フォルダを含む Todo 参照と Chromium 検証を確認しました。本人の判断が必要なときは `pending` を返し、他の作業後に同じ依頼 ID で `result` を取得できます。シェルの承認規則は変更しません。

## Authentication and billing safeguards

- Before spawning, reject OpenAI, Codex and Azure API key variables and custom endpoint overrides without printing values.
- Check effective `config/read` and `account/read` for the standard OpenAI provider and ChatGPT sign-in. Reject provider overrides, API keys, Bedrock, GCP, unknown accounts and missing login.
- Check direct `start()` calls too. Recheck before sends, steering, approval grants and answers. Stop on authentication changes.
- Before continuing inference, require `account/rateLimits/read` to establish `ordinaryUsageAllowed: true`, remaining quota and `credits.hasCredits: false`. Stop on ambiguous results.
- Request `serviceTier: "default"`. Never fall back to keys, buy credits, consume a quota reset, change login or rewrite configuration.

Plan quota is consumed. These checks reflect the current account and cannot lock future charges or changes made on another device.

## Protocol mapping

| Operation | app-server and driver behavior |
|---|---|
| Initialize | `initialize` with `experimentalApi: true`, then `initialized`. Newline-delimited JSON-RPC omits the `jsonrpc` header. |
| Start or resume | `thread/start` or `thread/resume`. Immediately emit `thread.id` as `resume_token`. Start a turn only for an actual request. |
| Send or steer | Serialize sends. Use `turn/start` when idle and `turn/steer` with `expectedTurnId` while running. Wait for `turn/started` after the response. |
| Interrupt | `turn/interrupt`. An interrupted `turn/completed` returns to idle with a reusable process. |
| Stop | Close stdin, wait, terminate the owned process tree or use the launcher’s `proc.kill` if necessary, then emit `stopped`. |
| Approvals | Handle `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` and `item/permissions/requestApproval`. Keep waiting until all outstanding requests resolve. |
| Diffs | Attach `fileChange.changes` from `item/started`. Convert created and deleted file bodies to unified diffs, count additions and removals and include move destinations in `tool.paths`. |
| Questions | Accept `item/tool/requestUserInput` and legacy `tool/requestUserInput`. Map prompts and option descriptions to v8 `questions`. Return answers by original ID. Reject secret prompts without persisting them. |
| File paths | Use file changes, image views and `commandActions` read paths. Avoid guessing from shell text. |
| Messages | Finalize `item/agentMessage/delta` fragments under the same ID, including residual fragments on interruption and stop. |
| Quota | `account/rateLimits/read` and `account/rateLimits/updated` provide usage, reset time and `windowDurationMins`. |
| Context | Map main-thread `thread/tokenUsage/updated` values from `tokenUsage.last.totalTokens` and `modelContextWindow` to current usage and capacity. |
| Compaction and models | Convert `contextCompaction` items to `compact`. Read every `model/list` page for `listModels(cwd)`. |

Honor `availableDecisions`. Map `allow` to `accept`, `allow_session` to `acceptForSession` and `deny` to `decline` or `cancel`. File approvals without an explicit list allow all three. Explain that a `note` must be sent as a follow-up. When another client resolves a request without reporting its decision, conservatively close the card as denied.

Verified command approvals with the generated types and fresh sessions on Codex CLI 0.180.0 for Linux. For a supported scoped proposal in a single folder, offer `allow_prefix` only if the decision list, when present, includes that same amendment. Send the original `proposedExecpolicyAmendment` via `acceptWithExecpolicyAmendment` only on explicit selection. Codex on the execution host manages [rules](https://developers.openai.com/codex/rules/) across folders and sessions. Any trailing arguments match. An automatic review alone does not save a rule.

CLI 0.179.0-alpha.5.1 supplies integer `commandExecution.exitCode` on completion. Preserve the CLI’s success or failure state independently. Update the initial phase of main-thread message fragments on finalization. Partial and final answers, asynchronous notices and questions remain visible when progress is collapsed.

### Context usage

Accept safe nonnegative integers for usage and positive safe integers for limits. Report the latest value even after completion or when compaction reduces it. Windows CLI 0.176.0-alpha.10.1 generated types and mocks covered these notifications.

### Automatic compaction

Alongside normal in-turn compaction, request post-turn compaction at **80%** of usable context only when `model_post_turn_compact_threshold_percent` is present and null and `model_auto_compact_token_limit` is unset. Pass this as a thread start or resume override. Preserve explicit thresholds, including zero, and leave older configurations and files untouched.

Codex initiates compaction. The driver never issues `thread/compact/start`. Prefer item start and completion over duplicate legacy `thread/compacted` events. A completion may arrive alone. If the turn or process ends mid-compaction, emit `failed` with the same ID and a reason. Never reopen a terminal item. Child compaction does not create a parent divider. Windows CLI 0.179.0-alpha.5.1 was checked with generated types, local synthetic responses and mocks.

## Model discovery (v17)

`listModels(cwd)` opens a short-lived authenticated server through the same launcher and closes it without inference. Follow `nextCursor` to exhaustion. Map visible models to `value`, `label`, `description` and `isDefault`. Filter supported and default reasoning efforts to the shared set. Return `efforts: []` when none match and omit an unsupported default. Web supplies its own default choice.

Repeated starts can reuse the catalog for up to 60 seconds for the same driver, folder, account, plan and configured model. Refresh on an explicit list request or a missing selection. Authentication and quota checks remain independent. Windows CLI 0.177.0-alpha.2.1 supplied the reference types.

## Slash completion

`listCommands(cwd)` authenticates, calls `skills/list` with `cwds` and `forceReload: true` and closes the server. Revalidate a selected `/skill arguments` at send time and add `{ type: 'skill', name, path }` beside normal text in `turn/start` or `turn/steer`.

## Subagents

Identify child threads from `collabAgentToolCall` receiver IDs and states, `subAgentActivity` and parented `thread/started` events. Map states, reports and child turn boundaries to `subagent`. Use `parentToolId` to group messages, deltas and tools under the correct invocation, including nested launch tools. Follow-ups after completion receive a distinct display ID based on thread and request or turn.

- Match pending questions, approvals and diffs by thread and item. Parent completion leaves active child requests intact. Resolve only the matching child turn.
- Discover children from history on resume. Read paginated `thread/turns/list` with `itemsView: full` oldest first on initial load and newest first to a known boundary on wake. Support legacy history too.
- Buffer up to 256 early events or requests. Give live events priority over restored history. Suppress completed message, tool and resolved request duplicates. History alone can associate the latest child turn with the latest request, without reconstructing all prior associations.

## Rewind and fork

Request `historyMode: paginated`. Mark new turn-opening user messages `rewindable: true` only after confirmation. Locate `clientUserMessageId` as `userMessage.clientId` across full history pages on resume. Steering messages and legacy threads are ineligible.

- Conversation rewind uses `thread/revert` with `beforeTurnId` to remove the selected turn and all later turns. Emit `rewound` only after success. Wait until work and pending requests have finished.
- On this PC, use `code` to restore file edits or `both` to restore files and conversation. **Over SSH, only conversation rewind is available.**
- Restore completed main-thread `fileChange` additions, updates, deletions and moves from the selected turn onward. Command and child-agent changes and empty directories remain. Only regular UTF-8 files inside the working folder qualify. Reject links and administrative paths. Diffs and files together are limited to 32 MiB. Recreated deleted files grant read and write access only to the owner because history lacks the original permissions.
- Verify changed lines and positions, full contents of additions and absence of deleted files before writing anything. On failure, undo any applied reversals, including when conversation restoration fails in `both` mode. Report an error if a concurrent edit prevents rollback.
- On December 25, 2026, the project checked Linux CLI 0.180.0 generated types and verified file and conversation rewind after restarting the real CLI in an isolated folder with simulated responses.
- `forkToken` uses `thread/fork` with `lastTurnId` to copy through the selected turn. Set `deferGoalContinuation: true` to prevent automatic continuation.

### Verification and history bounds

The original Windows feature work used CLI 0.174.0-alpha.17 with Node.js 26.13.1 and 0.177.0-alpha.2.1 for later skills and collaboration checks. Linux CLI 0.180.0 generated types were checked on December 24, 2026. Request 16 turns initially and four per incremental page. Defer images and retain only child discovery information from completed turns plus the latest child turn and ongoing items needed to restore state. Pause summaries are limited to 128 KiB of JSON, 16 threads and 1,024 turns per thread. If the previous tail ID, state or child record differs, scan back to the beginning. Discard summaries on rewind, explicit stop and Hub restart. Test restoration with mocks.

The manual two-turn scenario below consumes ChatGPT quota in an isolated folder. Optionally append the executable path.

```powershell
npx tsx packages/driver-codex/scripts/try-features.ts
```

## Files and screenshots

Local launches and launchers with an attachment store advertise `supportsAttachments: true`. Select, paste or drop files. PNG, JPEG, GIF and WebP use `localImage` with an absolute path. Other files add a path to the request. Attachment-only messages work with both start and steer.

Validate all metadata and base64 before saving, with at most ten files and 20 MB total per send. Use unique, sanitized names under the temporary directory’s `agentpwa-codex-attachments/<session-id-hash>/`. Hub messages retain original text, file names, MIME types and byte counts without base64 or storage paths. For remote storage supply `createCodexDriver({ launcher, attachments })` with an `AttachmentStore` on the target.

Input shapes were compared with CLI 0.171.0-alpha.13.2. This manual test uses `auto_edit` under `.local/scenarios` and consumes quota to recognize an image and read a random value from a text attachment.

```powershell
npx tsx packages/driver-codex/scripts/try-attachments.ts
```

## SSH and Runner launchers

`createCodexDriver` accepts `{ codexPath?, launcher?, attachments?, beforeResume? }`. A launcher runs the version probe through `launcher.run(spec, 10_000)` and app-server through `launcher.spawn(spec)`. It builds the destination environment and handles SSH differences. Preserve authentication checks. Use `launcher.os` for paths and require target absolute paths unless `launcher.local === true`.

The launcher may report only `exit`. Close stdin, wait 300 ms and use `proc.kill('SIGKILL')` if necessary. Never operate on a local process tree using a remote PID. Direct launches read through Node’s `close` and can terminate their own process tree. Mock launcher coverage is separate from physical SSH integration.

## Permissions

| Mode | approvalPolicy | sandbox | approvalsReviewer |
|---|---|---|---|
| `ask` | `untrusted` | `read-only` | `user` |
| `auto_edit` | `on-request` | `workspace-write` | `user` |
| `auto` | `on-request` | `workspace-write` | `auto_review` |
| `full_auto` | `never` | `danger-full-access` | `user` |
| `plan` | `never` | `read-only` | `user` |

Trusted reads can proceed in `ask`. With `auto_edit`, workspace edits and permitted commands proceed while extra permissions require confirmation. The Hub enforces per-folder access to `full_auto`. Apply `set_permission_mode` on the next turn. Leave current work and existing cards unchanged. Report and fall back to `ask` when the server cannot apply `auto` on startup.

## Model and effort

Choose the effective project setting, falling back to the catalog default. Validate `low`, `medium`, `high`, `xhigh` and `max` against the selected model. The shared set excludes `ultra`. Apply `set_model` on the next turn. Omitted fields retain their values and `null` resets to defaults. Report an invalid pair without replacing the old pair. Include requested and available resolved values in `model`.

## Unsupported operations

`deleteHistory` is omitted because deletion or archival can affect child threads. Reject unsupported server requests such as unmappable MCP elicitation with a JSON-RPC error and a visible explanation. Keep Web model and effort choices consistent with `model/list`.

## Run and verify

Install workspace dependencies at the root. On Windows, if npm exposes only a command wrapper, specify a directly executable `codex.exe`. The initial implementation used CLI 0.171.0-alpha.13 on Windows with Node.js 24.22.1.

```powershell
npm run typecheck -w @agentpwa/driver-codex
npm test -w @agentpwa/driver-codex
# Authentication only, without inference or creating a thread
npm run probe -w @agentpwa/driver-codex
# Keep stdin open and send one UserAction per line
npm run try -w @agentpwa/driver-codex -- --cwd C:\path\to\project --mode ask
```

```json
{"type":"send","text":"Explain the architecture."}
{"type":"approve","requestId":"rpc:number:0","decision":"allow"}
{"type":"answer","requestId":"rpc:number:1","text":"Blue","answers":["Blue"]}
{"type":"interrupt"}
```

Enable the real driver with `"codex": "driver"` in the Hub and `"agent": "codex"` on the folder. Ordinary tests use mocks without credentials, the CLI or network. The following live scripts consume quota. Inspect recordings before sanitizing.

```powershell
npx tsx packages/driver-codex/scripts/record-fixtures.ts
npx tsx packages/driver-codex/scripts/prepare-fixtures.ts
```

Keep raw recordings in `.local/recordings` and isolated work in `.local/scenarios/<timestamp>`. Review IDs and paths before publishing fixtures. Compare the [app-server specification](https://developers.openai.com/codex/app-server/) and [configuration reference](https://developers.openai.com/codex/config-reference/) with `codex app-server generate-ts --experimental --out <temporary-directory>`. Keep generated types under `.local` and out of the package.

## 追加フォルダ

Linux の Codex CLI 0.180.0 で生成した型と [App Server 仕様](https://developers.openai.com/codex/app-server/)、隔離した起動応答を確認した。開始・再開時に sandbox_workspace_write を指定し、応答の権限を照合する。各ターンの sandboxPolicy にもメインと編集可能な追加先だけを渡す。読み取り範囲は CLI の標準のまま。複数フォルダでは一時領域を自動で書き込み先に含めず、実行先全体の継続許可を提示しない。「自動承認」では追加フォルダがある場合も `auto_review` を指定する。0.180.0 の起動応答で、追加先が読み取り専用の場合と編集可能な追加先もある場合の両方を確認した。

メインフォルダで実行する定型コマンドには、本人が会話またはプロジェクトを選んで許可できる `commandRule` を提示する。Hub は権限モード、フォルダの実体、追加先とその権限、コマンドの候補を照合する。CLI に返す決定は毎回 `accept` に限る。本人はプロジェクトの「自動承認・操作履歴」から解除できる。連結したコマンド、追加権限の要求、候補が一致しない場合は個別に確認する。

Linux 版 Codex CLI 0.180.0 で生成した承認要求の型と、ローカル模擬応答によるテスト実行・Todo 追加の承認候補を確認した。
