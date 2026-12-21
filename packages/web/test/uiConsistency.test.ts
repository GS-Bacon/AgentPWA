import { AGENT_KINDS } from '@agentpwa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { api } from '../src/lib/api.ts';
import { sessionMenuItems } from '../src/components/common.tsx';
import { statusView } from '../src/lib/format.ts';
import { archiveSession } from '../src/lib/sessionActions.ts';
import { dismissToast, getState, handleServerMessage, isUnreadOrWaiting, needsAnswer } from '../src/lib/store.ts';

function sample(status: SessionSummary['status'], patch: Partial<SessionSummary> = {}) {
  return {
    id: 'example', title: 'テスト', agent: 'codex', cwd: '/sample', status, rank: 6,
    pendingApprovals: [], pendingQuestions: [], ...patch,
  } as SessionSummary;
}

describe('一覧・会話・Todo の共通表示', () => {
  it('AI によらず許可待ちと質問を別の色で示す', () => {
    for (const agent of AGENT_KINDS) {
      expect(statusView(sample('waiting_approval', { agent, rank: 1 }))).toEqual({ label: '許可待ち', cls: 'st-approval' });
      expect(statusView(sample('waiting_input', { agent, rank: 2 }))).toEqual({ label: '質問', cls: 'st-question' });
    }
  });

  it('作業中・完了未読・後で読む・停止を区別する', () => {
    expect(statusView(sample('running')).label).toBe('作業中');
    expect(statusView(sample('idle', { unread: true })).label).toBe('完了・未読');
    expect(statusView(sample('waiting_input', { laterSince: '2026-01-01' })).label).toBe('後で読む');
    expect(statusView(sample('stopped')).label).toBe('停止');
  });

  it('未読の完了は対応待ちだが許可・質問には入れない', () => {
    const s = sample('idle', { rank: 3, unread: true });
    expect(isUnreadOrWaiting(s)).toBe(true);
    expect(needsAnswer(s)).toBe(false);
  });
});

describe('会話の案件設定', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each(AGENT_KINDS)('%s の案件候補があり、未指定の会話だけに設定を出す', agent => {
    vi.stubGlobal('document', { title: '' });
    const info = { folders: [{ agent, path: '/sample', tags: [{ name: 'Alpha' }] }] } as HubInfo;
    handleServerMessage({ type: 'info', info });
    const visible = (patch: Partial<SessionSummary>) =>
      sessionMenuItems(sample('running', { agent, ...patch })).some(item => item.label === '案件を設定');
    expect(visible({})).toBe(true);
    for (const patch of [{ job: 'Alpha' }, { archived: true }, { empty: true }, { projectClosed: true }, { cwd: '/other' }]) {
      expect(visible(patch)).toBe(false);
    }
  });
});

describe('セッションIDのコピー', () => {
  afterEach(() => {
    dismissToast();
    vi.unstubAllGlobals();
  });

  it.each(AGENT_KINDS)('%s のメニューを開いた会話のIDだけをコピーする', async (agent) => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } });
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('document', { title: '' });
    for (const archived of [false, true]) {
      const session = sample('idle', { agent, archived, id: archived ? 'past' : 'current' });
      await sessionMenuItems(session).find(item => item.label === 'セッションIDをコピー')!.onClick();
      expect(copy).toHaveBeenLastCalledWith(session.id);
      expect(getState().toast?.tone).toBe('info');
    }
  });
});

describe('アーカイブ時の作業停止', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('navigator', {});
  });
  afterEach(() => {
    getState().confirm?.resolve(false);
    dismissToast();
    handleServerMessage({ type: 'session_removed', sessionId: 'example' });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['starting', 'running', 'waiting_input', 'waiting_approval'] as const)('%s の確認をキャンセルしても止めない', async (status) => {
    const session = sample(status);
    handleServerMessage({ type: 'session', session });
    const update = vi.spyOn(api, 'update').mockResolvedValue(session);
    const result = archiveSession(session.id);
    expect(getState().confirm?.confirmLabel).toBe('停止してアーカイブ');
    getState().confirm?.resolve(false);
    await result;
    expect(update).not.toHaveBeenCalled();
  });

  it.each(['idle', 'running'] as const)('%s で解除しても自動再開を約束しない', async (status) => {
    const session = sample(status);
    handleServerMessage({ type: 'session', session });
    const update = vi.spyOn(api, 'update').mockResolvedValue(session);
    const result = archiveSession(session.id);
    if (status === 'running') getState().confirm?.resolve(true);
    else expect(getState().confirm).toBeNull();
    await result;
    expect(update).toHaveBeenCalledWith(session.id, { archived: true });
    expect(getState().toast?.action?.label).toBe('アーカイブを解除');
    getState().toast?.action?.run();
    expect(update).toHaveBeenLastCalledWith(session.id, { archived: false });
  });
});
