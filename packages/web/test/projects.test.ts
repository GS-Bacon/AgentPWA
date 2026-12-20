// 非表示のプロジェクト（folders の hidden）を一覧に出すかどうか
import { describe, expect, it, vi } from 'vitest';
import type { HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { api } from '../src/lib/api.ts';
import { getState, handleServerMessage, moveProject } from '../src/lib/store.ts';
import { archivedSessions, buildProjects, sidebarGroups, listedProjects, projectDropIndex, type Project } from '../src/lib/projects.ts';

describe('プロジェクトのドラッグ', () => {
  it.each([
    [0, 3, 'BCA'],
    [2, 0, 'CAB'],
    [0, 2, 'BAC'],
    [2, 1, 'ACB'],
    [1, 1, 'ABC'],
    [1, 2, 'ABC'],
  ] as const)('行 %i を境界 %i に落とすと %s の順になる', (from, boundary, expected) => {
    const rows = ['A', 'B', 'C'];
    const [item] = rows.splice(from, 1);
    rows.splice(projectDropIndex(from, boundary), 0, item);
    expect(rows.join('')).toBe(expected);
  });

  it('同じパスでも指定した AI だけを動かし、非表示の項目を含めた順で保存する', async () => {
    const info = { folders: [
      { name: 'a', path: '/a', agent: 'claude' },
      { name: 'a', path: '/a', agent: 'codex' },
      { name: 'b', path: '/b', agent: 'codex', hidden: true },
    ] } as HubInfo;
    vi.stubGlobal('document', { title: '' });
    const save = vi.spyOn(api, 'reorderProjects').mockResolvedValue([]);
    try {
      handleServerMessage({ type: 'info', info });
      await moveProject(info.folders[0], projectDropIndex(0, 1));
      expect(save).not.toHaveBeenCalled();
      await moveProject(info.folders[0], projectDropIndex(0, 3));
      expect(save).toHaveBeenCalledWith({ projects: [
        { path: '/a', agent: 'codex' },
        { path: '/b', agent: 'codex' },
        { path: '/a', agent: 'claude' },
      ] });
      expect(getState().info?.folders[1].hidden).toBe(true);
    } finally {
      save.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

const s = (id: string, rank: number) => ({ id, rank }) as unknown as SessionSummary;
const project = (key: string, sessions: SessionSummary[], hidden?: boolean): Project => ({
  key, name: key, path: `C:\${key}`, agent: 'claude', registered: true, sessions, waiting: 0, ...(hidden ? { hidden } : {}),
});

describe('sidebarGroups', () => {
  const row = (id: string, rank: number, time: string) => ({ ...s(id, rank), statusSince: time });

  it('確認・未読・進行中をプロジェクト横断でまとめ、同じ区分では待ちの長い順にする', () => {
    const a = project('a', [row('approval', 1, '09:10'), row('running', 4, '09:30'), row('idle', 6, '09:00')]);
    const b = project('b', [row('question', 2, '09:05'), row('unread', 3, '09:20'), row('starting', 4, '09:25')], true);
    const { active, later } = sidebarGroups([a, b]);
    expect(active.map(({ session }) => session.id)).toEqual(['approval', 'question', 'unread', 'starting', 'running']);
    expect(active[0].project).toBe(a);
    expect(active[1].project).toBe(b);
    expect(later).toEqual([]);
    expect(a.sessions).toHaveLength(3);
  });

  it('後で読むも確認・未読・進行中・既読の順にし、同じ状態では印を付けた順にする', () => {
    const saved = (status: SessionSummary['status'], laterSince: string, unread = false) =>
      ({ ...row(laterSince, 5, '09:00'), status, laterSince, unread });
    const read = saved('idle', '09:01');
    const running = saved('running', '09:02');
    const newer = saved('idle', '09:04', true);
    const older = saved('idle', '09:03', true);
    const question = saved('waiting_input', '09:05', true);
    const groups = sidebarGroups([project('a', [read, running, newer]), project('b', [question, older], true)]);
    expect(groups.later.map((e) => e.session)).toEqual([question, older, newer, running, read]);
    expect(groups.active).toEqual([]);
  });

  it('後で読むの許可待ちは両方に表示し、アーカイブは除く', () => {
    const saved = { ...row('saved', 5, '09:00'), laterSince: '09:05', unread: true };
    const approval = { ...row('approval', 1, '09:20'), status: 'waiting_approval' as const, laterSince: '09:10' };
    const archived = { ...approval, id: 'archived', archived: true };
    const groups = sidebarGroups([project('a', [saved]), project('b', [approval, archived])]);
    expect(groups.later.map((e) => e.session)).toEqual([approval, saved]);
    expect(groups.active.map((e) => e.session)).toEqual([approval]);
    expect(sidebarGroups([])).toEqual({ later: [], active: [] });
  });
});

describe('listedProjects', () => {
  it('非表示のプロジェクトは、あなたの番・実行中のセッションだけで出し、無ければ hiddenOnly に回す', () => {
    const a = project('a', [s('a1', 6)]);
    const b = project('b', [s('b1', 1), s('b2', 4), s('b3', 5), s('b4', 6)], true);
    const c = project('c', [s('c1', 6)], true);
    const { shown, hiddenOnly } = listedProjects([a, b, c]);
    expect(shown.map((p) => p.key)).toEqual(['a', 'b']);
    expect(shown[1].sessions.map((x) => x.id)).toEqual(['b1', 'b2']);
    expect(hiddenOnly.map((p) => p.key)).toEqual(['c']);
    // hiddenOnly はセッションをすべて持つ
    expect(hiddenOnly[0].sessions).toHaveLength(1);
  });
});

it('アーカイブしたプロジェクトを非表示や個別のアーカイブと重複させない', () => {
  const info = { folders: [{ name: 'p', path: '/p', agent: 'codex', archived: true, hidden: true }] } as HubInfo;
  const sessions = {
    a: { ...s('a', 3), agent: 'codex', cwd: '/p', archived: true, projectClosed: 'archived' },
    b: { ...s('b', 6), agent: 'codex', cwd: '/b', archived: true },
  } satisfies Record<string, SessionSummary>;
  const all = buildProjects(info, sessions);
  expect(all).toHaveLength(1);
  expect(all[0].sessions.map((v) => v.id)).toEqual(['a']);
  expect(all[0].waiting).toBe(0);
  expect(listedProjects(all)).toEqual({ shown: [], hiddenOnly: [] });
  expect(archivedSessions(sessions).map((v) => v.id)).toEqual(['b']);
});
