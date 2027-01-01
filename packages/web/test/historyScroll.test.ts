import { afterEach, expect, it, vi } from 'vitest';
import { captureHistoryPosition, watchHistoryStart } from '../src/lib/historyScroll.ts';

afterEach(() => { vi.unstubAllGlobals(); });

it('開いたときも上にスクロールしたときも、表示中のペインの先頭が近ければ読む', () => {
  const root = { clientHeight: 640, scrollTop: 0, scrollHeight: 640 };
  const marker = {} as HTMLElement;
  const load = vi.fn();
  const disconnect = vi.fn();
  let notify!: (...visible: boolean[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback, options: IntersectionObserverInit) {
      expect(options.root).toBe(root);
      expect(options.rootMargin).toMatch(/^[1-9]\d*px 0px 0px/);
      notify = (...visible) => cb(visible.map((isIntersecting) => ({ isIntersecting } as IntersectionObserverEntry)), this as unknown as IntersectionObserver);
    }
    observe(target: Element) { expect(target).toBe(marker); }
    disconnect = disconnect;
  });
  const stop = watchHistoryStart(root as HTMLElement, marker, load);
  notify(true);
  expect(load).toHaveBeenCalledTimes(1);
  root.scrollHeight = 2400;
  notify(true, false);
  expect(load).toHaveBeenCalledTimes(1);
  notify(true);
  expect(load).toHaveBeenCalledTimes(2);
  root.clientHeight = 0;
  notify(true);
  expect(load).toHaveBeenCalledTimes(2);
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
});

it('取得中に新着が届き、さらにスクロールしても、上に追加された分だけ位置を補正する', () => {
  const root = {
    scrollTop: 150, scrollHeight: 900, contains: () => true,
    getBoundingClientRect: () => ({ top: 30 }),
  };
  let y = 140;
  const row = { getBoundingClientRect: () => ({ top: y - root.scrollTop + 30, bottom: y - root.scrollTop + 90 }) };
  const marker = { nextElementSibling: { getBoundingClientRect: () => ({ bottom: -20 }), nextElementSibling: row } };
  const restore = captureHistoryPosition(root as unknown as HTMLElement, marker as unknown as HTMLElement);
  root.scrollTop = 100;
  y += 400;
  root.scrollHeight += 400 + 70;
  restore();
  expect(root.scrollTop).toBe(500);
});

it('折りたたみで基準の行が消えたときは高さの差を使う', () => {
  const root = { scrollTop: 10, scrollHeight: 800, contains: () => false, getBoundingClientRect: () => ({ top: 0 }) };
  const marker = { nextElementSibling: { getBoundingClientRect: () => ({ top: 20, bottom: 70 }) } };
  const restore = captureHistoryPosition(root as unknown as HTMLElement, marker as unknown as HTMLElement);
  root.scrollHeight += 300;
  restore();
  expect(root.scrollTop).toBe(310);
});

it('ページ境界の行がまとまった場合は次の行を使い、末尾の伸びを含めない', () => {
  let y = 300;
  const root = {
    scrollTop: 180, scrollHeight: 12000, contains: (el: Element) => el === next,
    getBoundingClientRect: () => ({ top: 30 }),
  };
  const next = { getBoundingClientRect: () => ({ top: y - root.scrollTop + 30, bottom: y - root.scrollTop + 130 }) };
  const row = { nextElementSibling: next, getBoundingClientRect: () => ({ top: -10, bottom: 150 }) };
  const restore = captureHistoryPosition(root as unknown as HTMLElement, { nextElementSibling: row } as unknown as HTMLElement);
  root.scrollTop = 120;
  root.scrollHeight += 2100;
  y += 1800;
  restore();
  expect(root.scrollTop).toBe(1920);
});
