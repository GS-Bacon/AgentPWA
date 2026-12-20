import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { createSession, getState, handleServerMessage } from '../src/lib/store.ts';
import { getDraftText, keepInitialPrompt, setDraftText } from '../src/lib/drafts.ts';

const session = { id: 'test-session', status: 'starting', live: false } as SessionSummary;

beforeEach(() => {
  vi.stubGlobal('document', { title: '' });
});

afterEach(() => {
  handleServerMessage({ type: 'session_removed', sessionId: session.id });
  vi.unstubAllGlobals();
});

describe('新しいセッションの準備', () => {
  it('配信を待たずに会話を開き、失敗したら最初の指示も書きかけの文も残す', async () => {
    const post = vi.fn(async () => Response.json(session));
    vi.stubGlobal('fetch', post);
    const request = { cwd: '/project', prompt: '最初の指示' };
    const created = await createSession(request);
    expect(post).toHaveBeenCalledWith('/api/sessions', expect.objectContaining({ body: JSON.stringify({ ...request, background: true }) }));
    expect(getState().sessions[created.id]).toEqual(session);
    keepInitialPrompt(created.id, request.prompt);
    setDraftText(created.id, '追加');
    handleServerMessage({ type: 'session', session: { ...session, status: 'error' } });
    expect(getDraftText(created.id)).toBe('最初の指示\n\n追加');
  });

  it('先に起動完了の配信が届いたら準備中に戻さず、その後のエラーでは指示を復元しない', async () => {
    vi.stubGlobal('fetch', async () => Response.json(session));
    const creating = createSession({ cwd: '/project', prompt: '指示' });
    const live = { ...session, status: 'running', live: true } as const;
    handleServerMessage({ type: 'session', session: live });
    expect(await creating).toEqual(live);
    expect(getState().sessions[session.id]).toEqual(live);
    keepInitialPrompt(session.id, '指示');
    handleServerMessage({ type: 'session', session: { ...session, status: 'error' } });
    expect(getDraftText(session.id)).toBe('');
  });
});
