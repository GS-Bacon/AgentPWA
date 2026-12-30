import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import type { ServerMessage, SessionSummary } from '../src/api.ts';
import { ListCursor, preview, trafficMode } from '../src/bandwidth.ts';
import { WsBroadcaster } from '../src/ws-broadcast.ts';

const s = { id: 'one', lastSeq: 0, status: 'running', activity: 'start' } as SessionSummary;
const tool = (seq: number): SessionEvent => ({
  type: 'tool', toolId: 'test' + seq, name: 'test', sessionId: s.id, seq, at: 't',
  state: 'done', summary: '😀'.repeat(120), output: '試験'.repeat(3000), paths: ['src/a'],
});
const delta = (seq: number): SessionEvent => ({
  type: 'message_delta', messageId: 'm', text: '文', seq, sessionId: s.id, at: 't',
});
function client(b: WsBroadcaster, mode: 'normal' | 'saver' | 'ultra') {
  const messages: ServerMessage[] = [];
  const sock = { readyState: 1, OPEN: 1, send: (data: string) => messages.push(JSON.parse(data)) };
  b.add(sock, mode, [s]);
  b.setStream(sock, [s.id], true);
  return { messages, sock };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('従来の接続は通常のまま、自動のリモートだけ節約する', () => {
  expect(trafficMode(undefined, false)).toBe('normal');
  expect(trafficMode('auto', true)).toBe('normal');
  expect(trafficMode('auto', false)).toBe('saver');
  expect(trafficMode('ultra', true)).toBe('ultra');
  const ev = tool(1);
  const short = preview(ev);
  expect(short).toMatchObject({ deferred: true, summary: '😀'.repeat(96) + '…', paths: ['src/a'] });
  expect('output' in short && short.output).toBeUndefined();
  if (ev.type !== 'tool') throw Error();
  expect(preview({ ...ev, state: 'failed' })).toMatchObject({ output: '試験'.repeat(128) + '…' });
});

it.each([['saver', 500, 5000], ['ultra', 2000, 15000]] as const)('%s は返答とコマンドを別の間隔でまとめ、通常端末に影響しない', (mode, reply, command) => {
  const b = new WsBroadcaster();
  const a = client(b, 'normal'), c = client(b, mode);
  b.event(delta(1));
  b.event(delta(2));
  vi.advanceTimersByTime(reply - 1);
  expect(a.messages).toHaveLength(1);
  expect(c.messages).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(c.messages.shift()).toMatchObject({ type: 'events', fromSeq: 1, events: [{ seq: 2, text: '文文' }] });
  b.event(tool(3));
  b.event(tool(4));
  expect(a.messages).toHaveLength(3);
  vi.advanceTimersByTime(command - 1);
  expect(c.messages).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(c.messages.shift()).toMatchObject({ fromSeq: 3, events: [{ seq: 3 }, { seq: 4 }] });
  b.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('保留中の変更を飛び越えず、承認・質問・失敗・完了は直ちに届ける', () => {
  const b = new WsBroadcaster();
  const { messages } = client(b, 'ultra');
  b.event(tool(1));
  b.broadcast({ type: 'session', session: { ...s, lastSeq: 1, activity: 'test' } });
  b.broadcast({ type: 'session', session: { ...s, id: 'two' } });
  expect(messages.shift()).not.toHaveProperty('cursor');
  for (const status of ['waiting_approval', 'waiting_input', 'error', 'idle'] as const) {
    b.broadcast({ type: 'session', session: { ...s, status, lastSeq: 2, activity: undefined } });
    expect(messages.shift()).toMatchObject({ type: 'session_patch', patch: { changes: { status } }, cursor: b.cursor.value });
  }
  const failed = tool(2);
  if (failed.type !== 'tool') throw Error();
  b.event({ ...failed, state: 'failed' });
  expect(messages.shift()).toMatchObject({ fromSeq: 1, events: [{ seq: 1 }, { seq: 2, state: 'failed' }] });
  b.broadcast({ type: 'session', session: { ...s, status: 'idle', lastSeq: 3, activity: 'failure' } }, { ...failed, state: 'failed' });
  expect(messages.shift()).toMatchObject({ type: 'session_patch', patch: { changes: { activity: 'failure' } } });
  b.close();
});

it('一覧と使用量は最新に絞る。隠れた画面の詳細を捨て、復帰時に一覧を補う', () => {
  const b = new WsBroadcaster();
  const { messages, sock } = client(b, 'saver');
  for (const seq of [1, 2]) {
    b.event({ sessionId: s.id, at: 't', type: 'context', seq, usedTokens: seq });
    b.broadcast({ type: 'usage', agent: 'codex', usage: [{ type: 'usage', label: 'test', percent: seq }] });
    b.broadcast({ type: 'session', session: { ...s, lastSeq: seq, activity: String(seq) } });
  }
  vi.advanceTimersByTime(5000);
  expect(messages.splice(0)).toMatchObject([{ type: 'session_patch', patch: { changes: { activity: '2' } } }]);
  vi.advanceTimersByTime(25000);
  expect(messages.splice(0)).toMatchObject([{ type: 'events', fromSeq: 1, events: [{ seq: 2, usedTokens: 2 }] }]);
  vi.advanceTimersByTime(30000);
  expect(messages.splice(0)).toMatchObject([{ type: 'usage', usage: [{ percent: 2 }] }]);
  b.event(tool(3));
  b.setStream(sock, [], true, true);
  b.broadcast({ type: 'session', session: { ...s, lastSeq: 3, activity: '3' } });
  b.event(tool(4));
  vi.advanceTimersByTime(10000);
  expect(messages).toEqual([]);
  expect(b.setStream(sock, [s.id], true)).toEqual([s.id]);
  expect(messages.splice(0)).toMatchObject([{ type: 'session_patch', patch: { changes: { lastSeq: 3 } } }]);
  b.event(delta(5));
  b.remove(sock);
  expect(vi.getTimerCount()).toBe(0);
});

it('一覧は更新と削除だけを返し、再起動後は全件に戻す', () => {
  const c = new ListCursor();
  const since = c.value;
  const list = [s, { ...s, id: 'same' }];
  c.mark(s.id);
  c.mark('gone');
  expect(c.snapshot(list, since)).toEqual({ sessions: [s], removed: ['gone'], cursor: c.value });
  expect(c.snapshot(list, c.value)).toMatchObject({ sessions: [], removed: [] });
  expect(new ListCursor().snapshot(list, since)).toMatchObject({ sessions: list });
});
