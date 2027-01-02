import { execFile } from 'node:child_process';
import path from 'node:path';
import { freemem } from 'node:os';
import type { AgentDriver, AuthCheck } from '@agentpwa/shared';
import { environmentAuth, inspectAuth } from './auth.ts';
import { localLaunch, RpcClient, type Launch } from './rpc.ts';
import { CodexSession } from './session.ts';
import { startWithIdleRelease } from '@agentpwa/shared/idle';
import { createLocalAttachmentStore, type AttachmentStore } from './attachments.ts';
import type { ProcessLauncher } from './launcher.ts';
import { listCommands } from './commands.ts';
import { findMessageTurn, ResumeHistory } from './history.ts';
import { listModels, StartupModels } from './models.ts';

export type { ProcessLauncher, LaunchedProcess, LaunchSpec, RunResult, MachineOs } from './launcher.ts';
export type { AttachmentStore } from './attachments.ts';

/** Hub が起動役を無視する古い Driver を SSH 先で使わないための判定値。 */
export const SUPPORTS_LAUNCHER = true;

export interface CodexDriverOptions {
  /** ローカル版の休止復帰時に実行ファイルの探索先を確認する。 */
  beforeResume?: () => Promise<unknown>;
  codexPath?: string;
  launcher?: ProcessLauncher;
  attachments?: AttachmentStore;
}

/** ChatGPT プランのログインだけで動かす Driver。 */
export function createCodexDriver(options: CodexDriverOptions = {}): AgentDriver {
  // 自身の認証判定は元の環境で行い、他の CLI と中継の鍵だけを子から外す。
  const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|AGENTPWA_(?:HUB|RUNNER)_TOKEN|AIDB_TOKEN)$/i.test(k)));
  const command = options.codexPath ?? 'codex';
  const launcher = options.launcher;
  const local = !launcher || launcher.local === true;
  const targetPath = launcher ? launcher.os === 'windows' ? path.win32 : path.posix : path;
  return createDriver({
    launch: (cwd) => launcher ? launcher.spawn({ command, args: ['app-server', '--listen', 'stdio://'], cwd, env: childEnv() }) : localLaunch(command, childEnv())(cwd),
    version: launcher ? async () => {
      const result = await launcher.run({ command, args: ['--version'], env: childEnv() }, 10_000);
      return result.code === 0 ? result.stdout.trim().match(/^codex-cli\s+[\w.+-]+/m)?.[0] : undefined;
    } : () => new Promise<string | undefined>((resolve) => {
      execFile(command, ['--version'], { timeout: 10_000, windowsHide: true, env: childEnv() }, (error, stdout) => {
        resolve(error ? undefined : stdout.trim().match(/^codex-cli\s+[\w.+-]+/m)?.[0]);
      });
    }),
    attachments: options.attachments,
    beforeResume: local ? options.beforeResume : undefined,
    local,
    available: local ? () => Math.min(freemem(), process.availableMemory?.() ?? Infinity) : undefined,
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
  local?: boolean;
  allowLocalAttachments?: boolean;
  killProcessTree?: boolean;
  idleTimeoutMs?: number;
  available?: () => number;
  beforeResume?: () => Promise<unknown>;
  resolveCwd?: (cwd: string) => string;
}): AgentDriver {
  const startupModels = new StartupModels();
  const waiting = new Set<symbol>();
  const attachments = runtime.attachments ?? (runtime.local === false || runtime.allowLocalAttachments === false ? undefined : createLocalAttachmentStore());
  // 一覧取得・フォークでは推論を始めず、毎回接続を閉じる。SSH も通常の起動役を通す。
  async function withRpc<T>(cwd: string, run: (rpc: RpcClient, cwd: string) => Promise<T>): Promise<T> {
    const blocked = environmentAuth(process.env);
    if (blocked) throw new Error(blocked.detail);
    const resolved = (runtime.resolveCwd ?? path.resolve)(cwd);
    const rpc = new RpcClient(runtime.launch(resolved), 20_000, runtime.killProcessTree);
    rpc.onMessage = (msg) => { if (msg.id !== undefined) rpc.unsupported(msg.id); };
    try {
      await rpc.initialize();
      const auth = await inspectAuth(rpc, resolved);
      if (!auth.ok) throw new Error(auth.detail);
      return await run(rpc, resolved);
    } finally { await rpc.close(); }
  }
  return {
    kind: 'codex',
    supportsAttachments: !!attachments,
    supportsRewind: true,
    listCommands: (cwd) => withRpc(cwd, listCommands),
    listModels: (cwd) => {
      startupModels.clear();
      return withRpc(cwd, listModels);
    },
    forkToken: (target) => withRpc(target.cwd, async (rpc, cwd) => {
      const turn = await findMessageTurn(rpc, target.resumeToken, target.messageId);
      // 同一ターンの steer まで含めると、Hub が写す会話の範囲と一致しない。
      if (turn.items.filter((item: { type: string }) => item.type === 'userMessage').length !== 1) {
        throw new Error('追加指示を含むターンからはフォークできません');
      }
      const result = await rpc.request('thread/fork', { threadId: target.resumeToken, lastTurnId: turn.id,
        cwd, modelProvider: 'openai', serviceTier: 'default', excludeTurns: true, deferGoalContinuation: true });
      if (!result.thread?.id || result.thread.id === target.resumeToken) throw new Error('フォーク先の thread.id を確認できません');
      return result.thread.id;
    }),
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
      const history = new ResumeHistory();
      return startWithIdleRelease(resolved, emit, (options, publish) => {
        const denied = environmentAuth(process.env);
        if (denied) throw new Error(denied.detail);
        const rpc = new RpcClient(runtime.launch(options.cwd), 20_000, runtime.killProcessTree);
        return new CodexSession(rpc, options, publish, attachments, startupModels, history, runtime.local !== false);
      }, runtime.idleTimeoutMs, runtime.beforeResume, runtime.available, waiting,
        // 更新で補助プログラムが消えた場合、次の安全な待機時に休止する。
        event => event.type === 'tool' && event.name === 'commandExecution' && event.state === 'failed' &&
          /^Failed to create unified exec process: .*setup refresh failed to launch helper: .*codex-windows-sandbox-setup\.exe.*program not found/i.test(event.output ?? ''));
    },
  };
}
