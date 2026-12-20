// 並べ直す直前の表示位置を記録し、確定後のペイン本体をそこから新しい位置へ動かす。
import type { LayoutState } from '../lib/layout.ts';

type Landing = {
  find: (l: LayoutState) => string | undefined;
  from: DOMRect | null;
  highlight: boolean;
  at: number;
};

let pending: Landing[] = [];
const moving = new WeakMap<HTMLElement, Animation>();

function paneEl(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(id)}"]`);
}

/** 一覧から新しく開く場合、確定後の並びからペインを探す。 */
export function expectLanding(find: Landing['find'], from: DOMRect | null): void {
  pending = [{ find, from, highlight: true, at: performance.now() }];
}

/** 掴んだペインと間にあるペインを、ドラッグ中の表示位置から動かす。 */
export function expectPaneMove(layout: LayoutState, source: string): void {
  const at = performance.now();
  pending = layout.panes.map(({ id }) => ({
    find: () => id,
    from: paneEl(id)?.getBoundingClientRect() ?? null,
    highlight: id === source,
    at,
  }));
}

export function playLandings(layout: LayoutState): void {
  if (!pending.length) return;
  const list = pending;
  pending = [];
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const { find, from, highlight, at } of list) {
    if (performance.now() - at > 1000) continue;
    const id = find(layout);
    const el = id && paneEl(id);
    if (!el) continue;
    moving.get(el)?.cancel();
    const to = el.getBoundingClientRect();
    if (!reduce && from && to.width && to.height && !near(from, to)) {
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const transform = `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`;
      const motion = el.animate(
        [{ transformOrigin: '0 0', transform }, { transformOrigin: '0 0', transform: 'none' }],
        { duration: 200, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
      moving.set(el, motion);
      if (highlight) motion.onfinish = () => flash(el);
    } else if (highlight) flash(el);
  }
}

function near(a: DOMRect, b: DOMRect): boolean {
  return Math.abs(a.left - b.left) < 2 && Math.abs(a.top - b.top) < 2 && Math.abs(a.width - b.width) < 2 && Math.abs(a.height - b.height) < 2;
}

/** ペインの縁を光らせて、ゆっくり消す */
function flash(el: HTMLElement): void {
  const f = document.createElement('div');
  f.className = 'pane-flash';
  f.setAttribute('aria-hidden', 'true');
  el.appendChild(f);
  f.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 600, easing: 'ease-out' }).finished.then(
    () => f.remove(),
    () => f.remove(),
  );
}
