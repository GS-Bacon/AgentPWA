// ファイルビュワー（docs/architecture.md の 5.1）。iPad / Web のペインと、iPhone の全画面で共通に使う。
// HTML はサンドボックス付きの iframe（allow-same-origin なし）で開き、スクリプトも動かす（スライドのページ送りなど）。
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { productFormat } from './product/format.ts';
import type { FileInfo } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { loadEvents, retainEvents, useStore } from '../lib/store.ts';
import { displayPath, fileUrl, isViewUrl, samePath, standaloneViewerUrl } from '../lib/viewer.ts';
import { handleViewerMessage, openViewerTab } from '../lib/viewerBridge.ts';
import { typingElement } from '../lib/focus.ts';
import { IconClose } from './Icons.tsx';
import { PathMarkdown } from './PathMarkdown.tsx';

/** 文字のファイルとして表示する上限 */
const TEXT_LIMIT = 2 * 1024 * 1024;
const ProductPreview = lazy(() => import('./product/ProductPreview.tsx'));

function sizeLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 元のファイルを元のファイル名のまま保存させる URL（Hub の /files/…?download=1） */
function downloadUrl(url: string): string {
  return `${url}?download=1`;
}

/** パスの最後の名前（ダウンロードの既定のファイル名） */
function baseName(p: string): string {
  return p.split('/').pop() || p;
}

/**
 * 読み込んだ iframe にフォーカスを移す（開いたらすぐ矢印キーでページ送りできるように）。
 * ほかの欄で文字を打っている途中なら移さない（AI が開いたビュワーが、入力中のフォーカスを奪わないように）
 */
function focusFrame(frame: HTMLIFrameElement | null): void {
  if (!frame || typingElement()) return;
  // 保存済みの複数のプレビューが読み込まれても、選択中のものだけにフォーカスを渡す。
  if (frame.closest('.pane-preview') && !frame.closest('.preview-active')) return;
  frame.focus();
}

/** 先頭から limit バイトまでを文字として読む */
async function readText(url: string, limit: number): Promise<{ text: string; truncated: boolean }> {
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error((await res.text().catch(() => '')) || `${res.status}`);
  if (!res.body) return { text: await res.text(), truncated: false };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total >= limit) {
      text += dec.decode(value.subarray(0, value.length - (total - limit)));
      await reader.cancel();
      return { text, truncated: true };
    }
    text += dec.decode(value, { stream: true });
  }
  return { text: text + dec.decode(), truncated: false };
}

function TextBody({ url, markdown, sessionId }: { url: string; markdown: boolean; sessionId: string }) {
  const [data, setData] = useState<{ text: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState(!markdown);
  useEffect(() => {
    let alive = true;
    readText(url, TEXT_LIMIT).then(
      (d) => alive && setData(d),
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [url]);
  const lines = useMemo(() => (data && source ? data.text.split('\n') : []), [data, source]);
  if (error) return <div className="empty">ファイルを開けません: {error}</div>;
  if (!data) return <div className="empty">読み込み中…</div>;
  return (
    <div className="viewer-scroll">
      {markdown && (
        <div className="viewer-toolbar">
          <button className="btn btn-sm" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? 'プレビュー' : 'ソースを表示'}
          </button>
        </div>
      )}
      {source ? (
        <pre className="viewer-code">
          {lines.map((l, i) => (
            <span key={i} className="viewer-line">
              <span className="viewer-ln" aria-hidden="true">{i + 1}</span>
              {l || ' '}
            </span>
          ))}
        </pre>
      ) : (
        <PathMarkdown text={data.text} sessionId={sessionId} className="msg-assistant viewer-md" />
      )}
      {data.truncated && (
        <div className="empty">
          <span>先頭の {sizeLabel(TEXT_LIMIT)} だけを表示しています</span>
          <a className="btn" href={downloadUrl(url)} download>全体をダウンロード</a>
        </div>
      )}
    </div>
  );
}

function Body({ sessionId, info, nonce, onPopOut }: { sessionId: string; info: FileInfo; nonce: number; onPopOut?: () => void }) {
  const url = fileUrl(sessionId, info.path);
  const frame = useRef<HTMLIFrameElement>(null);
  const popOut = useLatest(onPopOut);
  // HTML から入力欄への添付の受け口（lib/viewerBridge.ts）。このビュワーの iframe から届いたものだけを扱う
  useEffect(() => {
    if (info.kind !== 'html') return;
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      handleViewerMessage(sessionId, info.path, e.data, win, { origin: e.origin, onPopOut: popOut.current });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [sessionId, info.kind, info.path]);
  const format = productFormat(info.path);
  if (format) {
    return (
      <Suspense fallback={<div className="empty">読み込み中…</div>}>
        <ProductPreview key={url + ':' + nonce} url={url} size={info.size} format={format}
          source={info.kind === 'text' ? <TextBody url={url} markdown={false} sessionId={sessionId} /> : null} />
      </Suspense>
    );
  }
  switch (info.kind) {
    case 'html':
      return (
        <iframe
          key={nonce}
          ref={frame}
          className="viewer-frame viewer-frame-html"
          src={url}
          title={info.path}
          // allow-same-origin は付けない（中のスクリプトを別のオリジン扱いにして、Hub の API や PWA の保存データに触れさせない）
          sandbox="allow-scripts allow-popups"
          allow="fullscreen"
          allowFullScreen
          // 開いたらすぐ矢印キーでページ送りできるように、iframe にフォーカスを移す（入力中なら移さない）
          onLoad={() => focusFrame(frame.current)}
        />
      );
    case 'pdf':
      return <iframe key={nonce} className="viewer-frame" src={url} title={info.path} />;
    case 'image':
      return (
        <div className="viewer-scroll viewer-center">
          <img key={nonce} src={`${url}?v=${nonce}`} alt={info.path} style={{ maxWidth: '100%', height: 'auto' }} />
        </div>
      );
    case 'media':
      return (
        <div className="viewer-scroll viewer-center">
          {info.mime.startsWith('audio/') ? (
            <audio key={nonce} src={url} controls />
          ) : (
            <video key={nonce} src={url} controls playsInline style={{ maxWidth: '100%', maxHeight: '100%' }} />
          )}
        </div>
      );
    case 'markdown':
    case 'text':
      return <TextBody key={nonce} url={url} markdown={info.kind === 'markdown'} sessionId={sessionId} />;
    case 'binary':
      return (
        <div className="empty">
          <span>このファイルは表示できません（{sizeLabel(info.size)}）</span>
          <a className="btn" href={downloadUrl(url)} download>ダウンロード</a>
        </div>
      );
  }
}

/** いちばん新しい値を持つ ref（受け口を付け直さずに、毎回作り直されるコールバックを呼ぶため） */
function useLatest<T>(value: T): { readonly current: T } {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

/** http でもこの画面（https）の中に出せるホスト（ブラウザが信頼できるとみなす、この端末の中のもの） */
function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * URL のページ（AI が POST /api/sessions/:id/view で開かせたもの。docs/architecture.md の 5.1「URL を開く」）。
 * 別のオリジンのページなので allow-same-origin を付けても、この画面や Hub の API には触れない（ページは自分のオリジンの保存を使える）。
 * この画面と同じオリジンの URL だけは、ファイルの HTML と同じく allow-same-origin を付けない。
 */
function UrlBody({ sessionId, url, nonce, onPopOut }: { sessionId: string; url: string; nonce: number; onPopOut?: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const popOut = useLatest(onPopOut);
  const target = useMemo(() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  }, [url]);
  // ファイルの HTML と同じ受け口（添付・文字の差し込み）。HTML の保存は使わない
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      handleViewerMessage(sessionId, url, e.data, win, { url: true, origin: e.origin, onPopOut: popOut.current });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [sessionId, url]);
  if (!target) return <div className="empty">URL を開けません: {url}</div>;
  // https の画面の中の http のページは、ブラウザが止める（混在コンテンツ）。黙って白くならないように知らせる
  if (location.protocol === 'https:' && target.protocol === 'http:' && !isLoopback(target.hostname)) {
    return (
      <div className="empty">
        <span>この画面（https）の中には http のページを出せません（ブラウザが止めます）。ページを https で公開する（tailscale serve など）か、新しいタブで開いてください。</span>
        <a className="btn" href={url} target="_blank" rel="noopener noreferrer" onClick={(e) => openTab(e, sessionId, url, onPopOut)}>新しいタブで開く</a>
      </div>
    );
  }
  const same = target.origin === location.origin;
  return (
    <iframe
      key={nonce}
      ref={frame}
      className="viewer-frame viewer-frame-html"
      src={url}
      title={url}
      sandbox={same ? 'allow-scripts allow-popups allow-forms' : 'allow-scripts allow-same-origin allow-popups allow-forms allow-downloads allow-modals'}
      allow="fullscreen; clipboard-write"
      allowFullScreen
      onLoad={() => focusFrame(frame.current)}
    />
  );
}

/**
 * 「新しいタブで開く」を押したあとの処理（ペインを閉じるなど）。リンクがタブを開いてから呼ぶ。
 * 押した時点でペインを消すと、ブラウザによってはタブが開かないことがあるため
 */
function afterOpen(cb: (() => void) | undefined): void {
  if (cb) setTimeout(cb, 0);
}

/**
 * 「新しいタブで開く」のリンクを押したとき。window.open（noopener にしない）で開いて、開いたセッションのタブとして覚える
 * （タブのページも agentpwa:insert などで入力欄に入れられる。lib/viewerBridge.ts の openViewerTab）。
 * Ctrl / Shift などを押しながらのクリックと、開けなかったときは、リンクのまま（noopener）で開く。
 */
function openTab(e: React.MouseEvent<HTMLAnchorElement>, sessionId: string, url: string, onPopOut: (() => void) | undefined): void {
  if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && openViewerTab(sessionId, url)) e.preventDefault();
  afterOpen(onPopOut);
}

type FsElement = HTMLElement & { webkitRequestFullscreen?: () => void };

export function FileViewer({
  sessionId,
  path,
  lead,
  trail,
  onHeadDragStart,
  onPopOut,
  standalone = false,
  headerTarget,
}: {
  sessionId: string;
  path: string;
  lead?: React.ReactNode;
  trail?: React.ReactNode;
  /** ヘッダーをドラッグしてペインを動かす（iPad / Web） */
  onHeadDragStart?: (e: React.DragEvent) => void;
  /** 「新しいタブで開く」で別タブに出したあと（iPad / Web はビュワーのペインを閉じ、会話に「ペインに戻す」を出す） */
  onPopOut?: () => void;
  /** 別のウィンドウのビュワー（App.tsx の StandaloneViewer）。「新しいタブで開く」は出さない */
  standalone?: boolean;
  /** iPad / Web ではプレビュー専用の見出しに操作ボタンを出す。null は取り付け待ち。 */
  headerTarget?: HTMLElement | null;
}) {
  const session = useStore((s) => s.sessions[sessionId]);
  const events = useStore((s) => s.events[sessionId]);
  const cwd = session?.cwd ?? '';
  const [info, setInfo] = useState<FileInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // 読み込んだときの最後のイベント。これより後に同じファイルを変えるツールが終わったら「更新あり」
  const [loadedSeq, setLoadedSeq] = useState(0);
  const [immersive, setImmersive] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const isTouch = useMemo(() => window.matchMedia('(pointer: coarse)').matches, []);
  // path が URL なら、ファイルではなくそのページを開く
  const isUrl = isViewUrl(path);

  useEffect(() => {
    void loadEvents(sessionId);
    return retainEvents(sessionId);
  }, [sessionId]);

  useEffect(() => {
    let alive = true;
    setError(null);
    if (isUrl) {
      setInfo(null);
      return;
    }
    api.fileInfo(sessionId, path).then(
      (i) => {
        if (!alive) return;
        setInfo(i);
        setLoadedSeq(session?.lastSeq ?? 0);
      },
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, path, nonce]);

  // イベントが届くたびに全部を見直さないよう、前回見たところより後ろ（かつ読み込みより後）だけを見る。一度見つけたら変わらない
  const scan = useRef({ key: '', len: 0, hit: false });
  const changed = useMemo(() => {
    if (!info || !events) return false;
    const c = scan.current;
    const key = JSON.stringify([info.path, loadedSeq, cwd]);
    if (c.key !== key || events.length < c.len) scan.current = { key, len: 0, hit: false };
    const cur = scan.current;
    for (let i = events.length - 1; !cur.hit && i >= cur.len && events[i].seq > loadedSeq; i--) {
      const e = events[i];
      if (e.type === 'tool' && e.state === 'done' && (e.paths ?? []).some((p) => samePath(p, info.path, cwd))) cur.hit = true;
    }
    cur.len = events.length;
    return cur.hit;
  }, [events, info, loadedSeq, cwd]);

  const fullscreen = () => {
    const el = box.current as FsElement | null;
    if (!el) return;
    if (el.requestFullscreen && document.fullscreenEnabled) void el.requestFullscreen().catch(() => setImmersive(true));
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    // iPhone の Safari は要素の全画面表示ができないので、画面いっぱいに広げる
    else setImmersive(true);
  };

  const shown = isUrl ? path : (info?.path ?? displayPath(path, cwd));
  const url = info && !isUrl ? fileUrl(sessionId, info.path) : undefined;
  // ブラウザ単体では整形できないファイルを別タブでもビュワーで開く
  const product = info && productFormat(info.path);
  const tabUrl = isUrl ? path : info && url ? (product || info.kind === 'markdown' || info.kind === 'text' ? standaloneViewerUrl(sessionId, info.path) : url) : undefined;

  const controls = (
    <>
      <button className="btn btn-ghost btn-icon-sm" aria-label={changed ? '再読み込み（更新あり）' : '再読み込み'} data-hover={changed ? '再読み込み（ファイルが更新されています）' : '再読み込み'} onClick={() => setNonce((n) => n + 1)} style={{ position: 'relative' }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
        </svg>
        {changed && <span className="viewer-dot" aria-hidden="true" />}
      </button>
      {(isUrl || product || (info && (info.kind === 'html' || info.kind === 'pdf' || info.kind === 'image' || info.kind === 'media'))) && (
        <button className="btn btn-ghost btn-icon-sm" aria-label="全画面" data-hover="全画面" onClick={fullscreen}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" />
          </svg>
        </button>
      )}
      {url && info && (
        // 表示の中身ではなく、元のファイルをそのまま保存する（Hub が元のファイル名で Content-Disposition: attachment を付ける）
        <a className="btn btn-ghost btn-icon-sm" href={downloadUrl(url)} download={baseName(info.path)} aria-label="ダウンロード" data-hover="ダウンロード">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />
          </svg>
        </a>
      )}
      {/* URL のページは、iPad でも新しいタブで開けるようにする（http のページは、この画面の中に出せないことがある） */}
      {!standalone && tabUrl && (isUrl || !isTouch) && (
        <a className="btn btn-ghost btn-icon-sm" href={tabUrl} target="_blank" rel="noopener noreferrer" aria-label="新しいタブで開く" data-hover={onPopOut ? '新しいタブで開く（このペインは閉じる）' : '新しいタブで開く'} onClick={(e) => openTab(e, sessionId, tabUrl, onPopOut)}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
          </svg>
        </a>
      )}
    </>
  );

  return (
    <div className="viewer" style={{ flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {headerTarget === undefined ? (
        <header className="viewer-head" draggable={!!onHeadDragStart} onDragStart={onHeadDragStart}>
          {lead}
          <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <h2 className="ellipsis mono" style={{ fontSize: 12.5, fontWeight: 600 }} data-hover={shown}>{shown}</h2>
            {session && (
              <span className="ellipsis muted" style={{ fontSize: 11 }}>
                {session.folderName}
                {info ? ` · ${sizeLabel(info.size)}` : isUrl ? ' · ページ' : ''}
              </span>
            )}
          </div>
          {controls}
          {trail}
        </header>
      ) : headerTarget && createPortal(controls, headerTarget)}
      <div ref={box} className={immersive ? 'viewer-body viewer-immersive' : 'viewer-body'}>
        {isUrl ? <UrlBody sessionId={sessionId} url={path} nonce={nonce} onPopOut={onPopOut} /> : error ? <div className="empty">ファイルを開けません: {error}</div> : info ? <Body sessionId={sessionId} info={info} nonce={nonce} onPopOut={onPopOut} /> : <div className="empty">読み込み中…</div>}
        {immersive && (
          <button className="btn btn-icon viewer-exit" aria-label="全画面を終了" onClick={() => setImmersive(false)}>
            <IconClose size={18} />
          </button>
        )}
      </div>
    </div>
  );
}
