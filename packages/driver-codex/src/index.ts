import { execFile } from 'node:child_process';
import path from 'node:path';
import type { AgentDriver, AuthCheck } from '@agentpwa/shared';
import { environmentAuth, inspectAuth } from './auth.ts';
import { localLaunch, RpcClient, type Launch } from './rpc.ts';
import { CodexSession } from './session.ts';
import { createLocalAttachmentStore, type AttachmentStore } from './attachments.ts';
import type { ProcessLauncher } from './launcher.ts';

export type { ProcessLauncher, LaunchedProcess, LaunchSpec, RunResult, MachineOs } from './launcher.ts';
export type { AttachmentStore } from './attachments.ts';

/** Hub が起動役を無視する古い Driver を SSH 先で使わないための判定値。 */
export const SUPPORTS_LAUNCHER = true;

export interface CodexDriverOptions {
  codexPath?: string;
  launcher?: ProcessLauncher;
  attachments?: AttachmentStore;
}

/** ChatGPT プランのログインだけで動かす Driver。 */
export function createCodexDriver(options: CodexDriverOptions = {}): AgentDriver {
  const command = options.codexPath ?? 'codex';
  const launcher = options.launcher;
  const local = !launcher || launcher.local === true;
  const targetPath = launcher ? launcher.os === 'windows' ? path.win32 : path.posix : path;
  return createDriver({
    launch: (cwd) => launcher ? launcher.spawn({ command, args: ['app-server', '--listen', 'stdio://'], cwd, env: { ...process.env } }) : localLaunch(command, { ...process.env })(cwd),
    version: launcher ? async () => {
      const result = await launcher.run({ command, args: ['--version'], env: { ...process.env } }, 10_000);
      return result.code === 0 ? result.stdout.trim().match(/^codex-cli\s+[\w.+-]+/m)?.[0] : undefined;
    } : () => new Promise<string | undefined>((resolve) => {
      execFile(command, ['--version'], { timeout: 10_000, windowsHide: true }, (error, stdout) => {
        resolve(error ? undefined : stdout.trim().match(/^codex-cli\s+[\w.+-]+/m)?.[0]);
      });
    }),
    attachments: options.attachments,
    allowLocalAttachments: local,
    // Runner 経由は同じPCであっても Runner がプロセス群を終了する。
    killProcessTree: !launcher,
    resolveCwd: (cwd) => {
      if (!local && !targetPath.isAbsolute(cwd)) throw new Error('SSH 先の作業フォルダは絶対パスで指定してください');
      return local ? targetPath.resolve(cwd) : targetPath.normalize(cwd);
    },
  });
}

// テストでは子プロセスだけを差し替え、同じ認証検査とセッション実装を通す。
export function createDriver(runtime: {
  launch: Launch;
  version: () => Promise<string | undefined>;
  attachments?: AttachmentStore;
  allowLocalAttachments?: boolean;
  killProcessTree?: boolean;
  resolveCwd?: (cwd: string) => string;
}): AgentDriver {
  const attachments = runtime.attachments ?? (runtime.allowLocalAttachments === false ? undefined : createLocalAttachmentStore());
  return {
    kind: 'codex',
    supportsAttachments: !!attachments,
    async checkAuth(): Promise<AuthCheck> {
      const blocked = environmentAuth(process.env);
      if (blocked) return blocked;
      let rpc: RpcClient | undefined;
      try {
        const version = await runtime.version();
        if (!version) return { ok: false, auth: 'none', detail: 'Codex CLI を確認できません。codexPath に実行ファイルを指定してください' };
        rpc = new RpcClient(runtime.launch(), 20_000, runtime.killProcessTree);
        rpc.onMessage = (msg) => { if (msg.id !== undefined) rpc?.unsupported(msg.id); };
        await rpc.initialize();
        return { ...await inspectAuth(rpc), version };
      } catch {
        return { ok: false, auth: 'unknown', detail: 'Codex の認証方式を確認できないため起動しません' };
      } finally { await rpc?.close(); }
    },
    async start(opts, emit) {
      const blocked = environmentAuth(process.env);
      if (blocked) throw new Error(blocked.detail);
      const resolved = { ...opts, cwd: (runtime.resolveCwd ?? path.resolve)(opts.cwd) };
      const rpc = new RpcClient(runtime.launch(resolved.cwd), 20_000, runtime.killProcessTree);
      const session = new CodexSession(rpc, resolved, emit, attachments);
      await session.start();
      return session;
    },
  };
}
