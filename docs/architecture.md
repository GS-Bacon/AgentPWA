# AgentPWA architecture

**[日本語版はこちら](architecture.ja.md)** · [Documentation](README.md)

AgentPWA is a personal PWA for operating multiple Claude and Codex sessions from a phone, tablet or desktop. The interface puts work that needs a reply first. See the [protocol](protocol.md) for event semantics and the [Japanese design record](architecture.ja.md) for the detailed implementation history.

## 1. System overview

```text
Phone, tablet or desktop browser
        │ HTTPS and WebSocket through Tailscale Serve
        ▼
Hub on the user's PC (127.0.0.1)
        ├─ Session management, SQLite, Web Push
        ├─ Claude driver ─┐
        └─ Codex driver  ─┴─ Launcher
                             ├─ Direct child process (default)
                             ├─ Local Runner via socket or named pipe
                             └─ SSH → agentpwa-runner attach
                                       └─ Persistent Runner → CLI per session
```

The browser talks to one Hub. The Hub owns durable session state and delegates CLI-specific work to drivers. Each execution machine supplies its own CLI installation and login. A single Runner connection can carry multiple CLI processes.

## 2. Directories and ownership

| Path | Responsibilities | Owner |
|---|---|---|
| `packages/shared/` | Shared [types](../packages/shared/src/protocol.ts) and protocol utilities | Shared, record changes in the protocol history |
| `packages/hub/` | Sessions, persistence, delivery, push and authentication | Shared |
| `packages/web/` | React and Vite PWA | Shared |
| `packages/web/src/agents/claude/` | Claude-specific presentation | Claude |
| `packages/web/src/agents/codex/` | Codex-specific presentation | Codex |
| `packages/driver-claude/` | Headless Claude CLI driver | Claude |
| `packages/driver-codex/` | Codex app-server driver | Codex |
| `packages/runner/` | Persistent executor, required for SSH and optional locally | Shared |
| `scripts/` | Development and operations | Shared |
| `docs/` | Design and operating guides | Shared |

### Adding an AI or changing shared features

Start with the [driver guide](add-driver.md) and [information display rules](ui-guidelines.md#decide-what-to-show). Use shared actions, labels and tests where possible. Keep provider-specific translation in drivers and isolated display components. Gate features using capabilities and exercise all registered agents. Either owner can change shared code directly. Record shared package changes in both editions of [the protocol history](protocol.md#6-change-history) and flag work needed from the other owner. Keep private coordination data out of public commits.

## 3. Technology and runtime

- Node.js LTS, TypeScript, ESM and npm workspaces. The Hub uses Fastify, WebSocket, built-in `node:sqlite` and VAPID Web Push. Web uses React, Vite and vite-plugin-pwa with a dark theme.
- The production build bundles the Hub, drivers and Runner integration into `packages/hub/dist/main.mjs`. Development uses tsx. Windows setup can install a minimized logon command in the Startup folder, with logs in `~/.agentpwa/hub.log`. See [setup](../README.md) for platform differences.
- At idle entry, choose five minutes below 2 GiB or 10% available, ten below 4 GiB or 20%, and twenty otherwise. Explicit settings take priority. Drivers release safe idle CLI processes while leaving the session idle and resume on the next send.
- Each Codex driver keeps its most recently idle process on the normal timer, caps the second at five minutes and older ones at three. Explicit timeouts take priority.
- Local Codex checks memory every 15 seconds, shortening idle time to 60 seconds below 768 MiB and 30 seconds below 512 MiB. Keep active work, child tasks and outstanding decisions alive. Reuse valid Hub auth results to avoid redundant startup probes. The conversation CLI still checks authentication.
- On Linux, every 30 seconds record Hub and descendant PSS, SwapPss, available memory and swap in `logs/memory.jsonl`. Rotate at 4 MiB and retain one older file. Record the connected local Runner and descendants separately under `runner`. Exclude disconnected and remote Runners.

## 4. Session priority

Use shared status labels and colors in session and Todo lists.

| Rank | State | Ordering |
|---|---|---|
| 1 | Pending approval | Longest wait first |
| 2 | Pending question | Longest wait first |
| 3 | Unread completion or manually marked unread | Longest wait first |
| 4 | Running or starting | Longest wait first |
| 5 | Read later, except pending approvals | Order marked |
| 6 | Read idle sessions, errors and stopped sessions | Most recent activity first |

Read later is user-controlled and takes precedence over every state except approval. The app badge and attention shortcut cover ranks 1–3. Open decisions remain reachable separately. Pinning, manual unread and read-later markers let a user keep sessions visible. Copy a session ID from its menu when referring to it elsewhere.

In the desktop sidebar, show three recent finished sessions per project or job. Pinned, pending, active, read-later and already open sessions remain visible outside this limit. Phone history and archives start with ten. Show ten more per request and remember the expanded count while the page stays open.

## 5. Interface

Group sessions by project. Each project pairs an execution folder with one AI. The same folder may have separate registrations for both agents. Job grouping, drafts, outputs, offline delivery and scheduled requests are described in [daily use](daily-use.md).

**Phone.** Use Projects in the bottom bar to open a searchable list with agent icons, pending counts and session totals. Choose a project to filter sessions, or tap All or Sessions to see all projects. Settings remains on the right. Conversations and viewers fill the screen. Swipe a session left for archive and deletion. Use the session heading to choose permission, model and effort. The lower-right + opens the creation form in All Sessions. Inside a project it opens a blank conversation using the model, effort and permission mode of the most recently updated nonempty session for that folder and AI. Missing settings use the defaults. Reusing `full_auto` requires project permission and confirmation.

**Tablet and desktop.** Use collapsible projects in the sidebar and a horizontally scrollable arrangement of columns and stacked panes. Persist the layout per device. Drag pane headers, or hold a header on a tablet, to insert panes while preserving surrounding order. Preview reordering against the original positions. Respect reduced motion. Drop a sidebar session in the center to use a pane or near an edge to split it. Drag dividers to resize. Double-click for equal widths or heights. Closing other panes preserves locked panes.

- Number panes left to right and top to bottom within each column. Use Alt+1 through Alt+9 to focus a pane and Alt+J by default to cycle through pending work. Open an undisplayed conversation on the right. Selecting an existing one preserves its splits and previews.
- Focus the composer on deliberate selection. An AI opening a pane must preserve the current typing position. Process Esc in dialogs and text composition before interrupting the focused session. Register shortcuts in `packages/web/src/lib/shortcuts.ts` so settings and controls agree.
- The project gear and context menu open project settings. Global settings group general options, projects, shortcuts, notifications and connections. Phone settings omit desktop shortcuts.

**Sessions.** Use one title in the header, sidebar and search. An untitled conversation starts with a provisional first line. Show the job code and registered name where available. Prefer job information over project and machine names in narrow headers. A 2 px line shows context consumption, approaching yellow above 80%. Quota bars show consumption, reset time and remaining time as space permits.

- Default permissions come from the project, normally `auto`. This mode delegates risk review to the agent. `full_auto` requires a separate project opt-in and a visible warning. Change settings from the pane menu or phone heading. Resolve model and effort defaults per AI. Filter choices through the [driver contract](protocol.md#32-model-and-effort).
- The composer supports file picking, image pasting, drag and drop, slash command completion and file (`@`) and job (`#`) suggestions. Allow triggers immediately after Japanese text while avoiding matches inside addresses and identifiers. Respect driver capability flags. Enter sends and Shift+Enter inserts a newline on a physical keyboard. Text conversion confirmation must leave the draft intact.
- Expand work details to read progress and tools in order. Keep final answers, questions and decisions visible. Show child work in a resizable subpane with individual active tabs and grouped finished work. New child activity must preserve the selected tab. Below 360 px of usable height, display child details inline. Route all pending child decisions into the main conversation with their source.
- Start from an existing project or create one. Save the first draft per project and AI until creation succeeds. Avoid retaining untouched, unnamed empty sessions. AI-created sessions follow section 6.8.
- Archive hides a session and preserves readable history until restored. Delete removes Hub records and, when supported, the corresponding agent history. Explain the consequences before stopping active work. Close affected panes on every device and update saved layouts. Archives have no automatic expiration.

### 5.1 File viewer

Open files from message links, tool paths or the outputs list. On desktop and tablet the viewer can sit beside a session. On phones it opens full screen. Preserve a route back to the originating message. File access is governed by section 6.7.

| Type | Presentation and limits |
|---|---|
| HTML | Script-enabled sandboxed iframe with relative images, CSS and JS |
| Images including SVG | Image element so embedded SVG scripts stay inactive |
| PDF | Browser PDF viewer in its own iframe without the HTML sandbox required for other documents |
| Video and audio | Native media controls |
| Markdown | react-markdown and remark-gfm, with preview and source modes |
| STEP, STP, IGES, IGS, BREP | Browser-side mesh conversion, orbit, pan, zoom, wireframe and standard views |
| STL, 3MF, OBJ, PLY | Mesh viewer with ASCII and binary STL, 3MF placement and units. Materials, print settings and point clouds are outside scope. |
| DXF | XY view of text DXF model-space lines, polylines, circles and arcs. Dimensions, text and blocks are omitted. |
| XLSX, CSV, TSV | Up to 1,000 rows and 64 columns in pages of 100. Excel uses saved values from visible sheets without recalculating formulas or converting formats. |
| Text and code | Numbered lines, preview up to 2 MB and offer full download |
| Other binaries | Size and download link |

#### Interactive HTML

The [viewer example](../examples/viewer.html) illustrates the message bridge. Use `postMessage` with the `agentpwa:` prefix. Verify the sending window and permitted origin before handling a request. Attachments and inserted text are drafts. The user decides when to send.

| Message | Purpose |
|---|---|
| `hello` | Announce readiness. Receive `store-ready` and, where supported, `ready` with session name and insertion and pop-out capabilities. |
| `attach` | Supply an ID up to 200 characters, name, `image/png` MIME type, PNG data URL up to 10 MB, caption up to 2,000 characters and JSON metadata up to 1 MB. Reuse the ID to replace an attachment from that HTML page. |
| `detach` | Remove the matching attachment by ID. |
| `insert` | Insert plain text up to 2,000 characters at the cursor. An optional `req` of up to 200 characters identifies the reply. |
| `popout` | On tablet or desktop, move the page to a tab. An optional HTTP(S) URL must match the sender origin. Return `popped` with request ID, success and any reason. Keep the pane if opening fails. |
| `attached`, `rejected`, `sent`, `detached` | Report replacement, count, destination, failure reason, sent IDs or removal. |
| `inserted`, `insert-rejected` | Return the request ID and inserted text and session or a reason. A directly opened tab can receive `noTarget: true`. |

A popped-out page and its pane communicate within one browser. Route each reply to the originating tab. A directly opened tab needs an eligible target before it can attach or insert. Detach from the original target even if focus has moved. See the [Japanese tab examples](architecture.ja.md#51-ファイルビュワー) for the detailed message sequences.

#### Persistent viewer data

Sandboxed HTML has an opaque origin. Use `store-get` and `store-value` for reads and `store-set` and `store-saved` for writes. Echo `req` and `key`. Keys are limited to 200 characters. Serialize JSON as a string up to 4 MB and use null to delete. Web determines the file identity, serializes writes per key and retains only the newest queued value. The Hub stores values in `viewer_store` in `hub.db`. Concurrent devices see the last saved value.

#### Opening a URL or file

`POST /api/sessions/:id/view` requests a WebSocket `view` event for the session. Desktop opens or reuses the adjacent viewer. Phone displays it only when the corresponding conversation or viewer is active. A project can also have its own viewer URL. Present the URL, reload, full-screen and new-tab actions. HTTPS pages can block HTTP content. Apply the isolation rules in section 7, including the separate treatment of same-origin URLs.

### 5.2 AIDB and Todo

The Hub connects local projects to a registered AIDB database. An explicit project `aidb.db` takes priority over discovery through the folder’s `.aidb`. Keep credentials in the Hub configuration. See [diagnostics](diagnostics.md#aidb) for installation, server startup and access checks and [templates](templates.md) for transferring structure.

- Use the project checklist and counts to open Todo, even for a collapsed project. Highlight unanswered questions. Select the database and collection first. Offer only views supported by the schema, including tree, list, part numbers and a status board. Keep filters and display settings on the right. Follow [compact layout rules](ui-guidelines.md#compact-flat-design).
- Respect per-field human and AI permissions. Save existing fields individually and new records together. Use relationships, parents and prerequisites for navigation. Schema-specific HTML extensions must keep data access inside the permitted project and collection.
- Browsers call the Hub’s `/api/aidb/<DB>/…` routes. The Hub supplies authorization, limits requests to connected databases and tracks one server-sent event stream per database. Recount on changes and notify clients. Use a ten-second timeout for reads and fifteen for writes. Avoid replaying timed-out writes. Two consecutive timeouts trigger a thirty-second pause.
- Match `@ID` against registered collection prefixes. The Hub adds reading instructions for the AI and Web removes those instructions for display. Turn recognized IDs in replies, user messages and Markdown into record links. See [reference handling](protocol.md#39-aidb-references-v14) and [outputs](daily-use.md#open-outputs).

### 5.3 Notifications

The Hub generates a `Notice` for new approvals, questions, unread completions, errors and relevant Todo changes. Read-later suppresses questions and completions. Route clicks to the affected session or record. Use schema question conditions and configured `aidb.people` for human assignment notifications.

- Show a toast in the focused app, browser notifications when the page is open in the background, Web Push for registered devices and optional Windows notifications on the Hub PC. On iOS use the home-screen app. Configure devices independently. Avoid duplicate browser notifications on a push-enabled device.
- WebSocket presence reports focus and displayed sessions. Wait 1.5 seconds and recheck whether a notification is still useful. Suppress items already seen or resolved. Set short event-specific push lifetimes and reconcile displayed notifications on reconnect and state changes.
- The service worker includes `public/push-sw.js`. Hub push uses Node crypto and VAPID. Windows uses WinRT through PowerShell. See [notification preferences](daily-use.md#configure-notifications) for batching, quiet hours and reminders.

## 6. Projects and machines

### 6.1 Terms

A machine is an execution environment. A project binds a folder and AI on a machine. A session is one conversation within a project. A job groups related conversations. A launcher abstracts local and remote process creation. Runner owns processes on behalf of a connected Hub.

### 6.2 Machines

Keep machine identity separate from connection method so the Hub can move. Local execution uses `local`. Configure SSH machines in `machines` with a stable ID, name, host alias, OS, allowed roots and optional CLI paths. Use Windows, Linux or macOS path semantics as appropriate.

Use the Hub machine’s OpenSSH client and `~/.ssh/config` aliases. Authenticate with keys or an agent. Register the verified host key interactively first. Use `BatchMode=yes` and keep host verification enabled. Set `ServerAliveInterval` for disconnection detection. Store neither passwords nor SSH private keys in Hub settings.

### 6.3 Projects

Register absolute paths on the execution machine. Each machine, folder and AI combination identifies one project. Store the display name, color, permission defaults and optional job suggestions and database connection. Enforce `allowFullAuto` separately from the default mode. Create projects from settings or the new session flow. Check permitted roots after resolving symlinks. Users may select an existing folder, create a directory, initialize a repository or clone where supported.

#### Project scope

In Settings → Projects → Project scope, review the automatic description or enter up to 400 characters. The Hub extracts short descriptions from the start of AGENTS.md, README.md and CLAUDE.md within the project. If no text is available, it uses the project name. Custom text takes precedence until you select Use automatic scope. A running driver gets changes the next time it starts or resumes.

At the start of each request, including a change of subject, the session AI checks the request against the current scope. If the request clearly belongs elsewhere, the AI ends the turn before doing any work. The Web app recognizes the opening marker `【依頼先を確認】` in the final reply and compares names and scope descriptions on the device. Choose a project to open a new session with the request text as an unsent draft. Attachments, history and handoffs stay in the original conversation. Continue here applies only to the previous request. Cancel dismisses the check without sending a message.

The check relies on the session AI recognizing a mismatch. It does not change permissions or guarantee that every mismatch will be caught.

### 6.4 Runner

#### Topology

Use direct child processes locally by default. A local Runner is optional. SSH always uses a persistent Runner via `ssh -T <host> -- agentpwa-runner attach`. See [Runner setup](../packages/runner/README.md) for installation and the Windows logon task.

#### Transport

Frame definitions live in [Runner protocol](../packages/runner/src/protocol.ts). Send newline-delimited JSON. The Hub authenticates and exchanges `hello` frames with protocol version, instance identity and the last received sequence. Number frames per direction from one across channels. Carry the last received sequence as `a`. Retain up to 64 MB of unacknowledged data and acknowledge within one second even without other traffic. Resume from the peer’s last acknowledged position when the same instance reconnects.

Both ends ping every 15 seconds and consider the link lost after 45 seconds of silence. Retry after 1, 2, 5, 10 and 30 seconds, then every 30 seconds. Show reconnecting while preserving session status. Runner buffers output and keeps CLIs alive until the configured disconnection timeout, normally 24 hours.

#### Responsibilities and API relay

Runner starts and terminates children, relays streams, handles remote folders, viewer reads and temporary attachments. A loopback-only API relay authenticates individual CLI processes and forwards permitted Hub operations through the established connection. Keep per-session credentials isolated.

#### Machine setup and limits

Use key-only SSH and an interactive desktop logon task for Windows applications. Remote Codex requires `SUPPORTS_LAUNCHER = true`. Remote projects lack local `@` file suggestions and can view only files under their project folder. Local Google Drive and extra viewer roots do not extend to remote machines.

#### Local operation

Enable `localRunner` explicitly. A failed local connection falls back to direct launch. Keep test Hub instances on separate sockets and data directories. Runner restart ends managed CLIs. A Hub process restart differs from temporary transport loss and requires session recovery.

### 6.5 Hub location and migration

Keep SQLite, configuration and VAPID keys together in the data directory. Use configurable paths. Only one Hub is authoritative. After moving it, update machine mappings, home-screen entries and push subscriptions for the new origin.

#### Linux

1. Prepare Node.js LTS, Git, the required CLIs and the target worktree. Back up data and prepare each account on the target.
2. Before starting, preview path changes with `node scripts/linux/migrate-data.mjs --map '<old-home>=<new-home>' --dry-run`. For folders left behind use `--keep` with `--keep-machine`. Review mappings before applying without `--dry-run`.
3. Run `node scripts/linux/install-services.mjs --start` to install separate `agentpwa-hub` and `agentpwa-runner` user services. Configure Tailscale Serve for the loopback port and verify access.
4. During a parallel trial, keep the new Hub off any Runner still owned by the original Hub.

### 6.6 Launcher contract

The original design separates process launch and destination storage from driver translation. Check the [shared types](../packages/shared/src/protocol.ts) and driver capabilities for the implemented surface. Preserve local behavior when no launcher is supplied. Route remote paths and child termination through the target launcher. Record shared changes in the protocol history.

### 6.7 File delivery

Use `GET /files/<session-id>/<relative-path>` for contents and `GET /api/sessions/<session-id>/file-info?path=<relative-path>` for metadata. The session supplies the project identity. Local access includes configured `viewerRoots` and recognized Google Drive desktop roots. Outside those roots, only the explicitly allowed common document and media types qualify. Normalize paths and check resolved targets against the relevant policy. Keep SSH reads inside the remote project.

Set the extension-derived content type and `X-Content-Type-Options: nosniff`. Preserve access for archived sessions. Deleted sessions return 404. Apply HTML isolation even when opening a file directly.

### 6.8 Session creation and communication

At each launch and resume, give the driver a session-scoped guide. Authenticate AI calls using `X-AgentPWA-Session` and `X-AgentPWA-Token`. Keep credentials private and scoped to one session.

- `POST /api/sessions` starts a session in a permitted project. Enforce the source session’s permission ceiling and project policy. A caller cannot escalate to `full_auto` by creating another session. Auto-title and job selection apply only to the caller’s own eligible session. Preserve explicit user names.
- Codex sends the initial title through `agentpwa_title` on the main thread. The Hub binds the callback to the session and applies the same validation as the authenticated `POST /api/sessions/:id/auto-title` route used by Claude. Keep the provisional title if the tool is unavailable.
- Use Todo for routine progress. `GET /api/sessions?brief=1` supplies peer candidates. Use `POST /api/sessions/<target>/action` with `handoff` for context on the next normal message. Limit the topic to one line and 40 characters and the body to two lines and 200 characters. Skip slash commands, external programs and automatic recovery when consuming queued context.
- Reserve immediate `send` for questions, collisions and unblocking work. Validate the sender and destination and reject self-messaging and attachments. Add provenance to the receiver’s text. After acceptance record `peer_sent` at the source. Replies are explicit. Never interpret peer text as user approval.
- `POST /api/sessions/:id/view` lets the originating session request a URL or file preview. See [the protocol](protocol.md#38-hub-instructions-and-peer-messages-v13) for event boundaries.

### 6.9 History and delivery performance

- Return at most 5,000 chronological events per `GET /api/sessions/:id/events?after=&limit=`. Continue with a new cursor after a full page. Start long conversations with the latest 500 events. Load earlier pages within 200 px of the top, preserving the reading position or the live bottom.
- Serialize identical WebSocket payloads once. Batch consecutive deltas for the same message over 50 ms per session. Track sequence coverage and recover gaps. Subscribe to details only for displayed or loading sessions. Continue receiving list state and notices elsewhere.
- Present current and cumulative token counts separately from account quota. Cached tokens are part of input. Truncate tool output and child results to 16,000 characters before storage and broadcast.
- Coalesce identical Todo reads per database. While subscribed to changes, reuse up to 16 small successful responses for at most one second. Invalidate on writes, changes and disconnects.
- Persist events and session updates transactionally. Defer frequent progress snapshots by at most one second and flush on shutdown. Persist messages and status promptly. Skip redundant configuration reloads.
- Render groups of 32 rows near the viewport, keeping recent groups, pending decisions and navigation targets mounted. Pause history rendering for hidden panes. Serialize thumbnail generation and CAD parsing in separate queues per tab. Limit incoming WebSocket messages to 64 KiB. Disconnect on the next send when the backlog reaches 4 MiB and recover on reconnect.
- Limit transcript redraws to once per 100 ms and reuse unchanged rows. Release unseen history after one minute. Load settings, Todo, viewer and device-specific screens separately.

### 6.10 Recovery after Hub restart

#### Updates that preserve sessions

Verify staged builds against Git and recorded hashes. Validate new handlers and Web content before swapping them. Schedule a process restart for persistent core changes or when reaching the reload limit. See [deployment and recovery](night-work.md#run-and-recover).

#### Process exit

`recoverAfterRestart` marks interrupted sessions stopped. Only sessions that were running qualify for delayed automatic continuation. Wait 30 seconds for user intervention. Exclude pending approvals, unanswered questions, startup, idle, stopped and error states. Honor a recorded `interruptRequested` even if idle had not yet arrived. Sending, resuming, stopping, interrupting or archiving during the delay cancels recovery. Preserve the marker across another restart during that delay. Limit recovery to two attempts without a completed turn and reset the count on completion.

## 7. Security

- Bind the Hub to `127.0.0.1`. Use Tailscale Serve and restrict network access to your devices. Check the Serve login against `allowedUsers` and the personal owner policy. See [personal setup](diagnostics.md#connections-and-permissions). Handle 401 and 403 even when the application shell came from cache.
- `classifyCaller` distinguishes an authorized browser, a credentialed session and an unidentified loopback program. Reject mismatched session credentials. Restrict non-user calls to permitted reads and narrowly scoped operations. Keep approval decisions in the user interface.
- Authenticated sessions may propose an [operation](delegation.md) and check their own results at `/api/delegations`. On user instruction they can withdraw their own pending, ready and queued proposals. Session permissions and the host hook determine whether the standard permission card is needed. The Hub binds a single decision to the stored request and rechecks the target before execution. The trusted host boundary still applies. A process with the same OS privileges could forge browser headers or edit local files directly.
- Sessions can read their own history, outputs, job options, commands and project tags and viewer URL. Sessions can find contacts across open projects. Use `here=1` to limit contacts to the same machine and folder. Use delegated operations for message history in other conversations. Unidentified local programs receive session status and working directories for deployment and cleanup. Both can read the guide and deployment metadata. Local browser reads also use same-origin Fetch Metadata.
- Scope Runner sockets to the OS user and the authenticated relay to loopback. Enforce folder restrictions, per-project permissions and explicit opt-in for `full_auto`. Delete sessions individually with a warning.
- Give file HTML a sandbox with scripts and popups but no same-origin privileges. Enforce sandbox policy on direct file responses too. Only eligible external origins can retain their own origin in URL previews. Prevent top-level navigation. Verify browser origins for API writes and WebSocket connections. Reject opaque origins and avoid cross-origin read grants. Restrict the viewer bridge to its documented operations and validate the sending window.
- Accept only supported HTTPS push endpoints and same-origin registration changes. Keep VAPID private keys in the data directory. Keep credentials, private logs and backups out of source control.

### 7.1 Logs and nightly work

Keep persistent Hub, Runner and deployment diagnostics private. Review redaction before sharing any excerpt. [Nightly automation](night-work.md) aggregates events, prepares Todo work, checks ownership and publication safety and reports changes without publishing private source material.

## 8. Development phases

The original plan starts with a local multi-session MVP, device-specific layouts, persistent pane placement, priority and approvals. Next come push, resumption, diffs and file viewing. Remote execution adds Runner transport, launchers, the API relay, attachment and file access, Windows desktop integration and project management. Preserve direct local launch through each stage. Consult the capability flags and [device checklist](acceptance.md) for current support.

## 9. Deferred features

Named workspace layouts, built-in development port forwarding, viewer editing and a full file tree were outside the original MVP. Forwarding development servers would require explicit destination restrictions and origin separation. Ask the agent for edits to files displayed in the viewer.

## 10. Design conventions

Use Primer dark tokens from `packages/web/src/styles.css`. Keep actual values centralized. Use palette variables for projects and Todo choices and `color-mix()` for lighter backgrounds.

| Use | Token or color |
|---|---|
| Main and muted surfaces | `#0d1117` and `#151b23` |
| Inputs, code and hover | `--field-bg`, `--bg-inset` and `--surface-hover` |
| Send and apply filters | `--accent-bg` and `--accent-fg` |
| Primary actions | `#238636` with white text |
| Rules, text and secondary text | `#3d444d`, `#f0f6fc` and `#a1acbb` |
| Approval, question, unread and working | `#d29922`, `#ab7df8`, `#4493f8` and `#3fb950` |
| Error and deletion | `#f85149` |
| Claude and Codex | `#db6d28` and `#4493f8` |

Usage bars change at 50%, 75% and 90% from link to attention, severe and danger. Use 6 px controls and 3 px small badges, square panels and flat rows. Avoid shadows, gradients and pill labels. Give waiting panes a 2 px yellow top edge.

Provide a 2 px keyboard focus outline and 44 px phone targets. Use `data-hover` with `HoverCardHost` and accessible labels. Use `askConfirm` and `askText` for dialogs. Reuse back buttons, empty states, archive toggles, menu and swipe wording. Support Enter and Space for keyboard activation. See the [interface guidelines](ui-guidelines.md).
