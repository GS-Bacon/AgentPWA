// 入力欄の @ID（aidb のレコードの参照）: 文への差し込みと、Ctrl+クリックで入る先の決め方。データは架空のもの。
import { describe, expect, it } from 'vitest';
import type { AidbDescribe, HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { collectionOfId, insertRefText, isRefId, prefixesOf, refDbCandidates, refIdRanges, refTargetFor, registerComposer } from '../src/lib/aidbRefs.ts';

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

describe('会話の中の Todo の番号', () => {
  const P = new Set(['T', 'AP']);

  it('@ の有無にかかわらず、接頭辞の合う番号を見つける', () => {
    expect(refIdRanges('T-1S7Q と @AP-7C4B を見て', P)).toEqual([
      { id: 'T-1S7Q', start: 0, end: 6 },
      { id: 'AP-7C4B', start: 9, end: 17 },
    ]);
    expect(refIdRanges('（T-XSJ1）、T-ABCD。', P).map((r) => r.id)).toEqual(['T-XSJ1', 'T-ABCD']);
  });

  it('知らない接頭辞・短い番号・パスやメールの一部は番号にしない', () => {
    expect(refIdRanges('X-1S7Q', P)).toEqual([]);
    expect(refIdRanges('T-800 と T-12', P)).toEqual([]);
    expect(refIdRanges('jobs/T-1S7Q/render.png', P)).toEqual([]);
    expect(refIdRanges('T-1S7Q.png と T-1S7Q-old', P)).toEqual([]);
    expect(refIdRanges('a@T-1S7Q', P)).toEqual([]);
    expect(refIdRanges('AT-1S7Q', P)).toEqual([]);
  });

  it('文末の句点の前の番号は見つける', () => {
    expect(refIdRanges('T-1S7Q.', P).map((r) => r.id)).toEqual(['T-1S7Q']);
  });

  it('番号だけの文字か', () => {
    expect(isRefId(' T-1S7Q ', P)).toBe('T-1S7Q');
    expect(isRefId('@AP-7C4B', P)).toBe('AP-7C4B');
    expect(isRefId('T-1S7Q を', P)).toBeNull();
    expect(isRefId('src/a.ts', P)).toBeNull();
  });

  it('探す DB の順: 渡された DB → セッションの DB → ほかの結び付いた DB（接頭辞の合うものだけ）', () => {
    const info = { aidb: { links: [{ path: 'C:\a', db: 'aicad' }, { path: 'C:\b', db: 'agentpwa' }, { path: 'C:\c', db: 'jobs' }], dbs: [] } } as unknown as HubInfo;
    const d = (prefixes: string[]) => ({ db: '', meta_fields: [], collections: prefixes.map((p) => ({ name: p, prefix: p, count: 0, human_create: true, human_delete: true, fields: {} })) }) as unknown as AidbDescribe;
    const ds: Record<string, AidbDescribe | undefined> = { aicad: d(['T']), agentpwa: d(['AP', 'CM']), jobs: d(['T']) };
    expect(refDbCandidates('T-1S7Q', info, 'jobs', undefined, (x) => ds[x])).toEqual(['jobs', 'aicad']);
    expect(refDbCandidates('T-1S7Q', info, 'agentpwa', undefined, (x) => ds[x])).toEqual(['aicad', 'jobs']);
    expect(refDbCandidates('AP-7C4B', info, undefined, 'agentpwa', (x) => ds[x])).toEqual(['agentpwa']);
    // describe が読めていない DB は候補に残す。結び付いていない DB は除く
    expect(refDbCandidates('T-1S7Q', info, 'other', undefined, (x) => (x === 'jobs' ? undefined : ds[x]))).toEqual(['aicad', 'jobs']);
  });
});
