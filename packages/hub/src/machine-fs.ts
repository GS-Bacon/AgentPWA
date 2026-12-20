import { projectIdentity, moveProjectFolder, type TrashMove } from '@agentpwa/runner';
// マシンのファイル操作（プロジェクトの作成とファイルビュワー用）。
// このPCは Hub が直接、SSH 先は Runner に頼んで行う（docs/architecture.md の 6.3、6.7）。
// パスの確認（ルートの外に出ていないか）は、そのマシンで解決した実パスで行う。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type * as RunnerModule from '@agentpwa/runner';
import type { MachineEntry } from './api.ts';

type RunnerClient = InstanceType<typeof RunnerModule.RunnerClient>;

export interface StatInfo {
  type: 'file' | 'dir' | 'other';
  size: number;
  mtimeMs: number;
}

export interface MachineFs {
  /** マシンの OS に合わせた path */
  readonly path: path.PlatformPath;
  /** パスの大文字小文字を区別しないか（Windows） */
  readonly caseInsensitive: boolean;
  /** SSH 先か（ファイルビュワーで、Google ドライブなどこのPCのフォルダを使わない） */
  readonly remote: boolean;
  projectIdentity(p: string): Promise<string>;
  moveProject(a: TrashMove): Promise<null>;
  realpath(p: string): Promise<string>;
  stat(p: string): Promise<StatInfo>;
  readdir(p: string): Promise<{ name: string; type: 'file' | 'dir' | 'symlink' | 'other' }[]>;
  /** フォルダを1つ作る（既にあれば code: EEXIST の例外） */
  mkdir(p: string): Promise<void>;
  /** ファイルの一部（end は含む）を読む */
  read(p: string, start: number, end: number): Promise<Buffer>;
  /** ファイルを流す（ファイルビュワーの配信） */
  stream(p: string, size: number, start?: number, end?: number): Readable;
  run(command: string, args: string[], cwd: string, timeoutMs?: number, env?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** このPCのファイル操作 */
export const localFs: MachineFs = {
  path,
  caseInsensitive: process.platform === 'win32',
  remote: false,
  async projectIdentity(p) { return projectIdentity(p); },
  async moveProject(a) { return moveProjectFolder(a); },
  realpath: (p) => fs.promises.realpath(p),
  async stat(p) {
    const st = await fs.promises.stat(p);
    return { type: st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', size: st.size, mtimeMs: st.mtimeMs };
  },
  async readdir(p) {
    const list = await fs.promises.readdir(p, { withFileTypes: true });
    return list.map((d) => ({ name: d.name, type: d.isFile() ? 'file' : d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'other' }));
  },
  mkdir: async (p) => {
    await fs.promises.mkdir(p);
  },
  async read(p, start, end) {
    const fh = await fs.promises.open(p, 'r');
    try {
      const buf = Buffer.alloc(Math.max(0, end - start + 1));
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  },
  stream: (p, _size, start, end) => fs.createReadStream(p, start === undefined ? undefined : { start, end }),
  run: (command, args, cwd, timeoutMs = 30_000, env) =>
    new Promise((resolve) => {
      execFile(command, args, { cwd, env: env ? { ...process.env, ...env } : undefined, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
        const code = !e ? 0 : e.code === 'ENOENT' ? -1 : typeof e.code === 'number' ? e.code : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    }),
};

/** 1回の読み取りの大きさ（Runner の上限より小さくする） */
const CHUNK = 4 * 1024 * 1024;

/** SSH 先のファイル操作（Runner に頼む） */
export function remoteFs(client: RunnerClient, m: MachineEntry): MachineFs {
  const api = m.os === 'windows' ? path.win32 : path.posix;
  const need = () => {
    if (!client.ready) throw Object.assign(new Error(`マシン「${m.name}」の Runner につながっていません`), { code: 'ENOTCONN' });
  };
  const read = async (p: string, start: number, end: number): Promise<Buffer> => {
    need();
    return Buffer.from(await client.request('readFile', { path: p, start, end }), 'base64');
  };
  return {
    path: api,
    caseInsensitive: m.os === 'windows',
    remote: true,
    async projectIdentity(p) {
      need();
      return client.request('projectIdentity', { path: p });
    },
    async moveProject(a) {
      need();
      return client.request('moveProject', a);
    },
    async realpath(p) {
      need();
      return client.request('realpath', { path: p });
    },
    async stat(p) {
      need();
      return client.request('stat', { path: p });
    },
    async readdir(p) {
      need();
      return client.request('readdir', { path: p });
    },
    async mkdir(p) {
      need();
      await client.request('mkdir', { path: p });
    },
    read,
    stream(p, size, start = 0, end = size - 1) {
      async function* chunks() {
        for (let at = start; at <= end; at += CHUNK) yield await read(p, at, Math.min(end, at + CHUNK - 1));
      }
      return Readable.from(chunks());
    },
    async run(command, args, cwd, timeoutMs = 30_000, env) {
      need();
      return client.request('run', { command, args, cwd, timeoutMs, ...(env ? { env, envMode: 'merge' as const } : {}) });
    },
  };
}
