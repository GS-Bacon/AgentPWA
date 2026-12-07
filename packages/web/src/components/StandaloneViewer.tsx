// 別のウィンドウ（タブ）で開くビュワー（/?viewer=<sessionId>&path=<path>。docs/architecture.md の 5.1）。
// Markdown はペインと同じくプレビュー（ソースの表示に切り替えられる）で、文字のファイルは行番号付きで出す。
// HTML・PDF・画像・動画はブラウザがそのまま出せるので、/files/ の URL へ移る。
// 中の Markdown のファイルのリンクは、このウィンドウの中で開く（戻るで前のファイルに戻れる）。
import { useEffect, useState } from 'react';
import type { FileInfo } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { fileUrl, onOpenFile, standaloneViewerParams, standaloneViewerUrl } from '../lib/viewer.ts';
import { FileViewer } from './FileViewer.tsx';

/** ブラウザがそのまま出せる種類 */
const DIRECT: FileInfo['kind'][] = ['html', 'pdf', 'image', 'media'];

export function StandaloneViewer({ sessionId, path: first }: { sessionId: string; path: string }) {
  const [path, setPath] = useState(first);
  const [state, setState] = useState<'loading' | 'show'>('loading');

  // Markdown の中のファイルのリンクは、このウィンドウの中で開く
  useEffect(
    () =>
      onOpenFile((sid, p) => {
        if (sid !== sessionId) return;
        history.pushState(null, '', standaloneViewerUrl(sid, p));
        setPath(p);
      }),
    [sessionId],
  );
  useEffect(() => {
    const onPop = () => {
      const q = standaloneViewerParams();
      if (q && q.sessionId === sessionId) setPath(q.path);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [sessionId]);

  useEffect(() => {
    document.title = path.split(/[\\/]/).pop() || path;
    let alive = true;
    setState('loading');
    api.fileInfo(sessionId, path).then(
      (i) => {
        if (!alive) return;
        if (DIRECT.includes(i.kind)) location.replace(fileUrl(sessionId, i.path));
        else setState('show');
      },
      // 開けない理由（無い・プロジェクトの外の対象外の種類など）は、FileViewer に出させる
      () => alive && setState('show'),
    );
    return () => {
      alive = false;
    };
  }, [sessionId, path]);

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      {state === 'loading' ? <div className="empty">読み込み中…</div> : <FileViewer key={path} sessionId={sessionId} path={path} standalone />}
    </div>
  );
}
