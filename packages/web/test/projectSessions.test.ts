import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import { projectKey, type Project } from '../src/lib/projects.ts';
import { projectViewerAction, Sidebar } from '../src/desktop/Sidebar.tsx';
import { UsageCompact } from '../src/components/common.tsx';
import { WorkspaceFolders } from '../src/desktop/WorkspaceButton.tsx';
import { jobGroups, setJobFolds } from '../src/desktop/ProjectSessions.tsx';

const sample = vi.hoisted(() => ({ sessions: {} as Record<string, SessionSummary>, workspace: undefined as FolderEntry['workspace'] }));

vi.mock('../src/lib/store.ts', async original => {
  const store = await original<typeof import('../src/lib/store.ts')>();
  const folder = { name: 'サンプル', path: '/sample', agent: 'codex', tags: [{ name: 'A' }], get workspace() { return sample.workspace; } };
  const info = { folders: [folder], aidb: { links: [{ path: folder.path, db: 'sample' }] } };
  const aidb = { sample: { state: 'ok', remaining: 8, questions: 1 } };
  const state = { ...store.getState(), info, aidb, get sessions() { return sample.sessions; } };
  return { ...store, useStore: (select: (s: typeof state) => unknown) => select(state) };
});
vi.mock('../src/lib/aidbRefs.ts', () => ({ useDescribe: () => undefined }));

const key = projectKey('/sample', 'codex');
function renderSidebar(collapsed: string[], session?: Partial<SessionSummary> | Partial<SessionSummary>[], open = false, workspaceProject?: string) {
  const at = '2026-01-01T00:00:00Z';
  const rows = Array.isArray(session) ? session : session ? [session] : [];
  sample.sessions = Object.fromEntries(rows.map((row, i) => {
    const id = i === 0 ? 's' : 's' + i;
    return [id, {
      id, title: 'サンプルの会話', agent: 'codex', cwd: '/sample', job: 'A', updatedAt: at, statusSince: at,
      pinned: false, ...row,
    } as SessionSummary];
  }));
  const panes = open ? [{ id: 'one', sessionId: 's' }] : [];
  const noop = () => {};
  return renderToStaticMarkup(createElement(Sidebar, {
    layout: { panes, custom: [], focused: open ? 'one' : null, sidebarOpen: true, collapsed, groupedProjects: [key], workspaceProject },
    update: noop, onNew: noop, onStartIn: noop, onViewer: noop, archivedOpen: false, setArchivedOpen: noop, onSettings: noop,
  }));
}

function project(key: string, ...jobs: (string | undefined)[]): Project {
  const sessions = jobs.map((job, i) => ({ job, id: String(i) }) as SessionSummary);
  return { key, name: key, path: '/sample', agent: 'codex', registered: true, sessions, waiting: 0 };
}

describe('左一覧のワークスペース', () => {
  it('案件別・一覧はアイコンと操作説明を使い、追加先がある場合だけリポジトリを表示する', () => {
    const session = { status: 'idle', rank: 6 } as const;
    const original = renderSidebar([], session);
    expect(original).toContain('data-hover="会話を案件ごとにまとめて表示"');
    expect(original).toContain('data-hover="案件を分けずに全会話を一覧表示"');
    expect(original).not.toMatch(/>(案件別|一覧)<|workspace-toggle/);
    sample.workspace = [{ name: '参考資料', path: '/docs', access: 'read' }];
    try {
      const html = renderSidebar([], session);
      expect(html).toContain('aria-expanded="false" data-hover="リポジトリと権限を表示"');
      expect(html).not.toContain('参考資料');
      const opened = renderSidebar([], session, false, key);
      expect(opened).toContain('リポジトリの詳細を閉じる');
      expect(renderSidebar([key], session)).not.toContain('workspace-toggle');
      const rows = (s: string) => s.slice(s.indexOf('class="project-job"'));
      expect(rows(html)).toBe(rows(original));
      expect(rows(opened)).toBe(rows(original));
    } finally { sample.workspace = undefined; }
  });

  it('Git の有無と読み書きは独立し、未判定でも登録先を失わない', () => {
    const folder: FolderEntry = { name: '本体', path: '/main', agent: 'codex', workspace: [
      { name: '部品', path: '/lib', access: 'read' }, { name: '出力', path: '/out', access: 'write' },
    ] };
    const render = (repositories: Set<string> | null) =>
      renderToStaticMarkup(createElement(WorkspaceFolders, { folder, repositories })).replace(/<[^>]+>/g, '');
    expect(render(new Set(['/main', '/lib']))).toContain('リポジトリ 2設定上の権限本体メイン/main読み書き部品/lib読取専用補助フォルダ　1出力/out読み書き');
    expect(render(new Set(['/lib']))).toContain('本体メイン/main読み書きリポジトリ 1');
    expect(render(null)).toContain('登録フォルダ設定上の権限本体メイン/main読み書き部品/lib読取専用出力/out読み書き');
  });
});

describe('左一覧の状態とペイン番号', () => {
  it('見出しとメニューから、URLを設定した有効なプロジェクトのビュワーだけを開ける', () => {
    const open = vi.fn();
    const p = { ...project(key), viewerUrl: 'https://example.com/viewer' };
    const action = projectViewerAction(p, open);
    expect(action?.label).toBe('ビュワーを開く');
    action?.onClick();
    expect(open).toHaveBeenCalledWith(p, p.viewerUrl);
    expect(projectViewerAction(project(key), open)).toBeNull();
    expect(projectViewerAction({ ...p, archived: true }, open)).toBeNull();
    expect(projectViewerAction({ ...p, registered: false }, open)).toBeNull();
  });

  it.each([
    [59, '59s', '59秒前'], [60, '1m', '1分前'], [3599, '59m', '59分前'],
    [3600, '1h', '1時間前'], [71999, '19h', '19時間前'], [86399, '23h', '23時間前'],
    [86400, '1d', '1日前'], [172799, '1d', '1日前'], [172800, '2d', '2日前'],
  ] as const)('未読の経過時間はホバー時だけ表示する（%i秒）', (seconds, expected, hint) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000);
    try {
      const html = renderSidebar([], { status: 'idle', rank: 3, unread: true, updatedAt: '2025-12-01T00:00:00Z' });
      expect(html.replace(/<[^>]*>/g, '')).not.toContain(expected);
      expect(html).toContain(`サンプル · 未読 · ${hint}`);
    } finally {
      clock.mockRestore();
    }
  });

  it('固定グループの許可待ちと進行中の行にも経過時間を出さない', () => {
    const html = renderSidebar([key], [{ status: 'waiting_approval', rank: 1 }, { status: 'running', rank: 4 }]);
    expect(html).toContain('サンプル · 許可待ち');
    expect(html).toContain('サンプル · 進行中');
    expect(html).not.toContain('<time');
  });

  it('週と5時間の枠は棒の中に期間を添え、その他の枠は左に名前を残す', () => {
    const html = renderToStaticMarkup(createElement(UsageCompact, { agent: 'codex', now: 1000, usage: [
      { type: 'usage', label: '週間', windowMinutes: 10080, percent: 60.8 },
      { type: 'usage', label: '5時間', percent: 0 },
      { type: 'usage', label: 'weekly', percent: 95, resetsAt: new Date(1000).toISOString() },
      { type: 'usage', label: 'その他', percent: 80 },
    ] }));
    expect(html).toContain('<b>61/w</b>');
    expect(html).toContain('<b>0/5h</b>');
    expect(html).toContain('<b>—/w</b>');
    expect(html).not.toMatch(/>1w<|>5h</);
    expect(html).toContain('>その他</span>');
    expect(html).toContain('<b>80</b>');
  });

  it('作業中・ピン止め・表示中の行とは別に、終了した履歴を新しい順に3件まで出す', () => {
    const history = { status: 'idle', rank: 6 } as const;
    const html = renderSidebar([], [
      { ...history, title: '表示中の会話' },
      { ...history, title: '固定の会話', pinned: true },
      { title: '作業中の会話', status: 'running', rank: 4 },
      ...[1, 2, 3, 4].map(day => ({ ...history, title: '履歴' + day, updatedAt: `2026-02-0${day}T00:00:00Z` })),
    ], true);
    const rows = html.slice(html.lastIndexOf('class="project-rows"'));
    expect([...rows.matchAll(/class="srow-title ellipsis">([^<]+)/g)].map(m => m[1])).toEqual([
      '固定の会話', '作業中の会話', '履歴4', '履歴3', '履歴2', '表示中の会話',
    ]);
    expect(html).toContain('さらに表示（残り 1 件）');
  });

  it('プロジェクト見出しに編集や対応待ちの件数を重ねず、固定グループと個別設定を残す', () => {
    const html = renderSidebar([], { status: 'waiting_input', rank: 2 });
    expect(html).toContain('確認・未読・進行中');
    expect(html).toContain('のプロジェクト設定');
    expect(html).not.toContain('プロジェクトを編集');
    expect(html).not.toContain('対応待ち');
  });

  it('質問の状態は読み上げに残し、固定グループと案件の両方に同じ番号を出す', () => {
    const html = renderSidebar([], { status: 'waiting_input', rank: 2 }, true);
    expect(html.match(/class="srow-status st-question"[^>]*><span>1<\/span>/g)).toHaveLength(2);
    expect(html).toContain('ペイン1で表示中');
    expect(html).toContain('サンプル · 質問');
    expect(html).not.toContain('srow-sub');
    expect(html).not.toContain('<time');
  });

  it('後で読むの時計を残して、補足と経過時間を省く', () => {
    const html = renderSidebar([], { status: 'idle', laterSince: '2026-01-01T00:00:00Z', rank: 5 });
    expect(html).toContain('aria-label="後で読む"');
    expect(html).toContain('class="pin-mark"');
    expect(html).not.toContain('srow-sub');
    expect(html).not.toContain('<time');
  });

  it('許可待ちは番号欄と会話の補足の両方で伝える', () => {
    const html = renderSidebar([], { status: 'waiting_approval', rank: 1 });
    expect(html).toContain('class="srow-status st-approval"');
    expect(html).toContain('class="srow-sub st st-approval">許可待ち');
  });

  it('停止行は開いたら通常の大きさに戻し、停止時間は表示しない', () => {
    const stopped = { status: 'stopped', rank: 6 } as const;
    expect(renderSidebar([], stopped)).toContain('srow-quiet');
    const html = renderSidebar([], stopped, true);
    expect(html).not.toContain('srow-quiet');
    expect(html).toContain('>停止</span>');
    expect(html).not.toContain('停止 ·');
    expect(renderSidebar([], { ...stopped, unread: true, rank: 3 })).not.toContain('srow-quiet');
  });
});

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
