// 非表示のプロジェクト（folders の hidden）を一覧に出すかどうか
import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { listedProjects, sidebarGroups, type Project } from '../src/lib/projects.ts';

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
