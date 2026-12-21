// マウスを載せたときに出す小さな枠（.hover-card）。iPad の Safari は title のツールチップを出さないので、title の代わりにこれを使う。
//
// - 文字だけでよいとき: 要素に data-hover="出す文字"（改行は \n）を付ける。App に置いた <HoverCardHost /> が、
//   マウス・ペンを載せて少し待つと出す。キーボードで移ったとき（:focus-visible）はすぐ出す。タッチでは出さない。
//   読み上げには出ないので、アイコンだけのボタンには別に aria-label を付ける。
// - 中身を作り込みたいとき（ペインの見出しなど）: useHoverAnchor と <HoverCard> を使う。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** 載せてから出すまでの時間 */
export const HOVER_DELAY_MS = 350;

/** anchor（載せた要素の位置）の下に出す枠。下に収まらなければ上に出し、左右は画面からはみ出さないようにずらす */
export function HoverCard({ anchor, children }: { anchor: DOMRect; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = anchor.bottom + 4;
    const top = below + r.height > window.innerHeight - 8 && anchor.top - 4 - r.height >= 8 ? anchor.top - 4 - r.height : below;
    setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - r.width - 8)), top });
  }, [anchor]);
  return createPortal(
    <div ref={ref} className="hover-card" role="tooltip" style={pos}>
      {children}
    </div>,
    document.body,
  );
}

/** 出している間にスクロール・リサイズ・ほかのウィンドウへの切り替えがあれば消す */
function useHideOnMove(active: boolean, hide: () => void): void {
  useEffect(() => {
    if (!active) return;
    window.addEventListener('resize', hide);
    window.addEventListener('blur', hide);
    document.addEventListener('scroll', hide, true);
    return () => {
      window.removeEventListener('resize', hide);
      window.removeEventListener('blur', hide);
      document.removeEventListener('scroll', hide, true);
    };
  }, [active, hide]);
}

/**
 * 要素に載せたら少し待って anchor（位置）を返す。handlers を要素に渡し、anchor があれば <HoverCard> を出す。
 * 押す・ドラッグを始める・離れると消す。
 */
export function useHoverAnchor<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const hideRef = useRef(() => {
    cancel();
    setAnchor(null);
  });
  const hide = hideRef.current;
  useEffect(() => cancel, []);
  useHideOnMove(anchor !== null, hide);
  const handlers = {
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType === 'touch') return;
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        if (ref.current) setAnchor(ref.current.getBoundingClientRect());
      }, HOVER_DELAY_MS);
    },
    onPointerLeave: hide,
    onPointerDown: hide,
    onDragStart: hide,
  };
  return { ref, anchor, handlers };
}

interface Shown {
  el: Element;
  rect: DOMRect;
  text: string;
}

/** data-hover の付いた要素に載せたとき（キーボードで移ったとき）に枠を出す。App に1つだけ置く */
export function HoverCardHost() {
  const [shown, setShown] = useState<Shown | null>(null);
  const shownRef = useRef<Shown | null>(null);
  shownRef.current = shown;
  const hideRef = useRef<() => void>(() => {});
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 待っている（または出している）要素 */
    let target: Element | null = null;
    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const hide = () => {
      cancel();
      target = null;
      if (shownRef.current) setShown(null);
    };
    hideRef.current = hide;
    const show = (el: Element) => {
      const text = el.getAttribute('data-hover');
      if (!text || !el.isConnected) return;
      setShown({ el, rect: el.getBoundingClientRect(), text });
    };
    const hoverTarget = (node: EventTarget | null): Element | null => (node instanceof Element ? node.closest('[data-hover]') : null);
    const onOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const el = hoverTarget(e.target);
      if (el === target) return;
      hide();
      if (!el) return;
      target = el;
      timer = setTimeout(() => {
        timer = null;
        show(el);
      }, HOVER_DELAY_MS);
    };
    const onOut = (e: PointerEvent) => {
      // ウィンドウの外へ出たとき
      if (!e.relatedTarget) hide();
    };
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || !t.matches(':focus-visible')) return;
      const el = hoverTarget(t);
      if (!el) return;
      hide();
      target = el;
      show(el);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerout', onOut);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('dragstart', hide, true);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', hide);
    document.addEventListener('keydown', onKey, true);
    return () => {
      cancel();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerout', onOut);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('dragstart', hide, true);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  const hide = useRef(() => hideRef.current()).current;
  useHideOnMove(shown !== null, hide);
  // 自動命名などで、ポインターを動かさないまま表示中の説明が変わることがある。
  const el = shown?.el;
  useLayoutEffect(() => {
    if (!el) return;
    const observer = new MutationObserver(() => {
      const text = el.getAttribute('data-hover');
      if (!text || !el.isConnected) hide();
      else setShown({ el, rect: el.getBoundingClientRect(), text });
    });
    observer.observe(el, { attributes: true, attributeFilter: ['data-hover'] });
    return () => observer.disconnect();
  }, [el, hide]);
  if (!shown) return null;
  return (
    <HoverCard anchor={shown.rect}>
      <div className="hover-card-text">{shown.text}</div>
    </HoverCard>
  );
}
