import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { isStaleNotice, sessionIdOfTag } from '../src/lib/staleNotice.ts';

const s = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id: 's1', status: 'idle', unread: false, rank: 6, archived: false, pendingApprovals: [], pendingQuestions: [], ...over }) as SessionSummary;

describe('staleNotice', () => {
  it('tag からセッションの ID を読む', () => {
    expect(sessionIdOfTag('session:abc')).toBe('abc');
    expect(sessionIdOfTag('aidb:db:AP-1:question')).toBeNull();
    expect(sessionIdOfTag(undefined)).toBeNull();
  });

  it('セッションの通知でなければ閉じない', () => {
    expect(isStaleNotice({ tag: 'aidb:db:AP-1:question', kind: 'todo' }, {})).toBe(false);
    expect(isStaleNotice({ tag: 'agentpwa-test' }, {})).toBe(false);
  });

  it('消えた・アーカイブしたセッションの通知は閉じる', () => {
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, {})).toBe(true);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, { s1: s({ archived: true, unread: true }) })).toBe(true);
  });

  it('許可待ちは、許可が済んだら閉じる', () => {
    const pending = s({ status: 'waiting_approval', pendingApprovals: [{ requestId: 'r1' }] as never, rank: 1 });
    expect(isStaleNotice({ tag: 'session:s1', kind: 'approval' }, { s1: pending })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'approval' }, { s1: s({ status: 'running' }) })).toBe(true);
  });

  it('質問は、答えたか「あとで返信」にしたら閉じる', () => {
    const q = s({ pendingQuestions: [{ requestId: 'q1' }] as never, rank: 2 });
    expect(isStaleNotice({ tag: 'session:s1', kind: 'question' }, { s1: q })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'question' }, { s1: { ...q, laterSince: '2026-12-09' } })).toBe(true);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'question' }, { s1: s() })).toBe(true);
  });

  it('完了は、ほかの端末で既読にしたか、また動き出したら閉じる', () => {
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, { s1: s({ unread: true, rank: 3 }) })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, { s1: s({ unread: false }) })).toBe(true);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, { s1: s({ status: 'running', unread: true }) })).toBe(true);
  });

  it('エラーは、エラーでなくなったら閉じる', () => {
    expect(isStaleNotice({ tag: 'session:s1', kind: 'error' }, { s1: s({ status: 'error' }) })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1', kind: 'error' }, { s1: s({ status: 'running' }) })).toBe(true);
  });

  it('種類の無い通知（前の版）は、「あなたの番」かエラーなら残す', () => {
    expect(isStaleNotice({ tag: 'session:s1' }, { s1: s({ rank: 3, unread: true }) })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1' }, { s1: s({ status: 'error', rank: 6 }) })).toBe(false);
    expect(isStaleNotice({ tag: 'session:s1' }, { s1: s() })).toBe(true);
  });

  it('この端末でそのセッションを見ていれば閉じる', () => {
    const unread = { s1: s({ unread: true, rank: 3 }) };
    expect(isStaleNotice({ tag: 'session:s1', kind: 'done' }, unread, (id) => id === 's1')).toBe(true);
  });
});
