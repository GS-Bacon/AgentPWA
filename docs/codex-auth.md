# Codex authentication and usage

**[日本語版はこちら](codex-auth.ja.md)** · [Documentation](README.md)

This page describes AgentPWA’s design decisions as of December 20, 2026. Confirm the terms of your own agreement with your provider.

## Who receives what

[Sign in through the official CLI](https://learn.chatgpt.com/docs/auth) on the PC where you run Codex. The Hub uses the driver to start [app-server](https://learn.chatgpt.com/docs/app-server) over standard input and output. `packages/driver-codex/src/auth.ts` checks the environment, `config/read` and `account/read`. Raw account data crosses this boundary. The browser’s sign-in display receives only the authentication type, availability, explanation and version. Keep CLI authentication files in place. Hub session credentials and CLI login credentials are managed separately. Secrets you put in messages or tool output can persist in history.

AgentPWA rejects API keys, custom connections and unknown login states. Before inference it also checks usage limits and additional credits. If a check is inconclusive, it stops and leaves billing unchanged. A quota check cannot guarantee future charges.

| Scenario | Operating guidance |
|---|---|
| Your PC and phone | Run the CLI on a PC you control. Keep the same user on every device. Do not grant others access. See the [account sharing policy](https://help.openai.com/en/articles/10471989-openai-account-sharing-policy). |
| SSH | Isolate credentials, storage and permissions at the destination. Protect RPC data relayed between the Hub and Runner. Use a local project if Codex is unavailable on the SSH host. Whether personal remote execution qualifies as a local integration remains unconfirmed. |
| Other users or shared hosts | Each person needs their own environment and credentials. Never relay a personal subscription to others. Verify tenant isolation, per-user authorization and terms before offering a multi-user service. |
| Background work | Distinguish continuation of a requested task from general automation. Self-hosting alone does not establish permission for unattended schedules or services. Define run counts, stopping conditions, reauthentication and billing. Wait for provider confirmation before enabling new automated uses. |
| Separately sold tools | Keep file viewing independent of AI subscriptions. Never give external tools credentials or delegated execution rights. Ask about distribution terms before providing plan access as a paid feature. |

## Conditions for adopting Sign in with ChatGPT

The [official example](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) separates identity verification from optional access to plan benefits for local open-source and personal projects. It does not establish compatibility with the current CLI’s thread resumption and approval handling. Keep the existing flow while launching the user’s official CLI. Evaluate separate authorization if the application begins making model calls itself.

On an isolated test PC, check per-installation IDs, browser consent, secure device storage and stopping on denial, revocation or exhausted quota. Identity-only consent must never enable inference. Ask the provider about disabling additional credits, accessing existing threads, phone control, remote execution and paid integrations. Resolve these issues before switching. Run `npm test -w @agentpwa/driver-codex` for regression coverage.
