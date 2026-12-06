// 全部の読み直しをまとめる（lib/reloadScheduler.ts）: 続けて頼まれても 1 回、隠れているあいだは読まず、見えたら 1 回。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReloadScheduler } from '../src/lib/reloadScheduler.ts';

function fakeDoc() {
  const listeners = new Set<() => void>();
  return {
    hidden: false,
    addEventListener: (_t: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
    show() {
      this.hidden = false;
      for (const fn of listeners) fn();
    },
    listeners,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createReloadScheduler', () => {
  it('続けて頼まれても、最初から delay 後に 1 回だけ読む（通知が続いても延ばさない）', () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const s = createReloadScheduler(run, { delayMs: 500, doc: doc as unknown as Document });
    for (let i = 0; i < 10; i++) {
      s.request();
      vi.advanceTimersByTime(40);
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('隠れているあいだは読まず、見えたときに 1 回だけ読む', () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const s = createReloadScheduler(run, { delayMs: 500, doc: doc as unknown as Document });
    doc.hidden = true;
    for (let i = 0; i < 60; i++) {
      s.request();
      vi.advanceTimersByTime(60_000);
    }
    expect(run).not.toHaveBeenCalled();
    doc.show();
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledTimes(1);
    // 頼まれていなければ、見えても読まない
    doc.hidden = true;
    doc.show();
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('待っているあいだに隠れたら、見えたときに読む。dispose で取り消す', () => {
    const doc = fakeDoc();
    const run = vi.fn();
    const s = createReloadScheduler(run, { delayMs: 500, doc: doc as unknown as Document });
    s.request();
    doc.hidden = true;
    vi.advanceTimersByTime(500);
    expect(run).not.toHaveBeenCalled();
    doc.show();
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledTimes(1);
    s.request();
    s.dispose();
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(doc.listeners.size).toBe(0);
  });
});
