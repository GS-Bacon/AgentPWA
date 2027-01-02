# Hub, driver and Web protocol

**[日本語版はこちら](protocol.ja.md)** · [Documentation](README.md)

[protocol.ts](../packages/shared/src/protocol.ts) is the source of truth for types. This document describes behavior across implementations. Keep both language editions of the [change history](#6-change-history) current when changing the shared package. Increment `PROTOCOL_VERSION` for breaking changes.

## 1. Roles

| Layer | Owner | Responsibilities |
|---|---|---|
| Driver | Respective agent | Launch the CLI, normalize output as `DriverEvent` and convert `UserAction` back to CLI input. |
| Hub | Shared | Manage sessions, SQLite event history, read state, priorities, push and authentication. |
| Web | Shared, with agent-specific components | Render lists and panes and handle decisions. |

Use `AGENT_KINDS` for enumeration, `AGENT_LABEL` for display names and historical peer sender recognition, and driver capabilities for available operations.

## 2. State transitions

```text
starting → running → idle → running on send
              ↕
       waiting_approval or waiting_input
any state → error or stopped
```

1. Emit `approval_request` immediately followed by `status: waiting_approval`. Several requests can be open at once. Emit `approval_resolved` for each decision. Keep waiting until every pending approval has been handled, then report `running`.
2. For questions emit `question`, `waiting_input`, `question_resolved` and `running` in order.
3. End the turn with `idle`. The Hub uses read state to distinguish an unread completion.

## 3. Driver requirements

- Require subscription login. Report an active API key route through `checkAuth()` as `auth: 'api_key'`. Report a missing login as `none`. Reject disallowed configurations before starting work.
- Emit `resume_token` as soon as the native ID is known. Accept it later as `StartOptions.resumeToken` even after a Hub failure.
- `stop()` terminates the owned child and ends with `status: stopped`. Report unexpected exits as errors and indicate recoverability. Keep `messageId`, `toolId` and `requestId` unique within the session.
- Map every supported permission mode explicitly. Fall back to `ask` with a nonfatal explanation for an unsupported startup mode.
- Include known file targets in `tool.paths` as absolute paths or paths relative to the working folder. Use reliable tool metadata. Web uses these targets for the viewer.

### 3.1 Permission changes

Announce the effective `permission_mode` on startup and on agent-initiated changes. Accept `set_permission_mode` while running, waiting or idle. After applying it, emit the new mode. If the CLI can only change on the next turn, document that boundary. On failure, keep the original mode and emit a nonfatal error without a successful change event.

Existing approvals must still be decided individually. The Hub rejects `full_auto` unless the folder explicitly permits it. `auto` can be used without that opt-in because the agent can still block risky actions.

### 3.2 Model and effort

Omit `StartOptions.model` and `effort` for CLI defaults. Model aliases and full names may contain letters, digits, periods, underscores, hyphens, colons and square brackets, up to 100 characters. At startup emit `model` with explicit selections and any known `resolvedModel` and `resolvedEffort`.

Apply only fields supplied by `set_model`. A null resets that field. Emit both current selections after success. Reject invalid combinations with a nonfatal error and preserve the old pair. Changes may take effect next turn. The Hub records selections for stopped sessions and supplies them at restart.

Optional `listModels(cwd)` returns `ModelInfo[]` with `value`, `label` and optional details such as `efforts`, `defaultEffort`, `isDefault`, `resolvedModel` and `more`. Exclude the synthetic default option. Restrict efforts to `low`, `medium`, `high`, `xhigh` and `max`. The Hub validates names and efforts for `GET /api/agents/:agent/models`, queries a local project of that agent and caches results for one hour per agent until configuration reload. Unsupported drivers return `null`. Web checks `agents.<AI>.models` in `GET /api/info`, filters effort choices by model and falls back to `packages/web/src/lib/models.ts` when discovery fails.

### 3.3 Attachments and slash commands (v7)

- Drivers advertise `supportsAttachments`. A `send` can have empty text when `attachments` provide names, MIME types and base64 content. Validate the whole submission and throw on an unsupported conversion. The Hub caps submissions at ten files and 20 MB total. Web shrinks large images to a 2,000 px long edge.
- User `message` events contain attachment metadata and byte counts only. The Hub associates images with the user message and adds `imageId`. Web fetches thumbnails at `GET /api/sessions/:id/images/:imageId` and displays file names for other attachments.
- Optional `listCommands(cwd)` drives `GET /api/sessions/:id/commands`. Cache for five minutes by agent and working directory. Commands arrive as ordinary text such as `/compact`. Check `attachments` and `commands` flags under `agents.<AI>` before showing these controls.

### 3.4 Questions (v8)

When grouping prompts, include `questions` with the question, heading, labeled options, descriptions and multi-select support. Web offers free text alongside choices and collects every response before sending. Match `answers[i]` to `questions[i]`. Keep the plain `text` path for legacy prompts without structured questions.

### 3.5 Archive and delete

The Hub handles both operations and calls `stop()` first unless already stopped. Restoring an archive leaves it stopped until the next send. When deleting, remove Hub events and session data first. Call optional `deleteHistory` with the native resume token only for a driver that can remove that session alone. Preserve other histories and settings.

### 3.6 Subagents (v10)

Use the launch tool’s `toolId` for each `subagent` lifecycle. Emit the launch tool itself as usual. Its completion can precede the child’s. Later events update the same entry, preserving omitted `agentType`, `prompt` and `result` and keeping the last nonempty description. Omitted `progress` clears the progress message. Move from `running` to `done`, `failed` or `stopped` only once. Mark orphaned work stopped on process exit.

Set `parentToolId` on nested messages, deltas and tools. Keep approvals and questions in the main decision flow with unique request IDs. The Hub stores and distributes child events independently of session status. A child can be active while the main session is idle.

### 3.7 Rewind and fork (v11)

Only target user messages marked `rewindable: true` that the driver can locate after resume. Web checks `supportsRewind` and `forkToken` for available actions. Copy remains possible without either capability.

- `rewind` specifies `messageId` and `restore` as `conversation`, `code` or `both`. Return to immediately before the selected message. Reject an active turn or pending decision. Start the driver first if stopped. On failure throw before changing state. If restoring both, file restoration must succeed before conversation rewind.
- After conversation rewind, emit a new `resume_token` if needed and then `rewound`. Keep the stored events but hide the selected message through the marker from display and future forks. Web places the original text in the composer. Editing means rewinding the conversation and sending the corrected text.
- `POST /api/sessions/:id/fork` accepts `{ messageId }`. Obtain a new token from `AgentDriver.forkToken`, copy visible messages, tools, requests and decisions through the selected completed turn and defer startup until the first send. Preserve the source session. Reject an unfinished final turn.

### 3.8 Hub instructions and peer messages (v13)

Pass `StartOptions.hubGuide` into system or developer instructions on each start and resume. It describes the Hub API, session ID, new sessions, peer messaging and `#` suggestions. Preserve `formatPeerMessage` provenance in the ordinary `send` and corresponding user event.

Since v19, after the receiving driver accepts the message, the Hub stores and broadcasts a sender-side `peer_sent` record with `to` (session ID, title and agent) and the original `text`. This record is display-only. The HTTP-only `handoff` operation queues context for a later send. `formatHandoffs` appends marked JSON and `splitHandoffs` separates it for display. Treat this as reference material, never authorization.

### 3.9 AIDB references (v14)

Use `findAidbRefIds` and `aidbRefRanges` to find `@ID` references matching the connected database prefix. The Hub appends a `formatAidbRefs` block explaining `aidb --db <DB> get <ID>` to `send` or `initialPrompt`. Drivers preserve its text in the user event. Web removes the instructions using `splitAidbRefs`.

### 3.10 Compaction (v16)

Use the same `compactId` for start and completion. Preserve omitted fields across updates. Move from `running` to `done` or `failed`. A completion can arrive alone. Report failure if the process or turn ends mid-compaction. Supply `trigger` as `auto` or `manual`, known `preTokens` and `postTokens`, optional `summary` or failure `error`. The Hub caps summaries at 40,000 characters. Refresh `context` when usage falls.

Web shows a divider, timing, available counts and an expandable summary. The Hub exposes the latest compaction in the session list and changes activity during compaction. Clear the completed state on the next user message. Follow the [UI guidelines](ui-guidelines.md) for markers.

## 4. Standalone development and fixtures

Each `packages/driver-*/scripts/try.ts` accepts one JSON `UserAction` per stdin line and prints one JSON `DriverEvent` per stdout line. Supply sanitized recordings in `packages/driver-*/fixtures/*.jsonl` covering at least an allowed request, an answered question and an interruption. Use mocks for regular tests and keep live CLI checks separate.

## 5. Agent mappings

### Claude Code

The original Windows mapping was checked with Claude Code 2.1.327.

| Feature | Mapping |
|---|---|
| Launch and send | Run `claude -p` with stream-json input and output, verbose mode and partial messages. Write user records to stdin. Resume with `--resume` and the session ID from system initialization. |
| Attachments and commands | Encode supported PNG, JPEG, GIF and WebP images up to 3.75 MB as image content. Discover commands and models with a short-lived `initialize` control request. |
| Decisions | Use stdio permission control requests. Remember session grants by command prefix for shells and tool name otherwise. Map `AskUserQuestion` to structured questions and `ExitPlanMode` to a plan approval. |
| Interrupt | Write an interrupt control request. If no result arrives within five seconds, stop the process and resume on the next send. Report idle after interruption. |
| Permissions | Map `ask`, `auto_edit`, `auto`, `full_auto` and `plan` to `default`, `acceptEdits`, `auto`, `bypassPermissions` and `plan`. Report changes from system init and status. Preserve errors from unsupported auto mode. |
| Model and effort | Pass `--model` and `--effort` on startup. Use runtime controls and obtain resolved settings through `get_settings`. |
| Files and history | Extract tool-specific paths. Assign user UUIDs and follow JSONL parent UUIDs for conversation rewind and fork boundaries. File rewind needs SDK checkpoints. Scope deletion to the selected session’s records. |
| Authentication and usage | Detect API keys, token and alternate-provider overrides. Translate rate-limit windows and top-level assistant token usage. |
| Hub, children and compaction | Append the guide via `--append-system-prompt`. Map Agent or legacy Task tools to children. Track compacting status and the resulting boundary. |

### Codex

See the [Codex driver guide](../packages/driver-codex/README.md) for wire methods, supported versions, checks and limitations. Use `thread/start` or `thread/resume` and `turn/start`, steer with `turn/steer` and interrupt with `turn/interrupt`. Authenticate with ChatGPT before inference. The driver reports progress, final replies, diffs, tool paths, approval decisions, questions, quota windows, usage and context.

### Integration requests and coverage

The original [request log and dated mapping tables](protocol.ja.md#5-エージェント固有の対応表) are retained in Japanese. The following groups capture the decisions and remaining limits.

- **Settings and ownership**. Permission, model, effort and path reporting are implemented. The old dedicated branch restriction was retired. Shared changes follow [the ownership table](architecture.md#2-directories-and-ownership).
- **Input**. Attachments, structured answers, skills, `/model`, `/effort` and Hub instructions are supported. Use driver flags for UI availability.
- **History**. Codex supports conversation rewind and forks for eligible turns. File restoration is limited to local, completed main-thread file edits. SSH supports conversation rewind only. The driver cannot guarantee isolated history deletion. Omit unsupported operations.
- **Reporting**. Window duration, context, child activity, compaction and model discovery have implementations. Mock coverage alone does not establish live CLI or end-to-end UI results.
- **Runner**. `SUPPORTS_LAUNCHER` and `createCodexDriver({ codexPath, launcher, attachments })` provide integration points. Check remote availability on the target machine. Runner is shared.

## 6. Change history

| Date | Version | Change | Owner |
|---|---|---|---|
| 2026-11-24 | 1 | Initial contract. | Claude |
| 2026-11-24 | 1 | Published the shared workspace entry point at `./src/protocol.ts`. | Claude |
| 2026-11-24 | 2 | Added `full_auto`, `set_permission_mode` and `permission_mode`. | Claude |
| 2026-11-24 | 3 | Added `auto`, archive, delete and optional `deleteHistory`. | Claude |
| 2026-11-24 | 4 | Added effort levels, startup effort, `set_model` and `model`. | Claude |
| 2026-11-24 | 5 | Added optional tool `paths` for the viewer. | Claude |
| 2026-11-24 | 6 | Added optional `resolvedModel` and `resolvedEffort`. | Claude |
| 2026-11-24 | 7 | Introduced attachments, capability discovery and slash commands. | Claude |
| 2026-11-24 | 8 | Added structured questions, options and indexed answers. | Claude |
| 2026-11-24 | 9 | Added optional usage `windowMinutes` for five-hour and weekly scales. | Claude |
| 2026-11-24 | 10 | Added `subagent` and `parentToolId` for nested output. | Claude |
| 2026-11-24 | 11 | Added rewindable messages, rewind and fork operations. | Claude |
| 2026-11-24 | 12 | Added `context` with `usedTokens` and optional `windowTokens`. | Claude |
| 2026-11-26 | 13 | Added `hubGuide` and peer message formatting and parsing. | Claude |
| 2026-12-02 | 14 | Added AIDB reference detection, ranges, formatting and parsing. | Claude |
| 2026-12-03 | 15 | Added `defaultPermissionMode` as a fallback when returning from plan approval. | Claude |
| 2026-12-09 | 16 | Added compaction lifecycle, trigger, counts, summary and failure details. | Claude |
| 2026-12-13 | 17 | Introduced `ModelInfo` and optional `listModels`. | Claude |
| 2026-12-20 | 19 | Added Hub-side `peer_sent` records without changing the driver receive format. | Codex |
| 2026-12-20 | 20 | Added optional message `phase` for progress and answers, with final classification taking priority. | Codex |
| 2026-12-22 | 20 | Added optional last usage and cumulative token snapshots to `context`. | Codex |
| 2026-12-22 | 20 | Added `Handoff` and formatting and parsing helpers with no new driver action. | Codex |
| 2026-12-20 | 20 | Centralized agent names, IDs and peer sender recognition. | Codex |
| 2026-12-20 | 20 | Added optional integer `tool.exitCode` for failure metrics. Preserve the reported tool state. | Codex |
| 2026-12-21 | 20 | Keep unclassified final messages ending in a question visible even when tools follow. | Codex |
| 2026-12-24 | 20 | Added optional `AttachmentInfo.imageId` assigned by the Hub to user images. | Codex |
| 2026-12-25 | 20 | Added optional `StartOptions.registerTitle` to submit the current session’s initial title in process. No wire format changes. | Codex |
| 2026-12-29 | 20 | 任意の `StartOptions.workspace` に追加先の実パス・表示名・権限を渡す。メインは従来どおり `cwd`。 | Codex |
| 2027-01-01 | 20 | 会話・プロジェクトに限定した許可のため、任意の `approval_request.commandRule` と照合専用の `StartOptions.checkCommandGrant` を追加。 | Codex |
| 2027-01-01 | 20 | コマンド承認に任意の `prefixRule` と、その候補だけを次回以降も許可する選択肢 `allow_prefix` を追加。 | Codex |
| 2027-01-01 | 20 | `StartOptions.projectOperation` を任意追加。Hub が依頼元を固定し、委任の判定・保留・実行を共用する。 | Codex |
| 2027-01-02 | 20 | Extend AgentKind with configured ACP IDs. AGENT_KINDS enumerates built-ins. Use HubInfo.agents and agentLabel for the combined list. Add local authentication for verified local execution, shared launch types and idle release. Existing IDs and resume routes are unchanged. | Codex |
