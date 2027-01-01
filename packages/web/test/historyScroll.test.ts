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

it('一気に遡ったときは先頭の組の描画を待ち、離れたら監視を解除する', () => {
  let placeholder = true;
  const first = { hasAttribute: (name: string) => name === 'data-placeholder' && placeholder };
  const marker = { nextElementSibling: first } as unknown as HTMLElement;
  const load = vi.fn();
  const disconnect = vi.fn();
  let notify!: (visible: boolean) => void;
  let rendered!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback) {
      notify = isIntersecting => cb([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('MutationObserver', class {
    constructor(cb: () => void) { rendered = cb; }
    observe(target: Element) { expect(target).toBe(first); }
    disconnect = disconnect;
  });
  const stop = watchHistoryStart({ clientHeight: 640 } as HTMLElement, marker, load);
  notify(true);
  expect(load).not.toHaveBeenCalled();
  notify(false);
  expect(disconnect).toHaveBeenCalledOnce();
  notify(true);
  placeholder = false;
  rendered();
  expect(load).toHaveBeenCalledOnce();
  stop();
});

it('取得中に新着が届き、さらにスクロールしても、上に追加された分だけ位置を補正する', () => {
  const root = {
    scrollTop: 150, scrollHeight: 900, contains: () => true, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 30 }),
  };
  let y = 140;
  const row = { getBoundingClientRect: () => ({ top: y - root.scrollTop + 30, bottom: y - root.scrollTop + 90 }) };
  const marker = { nextElementSibling: { getBoundingClientRect: () => ({ bottom: -20 }), nextElementSibling: row } };
  const { restore } = captureHistoryPosition(root as unknown as HTMLElement, marker as unknown as HTMLElement);
  root.scrollTop = 100;
  y += 400;
  root.scrollHeight += 400 + 70;
  restore();
  expect(root.scrollTop).toBe(500);
});

it('折りたたみで基準の行が消えたときは高さの差を使う', () => {
  const root = { scrollTop: 10, scrollHeight: 800, contains: () => false, querySelectorAll: () => [], getBoundingClientRect: () => ({ top: 0 }) };
  const marker = { nextElementSibling: { getBoundingClientRect: () => ({ top: 20, bottom: 70 }) } };
  const { restore } = captureHistoryPosition(root as unknown as HTMLElement, marker as unknown as HTMLElement);
  root.scrollHeight += 300;
  restore();
  expect(root.scrollTop).toBe(310);
});

it.each([true, false])('組の作り直しで仮の高さが減っても発言の位置を保つ（境界の回答が残る %s）', (keepAnswer) => {
  const root = {
    scrollTop: 180, scrollHeight: 12000, contains: () => false,
    getBoundingClientRect: () => ({ top: 30 }),
    querySelectorAll: () => rows,
  };
  const message = (dataset: Record<string, string>, y: number) => ({
    dataset, getBoundingClientRect: () => ({ top: y - root.scrollTop + 30, bottom: y - root.scrollTop + 130 }),
  });
  let rows = [message({ historyKey: 'u1' }, 40), message({ answer: 'a2' }, 150), message({ historyKey: 'u3' }, 260)];
  const marker = { nextElementSibling: { getBoundingClientRect: () => ({ top: -110, bottom: 6000 }) } };
  const { positions, restore } = captureHistoryPosition(root as unknown as HTMLElement, marker as unknown as HTMLElement);
  expect([...positions.keys()]).toEqual(['a2', 'u3']);
  root.scrollTop = 120;
  root.scrollHeight = 10300;
  rows = [message({ answer: keepAnswer ? 'a2' : 'a0' }, 1950), message({ historyKey: 'u3' }, 2100)];
  restore();
  expect(root.scrollTop).toBe(keepAnswer ? 1920 : 1960);
});
