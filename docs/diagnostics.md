# Personal setup and diagnostics

**[日本語版はこちら](diagnostics.ja.md)** · [Documentation](README.md)

## Connections and permissions

New configurations enable `personalOnly` and store your Tailscale login in `ownerLogin`. Only that account can connect through Serve, and it must remain on the allowlist. Use a private OS account for loopback access on the PC. Isolation from other users and local processes also depends on OS permissions. Sign in to the same Tailscale account on your phone. The Hub trusts [identity headers from Serve](https://tailscale.com/docs/features/tailscale-serve), so keep it off the LAN.

Existing configurations stay unchanged. With just your own account on the allowlist, open Settings → Access → Restrict access on the Hub PC via loopback. The Hub checks the local Tailscale login before switching. On Unix, saving sets the file mode to 0600. Creating the default directory or enabling personal access sets its mode to 0700.

To migrate manually, check for active work first because other users will be disconnected. Back up the configuration on your PC, keep only your own login in `allowedUsers`, set `ownerLogin` to that login, set `personalOnly` to `true` and save. Revocation blocks new actions. Work already started continues. If you revoke your own access from another device, you can restore that same login in settings on the PC.

## AIDB

- **Windows installer and Windows ZIP**. AIDB is bundled. Run the commands below from the installation or extraction folder, replacing `aidb` with `.\bin\aidb.cmd`. For example, run `.\bin\aidb.cmd dbs` to check registrations.
- **Source ZIP and Git**. Install Node.js 24 or later and extract the [aidb source listed in the README](../README.md#aidb). From that folder, run `npm install`, `npm link` and `aidb start` in order. Use the standard npm user directory on Windows.

Choose a template when creating a project or open **Connect AIDB or ask AI** in project settings. Leave it set to **Later** if you don’t need tables.

- Check the installation with `aidb --help`. If the server is down, run `aidb start` and retry.
- If a registered database is missing, run `aidb dbs` to check its location. Keys set explicitly in the existing configuration take priority. If access is denied, check that your authorization includes the database. This setup is unavailable for SSH folders.
- Use the official CLI templates for new tables. **Ask AI** prepares basic tables and a draft request. Add your requirements and send it yourself. Review the proposal before creation. Afterwards, run `aidb check` and inspect the list. Avoid recreating existing tables. Inside a Git repository, `aidb init` also configures a merge driver.
- When there is no existing AIDB configuration, the Hub issues a key for human actions for each selected database and saves it in the configuration file. Keep application settings, AIDB settings and backups private.

## Handle diagnostics safely

| Component | What to check |
|---|---|
| Claude and Codex | The official CLI manages credentials. Child processes inherit the OS environment. Remove unneeded keys before launch. Stop if login status is unclear or an API key is detected. |
| Runner | Remote launches pass environment changes. Check the environment on the SSH host as well. The Hub adds session-scoped authentication. Both stdout and stderr may contain private data. |
| AIDB | The Hub adds a per-database Bearer value. Keep the full configuration off the browser and use fixed error messages for CLI initialization failures. |
| Notifications and diagnostics | Avoid secrets in titles and message bodies. Diagnostics omit lines with known key names or authentication headers. Inspect logs manually before sharing because free text and unfamiliar formats can escape filtering. |

Run the Hub tests `packages/hub/test/redact.test.ts`, `aidb-setup.test.ts`, `aidb.test.ts` and `access.test.ts`, plus the mock driver suites. Use synthetic credentials and histories.

### Coverage with synthetic data

- Codex checks authentication in the original environment before launch. The launcher excludes other agents’ keys and existing Hub relay credentials. SSH removes the parent relay credential before starting a Runner child and issues a connection-specific one only when needed.
- AIDB setup and startup exclude AI and Hub relay keys. Startup errors report an exit code without copying stderr.
- Notification display names, requests and table titles are checked before delivery. The Hub console and client diagnostics use the same checks to replace lines containing authentication headers, cookies, known key names and command arguments.
- See driver launcher, Runner environment and Hub notification and redaction unit tests. Separately review real SSH configuration, CLI storage and logs with unlabeled or multiline values. Never attach complete conversations or configuration files to diagnostics.
