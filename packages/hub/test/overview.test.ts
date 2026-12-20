import { describe, expect, it } from 'vitest';
import { formatPeerMessage, type DriverEvent } from '@agentpwa/shared';
import { updateOverview } from '../src/overview.ts';

const request = (text: string): DriverEvent => ({ type: 'message', messageId: 'u', role: 'user', text });
const compact = { type: 'compact', compactId: 'c', state: 'done' } as const;

describe('セッションの概要', () => {
  it('圧縮本文があるときは依頼を抜粋し、話題が変わったら切り替える', () => {
    const prev = { topic: '先の依頼', reply: '前回の返答' };
    expect(updateOverview(prev, compact)).toBe(prev);
    const summary = 'This session is being continued…\nSummary:\n1. Primary Request and Intent:\n   表の列幅を直す\n2. Details:\n補足';
    const next = updateOverview(prev, { ...compact, summary });
    expect(next).toEqual({ topic: '表の列幅を直す', summarized: true, reply: '前回の返答' });
    expect(updateOverview(next, request('続けて'))).toBe(next);
    expect(updateOverview(next, request('画像も調整して'))).toEqual({ topic: '画像も調整して' });
  });

  it('送信元、コード、サブエージェント、ストリーミング断片を出さない', () => {
    const text = formatPeerMessage({ sessionId: 'peer', agent: 'codex', title: '元' }, '表を確認して');
    const prev = updateOverview({}, request(text));
    expect(prev).toEqual({ topic: '表を確認して' });
    const reply = { type: 'message', messageId: 'a', role: 'assistant', text: '**確認済み**\n```\n補足\n```' } as const;
    expect(updateOverview(prev, { ...reply, parentToolId: 'sub' })).toBe(prev);
    expect(updateOverview(prev, { type: 'message_delta', messageId: 'a', text: '途中' })).toBe(prev);
    expect(updateOverview(prev, { type: 'peer_sent', to: { sessionId: 'peer', agent: 'claude', title: '先' }, text: '送信' })).toBe(prev);
    expect(updateOverview(prev, { ...reply, phase: 'progress' })).toBe(prev);
    expect(updateOverview(prev, reply)).toEqual({ topic: '表を確認して', reply: '確認済み' });
  });
});
