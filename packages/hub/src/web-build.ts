// Hub が今配っている Web のビルドの印（packages/web/dist/index.html が読む assets の JS のファイル名）。
// 開いたままの画面が古い版か見分けるのに使う（/api/info の webBuild と、WebSocket の接続の build）。
// Web の側は clientLog.ts の webBuild() で同じ取り方をする（ページの script の src の最後の部分）。
import fs from 'node:fs';
import path from 'node:path';

/** index.html から、最初の /assets/ の script のファイル名を取り出す */
export function buildOfIndexHtml(html: string): string | undefined {
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']*\/assets\/[^"']+)["']/gi)) {
    const src = m[1];
    return src.slice(src.lastIndexOf('/') + 1);
  }
  return undefined;
}

/**
 * webDist の index.html を読んで印を返す。Hub を動かしたまま Web をビルドし直すこともあるので、
 * 更新時刻が変わったときだけ読み直す。index.html が無ければ undefined
 */
export function createWebBuildReader(webDist: string | undefined): () => string | undefined {
  let cache: { mtimeMs: number; build: string | undefined } | null = null;
  return () => {
    if (!webDist) return undefined;
    const file = path.join(webDist, 'index.html');
    try {
      const st = fs.statSync(file);
      if (cache?.mtimeMs !== st.mtimeMs) cache = { mtimeMs: st.mtimeMs, build: buildOfIndexHtml(fs.readFileSync(file, 'utf8')) };
      return cache.build;
    } catch {
      return undefined;
    }
  };
}
