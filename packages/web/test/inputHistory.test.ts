import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import { historyOf, wantsHistory } from '../src/lib/inputHistory.ts';

let seq = 0;
const user = (text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'message', role: 'user', text, messageId: `m${++seq}`, seq, at: '', ...extra }) as unknown as SessionEvent;
const assistant = (text: string) => ({ type: 'message', role: 'assistant', text, messageId: `m${++seq}`, seq, at: '' }) as unknown as SessionEvent;

describe('historyOf', () => {
  it('ユーザーの発言だけを古い順に返す', () => {
    expect(historyOf([user('一つ目'), assistant('返事'), user('  二つ目\n ')])).toEqual(['一つ目', '二つ目']);
  });
  it('サブエージェントへの指示・別のセッションからのメッセージ・空の発言は除く', () => {
    const evs = [user('a'), user('sub', { parentToolId: 't1' }), user('[AgentPWA] セッション「x」からのメッセージです。'), user('  '), user('b')];
    expect(historyOf(evs)).toEqual(['a', 'b']);
  });
  it('続けて同じ文を送ったときは 1 つにまとめる', () => {
    expect(historyOf([user('a'), user('a'), user('b'), user('a')])).toEqual(['a', 'b', 'a']);
  });
  it('イベントがまだ無ければ空', () => {
    expect(historyOf(undefined)).toEqual([]);
  });
});

describe('wantsHistory', () => {
  it('↑ は入力欄が空か、カーソルが先頭のとき', () => {
    expect(wantsHistory('up', '', 0, 0, false)).toBe(true);
    expect(wantsHistory('up', 'abc', 0, 0, false)).toBe(true);
    expect(wantsHistory('up', 'abc', 3, 3, false)).toBe(false);
  });
  it('履歴を見ているあいだの ↑ は、カーソルが 1 行目にあれば', () => {
    expect(wantsHistory('up', 'abc', 3, 3, true)).toBe(true);
    expect(wantsHistory('up', 'a\nbc', 4, 4, true)).toBe(false);
    expect(wantsHistory('up', 'a\nbc', 1, 1, true)).toBe(true);
  });
  it('↓ は履歴を見ているあいだで、カーソルが最後の行にあるとき', () => {
    expect(wantsHistory('down', 'abc', 0, 0, false)).toBe(false);
    expect(wantsHistory('down', 'a\nbc', 0, 0, true)).toBe(false);
    expect(wantsHistory('down', 'a\nbc', 2, 2, true)).toBe(true);
  });
  it('範囲を選んでいるときは使わない', () => {
    expect(wantsHistory('up', 'abc', 0, 2, true)).toBe(false);
  });
});
