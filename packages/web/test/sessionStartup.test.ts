import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWithRecentSettings } from '../src/components/NewSession.tsx';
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

describe('スマホのプロジェクトから新規作成', () => {
  const folder = { name: 'サンプル', path: '/project', agent: 'codex', defaultPermissionMode: 'ask' } as const;
  const recent = {
    ...session, cwd: '/project/', agent: 'codex', updatedAt: '2026-01-02', model: 'sample', effort: 'high',
    permissionMode: 'plan', title: '前の会話', job: 'A',
  } as SessionSummary;

  function capture() {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      requests.push(JSON.parse(String(opts.body)));
      return Response.json(session);
    });
    return requests;
  }

  it('同じフォルダと AI の直近の会話から設定だけを引き継ぐ', async () => {
    const requests = capture();
    const other = { ...recent, model: 'other', updatedAt: '2026-01-03' };
    await startWithRecentSettings(folder, {
      pinned: { ...other, pinned: true, updatedAt: '2026-01-01' }, recent,
      differentAgent: { ...other, agent: 'claude' }, differentFolder: { ...other, cwd: '/other' },
      empty: { ...other, empty: true },
    });
    expect(requests).toEqual([{ cwd: folder.path, agent: folder.agent, background: true,
      model: 'sample', effort: 'high', permissionMode: 'plan' }]);
  });

  it('初回は既定値を使い、許可のなくなったすべて自動は引き継がない', async () => {
    const requests = capture();
    await startWithRecentSettings(folder, {});
    await startWithRecentSettings(folder, { recent: { ...recent, permissionMode: 'full_auto' } });
    const base = { cwd: folder.path, agent: folder.agent, background: true, permissionMode: 'ask' };
    expect(requests).toEqual([base, { ...base, model: 'sample', effort: 'high' }]);
  });

  it('すべて自動を引き継ぐ前に確認し、キャンセル時は作成しない', async () => {
    const requests = capture();
    const start = () => startWithRecentSettings({ ...folder, allowFullAuto: true }, { recent: { ...recent, permissionMode: 'full_auto' } });
    const canceled = start();
    getState().confirm!.resolve(false);
    expect(await canceled).toBeNull();
    expect(requests).toHaveLength(0);
    const confirmed = start();
    getState().confirm!.resolve(true);
    await confirmed;
    expect(requests).toEqual([expect.objectContaining({ permissionMode: 'full_auto' })]);
  });
});
