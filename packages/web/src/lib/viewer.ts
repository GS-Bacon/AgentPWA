// ファイルビュワー（docs/architecture.md の 5.1）の共通部品。
// 会話の中のパスをタップしたときに openFile() を呼ぶと、iPad / Web はビュワーのペインを、iPhone は全画面のビュワーを開く。
import { relPath } from './format.ts';
import { productFormat } from '../components/product/format.ts';

type Listener = (sessionId: string, path: string) => void;
const listeners = new Set<Listener>();

/** ファイルをビュワーで開く（開き方は DesktopApp / PhoneApp が決める） */
export function openFile(sessionId: string, path: string): void {
  for (const l of listeners) l(sessionId, path);
}

export function onOpenFile(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * ビュワーで開くのが URL（AI が POST /api/sessions/:id/view で開かせたページ）か。
 * ビュワーのペインの path には、ファイルのパスか http(s) の URL が入る。
 */
export function isViewUrl(p: string): boolean {
  return /^https?:\/\//i.test(p);
}

/** URL の見出し: ホストと、パスの最後の名前（無ければ /） */
export function viewUrlLabel(u: string): string {
  try {
    const x = new URL(u);
    return `${x.host} ${x.pathname.split('/').filter(Boolean).pop() ?? '/'}`;
  } catch {
    return u;
  }
}

/** Hub の /files/ の URL（相対パスを / ごとに区切ってエンコードする） */
export function fileUrl(sessionId: string, rel: string): string {
  return `/files/${encodeURIComponent(sessionId)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * 別のウィンドウ（タブ）で開くビュワーの画面の URL（App.tsx の StandaloneViewer）。
 * Markdown はプレビューで、文字のファイルは行番号付きで出す。HTML・PDF・画像・動画は、その画面が /files/ の URL へ移る。
 */
export function standaloneViewerUrl(sessionId: string, path: string): string {
  return `/?viewer=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`;
}

/** この画面が別のウィンドウのビュワーなら、その sessionId と path */
export function standaloneViewerParams(): { sessionId: string; path: string } | null {
  const q = new URLSearchParams(location.search);
  const sessionId = q.get('viewer');
  const path = q.get('path');
  return sessionId && path ? { sessionId, path } : null;
}

/** ファイルを別のウィンドウ（タブ）で開く */
export function openFileInWindow(sessionId: string, path: string): void {
  window.open(standaloneViewerUrl(sessionId, path), '_blank', 'noopener');
}

/** 表示用: プロジェクトのフォルダからの相対パス（区切りは /） */
export function displayPath(p: string, cwd: string): string {
  return relPath(p, cwd).split('\\').join('/');
}

/** 同じファイルを指しているか（Windows のパスは大文字小文字と区切りを区別しない） */
export function samePath(a: string, b: string, cwd: string): boolean {
  const n = (p: string) => displayPath(p, cwd).replace(/^\.\//, '').toLowerCase();
  return n(a) === n(b);
}

const EXT = /\.(html?|md|markdown|txt|json|csv|xml|ya?ml|toml|css|scss|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|ps1|sql|svg|png|jpe?g|gif|webp|avif|ico|pdf|mp4|webm|mov|mp3|m4a|wav|ogg|log|ini|conf|env\.example)$/i;

/**
 * 返答の Markdown のインラインコードが、ファイルのパスに見えるか。
 * 拡張子付きで、空白や URL・ワイルドカードを含まないものだけを対象にする（`slides/index.html` など）。
 * 実際にあるかどうかは、開くときに Hub が確かめる。
 */
export function looksLikePath(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 260 || /\s/.test(t)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return false;
  if (/[*?<>|"`$]/.test(t)) return false;
  // 行番号付き（src/a.ts:12）は行番号を外して判定する
  const path = stripLineNo(t);
  return EXT.test(path) || !!productFormat(path);
}

/** インラインコードからパスだけを取り出す（行番号を外す） */
export function stripLineNo(text: string): string {
  return text.trim().replace(/:\d+(:\d+)?$/, '');
}

/**
 * 返答の Markdown のリンク先（[名前](G:\a\b.html) や [名前](src/a.ts#L12) など）が手元のファイルなら、そのパスを返す。
 * http(s) や mailto などの URL と、ページ内の # だけのリンクは null（ふつうのリンクとして扱う）。
 */
export function linkToFilePath(href: string | undefined): string | null {
  let t = (href ?? '').trim();
  if (!t || t.startsWith('#')) return null;
  // file:///G:/a/b.html → G:/a/b.html、file:///home/a → /home/a
  if (/^file:/i.test(t)) t = t.replace(/^file:\/*/i, '/').replace(/^\/([a-z]:)/i, '$1');
  // ドライブ文字（G:\ や G:/。Markdown の変換で \ は %5C になる）以外のスキームは URL
  else if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:([\\/]|%5c)/i.test(t)) return null;
  // 行番号（#L12、#L12-L20、:12）を外す
  t = t.replace(/#L\d+(-L?\d+)?$/i, '');
  if (t.includes('%')) {
    try {
      t = decodeURIComponent(t);
    } catch {
      // そのまま使う
    }
  }
  t = stripLineNo(t);
  return t || null;
}

/** 絶対パスか（C:\… C:/… /… \\…） */
function isAbsolute(p: string): boolean {
  return /^([a-z]:[\\/]|[\\/])/i.test(p);
}

/** コピー用の絶対パス（相対パスはプロジェクトのフォルダにつなぐ。区切りはフォルダのものに合わせる） */
export function absolutePath(p: string, cwd: string | undefined): string {
  if (!cwd || isAbsolute(p)) return p;
  const sep = cwd.includes('\\') ? '\\' : '/';
  const rel = p.replace(/^\.[\\/]/, '').split(/[\\/]/).join(sep);
  return cwd.replace(/[\\/]+$/, '') + sep + rel;
}
