import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Item } from '../lib/transcript.ts';

type Scroller = RefObject<HTMLDivElement | null>;
const groupSize = 32;

/** 先頭に履歴を足しても表示中の組のキーを変えない。 */
export function groups(items: Item[], boundary?: string) {
  const index = boundary ? items.findIndex(item => item.key === boundary) : -1;
  const prefix = index > 0 ? index % groupSize : 0;
  const parts: Item[][] = [];
  if (prefix) parts.push(items.slice(0, prefix));
  for (let i = prefix; i < items.length; i += groupSize) parts.push(items.slice(i, i + groupSize));
  return parts;
}

/** 読んでいる箇所の前後だけを描画し、離れた組には実測した高さを残す。 */
function Group({ rows, pin, scroller, render }: {
  rows: Item[]; pin: boolean; scroller: Scroller; render: (item: Item) => ReactNode;
}) {
  const element = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  const above = useRef(0);
  const [near, setNear] = useState(pin);
  const visible = near || pin;
  useEffect(() => {
    const root = scroller.current;
    const el = element.current;
    if (!root || !el || pin) return;
    if (!window.IntersectionObserver) { setNear(true); return; }
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (!entry || !root.clientHeight) return;
      if (!entry.isIntersecting && (el.contains(document.activeElement) || el.querySelector('details[open]'))) return;
      const rect = el.getBoundingClientRect();
      if (entry.isIntersecting && !near && rect.bottom <= root.getBoundingClientRect().top) above.current = rect.height;
      if (!entry.isIntersecting && near) height.current = rect.height;
      setNear(entry.isIntersecting);
    }, { root, rootMargin: '800px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller, pin, near]);
  useLayoutEffect(() => {
    if (pin) setNear(true);
    const root = scroller.current;
    if (visible && above.current && root && element.current) {
      root.scrollTop += element.current.getBoundingClientRect().height - above.current;
      above.current = 0;
    }
  }, [visible, pin, scroller]);
  return <div className="transcript transcript-group" ref={element} data-placeholder={visible ? undefined : ''}
    style={visible ? undefined : { height: height.current || rows.length * 72 }}>
    {visible && rows.map(render)}
  </div>;
}

export function TranscriptWindow({ items, scroller, answerKey, jumpKey, anchorPositions, render }: {
  items: Item[]; scroller: Scroller; answerKey?: string; jumpKey?: string; render: (item: Item) => ReactNode;
  anchorPositions?: ReadonlyMap<string, number>;
}) {
  const boundary = useRef<string | undefined>(undefined);
  const parts = useMemo(() => groups(items, boundary.current), [items]);
  useLayoutEffect(() => {
    boundary.current = parts.find(part => part.length === groupSize)?.[0].key;
  }, [parts]);
  return parts.map((rows, index) => {
    // 履歴追加で組が変わっても、位置を戻す発言は計測前に描画しておく。
    const pin = index >= parts.length - 2 || rows.some(it =>
      it.key === answerKey || it.key === jumpKey || anchorPositions?.has(it.key) ||
      (it.kind === 'question' && !it.resolved) || (it.kind === 'approval' && !it.decision));
    return <Group key={rows[0].key} rows={rows} pin={pin} scroller={scroller} render={render} />;
  });
}

/** 非表示ペインの履歴更新を止める。再表示時はストアの最新状態を読む。 */
export function usePaneVisible(scroller: Scroller) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let inView = true;
    const sync = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(entries => {
      inView = !!entries.at(-1)?.isIntersecting;
      sync();
    });
    observer.observe(el);
    document.addEventListener('visibilitychange', sync);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', sync); };
  }, [scroller]);
  return visible;
}
