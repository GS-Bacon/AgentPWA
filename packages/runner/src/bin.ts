// agentpwa-runner のコマンド。
//   serve [--disconnect-timeout <分>]  Runner を起動する（このマシンで1つだけ）
//   attach                            標準入出力を Runner の口へつなぐ（ssh 越しに Hub が使う）
//   status                            Runner が動いているかを表示する
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attach } from './attach.ts';
import { defaultSocketPath, ensureToken, runnerDir } from './paths.ts';
import { RUNNER_VERSION } from './protocol.ts';
import { RunnerServer } from './server.ts';

/** serve のログ。画面と、Runner のフォルダの runner.log に書く（attach では標準出力を通信に使うので呼ばない） */
function log(msg: string): void {
  const line = `[runner] ${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(runnerDir(), { recursive: true });
    fs.appendFileSync(path.join(runnerDir(), 'runner.log'), line + '\n');
  } catch {
    /* ログを書けなくても動かす */
  }
}

function isListening(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(socketPath);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
  });
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function serve(args: string[]): Promise<number> {
  const socketPath = defaultSocketPath();
  if (await isListening(socketPath)) {
    log(`Runner はすでに動いています: ${socketPath}`);
    return 1;
  }
  // 前の Runner が残したソケットのファイルを消す（Windows の名前付きパイプはファイルではない）
  if (process.platform !== 'win32' && fs.existsSync(socketPath)) fs.rmSync(socketPath, { force: true });
  const minutes = Number(option(args, '--disconnect-timeout') ?? '');
  const server = new RunnerServer({
    socketPath,
    token: ensureToken(),
    ...(Number.isFinite(minutes) && minutes > 0 ? { disconnectTimeoutMs: minutes * 60_000 } : {}),
    log,
  });
  await server.listen();
  log(`Runner ${RUNNER_VERSION} を起動しました（pid ${process.pid}、フォルダ ${runnerDir()}）`);
  const stop = async () => {
    log('終了します（動いている CLI も終わらせます）');
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return new Promise<number>(() => {});
}

/** Runner を切り離して起動する（Linux / macOS の attach から）。Windows では、デスクトップのセッションの外になるので起動しない */
async function startDetached(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  // 入り口（bin/agentpwa-runner.mjs か src/bin.ts）を、同じ node の引数（tsx の読み込みなど）で起動し直す
  const self = process.argv[1] ?? fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [...process.execArgv, self, 'serve'], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'serve':
      return serve(rest);
    case 'attach':
      return attach({ socketPath: defaultSocketPath(), startRunner: startDetached });
    case 'status': {
      const socketPath = defaultSocketPath();
      const up = await isListening(socketPath);
      console.log(up ? `Runner は動いています: ${socketPath}` : `Runner は動いていません: ${socketPath}`);
      return up ? 0 : 1;
    }
    default:
      console.log('使い方: agentpwa-runner serve [--disconnect-timeout <分>] | attach | status');
      return cmd ? 1 : 0;
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
