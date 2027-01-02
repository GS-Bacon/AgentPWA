# Add an AI driver

**[日本語版はこちら](add-driver.ja.md)** · [Documentation](README.md)

## Connect through ACP

Use [ACP v1](https://agentclientprotocol.com/protocol/v1/initialization) for new integrations. Install and sign into a trusted CLI on the Hub PC. Open the local settings, add Gemini, OpenCode, Codex or Claude under Agents and register a project with that agent. Existing projects and live sessions keep their original connection. Codex and Claude retain their native drivers for existing history, SSH and advanced controls.

For other agents, add an object to `acpAgents` in the host configuration with a stable `name`, absolute `command`, string array `args` and absolute `checkAuth` executable. The read-only check receives the command and arguments and must exit successfully within eight seconds, printing `subscription` or `local` after verifying the billing route. The browser cannot register arbitrary executables. Use trusted programs only. Review the CLI's own permissions and provider settings. The Hub can only prompt for permissions the agent requests. See the [configuration example and compatibility notes](add-driver.ja.md).

## Add a native driver

The [working example](../examples/driver.ts) uses the Hub’s `fake-driver.ts` and public fixtures. Run `node --import tsx examples/driver.ts` to see authentication, approvals and interruption. Drivers are registered explicitly. There is no external module discovery or automatic loading.

1. Register the ID and display name in `AGENT_LABEL` in `packages/shared/src/protocol.ts`. This defines `AgentKind` and `AGENT_KINDS`. Implement `AgentDriver` and `DriverSession` in a separate npm workspace. Update the shared protocol version and [change history](protocol.md#6-change-history).
2. In `checkAuth`, distinguish a signed-out user, a billable route and an unknown state. Accept the folder and resume ID in `start`. Emit state, resume ID, progress and answers. Wait on approvals and questions, accepting only one decision for the matching ID. Interrupt cancels active work. Stop terminates the child and emits `stopped`. Omit flags or optional methods for unsupported features such as attachments, rewind and fork. Preserve permission boundaries.
3. Update Hub options, defaults and validation in `config.ts`, project creation in `projects.ts`, the driver map and auth preparation in `main.ts`, caching in `sessions.ts`, input checks and information responses in `server.ts` and types in `api.ts`. For SSH support, review `machines.ts` and Runner launch conditions.
4. In Web, review colors and shared display names in `lib/format.ts`, defaults in `lib/store.ts`, icons in `components/Icons.tsx`, and choices and URL restoration in `NewProject.tsx`, `NewSession.tsx`, `Settings.tsx`, `desktop/Sidebar.tsx` and `phone/PhoneApp.tsx`. Run `git grep -n -E "claude|codex" -- packages/hub/src packages/web/src` to find two-way branches and implicit defaults.
5. Mock signed-out status, launch failure, resumption, approval denial, duplicate answers, interruption and unsupported operations for the existing two drivers and the new one. Run type checking, all tests and the web build from the repository root.
