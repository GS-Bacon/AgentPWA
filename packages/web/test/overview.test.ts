import { it, expect } from 'vitest';
import { uniqueTodos, usageSnapshot } from '../src/lib/overview.ts';

it('同じ DB は一度だけ表示し、質問を先頭にする', () => {
  const a = { db: 'one', questions: 0 };
  const b = { db: 'two', questions: 1 };
  expect(uniqueTodos([a, b, b])).toEqual([b, a]);
  expect(uniqueTodos([])).toEqual([]);
});
it('リセット済みと未取得の利用率はゼロと区別する', () => {
  const u = { type: 'usage', label: '枠', resetsAt: new Date(1000).toISOString() } as const;
  expect(usageSnapshot(u, 0).percent).toBeUndefined();
  expect(usageSnapshot({ ...u, percent: 0 }, 999).percent).toBe(0);
  expect(usageSnapshot({ ...u, percent: 50 }, 1000)).toMatchObject({ expired: true, percent: undefined });
});
