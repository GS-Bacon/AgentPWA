# Organize sessions by job

**[日本語版はこちら](daily-use.ja.md)** · [Documentation](README.md)

## Start a session

On a desktop or tablet, expand a project on the left and choose **案件別** (by job). Lines in the project color connect jobs and sessions. Choose **一覧** (list) to return. Job choices come from the connected AIDB `job` field and the project’s `#` suggestions. If there are no choices or assigned sessions, you’ll see the regular list.

Select a job to expand or collapse it. **すべて畳む** (collapse all) and **すべて開く** (expand all) apply to the current project. Each device remembers its view and expanded jobs. Search includes sessions in collapsed jobs.

Open Todo using the checklist to the left of the project settings gear, even when the project is collapsed. The count shows remaining items. A question mark and count indicate outstanding questions.

- Select **+** beside a job to include its code in the session heading. The AI receives the code on start and resume. Forks inherit it.
- Select **+** beside the project to start in **共通** (general). When job choices exist, the AI assigns the job once it can identify it from your instructions or files. If it needs help, it asks you to choose. Shared work and discussions spanning several jobs stay in General.
- For an existing session, send the first message, then choose **⋯ → 案件を設定** (assign job). The list and session heading update immediately. **Once assigned, a job cannot be changed.** An already running AI receives the updated instructions on its next start or resume.

Drag the right edge of the list to resize it or double-click to reset. Usage bars show the percentage consumed. As space shrinks, the reset date and time disappear first, followed by the time remaining. Hover or tap for details.

The marker beside a session shows its status. Use **⋯** or right-click a pane to change permissions, model or effort. On a phone, use the settings button. In project settings, expand **AIへの指示・記録** (AI instructions and records) to inspect the connected database and the first 64 KB of each root-level `AGENTS.md` and `CLAUDE.md` file.

## Open outputs

Choose the file button to the left of the clock in the session header or **⋯ → 成果物** (outputs). On desktops and tablets, the list opens next to the session. On phones it fills the screen. Select a file to preview it, the arrow to return to the list or the speech bubble to find the original reply.

- The list includes files reported by successful editing tools and files linked in a reply using the literal format `成果物：[Report](docs/report.pdf)`. Ask the AI to use this format for command-generated files. Only the latest entry per path appears. Its timestamp comes from the session. The viewer opens the current file, which may no longer exist if you moved or deleted it.
- If your request references exactly one connected Todo using `@` followed by its ID, the outputs receive that ID. Use **＋Todo** or **⋯** beside the ID to set or change it. Save `-` to clear it. The Hub stores the association. Open Todo details to view outputs by session.
- Send `/todo` to ask the AI to record the most recent unresolved issue, or give it a specific task such as `/todo Check the estimate assumptions`. Verify the returned ID.

## Undo a send

After you send a message, its text and attachments appear in gray above the composer. The app waits two seconds before sending. Choose **Send now** to skip the wait.

Choose **Undo send** before the Hub hands the message to the AI. The app restores the text and attachments to the composer, placing the original text before any new draft. If the result is unclear, review the conversation and choose **Check again**.

## Work with an unreliable connection

Work already running on the PC continues. With the session open, you can queue a normal message while offline. On reconnect, the app reloads history and checks the submission ID. It only sends the message if the Hub has not accepted it. Approvals and answers to questions are never sent automatically.

- You can queue one message per session. If delivery is uncertain, automatic retries stop. Check history and choose **再確認** (check again). Unaccepted messages older than 24 hours require manual action.
- Draft text, pending attachments and queued messages stay in this browser. It retains up to 200 recent text drafts and can restore up to 32 MB of attachments per session for roughly 30 days. Upload limits are separate. Photos reach the Hub only when sent.
- Low storage, clearing site data or ending private browsing can prevent recovery. If you see a storage warning, save a copy before closing the page.

## Configure notifications

Under **Settings → Notifications**, choose a completion batching interval, reminders for pending approvals and questions, quiet hours and project preferences per device. There is one reminder. Completions you have read and questions already resolved are filtered out before delivery. Enable Web Push for delivery while the app is closed. Restarting the Hub or reloading the page resets the timers. Muting a session applies across devices.

## Parallel and scheduled work

For concurrent changes to one repository, make a separate Git worktree for each change and claim the relevant Todo first. Coordinate edits to shared databases or CAD applications because worktrees do not isolate them.

For scheduled tasks, save the following PowerShell script on the Hub PC. **Each run starts a new session and uses your normal AI quota.**

```powershell
param([Parameter(Mandatory)][string]$ProjectPath)
$body = @{
  cwd = $ProjectPath
  prompt = 'Review open tasks and report which need a decision today. Make no changes.'
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8787/api/sessions' -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

1. Confirm that the Hub is running and the AI is signed in. Run the script once with the absolute path of a registered folder as `-ProjectPath`. Include `agent` in the request body if multiple AIs use the same folder.
2. Verify the destination, result and permissions in the PWA. Projects set to **Allow everything** cannot use this method.
3. Set a time in Task Scheduler. Use `pwsh.exe` with arguments `-NoProfile -File "absolute script path" -ProjectPath "registered folder"`. Leave enough time between runs for the AI to finish after submission. Disable the task when no longer needed.
