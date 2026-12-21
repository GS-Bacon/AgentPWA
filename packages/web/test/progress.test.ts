import { describe, expect, it } from 'vitest';
import { progressMessageIds, type DriverEvent, type MessagePhase } from '@agentpwa/shared';

const text = (messageId: string, phase?: MessagePhase): DriverEvent => ({
  type: 'message', role: 'assistant', text: '本文', messageId, phase,
});
const tool = (toolId: string, state: 'running' | 'done' = 'running', parentToolId?: string): DriverEvent => ({
  type: 'tool', name: 'Read', summary: '', toolId, state, parentToolId,
});

describe('途中経過の判定', () => {
  it('種類のない断片は一時的に畳み、回答が複数に分かれていても最後にまとめて出す', () => {
    const events: DriverEvent[] = [text('a'), tool('1'), text('b'), tool('2'), text('c'), { type: 'message_delta', messageId: 'd', text: '文' }];
    expect([...progressMessageIds(events, true)]).toEqual(['a', 'b', 'c', 'd']);
    expect([...progressMessageIds(events, false)]).toEqual(['a', 'b']);
    events.push(text('d'), { type: 'status', status: 'idle' }, text('e'), tool('3'));
    expect([...progressMessageIds(events, true)]).toEqual(['a', 'b', 'e']);
  });

  it('部分回答・質問・最終回答が途中経過に紛れず、確定時の訂正も反映する', () => {
    const events: DriverEvent[] = [
      { type: 'message_delta', messageId: 'a', text: '文', phase: 'progress' }, text('a', 'answer'),
      { type: 'message_delta', messageId: 'b', text: '文', phase: 'answer' }, text('b'),
      text('c', 'answer'), tool('1'), text('d', 'progress'), text('e', 'answer'),
    ];
    expect([...progressMessageIds(events, true)]).toEqual(['d']);
  });

  it('種類不明の確定した質問だけを推定し、断片や明示された途中経過はそのまま畳む', () => {
    const events: DriverEvent[] = [
      { type: 'message_delta', messageId: 'a', text: '確認？' },
      { type: 'message', role: 'assistant', messageId: 'b', text: '確認？ 次を調べます。' },
      { type: 'message', role: 'assistant', messageId: 'c', text: '続けますか。' },
      { type: 'message', role: 'assistant', messageId: 'd', text: 'Continue?' },
      { type: 'message_delta', messageId: 'e', text: '確認', phase: 'progress' },
      { type: 'message', role: 'assistant', messageId: 'e', text: '確認？' },
    ];
    expect([...progressMessageIds(events, true)].sort()).toEqual(['a', 'b', 'e']);
  });

  it('遅れて届いた完了、子の作業、次の依頼で前の回答を隠さない', () => {
    const events: DriverEvent[] = [
      tool('1'), text('a'), tool('1', 'done'), tool('2', 'running', 'child'),
      { type: 'message', role: 'user', text: '続き', messageId: 'u' }, tool('3'), text('b'),
      { type: 'status', status: 'stopped' }, tool('4'),
    ];
    expect([...progressMessageIds(events, true)]).toEqual([]);
  });
});
