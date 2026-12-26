# Daytime development

**[日本語版はこちら](work.ja.md)** · [Documentation](README.md)

Claude and Codex use the same scripts. For unattended runs see [nightly work](night-work.md). Run commands from the target repository root. Keep the usual approval and public diff reviews.

## Prepare a worktree

For an implementation request, run this once from the starting checkout. Choose a unique name using letters, numbers and hyphens, starting with a letter or number. A search term is optional.

```sh
node scripts/work.mjs start list-view SessionView
```

This fetches the latest `origin/main` and creates a fresh `.work-list-view`. Once stderr prints the path, you can read the new checkout while dependency setup and context collection run in parallel. Use the script path supplied by the Hub if the starting checkout is old. On success, stdout contains JSON. Work in the new checkout from then on. If only dependency setup failed, diagnose it there and run `npm ci --no-audit --no-fund`.

`start` runs `aidb prime` alongside the Git fetch. Use its Todo summary, compact ownership table and protocol index once. For investigation or an existing worktree, `node scripts/work.mjs context SessionView` includes the full ownership table. Follow the index to the contract itself. If Todo is unavailable, check aidb connectivity. Keep the output private.

An optional literal term on either command includes matching line and file counts, up to 40 paths and representative lines from up to ten files. For another lookup run `node scripts/work.mjs find SessionView packages/web` without repeating setup or Todo retrieval. Paths are optional and relative to the repository root. The default search covers tracked files in `packages`, `scripts` and `docs`. Inspect the suggested declarations and tests first. Use a full search for all references or untracked files.

## Run focused checks

Limit long logs and searches to relevant lines. If necessary, pipe output through `node scripts/brief.mjs`. It extracts the beginning, likely errors and end of output longer than 3,000 characters. Preserve the original exit code and consult the original log for missing diagnostics.

Windows PowerShell example

```powershell
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = git diff --stat
$code = $LASTEXITCODE
$result | node scripts/brief.mjs
exit $code
```

```sh
node scripts/work.mjs check scripts/nightly/command-metrics.test.mjs packages/web/test/workDetails.test.tsx
node scripts/work.mjs preview http://127.0.0.1:5173/
```

- `check` runs selected Node tests and per-package Vitest suites. It returns exit code 1 and diagnostics on failure.
- `preview` opens an already running local page in a fresh Chrome or Edge profile at desktop, tablet and phone widths. It reports private screenshot paths, HTTP status, horizontal overflow and JavaScript and console errors. Problems return exit code 1. Check individual components and post-interaction states separately because the scan covers the page immediately after load.

### Linux memory and parallelism

Both `work.mjs check` and daytime and nightly `checkTree` check memory before each stage. Below 768 MiB available they wait. About every half second they sample total descendant PSS and SwapPss. The next estimate uses the larger of the stage baseline and the peak over four recent successful runs. Tests use one to three workers depending on headroom. Estimates are planning values only.

On systems with at most 6 GiB, the scripts use `~/.cache/agentpwa/build-slots/build-0.lock` and `build-1.lock`. They take both slots below 1536 MiB available or when two estimates plus 512 MiB of headroom would not fit. Otherwise they take one. Other generators can coordinate with Linux flock on the same files. Set `AGENTPWA_BUILD_SLOTS` to change the directory. After ten minutes without enough memory or slots the check stops and deployment is skipped. If locking is unavailable the scripts warn and use one test worker. Independently launched commands are outside this control.

## Integrate and deploy

Review the public diff and commit only requested files. Run the following command once, on its own.

```sh
node scripts/nightly/ship.mjs
```

The queue checks conflicts with current main before acceptance and again after obtaining a verification slot. Concurrent submissions can still conflict during integration. With at least four logical CPUs and 4 GiB free, type checking and tests run in parallel. A successful check leads to a build that skips the redundant Web type check. Standalone builds still check types.

Leave the submitted worktree untouched until the result arrives. Avoid duplicate submissions. Inspect conflicts or failed checks before retrying. After success, use `source` for your commit or `to` for the integrated commit.

```sh
node scripts/work.mjs status <commit-hash>
```

- `deployed` confirms the deployment contains the target, Git matches the verified build record, and the running version and served HTML were checked. For Web, documentation or script changes the Hub startup commit may be older.
- `web-deployed` means only the Web update is live. Compare `web` with `running` for the Hub version.
- `scheduled` confirms a pending deployment containing the target. Keep active sessions running.
- Treat `unconfirmed`, `restart-required`, `unhealthy`, `page-mismatch` and verification errors as incomplete. Logs can lag just after scheduling. Recheck and follow [recovery instructions](night-work.md) if needed. Status uses fetched Git information and never builds, deploys or restarts services.

## Publication checks

In each clone, fetch a reviewed `origin/main` and run `node scripts/nightly/publication.mjs --install`. Reinstall after changes to the checker. Preserve unrelated hooks.

- The shared pre-push hook checks target branch and tag names, commit messages, added lines and file names in every worktree. It includes information removed in later commits. Review images visually.
- Keep the reviewed `base`, additional protected `terms` and `blocked` old commit IDs in `agentpwa-private.json` in the common Git directory. Transfer privately to other PCs.
- When blocked, start fresh from the latest `origin/main` and copy only publishable changes. Keep the old branch out of the merge. Fix configuration or history read errors first.

## Publish a Windows release

1. Integrate normal changes into main as above. Review the diff since the last public tag and confirm the target commit. Pick an unused version **before building**. Keep package versions independent of distribution numbers.
2. Manually run **Windows distribution** on main in GitHub Actions. Supply `version` without a leading v. Increment the beta suffix, for example `0.1.0-beta.4`, or use a stable version such as `0.1.0`. Use `draft=false` for verification and `draft=true` for a release candidate. Ordinary push verification numbers are reserved for testing.
3. Check the commit, Windows install, upgrade and uninstall results, draft EXE and ZIP, `SHA256SUMS.txt` and build attestation. Describe installation and signing status. Publish the draft from Releases after approval. Keep betas marked as prereleases.
4. Verify the tag target and hashes of files downloaded while signed out. Update download links in both README languages. Issue corrections under a new version, preserving existing tags and files.
