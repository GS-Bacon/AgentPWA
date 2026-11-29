// `agentpwa-runner attach`: 標準入出力を Runner の口へつなぐだけの中継（ssh 越しに Hub から起動される）。
// 合言葉はこのマシンのファイルから読んで、最初の1行として送る（Hub は SSH 先の合言葉を知らなくてよい）。
import net from 'node:net';
import { readToken } from './paths.ts';

export interface AttachOptions {
  socketPath: string;
  tokenFile?: string;
  /** Runner が動いていないときに起動する（Linux / macOS）。起動したら true */
  startRunner?: () => Promise<boolean>;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

function connect(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.off('error', reject);
      resolve(sock);
    });
  });
}

function fatal(out: NodeJS.WritableStream, error: string, message: string): void {
  out.write(JSON.stringify({ t: 'fatal', error, message }) + '\n');
}

/** 中継する。終わったら終了コードを返す */
export async function attach(options: AttachOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  let sock: net.Socket;
  try {
    sock = await connect(options.socketPath);
  } catch {
    const started = options.startRunner ? await options.startRunner() : false;
    let s: net.Socket | null = null;
    if (started) {
      // 起動したばかりの Runner が待ち受けるまで、少し待つ
      for (let i = 0; i < 50 && !s; i++) {
        await new Promise((r) => setTimeout(r, 100));
        s = await connect(options.socketPath).catch(() => null);
      }
    }
    if (!s) {
      fatal(stdout, 'not-running', 'Runner が動いていません（agentpwa-runner serve で起動してください）');
      return 2;
    }
    sock = s;
  }
  const token = readToken(options.tokenFile);
  if (!token) {
    fatal(stdout, 'auth', 'Runner の合言葉のファイルがありません');
    sock.destroy();
    return 2;
  }
  sock.on('error', () => {});
  sock.write(JSON.stringify({ t: 'auth', token }) + '\n');
  stdin.pipe(sock);
  sock.pipe(stdout);
  return new Promise<number>((resolve) => {
    sock.once('close', () => resolve(0));
    stdin.once('end', () => sock.end());
  });
}
