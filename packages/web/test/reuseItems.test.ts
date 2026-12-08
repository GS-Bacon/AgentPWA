// 組み立て直した会話の項目の使い回し（lib/transcript.ts の reuseItems）
import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import { buildItems, reuseItems } from '../src/lib/transcript.ts';

const base = { sessionId: 's1', at: '' };
const evs: SessionEvent[] = [
  { ...base, seq: 1, type: 'message', messageId: 'u1', role: 'user', text: 'こんにちは' },
  { ...base, seq: 2, type: 'tool', toolId: 't1', name: 'Read', summary: 'a.ts', state: 'done', paths: ['a.ts'] },
  { ...base, seq: 3, type: 'message_delta', messageId: 'm1', text: 'は' },
] as SessionEvent[];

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
