// ユーザーの画像だけを対象に、送信待ちと履歴で同じ操作を使う。
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { formatBytes } from '../lib/attachments.ts';
import { t } from '../lib/lang.ts';
import { useHoverAnchor } from './HoverCard.tsx';
import { IconBack, IconChevron, IconClose, IconFile } from './Icons.tsx';
import { useStore } from '../lib/store.ts';
import { previewQueue } from '../lib/previewQueue.ts';
import './chatImage.css';

const thumbnails = previewQueue();

/** 原寸は拡大時だけ保持する。画面外では縮小画像の URL も解放する。 */
function Thumbnail({ src, failed }: { src: string; failed: () => void }) {
  const ref = useRef<HTMLImageElement>(null);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const img = ref.current;
    if (!img) return;
    if (!window.createImageBitmap || !window.IntersectionObserver) { setUrl(src); return; }
    let release: (() => void) | undefined;
    const observer = new IntersectionObserver(entries => {
      if (!entries.at(-1)?.isIntersecting) {
        release?.();
        release = undefined;
        setUrl(undefined);
        return;
      }
      // Hub で縮小済みの画像はブラウザで再変換しない。
      if (src.endsWith('?thumb=1')) { setUrl(src); return; }
      if (release) return;
      const controller = new AbortController();
      const { signal } = controller;
      let objectUrl: string | undefined;
      const cancel = thumbnails(done => {
        void (async () => {
          const response = await fetch(src, { signal, mode: 'same-origin' });
          if (!response.ok) throw new Error();
          const blob = await response.blob();
          if (signal.aborted) return;
          const bmp = await createImageBitmap(blob);
          try {
            if (signal.aborted) return;
            const canvas = document.createElement('canvas');
            canvas.width = 160;
            canvas.height = 96;
            const scale = Math.max(160 / bmp.width, 96 / bmp.height);
            const w = bmp.width * scale, h = bmp.height * scale;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error();
            ctx.drawImage(bmp, (160 - w) / 2, (96 - h) / 2, w, h);
            const small = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
            if (signal.aborted) return;
            if (!small) { setUrl(src); return; }
            objectUrl = URL.createObjectURL(small);
            setUrl(objectUrl);
          } finally { bmp.close(); }
        })().catch(() => { if (!signal.aborted) setUrl(src); }).finally(done);
        return () => controller.abort();
      });
      release = () => {
        controller.abort();
        cancel();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }, { rootMargin: '300px' });
    observer.observe(img);
    return () => { observer.disconnect(); release?.(); };
  }, [src]);
  return <img ref={ref} data-src={src} loading="lazy" decoding="async" draggable={false} src={url} alt="" onError={failed} />;
}

export interface ChatImage {
  src: string;
  name: string;
  size: number;
  caption?: string;
}

// 画面端ではカーソルの上に回し、左右にはみ出す分を内側に寄せる。
export function peekPosition(x: number, y: number, width: number, height: number) {
  const left = Math.max(8, Math.min(x - 100, width - 208));
  const below = y + 14;
  return { left, top: below + 158 <= height ? below : undefined, bottom: below + 158 > height ? height - y + 14 : undefined };
}

export function ChatThumbnail({ image, images }: { image: ChatImage; images: ChatImage[] }) {
  const { ref, handlers, anchor } = useHoverAnchor<HTMLButtonElement>();
  const mode = useStore(s => s.trafficMode);
  const small = (mode === 'saver' || mode === 'ultra') && image.src.startsWith('/api/sessions/');
  const src = small ? image.src + '?thumb=1' : image.src;
  const [broken, setBroken] = useState(false);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const mouse = useRef({ x: 0, y: 0 });
  const peek = useRef<HTMLImageElement>(null);
  function track(e: PointerEvent<HTMLButtonElement>) {
    mouse.current = { x: e.clientX, y: e.clientY };
    if (peek.current) {
      const { left, top, bottom } = peekPosition(e.clientX, e.clientY, innerWidth, innerHeight);
      peek.current.style.left = left + 'px';
      peek.current.style.top = top === undefined ? '' : top + 'px';
      peek.current.style.bottom = bottom === undefined ? '' : bottom + 'px';
    }
  }
  // 閉じたとき、静止中のマウスの下に戻った画像をすぐに開き直さない。
  const entered = useRef(false);
  const hide = () => { entered.current = false; handlers.onPointerLeave(); };
  useLayoutEffect(() => {
    if (!anchor) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); handlers.onPointerLeave(); }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [anchor, handlers.onPointerLeave]);
  useEffect(() => setBroken(false), [src]);
  if (broken && !small) return <span className="msg-attach-item"><IconFile size={14} /><span className="ellipsis">{image.name}</span></span>;
  return <>
    <button type="button" className="chat-thumb" ref={ref} aria-haspopup="dialog"
      aria-label={t(image.name + ' を拡大', 'Enlarge ' + image.name)}
      onPointerMove={e => {
        if (e.pointerType !== 'mouse' || e.buttons) return;
        track(e);
        if (!entered.current) { entered.current = true; handlers.onPointerEnter(e); }
      }}
      onPointerDown={hide} onPointerLeave={hide} onPointerCancel={hide}
      onClick={e => { hide(); setPane(e.currentTarget.closest<HTMLElement>('.session-drop')); }}>
      {broken ? <IconFile size={20} /> : <Thumbnail key={src} src={src} failed={() => setBroken(true)} />}
      <span className="chat-thumb-info">
        <span className="ellipsis">{image.name}</span>
        <span className="muted">{formatBytes(image.size)}</span>
      </span>
    </button>
    {anchor && !broken && !pane && createPortal(<img ref={peek} className="chat-peek" alt="" src={src}
      style={peekPosition(mouse.current.x, mouse.current.y, innerWidth, innerHeight)} />, document.body)}
    {pane && createPortal(<ImageOverlay images={images} first={image} close={() => {
      setPane(null);
      ref.current?.focus({ preventScroll: true });
    }} />, pane)}
  </>;
}

function ImageOverlay({ images, first, close }: { images: ChatImage[]; first: ChatImage; close: () => void }) {
  const [selected, select] = useState(first.src);
  const index = Math.max(0, images.findIndex(i => i.src === selected));
  const image = images[index];
  const [full, setFull] = useState(false);
  const [fit, setFit] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const zoom = useRef<HTMLButtonElement>(null);
  const center = useRef({ x: .5, y: .5 });
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const moved = useRef(false);
  function move(step: number) {
    center.current = { x: .5, y: .5 };
    select(images[(index + step + images.length) % images.length].src);
  }
  function toggle(x = .5, y = .5) {
    center.current = { x, y };
    setFit(false);
    setFull(!full);
  }
  function align() {
    const view = stage.current!, button = zoom.current!;
    view.scrollLeft = full ? button.offsetWidth * center.current.x - view.clientWidth / 2 : 0;
    view.scrollTop = full ? button.offsetHeight * center.current.y - view.clientHeight / 2 : 0;
  }
  useLayoutEffect(() => {
    const el = dialog.current!;
    // ペイン内ではほかの会話も操作可能。原寸だけを最前面に出す。
    if (full) el.showModal();
    else el.show();
    zoom.current?.focus({ preventScroll: true });
    return () => el.close();
  }, [full]);
  useLayoutEffect(align, [full, fit, image.src]);

  const paneLabel = t('ペイン幅', 'Pane width');
  const fullLabel = t('フルサイズ', 'Full size');
  return <dialog ref={dialog} role="dialog" aria-label={image.name}
    className={'chat-zoom' + (full ? ' chat-full' : '') + (fit ? ' chat-fit' : '')}
    onCancel={e => { e.preventDefault(); full ? toggle() : close(); }}
    onKeyDown={e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        full ? toggle() : close();
      } else if (!full && images.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        move(e.key === 'ArrowLeft' ? -1 : 1);
      }
    }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="chat-zoom-box">
      <div ref={stage} className="chat-stage">
        <button type="button" ref={zoom} aria-label={full ? paneLabel : fullLabel}
          onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0) return;
            moved.current = false;
            if (!full || fit || e.pointerType === 'touch') return;
            const view = stage.current!;
            drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            const dx = e.clientX - d.x, dy = e.clientY - d.y;
            if (!moved.current && Math.hypot(dx, dy) < 5) return;
            moved.current = true;
            stage.current!.scrollTo(d.left - dx, d.top - dy);
          }}
          onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null; }}
          onClick={e => {
            if (e.detail && moved.current) return;
            if (!e.detail || full) return toggle();
            const bounds = e.currentTarget.getBoundingClientRect();
            toggle((e.clientX - bounds.left) / bounds.width, (e.clientY - bounds.top) / bounds.height);
          }}>
          <img src={image.src} draggable={false} alt={image.name} onLoad={align} />
        </button>
      </div>
      <div className="chat-zoom-bar">
        {full && <button type="button" className="btn btn-ghost" onClick={() => toggle()}><IconBack />{paneLabel}</button>}
        <span className="ellipsis" data-hover={image.name}>{image.name}</span>
        {images.length > 1 && <>
          <button type="button" className="btn btn-icon" aria-label={t('前の画像', 'Previous image')} onClick={() => move(-1)}><IconBack /></button>
          <span>{index + 1} / {images.length}</span>
          <button type="button" className="btn btn-icon" aria-label={t('次の画像', 'Next image')} onClick={() => move(1)}><IconChevron /></button>
        </>}
        <button type="button" className="btn btn-accent" onClick={() => full ? setFit(!fit) : toggle()}>
          {!full ? fullLabel : fit ? t('原寸に戻す', 'Actual size') : t('画面に収める', 'Fit to screen')}
        </button>
        <button type="button" className="btn btn-icon" aria-label={t('閉じる', 'Close')} onClick={close}><IconClose size={18} /></button>
      </div>
      {image.caption && <div className="chat-caption">{image.caption}</div>}
    </div>
  </dialog>;
}
