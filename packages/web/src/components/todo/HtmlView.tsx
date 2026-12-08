// プロジェクトの HTML を Todo のペインで開く（docs/architecture.md の 5.2「プロジェクトの HTML」）。
// 表で表せない独自の画面のための逃げ道。HTML はビュワーと同じくサンドボックスの iframe（オリジンは null）で動き、トークンを持たない。
// HTML は postMessage で読み書きを頼み、画面が Hub の中継（/api/aidb/<DB>/...。決まった操作だけ）に送って結果を返す。
//
//   HTML → 画面: { type: 'agentpwa:aidb', req, method: 'GET' | 'POST' | 'PATCH', path: 'c/todo?filter=…' | 'r/T-1?if_rev=3' | …, body? }
//   画面 → HTML: { type: 'agentpwa:aidb-result', req, status, body }
//   画面 → HTML: { type: 'agentpwa:aidb-hello', db, collection }（読み込み終わり）
//   画面 → HTML: { type: 'agentpwa:aidb-change', change }（変更の通知。change が null なら全部読み直す）
import { useEffect, useRef } from 'react';
import type { AidbChange } from '@agentpwa/hub/api';
import { onAidbChange } from '../../lib/store.ts';

const METHODS = new Set(['GET', 'POST', 'PATCH']);

/** /aidb-files/<DB>/<パス>（パスは / ごとにエンコードする） */
export function aidbFileUrl(db: string, rel: string): string {
  return `/aidb-files/${encodeURIComponent(db)}/${rel.replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;
}

export function HtmlView({ db, collection, file, label }: { db: string; collection: string; file: string; label: string }) {
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const post = (m: unknown) => frame.current?.contentWindow?.postMessage(m, '*');
    const onMessage = async (e: MessageEvent) => {
      // この iframe から届いたものだけ（ほかのペインのビュワーのものは扱わない）
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const d = e.data as { type?: string; req?: unknown; method?: unknown; path?: unknown; body?: unknown } | null;
      if (d?.type !== 'agentpwa:aidb') return;
      const method = typeof d.method === 'string' ? d.method.toUpperCase() : 'GET';
      const path = typeof d.path === 'string' ? d.path.replace(/^\/+/, '') : '';
      if (!METHODS.has(method) || !path || path.length > 4000 || /(^|\/)\.\.(\/|$)/.test(path)) {
        post({ type: 'agentpwa:aidb-result', req: d.req, status: 400, body: { error: { code: 'bad_request', message: 'method と path を確かめてください' } } });
        return;
      }
      try {
        const res = await fetch(`/api/aidb/${encodeURIComponent(db)}/${path}`, {
          method,
          headers: method === 'GET' ? undefined : { 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify(d.body ?? {}),
          credentials: 'same-origin',
        });
        const text = await res.text();
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = { error: { code: 'bad_response', message: text.slice(0, 200) } };
        }
        post({ type: 'agentpwa:aidb-result', req: d.req, status: res.status, body });
      } catch (err) {
        post({ type: 'agentpwa:aidb-result', req: d.req, status: 0, body: { error: { code: 'network', message: (err as Error).message } } });
      }
    };
    window.addEventListener('message', onMessage);
    const off = onAidbChange((d, change: AidbChange | null) => {
      if (d === db) post({ type: 'agentpwa:aidb-change', change });
    });
    return () => {
      window.removeEventListener('message', onMessage);
      off();
    };
  }, [db]);

  return (
    <iframe
      ref={frame}
      title={label}
      className="viewer-frame"
      // ビュワーと同じく allow-same-origin は付けない（Hub の API や PWA の保存データに触れさせない）
      sandbox="allow-scripts allow-popups"
      src={aidbFileUrl(db, file)}
      onLoad={() => frame.current?.contentWindow?.postMessage({ type: 'agentpwa:aidb-hello', db, collection }, '*')}
      style={{ flex: '1 1 auto', width: '100%', border: 'none', background: 'var(--page-bg)' }}
    />
  );
}
