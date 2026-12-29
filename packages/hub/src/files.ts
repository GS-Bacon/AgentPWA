// ファイルビュワー用のファイル配信（docs/architecture.md の 5.1 と 6.7）。
// セッションのプロジェクトのフォルダの下と、追加で見てよいフォルダ（Google ドライブ、設定の viewerRoots）の下の
// ファイルを返す。そのほかの場所は、画像・HTML・Markdown・PDF・動画など一般的な種類のファイルだけを返す（OUTSIDE_EXTS）。
// フォルダの一覧は返さない。
// SSH 先のマシンのプロジェクトは、Runner に頼んでそのマシンで読む（machine-fs.ts。パスの確認もそのマシンの実パスで行う）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileInfo, FileKind } from './api.ts';
import type { HubConfig } from './config.ts';
import { localFs, type MachineFs } from './machine-fs.ts';
import { isInside } from './projects.ts';
import { HttpError } from './sessions.ts';

/** 拡張子ごとの Content-Type と、ビュワーでの表示のしかた */
const TYPES: Record<string, { mime: string; kind: FileKind }> = {
  '.html': { mime: 'text/html; charset=utf-8', kind: 'html' },
  '.htm': { mime: 'text/html; charset=utf-8', kind: 'html' },
  '.png': { mime: 'image/png', kind: 'image' },
  '.jpg': { mime: 'image/jpeg', kind: 'image' },
  '.jpeg': { mime: 'image/jpeg', kind: 'image' },
  '.gif': { mime: 'image/gif', kind: 'image' },
  '.webp': { mime: 'image/webp', kind: 'image' },
  '.avif': { mime: 'image/avif', kind: 'image' },
  '.svg': { mime: 'image/svg+xml', kind: 'image' },
  '.ico': { mime: 'image/x-icon', kind: 'image' },
  '.pdf': { mime: 'application/pdf', kind: 'pdf' },
  '.mp4': { mime: 'video/mp4', kind: 'media' },
  '.webm': { mime: 'video/webm', kind: 'media' },
  '.mov': { mime: 'video/quicktime', kind: 'media' },
  '.mp3': { mime: 'audio/mpeg', kind: 'media' },
  '.m4a': { mime: 'audio/mp4', kind: 'media' },
  '.wav': { mime: 'audio/wav', kind: 'media' },
  '.ogg': { mime: 'audio/ogg', kind: 'media' },
  '.md': { mime: 'text/markdown; charset=utf-8', kind: 'markdown' },
  '.markdown': { mime: 'text/markdown; charset=utf-8', kind: 'markdown' },
  // HTML から読まれるもの（iframe の中で正しく読めるように型を付ける）
  '.css': { mime: 'text/css; charset=utf-8', kind: 'text' },
  '.js': { mime: 'text/javascript; charset=utf-8', kind: 'text' },
  '.mjs': { mime: 'text/javascript; charset=utf-8', kind: 'text' },
  '.json': { mime: 'application/json; charset=utf-8', kind: 'text' },
  '.txt': { mime: 'text/plain; charset=utf-8', kind: 'text' },
  '.csv': { mime: 'text/plain; charset=utf-8', kind: 'text' },
  '.xml': { mime: 'text/plain; charset=utf-8', kind: 'text' },
  '.woff': { mime: 'font/woff', kind: 'binary' },
  '.woff2': { mime: 'font/woff2', kind: 'binary' },
  '.ttf': { mime: 'font/ttf', kind: 'binary' },
  '.otf': { mime: 'font/otf', kind: 'binary' },
  '.wasm': { mime: 'application/wasm', kind: 'binary' },
};

/**
 * プロジェクトと追加のフォルダの外でも開いてよい拡張子（一般的な表示用のファイルと、HTML が読む CSS・スクリプト・フォント）。
 * 秘密が入りやすい種類（.json、.txt、.env、鍵など）と、拡張子の無いファイルは入れない。
 */
const OUTSIDE_EXTS = new Set([
  '.html', '.htm', '.md', '.markdown', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.mp4', '.webm', '.mov', '.mp3', '.m4a', '.wav', '.ogg',
  '.css', '.js', '.mjs', '.woff', '.woff2', '.ttf', '.otf', '.wasm',
]);

/**
 * プロジェクトの外でも開いてよいファイルか。拡張子が OUTSIDE_EXTS にあり、名前が . で始まらない（隠しファイルでない）もの。
 * UNC パス（\\server\share）は開かない（知らないサーバーへ Windows の認証情報を送ってしまうため）。
 */
export function outsideAllowed(p: string, api: path.PlatformPath = path): boolean {
  if (/^[\\/]{2}/.test(p)) return false;
  const name = api.basename(p);
  return !name.startsWith('.') && OUTSIDE_EXTS.has(api.extname(name).toLowerCase());
}

const OUTSIDE_MESSAGE = 'プロジェクトのフォルダの外は、画像・HTML・Markdown・PDF・動画などのファイルだけを開けます';

/** 文字のファイルかを、先頭 8KB に NUL があるかで見分ける */
async function looksText(mfs: MachineFs, file: string): Promise<boolean> {
  const buf = await mfs.read(file, 0, 8191);
  return !buf.includes(0);
}

const MY_DRIVE = ['マイドライブ', 'My Drive'];
let gdriveCache: { at: number; roots: string[] } | undefined;

/**
 * パソコン版 Google ドライブのフォルダを探す（Windows のみ）。
 * ストリーミングでは、直下に「マイドライブ」（My Drive）があるドライブを、ドライブごと（共有ドライブも含む）加える。
 * ミラーリングでは、ホームの下の「マイドライブ」（My Drive）を加える。
 * Google ドライブは Hub より後に起動することがあるので、1分ごとに探し直す。
 */
export function googleDriveRoots(): string[] {
  if (process.platform !== 'win32') return [];
  if (gdriveCache && Date.now() - gdriveCache.at < 60_000) return gdriveCache.roots;
  const roots: string[] = [];
  for (let c = 'D'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    if (MY_DRIVE.some((n) => fs.existsSync(path.join(root, n)))) roots.push(root);
  }
  for (const n of MY_DRIVE) {
    const mirror = path.join(os.homedir(), n);
    if (fs.existsSync(mirror)) roots.push(mirror);
  }
  gdriveCache = { at: Date.now(), roots };
  return roots;
}

/** プロジェクトのフォルダのほかに、ビュワーで開いてよいフォルダ（設定の viewerRoots と Google ドライブ） */
export function extraViewerRoots(config: Pick<HubConfig, 'viewerRoots'>): string[] {
  return [...(config.viewerRoots ?? []), ...googleDriveRoots()];
}

export interface ResolvedFile {
  /** 実パス */
  real: string;
  /** プロジェクトのフォルダからの相対パス（区切りは /）。プロジェクトの外（追加のフォルダの下）なら絶対パス（区切りは /） */
  rel: string;
  size: number;
  mtime: string;
  mime: string;
  kind: FileKind;
  /** そのファイルがあるマシンのファイル操作（中身を流すのに使う） */
  fs: MachineFs;
}

/**
 * プロジェクトのフォルダ（cwd）か extraRoots の下のファイルを探す。p は cwd からの相対パスか絶対パス。
 * シンボリックリンクを解決したうえで、どのフォルダの外にも出ていないかを確かめる。
 * outside を付けると、どのフォルダの外でも、一般的な種類のファイル（outsideAllowed）なら開く（リンク先の実パスでも確かめる）。
 */
export async function resolveProjectFile(
  cwd: string,
  p: string,
  extraRoots: string[] = [],
  mfs: MachineFs = localFs,
  opts: { outside?: boolean; workspace?: string[] } = {},
): Promise<ResolvedFile> {
  if (typeof p !== 'string' || !p || p.includes('\0')) throw new HttpError(400, 'ファイルのパスを指定してください');
  if (/^[\\/]{2}/.test(p)) throw new HttpError(403, `ネットワークのパスは開けません: ${p}`);
  const api = mfs.path;
  const ci = mfs.caseInsensitive;
  const inside = (root: string, child: string) => isInside(root, child, api, ci);
  let realRoot: string;
  try {
    realRoot = await mfs.realpath(cwd);
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOTCONN') throw new HttpError(503, (e as Error).message);
    throw new HttpError(404, `プロジェクトのフォルダが見つかりません: ${cwd}`);
  }
  const extras: { given: string; real: string }[] = [];
  for (const r of extraRoots) {
    try {
      extras.push({ given: api.resolve(r), real: await mfs.realpath(r) });
    } catch {
      // 見つからないフォルダ（外したドライブなど）は使わない
    }
  }
  // 先に字面で確かめる（..、別のドライブ、UNC パスなど）
  const target = api.resolve(cwd, p);
  const workspace = opts.workspace?.find(root => inside(root, target));
  const allowed = workspace || inside(api.resolve(cwd), target) || inside(realRoot, target) || extras.some((r) => inside(r.given, target) || inside(r.real, target));
  const denied = () => new HttpError(403, opts.outside ? `${OUTSIDE_MESSAGE}: ${p}` : `プロジェクトのフォルダの外のファイルは開けません: ${p}`);
  if (!allowed && !(opts.outside && outsideAllowed(target, api))) throw denied();
  let real: string;
  try {
    real = await mfs.realpath(target);
  } catch {
    throw new HttpError(404, `ファイルが見つかりません: ${p}`);
  }
  // ワークスペースでは通常の外部ファイル閲覧を利用してリンク先に抜けない。
  if (workspace && !inside(workspace, real)) throw denied();
  if (opts.workspace?.length && inside(api.resolve(cwd), target) && !inside(realRoot, real)) throw denied();
  const inProject = inside(realRoot, real);
  // 外のファイルは、リンク先の実パスでも種類を確かめる（a.png という名前のリンクで別のファイルを指すなど）
  if (!inProject && !workspace && !extras.some((r) => inside(r.real, real)) && !(opts.outside && outsideAllowed(real, api))) throw denied();
  const st = await mfs.stat(real);
  if (st.type !== 'file') throw new HttpError(400, `ファイルではありません: ${p}`);
  // プロジェクトの外のファイルは、絶対パスのまま返す（Web はこれを /files/ の URL に使う）
  const rel = (inProject ? api.relative(realRoot, real) : real).split(api.sep).join('/');
  const ext = api.extname(real).toLowerCase();
  let t = TYPES[ext];
  if (!t) t = (await looksText(mfs, real)) ? { mime: 'text/plain; charset=utf-8', kind: 'text' } : { mime: 'application/octet-stream', kind: 'binary' };
  return { real, rel, size: st.size, mtime: new Date(st.mtimeMs).toISOString(), mime: t.mime, kind: t.kind, fs: mfs };
}

export function toInfo(f: ResolvedFile): FileInfo {
  return { path: f.rel, size: f.size, mtime: f.mtime, kind: f.kind, mime: f.mime };
}

/**
 * /files/ の応答に付けるヘッダー。HTML などの中のスクリプトは、URL を直接開いたときも
 * 別のオリジン扱い（CSP の sandbox。allow-same-origin は付けない）にして、Hub の API や PWA の保存データに触れさせない。
 * PDF だけは、sandbox にするとブラウザ内蔵の PDF 表示が動かないため外す（PDF の中身はブラウザ側で隔離される）。
 */
export function fileHeaders(f: ResolvedFile): Record<string, string> {
  const h: Record<string, string> = {
    'content-type': f.mime,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
  if (f.kind !== 'pdf') h['content-security-policy'] = 'sandbox allow-scripts allow-popups';
  return h;
}

/**
 * ダウンロード用の Content-Disposition（/files/…?download=1）。元のファイル名のまま保存されるように、
 * 日本語などは RFC 5987 の filename* で渡し、古いブラウザ向けに ASCII だけの filename も添える。
 */
export function downloadDisposition(f: Pick<ResolvedFile, 'real'>): string {
  const name = path.basename(f.real);
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
