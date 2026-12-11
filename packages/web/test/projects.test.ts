// 非表示のプロジェクト（folders の hidden）を一覧に出すかどうか
import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { listedProjects, type Project } from '../src/lib/projects.ts';

const s = (id: string, rank: number) => ({ id, rank }) as unknown as SessionSummary;
const project = (key: string, sessions: SessionSummary[], hidden?: boolean): Project => ({
  key, name: key, path: `C:\${key}`, agent: 'claude', registered: true, sessions, waiting: 0, ...(hidden ? { hidden } : {}),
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
