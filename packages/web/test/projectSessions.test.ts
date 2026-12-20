import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { projectKey, type Project } from '../src/lib/projects.ts';
import { Sidebar } from '../src/desktop/Sidebar.tsx';
import { jobGroups, setJobFolds } from '../src/desktop/ProjectSessions.tsx';

vi.mock('../src/lib/store.ts', async original => {
  const store = await original<typeof import('../src/lib/store.ts')>();
  const folder = { name: 'サンプル', path: '/sample', agent: 'codex', tags: [{ name: 'A' }] };
  const info = { folders: [folder], aidb: { links: [{ path: folder.path, db: 'sample' }] } };
  const aidb = { sample: { state: 'ok', remaining: 8, questions: 1 } };
  const state = { ...store.getState(), info, aidb };
  return { ...store, useStore: (select: (s: typeof state) => unknown) => select(state) };
});
vi.mock('../src/lib/aidbRefs.ts', () => ({ useDescribe: () => undefined }));

const key = projectKey('/sample', 'codex');
function renderSidebar(collapsed: string[]) {
  const noop = () => {};
  return renderToStaticMarkup(createElement(Sidebar, {
    layout: { panes: [], custom: [], focused: null, sidebarOpen: true, collapsed, groupedProjects: [key] },
    update: noop, onNew: noop, onStartIn: noop, onViewer: noop, archivedOpen: false, setArchivedOpen: noop, onSettings: noop,
  }));
}

function project(key: string, ...jobs: (string | undefined)[]): Project {
  const sessions = jobs.map((job, i) => ({ job, id: String(i) }) as SessionSummary);
  return { key, name: key, path: '/sample', agent: 'codex', registered: true, sessions, waiting: 0 };
}

describe('左一覧の案件別表示', () => {
  it('プロジェクトを畳んでも Todo の残りと質問が設定と追加の隣に残る', () => {
    const html = renderSidebar([key]);
    expect(html).toMatch(/残り 8 件 · 質問 1 件.*のプロジェクト設定.*で新しいセッション/);
    expect(html).not.toContain('案件別');
  });

  it('会話がまだない案件でも開始でき、全件を畳むと一括で開ける', () => {
    expect(renderSidebar([])).toContain('サンプル の A で新しいセッション');
    expect(renderSidebar([])).toContain('すべて畳む');
    expect(renderSidebar([JSON.stringify([key, 'a'])])).toContain('すべて開く');
  });

  it('DB とタグの重複をまとめ、開始には DB の表記、説明にはタグを使う', () => {
    const p = project('p', 'a', 'A', 'B');
    const groups = jobGroups(p, ['A', 'A'], [{ name: 'a', description: '設計' }, { name: 'b' }, { name: 'C' }]);
    expect(groups.map(g => g.name)).toEqual(['A', 'b', 'C']);
    expect(groups[0].description).toBe('設計');
    expect(groups.map(g => g.sessions.map(s => s.id))).toEqual([['0', '1'], ['2'], []]);
    expect(groups.every(g => g.canStart)).toBe(true);
  });

  it('登録から外れた案件は閲覧のみ、案件未指定の共通は最後に置く', () => {
    const p = project('p', undefined, 'old', 'OLD', undefined);
    const groups = jobGroups(p, [], []);
    expect(groups.map(g => [g.name, g.canStart, g.sessions.length])).toEqual([['old', false, 2], ['', true, 2]]);
  });

  it('一括で開閉しても同じ案件名の別プロジェクトや固定グループに影響しない', () => {
    const keys = jobGroups(project('a', 'A', undefined), [], []).map(g => g.key);
    const other = jobGroups(project('b', 'A'), [], [])[0].key;
    const before = ['later', other, keys[0]];
    const closed = setJobFolds(before, keys, true);
    expect(closed).toEqual(['later', other, ...keys]);
    expect(setJobFolds(closed, keys, false)).toEqual(['later', other]);
    expect(before).toEqual(['later', other, keys[0]]);
  });
});
