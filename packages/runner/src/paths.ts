// Runner の口（ソケット・名前付きパイプ）と合言葉のファイルの場所。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 合言葉やログを置くフォルダ。環境変数 AGENTPWA_RUNNER_DIR で変えられる */
export function runnerDir(): string {
  return process.env.AGENTPWA_RUNNER_DIR || path.join(os.homedir(), '.agentpwa', 'runner');
}

function userName(): string {
  let name = 'user';
  try {
    name = os.userInfo().username;
  } catch {
    /* 取れなければ既定の名前 */
  }
  return name.replace(/[^A-Za-z0-9._-]/g, '_') || 'user';
}

/**
 * Runner が待ち受ける口。環境変数 AGENTPWA_RUNNER_SOCKET で変えられる。
 * Windows は名前付きパイプ、それ以外は Unix ドメインソケット（Runner のフォルダの下）。
 * $XDG_RUNTIME_DIR（/run/user/<uid>）には置かない。そのユーザーのログインがすべて切れると消えるので、
 * SSH が切れたときにソケットが無くなり、つなぎ直したときに別の Runner が起動して、動いている CLI を見失うため
 */
export function defaultSocketPath(): string {
  if (process.env.AGENTPWA_RUNNER_SOCKET) return process.env.AGENTPWA_RUNNER_SOCKET;
  if (process.platform === 'win32') return `\\\\.\\pipe\\agentpwa-runner-${userName()}`;
  return path.join(runnerDir(), 'agentpwa-runner.sock');
}

export function tokenPath(): string {
  return path.join(runnerDir(), 'token');
}

/** 合言葉を読む（無ければ null） */
export function readToken(file = tokenPath()): string | null {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    return t || null;
  } catch {
    return null;
  }
}

/** 合言葉を読み、無ければ作る。ファイルはそのユーザーだけが読めるようにする */
export function ensureToken(file = tokenPath()): string {
  const existing = readToken(file);
  if (existing) return existing;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}

/** 合言葉を比べる（かかる時間で中身が分からないように） */
export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
