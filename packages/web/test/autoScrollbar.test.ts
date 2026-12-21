import type { PointerEvent, UIEvent } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { autoScrollbar } from '../src/lib/autoScrollbar.ts';

function area() {
  const attrs = new Set<string>();
  const el = {
    clientWidth: 240,
    toggleAttribute: (name: string, on: boolean) => on ? attrs.add(name) : attrs.delete(name),
    removeAttribute: (name: string) => attrs.delete(name),
  } as unknown as HTMLElement;
  return {
    el, attrs,
    scroll: (target = el) => autoScrollbar.onScrollCapture({ currentTarget: el, target } as UIEvent<HTMLElement>),
    move: (offsetX: number, target = el) => autoScrollbar.onPointerMove({
      currentTarget: el, target, nativeEvent: { offsetX },
    } as PointerEvent<HTMLElement>),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('ペインごとに最後のスクロールから1秒で隠す', () => {
  const list = area(), chat = area();
  list.scroll();
  chat.scroll();
  vi.advanceTimersByTime(700);
  chat.scroll();
  vi.advanceTimersByTime(300);
  expect(list.attrs.has('data-scrolling')).toBe(false);
  expect(chat.attrs.has('data-scrolling')).toBe(true);
  vi.advanceTimersByTime(700);
  expect(chat.attrs.has('data-scrolling')).toBe(false);
});

it('内側の操作では外側を表示せず、右端を離れたらホバーを解除する', () => {
  const outer = area(), inner = area();
  outer.scroll(inner.el);
  outer.move(240, inner.el);
  expect(outer.attrs.size).toBe(0);
  outer.move(240);
  expect(outer.attrs.has('data-over-scrollbar')).toBe(true);
  outer.move(239);
  expect(outer.attrs.size).toBe(0);
  outer.move(241);
  autoScrollbar.onPointerLeave({ currentTarget: outer.el } as PointerEvent<HTMLElement>);
  expect(outer.attrs.size).toBe(0);
});
