// 組み立て直した会話の項目の使い回し（lib/transcript.ts の reuseItems）
import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import { buildItems, reuseItems, transcriptSnapshot } from '../src/lib/transcript.ts';

const base = { sessionId: 's1', at: '' };
const evs: SessionEvent[] = [
  { ...base, seq: 1, type: 'message', messageId: 'u1', role: 'user', text: 'こんにちは' },
  { ...base, seq: 2, type: 'tool', toolId: 't1', name: 'Read', summary: 'a.ts', state: 'done', paths: ['a.ts'] },
  { ...base, seq: 3, type: 'message_delta', messageId: 'm1', text: 'は' },
] as SessionEvent[];

describe('会話の差分描画', () => {
  it.each([true, false])('折りたたみと本文の続きが全件の組み立てと一致する（実行中 %s）', running => {
    let events = evs;
    let prev = transcriptSnapshot(events, running);
    for (let i = 0; i < 5; i++) {
      events = [...events, { ...evs[2], seq: i + 4, text: '続き' } as SessionEvent];
      const next = transcriptSnapshot(events, running, prev);
      expect(next.items).toEqual(buildItems(events, { foldWork: { running } }));
      expect(next.items[0]).toBe(prev.items[0]);
      expect(next.subs).toBe(prev.subs);
      prev = next;
    }
    const done = [...events, { ...base, seq: 9, type: 'message', messageId: 'm1', role: 'assistant', text: '確定', phase: 'answer' } as SessionEvent];
    expect(transcriptSnapshot(done, running, prev).items).toEqual(buildItems(done, { foldWork: { running } }));
  });

  it('上限だけの通知では再描画せず、前置・巻き戻しでは表示を再計算する', () => {
    const prev = transcriptSnapshot(evs, false);
    const more = [...evs, { ...base, seq: 4, type: 'context', usedTokens: 200 } as SessionEvent];
    const next = transcriptSnapshot(more, false, prev);
    expect(next.items).toBe(prev.items);
    const before = [{ ...evs[0], seq: 0, messageId: 'older' } as SessionEvent, ...more];
    expect(transcriptSnapshot(before, false, next)).toEqual(transcriptSnapshot(before, false));
    const rewound = [...more, { ...base, seq: 5, type: 'rewound', messageId: 'u1' } as SessionEvent];
    expect(transcriptSnapshot(rewound, false, next)).toEqual(transcriptSnapshot(rewound, false));
  });
});

describe('reuseItems', () => {
  it('中身が同じ項目は前のオブジェクトを使い、変わった項目だけ新しくする', () => {
    const prev = buildItems(evs);
    const next = reuseItems(prev, buildItems([...evs, { ...base, seq: 4, type: 'message_delta', messageId: 'm1', text: 'い' } as SessionEvent]));
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).toBe(prev[1]);
    expect(next[2]).not.toBe(prev[2]);
    expect(next[2]).toMatchObject({ kind: 'assistant', text: 'はい' });
  });

  it('何も変わらなければ配列ごと前のものを返す', () => {
    const prev = buildItems(evs);
    expect(reuseItems(prev, buildItems(evs))).toBe(prev);
  });
});
