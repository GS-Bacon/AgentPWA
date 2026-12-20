// Runner が Hub の代わりに行うファイル操作と、コマンドの場所探し・環境変数の組み立て。
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_READ_BYTES, type DirEntryValue, type RunArgs, type RunResult, type StatValue } from './protocol.ts';

/** 要求の失敗。code（ENOENT など）を Hub に伝える */
export class OpError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function wrap<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e: NodeJS.ErrnoException) => {
    throw new OpError(e.message, e.code);
  });
}

function absolute(p: unknown): string {
  if (typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p)) throw new OpError('絶対パスを指定してください', 'EINVAL');
  return p;
}

export function realpathOp(a: { path: string }): Promise<string> {
  return wrap(() => fs.promises.realpath(absolute(a.path)));
}

export function statOp(a: { path: string }): Promise<StatValue> {
  return wrap(async () => {
    const st = await fs.promises.stat(absolute(a.path));
    return { type: st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', size: st.size, mtimeMs: st.mtimeMs };
  });
}

export function readdirOp(a: { path: string }): Promise<DirEntryValue[]> {
  return wrap(async () => {
    const list = await fs.promises.readdir(absolute(a.path), { withFileTypes: true });
    return list.map((d) => ({ name: d.name, type: d.isFile() ? 'file' : d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'other' }));
  });
}

export function mkdirOp(a: { path: string }): Promise<null> {
  return wrap(async () => {
    await fs.promises.mkdir(absolute(a.path));
    return null;
  });
}

export function readFileOp(a: { path: string; start?: number; end?: number }): Promise<string> {
  return wrap(async () => {
    const p = absolute(a.path);
    const fh = await fs.promises.open(p, 'r');
    try {
      const size = (await fh.stat()).size;
      const start = Math.max(0, Math.floor(a.start ?? 0));
      const end = Math.min(size - 1, Math.floor(a.end ?? size - 1));
      const len = Math.max(0, end - start + 1);
      if (len > MAX_READ_BYTES) throw new OpError(`一度に読める大きさ（${MAX_READ_BYTES} バイト）を超えています`, 'EFBIG');
      const buf = Buffer.alloc(len);
      let off = 0;
      while (off < len) {
        const { bytesRead } = await fh.read(buf, off, len - off, start + off);
        if (bytesRead === 0) break;
        off += bytesRead;
      }
      return buf.subarray(0, off).toString('base64');
    } finally {
      await fh.close();
    }
  });
}

/** 添付ファイルの置き場所（無ければ作る） */
export function tempDirSync(sessionId: string): string {
  if (!/^[A-Za-z0-9-]{1,100}$/.test(sessionId)) throw new OpError('セッションの ID が正しくありません', 'EINVAL');
  const dir = path.join(os.tmpdir(), 'agentpwa-attachments', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** ファイル名に使えない文字を置き換え、フォルダの部分を落とす（driver-claude の safeFileName と同じ） */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
  return cleaned.slice(-120) || 'file';
}

/**
 * 添付ファイルを書く。置き場所の下の sub フォルダ（添付ごとに Hub が決める）に、safeFileName と同じ規則の名前で置く。
 * Hub は同じ規則でパスを決めて CLI に伝えるので、返すパスは確認用
 */
export function writeTempSync(a: { sessionId: string; sub: string; name: string; data: string }): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(a.sub)) throw new OpError('添付ファイルのフォルダ名が正しくありません', 'EINVAL');
  const dir = path.join(tempDirSync(a.sessionId), a.sub);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName(a.name));
  fs.writeFileSync(file, Buffer.from(a.data, 'base64'));
  return file;
}

/** Runner の環境変数に、Hub から渡された差分を重ねる */
export function buildEnv(
  env: Record<string, string | undefined> | undefined,
  mode: 'replace' | 'merge' | undefined,
  unset: string[] = [],
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = env && mode === 'replace' ? { ...env } : { ...process.env, ...env };
  // 中継用の鍵は spawnChild がチャンネルごとに発行する。親の鍵は引き継がない。
  for (const k of Object.keys(out)) if (/^AGENTPWA_(?:HUB|RUNNER)_TOKEN$/i.test(k)) delete out[k];
  for (const k of unset) delete out[k];
  return out;
}

const resolved = new Map<string, string>();

/**
 * コマンドの場所を探す。ssh の非対話シェルや attach から起動した Runner では、~/.bashrc や
 * ログインシェルで足す PATH（~/.local/bin など）が入っていないことがあるので、PATH・~/.local/bin・ログインシェルの順に探す。
 * Windows では、PATH と ~/.local/bin の .exe を探す（.cmd は shell なしでは起動できないので探さない）。
 * 見つからなければ、名前のまま返す（起動に失敗して、その理由を Hub に伝える）
 */
export function resolveCommand(cmd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (cmd.includes('/') || cmd.includes('\\')) return cmd;
  const hit = resolved.get(cmd);
  if (hit) return hit;
  if (process.platform === 'win32') {
    if (!/^[A-Za-z0-9._-]+$/.test(cmd)) return cmd;
    const exe = /\.exe$/i.test(cmd) ? cmd : `${cmd}.exe`;
    const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
    dirs.push(path.join(os.homedir(), '.local', 'bin'));
    for (const d of dirs) {
      const p = path.join(d, exe);
      if (fs.existsSync(p)) {
        resolved.set(cmd, p);
        return p;
      }
    }
    return cmd;
  }
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.npm-global', 'bin'), '/usr/local/bin', '/opt/homebrew/bin');
  for (const d of dirs) {
    const p = path.join(d, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      resolved.set(cmd, p);
      return p;
    } catch {
      /* 次を探す */
    }
  }
  if (/^[A-Za-z0-9._-]+$/.test(cmd)) {
    // ログインシェル（~/.profile）、対話シェル（~/.bashrc。nvm などはこちらで PATH を足す）の順に聞く
    for (const [shell, flag] of [[process.env.SHELL || '/bin/bash', '-lc'], ['/bin/bash', '-lc'], ['/bin/bash', '-ic']] as const) {
      try {
        const out = execFileSync(shell, [flag, `command -v ${cmd}`], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const p = out.split('\n').pop()?.trim();
        if (p && path.isAbsolute(p)) {
          resolved.set(cmd, p);
          return p;
        }
      } catch {
        /* 次を試す */
      }
    }
  }
  return cmd;
}

/** 短いコマンドを実行して、出力をまとめて返す（driver-claude の createLocalLauncher の run と同じ扱い） */
export function runCommand(a: RunArgs): Promise<RunResult> {
  const env = buildEnv(a.env, a.envMode, a.unset);
  return new Promise((resolve) => {
    execFile(resolveCommand(a.command, env), a.args, { cwd: a.cwd, env, timeout: a.timeoutMs ?? 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
      const code = !e ? 0 : e.code === 'ENOENT' ? -1 : typeof e.code === 'number' ? e.code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
