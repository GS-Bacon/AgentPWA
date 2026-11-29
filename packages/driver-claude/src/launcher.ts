// 起動役（ProcessLauncher）: claude CLI の子プロセスを、どのマシンで動かすかを Driver から切り離す。
//
// docs/architecture.md の 6.6 で共通プロトコルに入れる予定のもの。入るまでは Driver 内に持ち、
// Hub からは `createClaudeDriver({ launcher })` で渡せるようにしておく。
// 既定は local（このPCで child_process として起動）。Runner を通す起動役は packages/runner にある（6.4）。
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export type MachineOs = 'windows' | 'linux' | 'macos';

export interface LaunchSpec {
  command: string;
  args: string[];
  /** 作業フォルダ（起動先のマシン上のパス） */
  cwd?: string;
  env: NodeJS.ProcessEnv;
}

export interface RunResult {
  /** 終了コード。コマンドが見つからないときは -1 */
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * 起動役が起動したプロセス。Driver が使う部分だけを持つ（child_process の ChildProcess もこの形を満たす）。
 * Runner を通す起動役は、本物の子プロセスではなく、この形のものを返す。
 */
export interface LaunchedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid?: number | undefined;
  /** 終わっていれば終了コード、動いていれば null */
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (err: Error) => void): this;
}

export interface ProcessLauncher {
  /** 起動先のマシンの OS（パスの扱いに使う） */
  readonly os: MachineOs;
  /**
   * 起動先が Hub と同じPCか（ファイルを Hub から直接読み書きできるか）。true なら Driver は、claude CLI の場所探し・
   * 添付ファイルの一時フォルダ・CLAUDE_CONFIG_DIR を、起動役を渡さなかったとき（local）と同じに扱う。
   * このPCの Runner を通す起動役が true にする
   */
  readonly local?: boolean;
  /** 起動先のマシンのホームフォルダ */
  homeDir(): Promise<string>;
  /** 標準入出力をパイプでつないだ子プロセスを起動する */
  spawn(spec: LaunchSpec): LaunchedProcess;
  /** 短いコマンドを実行して、出力をまとめて受け取る */
  run(spec: LaunchSpec, timeoutMs?: number): Promise<RunResult>;
  /** 起動先のマシンのファイル・フォルダを消す（無ければ何もしない） */
  remove(paths: string[]): Promise<void>;
  /**
   * 起動先のマシンのテキストファイルを読む（無ければ null）。会話の記録（jsonl）から巻き戻し・フォークの位置を探すのに使う。
   * 省略した起動役では、巻き戻しとフォークを使えない
   */
  readText?(path: string): Promise<string | null>;
}

function currentOs(): MachineOs {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

/** このPCで子プロセスとして起動する起動役。 */
export function createLocalLauncher(): ProcessLauncher {
  return {
    os: currentOs(),
    local: true,
    async homeDir() {
      return os.homedir();
    },
    spawn(spec) {
      return spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    },
    run(spec, timeoutMs = 20_000) {
      return new Promise((resolve) => {
        execFile(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
          const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
          const code = !e ? 0 : e.code === 'ENOENT' ? -1 : typeof e.code === 'number' ? e.code : 1;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
      });
    },
    async remove(paths) {
      for (const p of paths) fs.rmSync(p, { recursive: true, force: true });
    },
    async readText(p) {
      try {
        return await fs.promises.readFile(p, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
  };
}

/** 起動先の OS に合わせた path モジュール（Hub が Windows でも、Linux のマシンのパスは POSIX として扱う）。 */
export function pathFor(machineOs: MachineOs): path.PlatformPath {
  return machineOs === 'windows' ? path.win32 : path.posix;
}
