// イベントループの止まりの見張り（stall-watch.ts）と、DB の遅い文の記録（AP-1G11）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/db.ts';
import { describeStall, markWork, marksBetween, noteSync, SLOW_SYNC_MS, startStallWatch } from '../src/stall-watch.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function busy(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    /* ループを止める */
  }
}

describe('止まりの見張り', () => {
  it('止まっていた間に始まった処理の名前と CPU 時間を WARN に書く', async () => {
    const warns: string[] = [];
    const stop = startStallWatch({ tickMs: 20, stallMs: 300, warn: (l) => warns.push(l) });
    try {
      await new Promise((r) => setTimeout(r, 60));
      markWork('テストの重い処理');
      busy(600);
      await new Promise((r) => setTimeout(r, 60));
    } finally {
      stop();
    }
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/^\[hub\] イベントループが止まりました: \d+ms（CPU \d+ms/);
    expect(warns[0]).toContain('テストの重い処理');
    const gap = Number(/止まりました: (\d+)ms/.exec(warns[0]!)![1]);
    expect(gap).toBeGreaterThanOrEqual(500);
    // 計算で止めたので CPU 時間も止まりと同じくらいある
    const cpu = Number(/CPU (\d+)ms/.exec(warns[0]!)![1]);
    expect(cpu).toBeGreaterThanOrEqual(300);
  });

  it('止まらなければ何も書かない', async () => {
    const warns: string[] = [];
    const stop = startStallWatch({ tickMs: 20, stallMs: 300, warn: (l) => warns.push(l) });
    await new Promise((r) => setTimeout(r, 150));
    stop();
    expect(warns).toEqual([]);
  });

  it('文には、その間に始まった処理だけを古い順に並べる', () => {
    const t = performance.now();
    markWork('前の処理');
    const from = performance.now();
    markWork('A');
    markWork('B', 0);
    const marks = marksBetween(from, performance.now()).map((m) => m.label);
    expect(marks.slice(-2)).toEqual(['A', 'B']);
    expect(marks).not.toContain('前の処理');
    const text = describeStall({ gapMs: 2500, cpuMs: 12, gcMs: 0, wallMs: 2500, marks: [{ at: t + 5, label: 'DB overviewEvents', ms: 2400 }], start: t });
    expect(text).toBe('[hub] イベントループが止まりました: 2500ms（CPU 12ms、この間に始まった処理: DB overviewEvents 2400ms @5ms）');
    // 実時間が大きくずれるのは PC の一時停止など
    expect(describeStall({ gapMs: 2500, cpuMs: 0, gcMs: 30, wallMs: 9000, marks: [], start: t })).toBe(
      '[hub] イベントループが止まりました: 2500ms（CPU 0ms、GC 30ms、実時間 9000ms、この間に始まった処理: （記録なし））',
    );
  });

  it('遅い同期処理は SLOW_SYNC_MS 以上だけ WARN に書く', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteSync('DB 速い文', SLOW_SYNC_MS - 1);
    expect(warn).not.toHaveBeenCalled();
    noteSync('DB 遅い文', SLOW_SYNC_MS + 50, () => '3 行');
    expect(warn).toHaveBeenCalledWith(`[hub] 遅い同期処理: DB 遅い文 ${SLOW_SYNC_MS + 50}ms（3 行）`);
  });
});

describe('DB の文の計測', () => {
  it('計測を挟んでも読み書きと途中で止めた iterate は今までどおり動く', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-stall-'));
    const store = new Store(path.join(dir, 'hub.db'));
    try {
      for (let seq = 1; seq <= 5; seq++) {
        store.insertEvent({ type: 'message', sessionId: 's1', seq, at: new Date().toISOString(), messageId: `m${seq}`, role: 'user', text: `t${seq}` } as never);
      }
      expect(store.maxSeq('s1')).toBe(5);
      expect(store.eventsAfter('s1', 2).map((e) => e.seq)).toEqual([3, 4, 5]);
      const first: number[] = [];
      for (const e of store.overviewEvents('s1')) {
        first.push(e.seq);
        if (first.length === 2) break;
      }
      expect(first).toEqual([5, 4]);
      store.setCacheValue('k', 'v');
      expect(store.cacheValue('k')).toBe('v');
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
