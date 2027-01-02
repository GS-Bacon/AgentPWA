# Delegate an AgentPWA operation in a conversation

**[日本語版はこちら](delegation.ja.md)** · [Documentation](README.md)

Ask for a change in a conversation. The Hub checks session permissions and the host hook. Allowed operations proceed immediately. If a decision is needed, the standard permission card in the conversation shows the target and arguments. Each result appears as a single named line in the conversation's tool log, and failures show ✗ with a reason. Use Settings → General to check history or withdraw outstanding work.

## Add three folders together

Use the session headers supplied at launch. Keep secrets out of the body. All folders must be on the same execution host.

```json
{
  "requestId": "b170a35d-e8fb-419d-a300-bbd41dda6500",
  "operation": "workspace.add",
  "input": {
    "workspace": [
      { "name": "Library", "path": "/work/lib", "access": "write" },
      { "name": "Spec", "path": "/work/spec", "access": "read" },
      { "name": "Tools", "path": "/work/tools", "access": "write" }
    ]
  }
}
```

1. Check `operations`, `options` and `workspace` with `GET /api/delegations`. POST the proposal to the same path. The body limit is 32 KiB. Retry with the same session, ID and content after a disconnect.
2. The Hub checks the current project, host, directory identities, permission mode and configuration revision. Folders must be real paths inside permitted roots. Links and overlapping directories are rejected. Additional folders require Codex.
3. A busy project, including startup, open questions and approvals, defers the operation. End the turn so it can proceed. The user can cancel before application. Idle connections close during the change. A live, resumable requesting session reconnects automatically.
4. Read `requests`, `workspace.current` and `effective` with GET. Effective access is null until launch, read-only in plan mode and subject to approval in ask mode. The real driver checks the CLI sandbox and approval policy at launch and resume.

## Sidebar workspaces

Projects with additional folders show a repository icon and count in the sidebar. The count includes registered roots with a `.git` directory or file directly inside them. Select the icon to see names, paths and configured access to the right of the sidebar. The main folder stays visible. Other folders without a repository appear under **Additional folders**. If detection fails, the count shows a dash and the panel lists all registered folders.

The panel starts closed. Each device remembers one open project at a time and hides the panel during search. Switching between the job and list views leaves the workspace unchanged.

At the user's request, pass `{"target":"desktop"}` to `device.read` and check `layout.workspaces` in the result for the name, `projectKey` and `open` state. Pass `{"target":"desktop","action":"workspace","projectKey":"key from the result","open":false}` to `device.layout` to collapse that section or use `true` to expand it. This leaves the parent project's display state, folder configuration and session permissions unchanged.

## Screen and API coverage

The [operation catalog](../packages/hub/src/operation-catalog.ts) and GET response list operation names and input fields. Use the existing API fields and include route identifiers in input.

| Screen or feature | Existing API and delegated operations | Conditions |
|---|---|---|
| Additional folders | PATCH /api/projects, workspace.add and replace | Add preserves existing entries. Replace supplies the full list. SSH requires a Runner with directory identity support. |
| Projects, registration, order, color, visibility, tags, URL, notes | /api/projects, /api/fs/dirs, /api/project-notes, projects.list, folders.list, project.* | Existing, new or cloned folders. Trash checks the preview revision, scope and confirmation name. |
| Sessions, search, pins, read state, later, mute, jobs, forks, deletion | /api/sessions, session.* | One conversation at a time. No forced stop of active work. Direct full history access is limited to the calling session. |
| Models, permissions, rewind, defaults and usage | /action, /api/agent-defaults, agent.*, session.action, settings.read | Changes to the calling session's model and mode wait for idle. Driver and project limits apply. |
| Input, messages, handoff, slash commands and suggestions | /action, /commands, /mentions, session.mentions | Existing sender attribution applies. Attachments, paste, answers, command approvals and interruption require the user through device.assist. |
| Outputs, viewer, files, previews | /outputs, /view, /viewer-store, /file-info, /reveal, output.link, viewer.*, file.* | Direct /view remains available. Browser actions are required for downloads, file selection and popups. |
| Todo, views, references and setup | /api/aidb, /api/aidb-prefs, /api/aidb-refs, todo.*, project.aidb, device.todo | Linked databases only. Supply rev and values for updates. External access and human fields follow the service's rules. |
| Connections, machines and access | /api/machines, /api/access, /api/phone-connection, machine.*, access.*, phone.connection | Personal mode requires the host PC. The user handles sign-in and OS settings. |
| Notifications, schedules, events and tests | /api/notify, /api/push, notify.*, device.notify, device.push | May require OS permission or home screen installation. The browser handles subscription data. |
| Display, settings tabs, archive, panes, shortcuts | device.read, open, settings, archive, layout, shortcut | Pane and shortcut controls require desktop or tablet. Pane positions start at 1. Phones show one screen at a time. |

Codex and Claude use the same request flow locally and over SSH. The Runner binds forwarded requests to their session. Set target to phone, desktop (including tablets) or here (either). The first matching visible owner screen receives a single receipt for reporting completion. For device.assist, follow the instructions and report completion or cancel. Closing the screen or losing an OS response may leave the outcome unconfirmed.

## Approval and history

- Plan mode blocks changes. In Ask mode, conversation lookups, display operations and linked Todo operations run automatically by default. Project settings can require confirmation for each group. Workspace extensions and permanent session deletion require confirmation.
- Use `project.sessions` with `all: true` to include other projects and `project.messages` to read messages by session ID. Use `session.handoff` for notes and `session.send` for immediate messages.
- The device handles display queries, opening conversations and settings, and moving, closing or resetting panes. Results of automatic operations appear in the tool log and in Settings, without push notifications.
- CLI tool hooks run inside the CLI. For Hub operations, set `AGENTPWA_DELEGATION_HOOK` at Hub startup to an absolute executable path outside AI write access. The hook reads JSON on stdin with `scope, sessionId, agent, cwd, machine, mode, operation, read, input, before`. Return `{"scope":"received value","decision":"allow"}` on stdout, echoing the scope bound to the exact operation and revision. Valid decisions are allow, ask and deny. Errors, a five-second timeout, invalid output or a scope mismatch block execution. Access management, permission changes and machine registration or deletion always require confirmation.
- The owner interface gets details through POST /api/delegations/review and uses the standard approve action at /api/sessions/:id/action for a single decision. Sessions and anonymous local callers cannot decide. The [Hub trust boundary](architecture.md) assumes a trusted host OS, same origin and forwarding path.
- Pending, ready (waiting for a device) and queued proposals have no deadline. The Hub checks permissions, configuration revision and folder identities again before applying them.
- Withdraw a pending, ready or queued operation from the history in Settings. When the user requests withdrawal in chat, the originating session can find the proposal’s `id` in `requests` and POST `{}` to `/api/delegations/:id/withdraw`. The status becomes canceled. A stale screen or a retry with the same requestId cannot run it.
- Withdrawal ends when execution starts (applying or device). Device reports are due within 15 minutes of the device claim. Final states include applied, denied, canceled, expired, conflict, failed and unconfirmed. Only the originating session can retrieve shared results for 15 minutes after completion or until Hub restart.
- History keeps up to 200 entries, protecting unfinished work. Each conversation may have five unfinished requests. The Hub encrypts outstanding proposals and retry information separately from history. It drops proposal contents on execution, denial or withdrawal and keeps only a hash for retry protection after history eviction. Screen approval keys are never stored.
- A restart restores pending, ready and queued operations. Queued operations proceed once their conditions are rechecked. Refresh any older review screen. Outstanding requests from the old approval flow and unrecoverable proposals expire. Interrupted operations become unconfirmed and never replay. Check actual state before retrying.
