# @agentpwa/runner

**[日本語版はこちら](README.ja.md)** · [Documentation](../../docs/README.md)

Runner is a persistent process on each execution machine. It starts CLI processes (`claude` or `codex`) on behalf of the Hub and relays standard input and output. See [architecture section 6.4](../../docs/architecture.md#64-runner).

- A temporary Hub disconnection leaves the CLI running. Runner buffers output and resumes delivery on reconnect.
- Local clients connect through a Windows named pipe (`\\.\pipe\agentpwa-runner-<username>`) or a Unix domain socket (`~/.agentpwa/runner/agentpwa-runner.sock`). Only the Hub API relay uses TCP, on an available `127.0.0.1` port with a per-CLI credential.
- First start creates a user-only credential at `~/.agentpwa/runner/token`. Find `runner.log` in the same directory.

## Capabilities

For SSH, the Hub connects using `ssh -T <host> -- agentpwa-runner attach`. Runner starts the remote Claude CLI, stores attachments in remote temporary storage, serves the file viewer, lists and creates project folders, runs `git clone` and relays Hub calls for session creation and messages. On the Hub PC, `localRunner` enables optional local CLI launch through Runner.

## Set up an SSH machine

1. Install the current Node.js LTS and Git on the target. Clone the repository, run `npm install` at the root and `npm link` in `packages/runner`. Check PATH with `agentpwa-runner status`.
2. Install `claude` and sign in.
3. On Linux and macOS, `attach` starts Runner if needed. On Linux you can keep `agentpwa-runner serve` running under `systemd --user` with `loginctl enable-linger`. On Windows, enable OpenSSH Server and create the logon task below. Windows `attach` leaves startup to that task because an SSH login cannot reach desktop applications.
4. Set up key-only `ssh <host>` from the Hub PC. Connect once interactively and verify the host key.
5. In Hub settings under **Machine**, add the ID, SSH host alias, OS and root folder. Once connected, select that machine in a new project.

Use `agentpwa-runner serve --disconnect-timeout <minutes>` to change how long a disconnected CLI stays alive. The default is 24 hours.

## Use Runner locally

The Hub normally starts the CLI directly. To try Runner, start it and check its status.

```sh
npm run serve -w @agentpwa/runner
```

In another terminal run `npm run status -w @agentpwa/runner`. Add `"localRunner": true` to `~/.agentpwa/config.json` and restart the Hub after work finishes. Look for **Runner とつながりました** (connected) in the Hub log and **CLI を起動しました** (CLI started) in the Runner log on the next launch. To revert, remove `localRunner` or set it to `false` and restart the Hub.

### Operational notes

- If the local Runner connection fails, the Hub logs a warning and launches the CLI directly.
- A Hub restart ends the previous Hub’s child CLIs. The next message resumes the conversation in a new process. A brief network interruption can reconnect to the existing process.
- Stopping or reinstalling Runner also stops its children. Wait for active sessions to finish.
- Connecting a second Hub to the same local Runner ends the first Hub’s CLIs. Set separate `AGENTPWA_RUNNER_SOCKET` and `AGENTPWA_RUNNER_DIR` values for test instances.
- For Windows COM applications and mapped drives, start Runner in the interactive desktop session at logon. Replace `<repository>` with the checkout path in this PowerShell example.

```powershell
$repo = '<repository>'
$node = (Get-Command node).Source
$argLine = "--headless `"$node`" `"$repo\node_modules\tsx\dist\cli.mjs`" `"$repo\packages\runner\src\bin.ts`" serve"
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $argLine -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName 'AgentPWA Runner' -Action $action -Trigger $trigger
```

## Commands

| Command | Effect |
|---|---|
| `serve [--disconnect-timeout <minutes>]` | Start a single Runner instance. End CLIs after the specified disconnection interval (default 24 hours). |
| `attach` | Connect standard input and output to Runner. Start it on Linux or macOS if necessary. |
| `status` | Report whether Runner is running. |

`AGENTPWA_RUNNER_SOCKET` overrides the endpoint. `AGENTPWA_RUNNER_DIR` overrides the credential and log directory.
