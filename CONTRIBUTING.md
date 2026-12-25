# Make your first contribution

**[日本語版はこちら](CONTRIBUTING.ja.md)** · [Documentation](docs/README.md)

Install Node.js 24 and Git, clone your fork and run these commands at the repository root. You can skip application setup, AI sign-in and the private task database.

```sh
npm ci
node --import tsx examples/driver.ts
npm run typecheck
npm test
npm run build
```

The sample replays fictional actions without touching real files or using a subscription. UI components live in `packages/web/src/components` and networking and storage in `packages/hub/src`. The shared contract is in [protocol.md](docs/protocol.md) and `packages/shared/src/protocol.ts`. See the [viewer example](examples/viewer.html) and [driver guide](docs/add-driver.md).

## Pick a small change

Check whether instructions remain readable with long titles and empty lists. For example, add a test in `packages/web/test` that passes a long fictional title to a display function. Reproduce the problem with `npm test -w @agentpwa/web` before fixing it. Use the same workspace syntax for other packages. For a focused type check, run `npx tsc -p packages/web`.

## Update documentation

Use English in `name.md` and Japanese in `name.ja.md`. Update both in the same change, including release links, examples and screenshots. Link to the other language directly below the title and keep navigation in the reader’s language. List new guides in both [documentation indexes](docs/README.md). Run `node --test scripts/docs.test.mjs` and review both rendered versions.

## Report an issue

Search [public issues](https://github.com/GS-Bacon/AgentPWA/issues) before filing a bug or suggestion. Include steps, expected and actual results, OS and Node.js versions. For example, “Use a fictional 80-character title and open the list at 320 px. I expected the button to fit, but its right edge is clipped.” Keep vulnerabilities and secrets private. Leave out logs, conversations, machine names, personal paths and configuration files.

## Submit a pull request

Branch from the latest main and commit only your change and tests. Push to your fork and open a pull request against upstream main. Describe the goal, changes, reproduction steps and checks. Use fictional data to illustrate UI changes. External pull requests run installation, type checking, the full test suite and the web build on Windows. List any tests with live CLIs, physical devices, notifications or Tailscale separately.
