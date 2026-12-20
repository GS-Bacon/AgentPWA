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

  it('進行中・未読・確認をプロジェクト横断でまとめ、同じ区分では待ちの長い順にする', () => {
    const a = project('a', [row('approval', 1, '09:10'), row('running', 4, '09:30'), row('idle', 6, '09:00')]);
    const b = project('b', [row('question', 2, '09:05'), row('unread', 3, '09:20'), row('starting', 4, '09:25')], true);
    const { active, later } = sidebarGroups([a, b]);
    expect(active.map(({ session }) => session.id)).toEqual(['starting', 'running', 'unread', 'approval', 'question']);
    expect(active[0].project).toBe(b);
    expect(later).toEqual([]);
    expect(a.sessions).toHaveLength(3);
  });

  it('後で読むは印を付けた順。許可待ちは両方に表示し、アーカイブは除く', () => {
    const saved = { ...row('saved', 5, '09:00'), laterSince: '09:05', unread: true };
    const approval = { ...row('approval', 1, '09:20'), laterSince: '09:01' };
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
