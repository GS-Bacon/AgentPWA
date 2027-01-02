// Runner を通す起動役（共通の ProcessLauncher の形）。docs/architecture.md の 6.4。
//
// - 同じPC（createLocalRunnerLauncher）: CLI の起動と入出力だけを Runner に任せ、ファイルの読み書きやコマンドの実行は
//   これまでどおり Hub が直接行う。Runner につながっていなければ、直接起動に戻る（今の環境を壊さないため）。
// - SSH 先（createRemoteRunnerLauncher）: すべてを Runner に頼む。つながっていなければ、起動は失敗として知らせる。
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { RunnerAttachmentStore as AttachmentStore, LaunchedProcess, LaunchSpec, MachineOs, ProcessLauncher, RunResult } from '@agentpwa/shared/launcher';
import type { RunnerClient } from './client.ts';
import { safeName } from './ops.ts';

export interface LocalRunnerLauncherOptions {
  /** つながっていないときに使う起動役（createLocalLauncher） */
  fallback: ProcessLauncher;
  log?: (msg: string) => void;
}

export function createLocalRunnerLauncher(client: RunnerClient, options: LocalRunnerLauncherOptions): ProcessLauncher {
  const { fallback } = options;
  const log = options.log ?? (() => {});
  let warned = false;
  const launcher: ProcessLauncher = {
    os: fallback.os,
    local: true,
    homeDir: () => fallback.homeDir(),
    spawn(spec: LaunchSpec): LaunchedProcess {
      if (client.ready) {
        warned = false;
        return client.spawn({ command: spec.command, args: spec.args, cwd: spec.cwd, env: { ...spec.env }, envMode: 'replace' });
      }
      if (!warned) {
        warned = true;
        log('Runner につながらないため、CLI を直接起動します');
      }
      return fallback.spawn(spec);
    },
    run: (spec, timeoutMs) => fallback.run(spec, timeoutMs),
    remove: (paths) => fallback.remove(paths),
  };
  if (fallback.readText) launcher.readText = (p) => fallback.readText!(p);
  return launcher;
}

/**
 * SSH 先には、Hub の環境変数のうち変えたもの（AGENTPWA_SESSION_ID など）だけを渡し、消したもの（API キーなど）は消させる。
 * PATH などは SSH 先のものを使う
 */
export function envDiff(env: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv = process.env): { set: Record<string, string>; unset: string[] } {
  const set: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && base[k] !== v) set[k] = v;
  const unset = Object.keys(base).filter((k) => env[k] === undefined);
  // Hub の URL は、SSH 先では Runner の中継を指すので渡さない（Runner が入れる）
  for (const key of Object.keys(set)) {
    if (/^(?:AGENTPWA_(?:HUB_URL|HUB_TOKEN|RUNNER_TOKEN)|AIDB_TOKEN)$/i.test(key)) delete set[key];
  }
  return { set, unset };
}

/** 起動できなかったことを、子プロセスと同じ形で知らせる */
class FailedProcess extends EventEmitter {
  readonly stdin = new Writable({ write: (_c, _e, cb) => cb() });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  exitCode: number | null = null;

  constructor(message: string) {
    super();
    setImmediate(() => {
      this.stderr.end(message + '\n');
      this.stdout.end();
      this.emit('error', new Error(message));
      this.exitCode = -1;
      this.emit('exit', null, null);
    });
  }

  kill(): boolean {
    return false;
  }
}

export interface RemoteRunnerLauncherOptions {
  /** マシンの OS（パスの扱いに使う。Runner とつながる前から分かっている必要がある） */
  os: MachineOs;
  /** マシンの表示名（メッセージ用） */
  name: string;
}

export interface RemoteRunner {
  launcher: ProcessLauncher;
  /** 添付ファイルを SSH 先の一時フォルダに置く */
  attachments: AttachmentStore;
}

export function createRemoteRunnerLauncher(client: RunnerClient, options: RemoteRunnerLauncherOptions): RemoteRunner {
  const p = options.os === 'windows' ? path.win32 : path.posix;
  const notReady = `マシン「${options.name}」の Runner につながっていません`;
  const need = () => {
    if (!client.ready) {
      client.retryNow();
      throw new Error(notReady);
    }
  };
  const launcher: ProcessLauncher = {
    os: options.os,
    local: false,
    async homeDir() {
      if (client.homeDir) return client.homeDir;
      need();
      return (await client.request('info', {})).homeDir;
    },
    spawn(spec: LaunchSpec): LaunchedProcess {
      if (!client.ready) {
        // つなぎ直しの間が延びていても、使おうとしたらすぐ試す（次の操作でつながっているように）
        client.retryNow();
        return new FailedProcess(notReady);
      }
      const { set, unset } = envDiff(spec.env);
      return client.spawn({ command: spec.command, args: spec.args, cwd: spec.cwd, env: set, envMode: 'merge', unset, hubRelay: true });
    },
    async run(spec, timeoutMs): Promise<RunResult> {
      if (!client.ready) return { code: -1, stdout: '', stderr: notReady };
      const { set, unset } = envDiff(spec.env);
      return client.request('run', { command: spec.command, args: spec.args, cwd: spec.cwd, env: set, envMode: 'merge', unset, timeoutMs });
    },
    async remove(paths) {
      need();
      await client.request('remove', { paths });
    },
    async readText(file) {
      need();
      return client.request('readText', { path: file });
    },
  };
  const attachments: AttachmentStore = {
    dir(sessionId) {
      // 置き場所を作らせる（CLI の起動より先に届く）。パスは Runner と同じ規則で決める
      if (client.ready) void client.request('tempDir', { sessionId }).catch(() => {});
      return p.join(client.tmpDir ?? (options.os === 'windows' ? 'C:\\Windows\\Temp' : '/tmp'), 'agentpwa-attachments', sessionId);
    },
    save(sessionId, name, data) {
      const sub = crypto.randomBytes(4).toString('hex');
      // 書き込みは、続けて送る CLI への指示より先に Runner で終わる（同じ通り道を順に流れる）
      void client.request('writeTemp', { sessionId, sub, name, data: data.toString('base64') }).catch(() => {});
      return p.join(attachments.dir(sessionId), sub, safeName(name));
    },
  };
  return { launcher, attachments };
}
