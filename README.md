# AgentPWA

**[日本語版はこちら](README.ja.md)** · [Windows で始める](README.ja.md#windows-で始める) · [スマホを接続する](README.ja.md#スマホを接続する) · [日本語ドキュメント一覧](docs/README.ja.md)

**Use Codex or Claude Code on your PC from your phone.** Open a session you started on the PC, answer questions and approve changes from your phone. You can also use AgentPWA entirely on the PC.

[Windows download](#quick-start) · [Connect your phone](#connect-your-phone) · [Troubleshooting](#troubleshooting) · [Install from Git](#install-from-git) · [Documentation](docs/README.md)

<a href="docs/images/desktop.png"><img src="docs/images/desktop.png" width="74%" alt="Three sessions on a PC for publishing a menu, analyzing sales and building a booking page"></a> <a href="docs/images/phone.png"><img src="docs/images/phone.png" width="24%" alt="Replying from a phone to suggest showing the next two available times when a booking slot is full"></a>

In this example, Claude Code and Codex work on three tasks in parallel on the PC. The user answers a question about the booking page from a phone. The screenshots use fictional data. Some controls, errors and notifications are still in Japanese.

## Quick start

**[Download the Windows x64 installer](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64-Setup.exe)** (v0.1.0-beta.3). This beta is unsigned. Check the SHA-256 hash on the [release page](https://github.com/GS-Bacon/AgentPWA/releases/tag/v0.1.0-beta.3).

| Download | First-time setup and reconfiguration | Start AgentPWA |
| --- | --- | --- |
| Installer (`…-windows-x64-Setup.exe`) | Run the installer to open setup. To run it again, choose **AgentPWA Setup** in the Start menu. | **AgentPWA** in the Start menu |
| [Windows ZIP](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64.zip) (`…-windows-x64.zip`) | Extract the archive and run `setup-windows.cmd`. | `start-windows.cmd` |
| [Source ZIP](https://github.com/GS-Bacon/AgentPWA/archive/refs/heads/main.zip) (`main.zip`) | Install [Node.js](https://nodejs.org/) 24 or later and npm. Extract the archive and run `setup-windows.cmd`. | `start-windows.cmd` |

The installer and Windows ZIP include Node.js and AIDB for project tables. You can use both packages without installing Git or npm separately. If you want project tables when running from source, [set up AIDB](docs/diagnostics.md#aidb).

### Start your first session

1. **Sign in on your PC.** For Codex, run `codex login` and sign in with ChatGPT. For [Claude Code](https://docs.claude.com/claude-code), run `claude` and sign in. You only need one of them to get started.
2. **Run setup** as shown above. Choose `codex`, `claude` or `both`. Skip Tailscale if you only plan to use this PC. You can also choose to start AgentPWA when you sign in to Windows.
3. Start AgentPWA and open [http://127.0.0.1:8787/](http://127.0.0.1:8787/) in a browser on the PC.
4. Select **Start a new session → New project**. Choose a working folder and an AI. Leave the database option set to **Later** and select **Create project**.
5. Enter “Briefly explain the contents of this folder without changing any files” and select **Start session**.

AgentPWA manages sessions you start here. It does not automatically import past conversations from desktop apps. On Windows, setup also looks for the CLI bundled with the Codex desktop app and lets you check your sign-in status.

## Connect your phone

1. Install [Tailscale](https://tailscale.com/download) on the PC and phone. Sign in to both with your own account.
2. Run setup again on the PC and choose `tailscale serve`. Enable MagicDNS and HTTPS certificates if prompted.
3. In AgentPWA on the PC, open **Settings → General → Hub → Connect phone**. Scan the QR code with your phone to open the same sessions.
4. On an iPhone or iPad, choose **Add to Home Screen** from Safari’s Share menu to launch AgentPWA as an app. Set up notifications on each device under **Settings → Notifications**.

Work continues on the PC when you close the app on your phone. Keep the PC awake and the AgentPWA server (the Hub) running while you’re away.

## What you can do

- **Review sessions.** See pending approvals, unanswered questions and unread sessions first. On a PC or iPad, open multiple sessions and files side by side.
- **Give instructions.** Attach images and files, switch models and adjust permissions. Type `@` for files, `#` for jobs or `/` for commands.
- **Inspect results.** Open HTML, images, PDFs, Markdown and source code from a session. Use **Settings → General → Search across projects** to find messages, file paths and table entries.
- **Hand work to another session.** Choose **Basic** for project tables to enable Todo. Save an answer on your phone and select **会話に渡す** (pass to a session) to share it with another session using the same database. Both sessions can use the same AI.

Download the [30-second tour](examples/tour.html) and open it in a browser. Follow a fictional exhibition team as they start a task on a PC, reply from a phone and hand it to another session.

[Jobs and outputs](docs/daily-use.md) · [Share table templates](docs/templates.md) · [Viewer example](examples/viewer.html)

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The page won’t open on the PC | Start the Hub using the [instructions for your download](#quick-start). If you see `EADDRINUSE`, check whether the Hub is already running or another app is using the port. |
| An AI is unavailable or Codex is in demo mode | Check the CLI login on the PC and select the AI again in setup. If the Hub is running, wait for active work to finish before restarting it. |
| The page won’t open on the phone | On your phone, `127.0.0.1` points to the phone itself. Check the Tailscale connection and account on both devices and open the HTTPS address from the QR code. |
| Windows can’t verify the publisher | Unsigned builds may trigger a warning. Compare the file hash with `SHA256SUMS.txt` from the official release. If you can’t verify it, don’t run the file. |

[Connection and database diagnostics](docs/diagnostics.md) · [Report a bug](CONTRIBUTING.md) · [GitHub Issues](https://github.com/GS-Bacon/AgentPWA/issues)

## Update or uninstall

Wait for work to finish, then close the Hub window. If the bundled AIDB server is running, check that nothing else is using it and run `.\bin\aidb.cmd stop` from the installation or extraction folder. Before updating, back up your settings and sessions (by default in `%USERPROFILE%\.agentpwa` on Windows) and your project tables.

- **Installer**. Run the new EXE to update. The default location is `%LOCALAPPDATA%\Programs\AgentPWA`. To uninstall, use **Installed apps** in Windows. Your settings, sessions and tables are preserved.
- **ZIP**. Keep the old folder, extract the new version into a separate folder and run setup again. If you enabled automatic startup, first open `shell:startup` and remove the old `AgentPWA Hub.cmd`. Use your pre-update backup if you roll back.
- **Tailscale**. Uninstalling AgentPWA leaves Tailscale settings in place. If you dedicated port 443 to AgentPWA, run `tailscale serve --https=443 off` on the PC to remove that forwarding rule.

## Security and terms of use

- AgentPWA is for personal use. The Hub listens on `127.0.0.1`. Your phone connects through Tailscale Serve. New configurations allow only your own login. Keep the Hub off the public internet.
- The AI uses your CLI login. AgentPWA blocks execution if it detects an API key or another unsupported configuration. AI plan and network fees may apply. Review [Claude usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) and [Codex authentication and usage](docs/codex-auth.md).
- Keep credentials, configuration files, conversation logs and vulnerability details out of public issues.

AgentPWA is available under the [MIT License](LICENSE).

## Install from Git

Install [Node.js](https://nodejs.org/) 24 or later, npm and Git. On macOS and Linux, setup leaves automatic startup at login to you.

```sh
git clone https://github.com/GS-Bacon/AgentPWA.git
cd AgentPWA
npm run setup
npm start
```

Skip `npm start` if the Hub is already running. Run `npm run setup` again to change settings. To update, wait for work to finish, then run `git pull` followed by `npm run setup`. To select a specific AI, use a command such as `npm run setup -- --ai=codex`.

<details>
<summary>Hub and project settings in ~/.agentpwa/config.json</summary>

You can change most settings in the app. The Hub reloads saved changes automatically except for `port`, `claudePath`, `codex`, `codexPath`, `dataDir` and `localRunner`. See the [example configuration](packages/hub/config.example.json).

| Key | Purpose | Default |
|---|---|---|
| `port` | Port the Hub listens on. The address is fixed at `127.0.0.1`. | `8787` |
| `machineName` | Machine name shown in the list. | PC name |
| `allowedUsers` | Permitted Tailscale users, identified by `Tailscale-User-Login`. Edit under **Settings → Connection → アクセス** (Access). | The Tailscale user on this PC, filled in at startup if empty |
| `allowLocalhost` | Allow direct browser access via `127.0.0.1` on this PC. | `true` |
| `folders` | Projects allowed to start sessions. Specify `name`, an exact absolute `path` and `agent` (`"claude"` by default or `"codex"`). Each path can appear once per AI. Optional fields include `defaultPermissionMode` (`ask`, `auto_edit`, `auto`, `full_auto` or `plan`, default `auto`), `allowFullAuto` (default `false`, so the Hub rejects `full_auto`), `color` for the list and panes, and `aidb` for Todo (`{ "db": "<database>" }`, optional if the folder’s `.aidb` is registered). | `[]`. Use **New project** to add entries. |
| `projectRoots` | Absolute paths under which you can select or create project folders, optionally running `git init`. The Hub resolves symlinks before checking these boundaries. | Home folder for new configurations |
| `viewerRoots` | Additional absolute paths the file viewer may open outside project folders. Google Drive for desktop is added automatically. | `[]` |
| `agentDefaults` | Model and effort per AI, for example `{ "claude": { "model": "opus", "effort": "high" } }`. Applies to new sessions without an explicit selection and when you reset a pane to its defaults. Edit under **Settings → General → エージェント** (Agents). | CLI defaults |

- Set `AGENTPWA_CONFIG` to use another configuration file. Set `AGENTPWA_PORT` to override just the port.
- By default, session history is stored in `hub.db` (SQLite) next to the configuration file.

</details>

### AIDB

For a source installation, open the **aidb** link in the table below and follow the [setup instructions](docs/diagnostics.md#aidb). The Windows installer and Windows ZIP already include it.

日本語の [AIDB 導入手順](docs/diagnostics.ja.md#aidb)もご覧ください。ソース版の入手先は表の「aidb」です。

| Key | Configuration · 設定 | Default · 既定 |
|---|---|---|
| `aidb` | Open AIDB Todo in a pane. Set `{ "token": "…" }` using `aidb token create agentpwa --role human --db A,B` with only the databases you need. The token stays out of the browser. Use `url` to change the local server or `people` (an array of names) to limit assignment notifications to those people. See sections 5.2 and 5.3 of the [architecture guide](docs/architecture.md). | Disabled |
| `aidb` | [aidb](https://github.com/GS-Bacon/AIDBMS) の Todo をペインで開く（[docs/architecture.md](docs/architecture.md) の 5.2）。`{ "token": "…" }`。トークンは `aidb token create agentpwa --role human --db A,B` で、使う DB に限って作る。ブラウザには出さない。`url` で aidb サーバーを変えられる（このPCだけ）。`people`（人の名前の配列）を書くと、担当がその名前になったときだけ通知する（[docs/architecture.md](docs/architecture.md) の 5.3） | なし（使わない） |

<details>
<summary>Desktop notifications and CLI settings in ~/.agentpwa/config.json</summary>

| Key | Purpose | Default |
|---|---|---|
| `desktopNotify` | Send Windows notifications on the Hub PC. Use `{ "enabled": true, "events": ["approval", "question", "done", "error", "todo"] }` or **Settings → Notifications**. Requires Windows. See section 5.3 of the [architecture guide](docs/architecture.md). | Disabled |
| `claudePath` | Path to the `claude` CLI. | Search PATH and `~/.local/bin` |
| `codex` | `"driver"` runs Codex through `@agentpwa/driver-codex`. `"fake"` plays demo fixtures. Restart the Hub after changing this setting. | `"fake"` |
| `codexPath` | Path to the `codex` CLI when `codex` is `"driver"`. | Search PATH, then look for `codex.exe` in the current Codex desktop app. The next session picks up changes to its location after an update. |

</details>

## Development

[Contributing](CONTRIBUTING.md) · [Architecture and ownership](docs/architecture.md) · [Protocol](docs/protocol.md) · [Shared types](packages/shared/src/protocol.ts) · [Add a driver](docs/add-driver.md) · [Device checks](docs/acceptance.md)

### Run the Hub and web app together

```sh
npm install
npm run dev
```

- The Hub serves the API and WebSocket at http://127.0.0.1:8787.
- Vite serves the web app at http://127.0.0.1:5173 and proxies `/api` and `/ws` to the Hub.

Open http://127.0.0.1:5173 in your browser. The Hub uses `tsx watch` to restart when its source changes.

### Run tests

```sh
npm test
npm run typecheck
```

### Preview the UI with the fake Codex driver

With `codex` set to `"fake"` (the default), the Hub replays JSONL sequences of `DriverEvent` objects from [the Codex fixtures](packages/hub/fixtures/codex). Playback waits for your input at approvals, questions and turn boundaries. You can try the UI without signing in to Codex. Check **Settings → General → エージェント** (Agents) for the demo label **表示確認用のフェイク Driver**.

### Try the Claude driver on its own

Run the driver without the Hub to inspect `DriverEvent` objects as JSONL.

```sh
npm run try -w @agentpwa/driver-claude -- --cwd /path/to/folder --model haiku "First instruction"
```

Send one `UserAction` JSON object per line on standard input, for example `{"type":"approve","requestId":"toolu_...","decision":"allow"}`. [Recorded fixtures](packages/driver-claude/fixtures) cover approvals, questions and interruptions.

Try the Codex driver with `npm run try -w @agentpwa/driver-codex`. See the [Codex driver README](packages/driver-codex/README.md).
