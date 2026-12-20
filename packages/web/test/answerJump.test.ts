import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import { buildItems, latestAnswerKey } from '../src/lib/transcript.ts';

const base = { sessionId: 's', at: '2026-12-20T00:00:00Z' };
const answer: SessionEvent = { ...base, seq: 1, type: 'message', role: 'assistant', messageId: 'a', text: '回答' };

describe('最新の回答へのジャンプ', () => {
  it('折りたたんだ作業経過は飛び先に含めず、その後の回答に飛ぶ', () => {
    const progress: SessionEvent = { ...answer, phase: 'progress' };
    const opts = { foldWork: { running: false } };
    expect(latestAnswerKey(buildItems([progress], opts), 'idle')).toBeUndefined();
    const items = buildItems([progress, { ...answer, messageId: 'b', seq: 2, phase: 'answer' }], opts);
    expect(latestAnswerKey(items, 'idle')).toBe('a2');
  });

  it('確定した本流の回答へ、断片のときから同じ位置で飛べる', () => {
    const delta: SessionEvent = { ...base, seq: 2, type: 'message_delta', messageId: 'b', text: '次の' };
    const items = buildItems([answer, delta]);
    expect(latestAnswerKey(items, 'idle')).toBeUndefined();
    const done = buildItems([answer, delta, { ...answer, seq: 3, messageId: 'b', text: '次の回答' },
      { ...answer, seq: 4, messageId: 'c', parentToolId: 'sub' }]);
    expect(latestAnswerKey(done, 'idle')).toBe('a2');
  });

  it('作業中、確認待ち、エラー、停止中は出さない', () => {
    for (const status of ['starting', 'running', 'waiting_approval', 'waiting_input', 'error', 'stopped'] as const) {
      expect(latestAnswerKey(buildItems([answer]), status)).toBeUndefined();
    }
  });

  it('中断や新しい指示の後に前の回答へ戻さない', () => {
    expect(latestAnswerKey(buildItems([answer, { ...base, seq: 2, type: 'status', status: 'idle', reason: '中断しました' }]), 'idle')).toBeUndefined();
    expect(latestAnswerKey(buildItems([answer, { ...answer, seq: 2, messageId: 'u', role: 'user' }]), 'idle')).toBeUndefined();
    expect(latestAnswerKey(buildItems([{ ...answer, text: '  ' }]), 'idle')).toBeUndefined();
    expect(latestAnswerKey([], 'idle')).toBeUndefined();
  });
});
