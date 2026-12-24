// ファイルのリンクの「エクスプローラーで表示」（docs/architecture.md の 5.1）。
// Hub を動かしている PC のファイルマネージャー（Windows はエクスプローラー、macOS は Finder）で、ファイルを選んだ状態のフォルダを開く。
// SSH 先のマシンのファイルは扱わない（そのマシンの画面は手元に無いため）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './sessions.ts';

/** このPCで使えるファイルマネージャー（画面のメニューの名前に使う）。無ければ undefined */
export type RevealKind = 'explorer' | 'finder';

export function revealKind(platform: NodeJS.Platform = process.platform): RevealKind | undefined {
  if (platform === 'win32') return 'explorer';
  if (platform === 'darwin') return 'finder';
  return undefined;
}

/** ファイルマネージャーを開く（テストでは差し替える）。dir はフォルダそのものを開くとき */
export type RevealFn = (real: string, dir: boolean) => void;

export const revealWithFileManager: RevealFn = (real, dir) => {
  const kind = revealKind();
  if (kind === 'explorer') {
    // explorer.exe は引数を自分で読むので、/select,"C:\a b\c.txt" の形をそのまま渡す（Node に引用符を付けさせない）。
    // Windows のパスには " を含められないので、引用符が崩れることはない（resolveRevealPath で確かめている）
    const arg = dir ? `"${real}"` : `/select,"${real}"`;
    spawn('explorer.exe', [arg], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
    return;
  }
  if (kind === 'finder') {
    spawn('open', dir ? [real] : ['-R', real], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  throw new HttpError(501, 'この PC ではファイルマネージャーを開けません');
};

/**
 * 表示するパスを確かめる。p は cwd からの相対パスか絶対パス。このPCにあるファイルかフォルダだけ。
 * UNC パス（\\server\share）は開かない（知らないサーバーへ Windows の認証情報を送ってしまうため）。
 */
export async function resolveRevealPath(cwd: string, p: string): Promise<{ real: string; dir: boolean }> {
  if (typeof p !== 'string' || !p || p.includes('\0') || p.includes('"')) throw new HttpError(400, 'パスを指定してください');
  if (/^[\\/]{2}/.test(p)) throw new HttpError(403, `ネットワークのパスは開けません: ${p}`);
  const target = path.resolve(cwd, p);
  if (/^[\\/]{2}/.test(target)) throw new HttpError(403, `ネットワークのパスは開けません: ${p}`);
  let real: string;
  try {
    real = await fs.promises.realpath(target);
  } catch {
    throw new HttpError(404, `ファイルが見つかりません: ${p}`);
  }
  if (/^[\\/]{2}/.test(real)) throw new HttpError(403, `ネットワークのパスは開けません: ${p}`);
  const st = await fs.promises.stat(real);
  return { real, dir: st.isDirectory() };
}
