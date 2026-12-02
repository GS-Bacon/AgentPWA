// 入力欄の @ID（aidb のレコードの参照）: 文への差し込みと、Ctrl+クリックで入る先の決め方。データは架空のもの。
import { describe, expect, it } from 'vitest';
import type { AidbDescribe, HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { collectionOfId, insertRefText, prefixesOf, refTargetFor, registerComposer } from '../src/lib/aidbRefs.ts';

describe('insertRefText', () => {
  it('カーソルの位置に入れ、前後に空白を足す', () => {
    expect(insertRefText('これを見て', 0, ['TD-1'])).toEqual({ text: '@TD-1 これを見て', caret: 6, added: ['TD-1'] });
    expect(insertRefText('これを見て', 5, ['TD-1'])).toEqual({ text: 'これを見て @TD-1 ', caret: 12, added: ['TD-1'] });
    expect(insertRefText('A と B', 2, ['TD-1', 'PT-2'])).toEqual({ text: 'A @TD-1 @PT-2 と B', caret: 14, added: ['TD-1', 'PT-2'] });
  });

  it('もう入っている ID は入れない（似た ID は別のもの）', () => {
    expect(insertRefText('@TD-1 を見て', 8, ['TD-1'])).toEqual({ text: '@TD-1 を見て', caret: 8, added: [] });
    expect(insertRefText('@TD-12 を見て', 9, ['TD-1']).added).toEqual(['TD-1']);
    expect(insertRefText('＠TD-1', 5, ['TD-1', 'TD-2']).text).toBe('＠TD-1 @TD-2 ');
  });

  it('範囲の外の位置は端にそろえる', () => {
    expect(insertRefText('abc', 99, ['X-1']).text).toBe('abc @X-1 ');
    expect(insertRefText('', -1, ['X-1']).text).toBe('@X-1 ');
  });
});

describe('接頭辞とコレクション', () => {
  const d = {
    db: 'demo',
    meta_fields: [],
    collections: [
      { name: 'todo', prefix: 'TD', count: 0, human_create: true, human_delete: true, fields: {} },
      { name: 'part', prefix: 'PT', count: 0, human_create: true, human_delete: true, fields: {} },
    ],
  } as AidbDescribe;
  it('ID の接頭辞からコレクションを決める（どのコレクションでも）', () => {
    expect(collectionOfId(d, 'PT-0010')?.name).toBe('part');
    expect(collectionOfId(d, 'TD-1')?.name).toBe('todo');
    expect(collectionOfId(d, 'XX-1')).toBeUndefined();
    expect([...prefixesOf(d)]).toEqual(['TD', 'PT']);
  });
});

describe('refTargetFor', () => {
  const info = { aidb: { links: [{ path: 'C:/work/p', db: 'demo' }], dbs: [] } } as unknown as HubInfo;
  const s = (id: string, cwd: string, archived = false) => ({ id, cwd, archived, title: id }) as SessionSummary;
  const sessions = { a: s('a', 'C:/work/p'), b: s('b', 'C:/work/other'), c: s('c', 'C:/work/p'), d: s('d', 'C:/work/p', true) };

  it('同じ DB のプロジェクトのセッションのうち、最後に入力欄を触ったもの。関係のないセッションは飛ばす', () => {
    const ra = registerComposer('a', () => []);
    const rb = registerComposer('b', () => []);
    const rc = registerComposer('c', () => []);
    const rd = registerComposer('d', () => []);
    try {
      ra.touch();
      expect(refTargetFor('demo', info, sessions)).toBe('a');
      // 最後に触ったのが関係のないプロジェクトでも、関係のあるもののうち最後に触ったものへ
      rb.touch();
      expect(refTargetFor('demo', info, sessions)).toBe('a');
      rc.touch();
      expect(refTargetFor('demo', info, sessions)).toBe('c');
      // アーカイブしたセッションには入れない
      rd.touch();
      expect(refTargetFor('demo', info, sessions)).toBe('c');
      // 入力欄が出ていなければ入れない
      rc.unregister();
      expect(refTargetFor('demo', info, sessions)).toBe('a');
      ra.unregister();
      expect(refTargetFor('demo', info, sessions)).toBeNull();
    } finally {
      for (const r of [ra, rb, rc, rd]) r.unregister();
    }
  });
});
