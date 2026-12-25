# Add an AI driver

**[日本語版はこちら](add-driver.ja.md)** · [Documentation](README.md)

The [working example](../examples/driver.ts) uses the Hub’s `fake-driver.ts` and public fixtures. Run `node --import tsx examples/driver.ts` to see authentication, approvals and interruption. Drivers are registered explicitly. There is no external module discovery or automatic loading.

1. Register the ID and display name in `AGENT_LABEL` in `packages/shared/src/protocol.ts`. This defines `AgentKind` and `AGENT_KINDS`. Implement `AgentDriver` and `DriverSession` in a separate npm workspace. Update the shared protocol version and [change history](protocol.md#6-change-history).
2. In `checkAuth`, distinguish a signed-out user, a billable route and an unknown state. Accept the folder and resume ID in `start`. Emit state, resume ID, progress and answers. Wait on approvals and questions, accepting only one decision for the matching ID. Interrupt cancels active work. Stop terminates the child and emits `stopped`. Omit flags or optional methods for unsupported features such as attachments, rewind and fork. Preserve permission boundaries.
3. Update Hub options, defaults and validation in `config.ts`, project creation in `projects.ts`, the driver map and auth preparation in `main.ts`, caching in `sessions.ts`, input checks and information responses in `server.ts` and types in `api.ts`. For SSH support, review `machines.ts` and Runner launch conditions.
4. In Web, review colors and shared display names in `lib/format.ts`, defaults in `lib/store.ts`, icons in `components/Icons.tsx`, and choices and URL restoration in `NewProject.tsx`, `NewSession.tsx`, `Settings.tsx`, `desktop/Sidebar.tsx` and `phone/PhoneApp.tsx`. Run `git grep -n -E "claude|codex" -- packages/hub/src packages/web/src` to find two-way branches and implicit defaults.
5. Mock signed-out status, launch failure, resumption, approval denial, duplicate answers, interruption and unsupported operations for the existing two drivers and the new one. Run type checking, all tests and the web build from the repository root.
