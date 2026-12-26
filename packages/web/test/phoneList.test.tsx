import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_KINDS, AGENT_LABEL, type AgentKind } from '@agentpwa/shared';
import type { FolderEntry, SessionSummary, UsageInfo } from '@agentpwa/hub/api';
import { projectKey } from '../src/lib/projects.ts';
import { ProjectSheet } from '../src/phone/ProjectSheet.tsx';
import { PhoneApp } from '../src/phone/PhoneApp.tsx';

const sample = vi.hoisted(() => ({
  sessions: {} as Record<string, SessionSummary>,
  folders: [] as FolderEntry[],
  usage: {} as Partial<Record<AgentKind, UsageInfo[]>>,
}));
vi.mock('../src/lib/store.ts', async original => {
  const store = await original<typeof import('../src/lib/store.ts')>();
  const state = {
    ...store.getState(), ready: true, info: { folders: sample.folders },
    get usage() { return { ...store.getState().usage, ...sample.usage }; },
    get sessions() { return sample.sessions; },
  };
  return { ...store, useStore: (select: (s: typeof state) => unknown) => select(state) };
});

function renderList(rows: Partial<SessionSummary>[], all = false) {
  const at = new Date(Date.now() - 120_000).toISOString();
  sample.sessions = Object.fromEntries(rows.map((row, i) => [String(i), {
    id: String(i), agent: 'codex', cwd: '/sample', folderName: 'サンプル', machine: 'sample-host',
    title: '会話' + i, pinned: false, status: 'idle', rank: 6, updatedAt: at, statusSince: at,
    pendingQuestions: [], pendingApprovals: [], ...row,
  } as SessionSummary]));
  vi.stubGlobal('location', { hash: all ? '#/' : '#/p/' + encodeURIComponent(projectKey('/sample', 'codex')) });
  return renderToStaticMarkup(<PhoneApp archivedOpen={false} setArchivedOpen={() => {}} />);
}

afterEach(() => {
  sample.folders.length = 0;
  sample.usage = {};
  vi.unstubAllGlobals();
});

describe('スマホのセッション一覧', () => {
  const running = { status: 'running', rank: 4, activity: 'sample-command' } as const;

  it('全件と登録済みの一覧にだけ、見出しから独立した新規ボタンを置く', () => {
    expect(renderList([{}])).not.toContain('phone-new-session');
    const folder = { name: 'サンプル', path: '/sample', agent: 'codex' } as const;
    sample.folders.push(folder);
    for (const all of [true, false]) {
      const html = renderList([], all);
      expect(html).toMatch(/<\/main>.*phone-new-session.*aria-label="新しいセッション".*phone-tabs/);
      expect(html.match(/aria-label="新しいセッション"/g)).toHaveLength(1);
    }
    sample.folders[0].archived = true;
    expect(renderList([{}])).not.toContain('phone-new-session');
  });

  it('下部の中央からプロジェクトを開き、表示中の範囲を示す', () => {
    const all = renderList([{}], true);
    const filtered = renderList([{}]);
    expect(all).not.toContain('project-tabs');
    expect(all).toMatch(/phone-tabs.*href="#\/" aria-current="page".*セッション.*aria-haspopup="dialog".*プロジェクト.*設定/);
    expect(filtered).toContain('<button aria-current="page" aria-haspopup="dialog" aria-expanded="false">');
    expect(filtered).not.toContain('role="dialog"');
  });

  it('選択画面は同じ場所の AI を区別し、対応待ちとすべての件数を表示する', () => {
    renderList([{}, { agent: 'claude', rank: 3, unread: true }, { archived: true }]);
    const html = renderToStaticMarkup(<ProjectSheet current={projectKey('/sample', 'claude')} close={() => {}} select={() => {}} />);
    expect(html).toContain('プロジェクトを検索');
    expect(html.match(/class="phone-project"/g)).toHaveLength(3);
    expect(html).toMatch(/aria-current="page"><svg[^>]*aria-label="Claude".*対応待ち 1 件.*1 件/);
    expect(html).toMatch(/すべて.*対応待ち 1 件.*2 件/);
  });

  it('見出しを挟まずに既存の優先順を保ち、通常行には端末・コマンド・時間を出さない', () => {
    const html = renderList([{}, running, { pinned: true }, { rank: 5, laterSince: '2026-01-01' }]);
    expect(html).toMatch(/会話2.*会話1.*会話3.*会話0/);
    expect(html).not.toMatch(/<h2|sample-host|sample-command|2分/);
    expect(html).toContain('srow-status st-running');
    expect(html).toContain('aria-label="後で読む"');
    expect(html).toContain('aria-label="ピン止め"');
  });

  it('「すべて」は所属を残し、実行内容を省く', () => {
    const html = renderList([running], true);
    expect(html).toMatch(/会話0.*row-sub ellipsis.*サンプル/);
    expect(html).not.toContain('sample-command');
  });

  it('質問・エラーと作業中の行を残し、履歴だけを10件ずつ表示する', () => {
    const question = { prompt: 'どちらを選びますか？' } as SessionSummary['pendingQuestions'][number];
    const html = renderList([{ rank: 2, status: 'waiting_input', pendingQuestions: [question] },
      running, { status: 'error' }, ...Array(10).fill({})]);
    expect(html).toContain(question.prompt);
    expect(html).toContain('st-error">エラー');
    expect(html.match(/class="row-title/g)).toHaveLength(12);
    expect(html).toContain('さらに表示（残り 1 件）');
  });
});

describe('スマホの見出しの利用枠', () => {
  const short = { type: 'usage', label: '5時間枠', windowMinutes: 300, percent: 0 } as const;
  const week = { type: 'usage', label: '週間', windowMinutes: 10080, percent: 80 } as const;

  it('一覧では受信した全AIを見出しと件数の間に表示し、プロジェクトでは担当だけを表示する', () => {
    for (const agent of AGENT_KINDS) sample.usage[agent] = [week, short];
    const all = renderList([{}], true);
    expect(all).toMatch(/セッション<\/span><\/h1>.*phone-usage.*1 セッション/);
    const project = renderList([{}]);
    for (const agent of AGENT_KINDS) {
      const label = AGENT_LABEL[agent] + ' 使用率 5時間枠 0%, 週間 80%';
      expect(all).toContain(label);
      expect(project.includes(label)).toBe(agent === 'codex');
    }
    expect(project).toMatch(/サンプル<\/span><\/h1>.*phone-usage.*\/sample/);
  });

  it('未受信の枠は非表示にし、期限切れは古い数値を出さない', () => {
    expect(renderList([{}], true)).not.toContain('phone-usage');
    sample.usage.codex = [{ ...week, resetsAt: new Date(0).toISOString() }];
    const html = renderList([{}]);
    expect(html).toContain('週間 更新待ち');
    expect(html).toContain('<b>—</b>');
    expect(html).not.toContain('80%');
  });

  it('同じ期間の追加枠があっても見出しに通常枠を優先し、期間が未指定ならラベルから判断する', () => {
    sample.usage.codex = [{ ...week, label: '別枠（週間）', percent: 90 }, week, { ...short, windowMinutes: undefined }];
    const html = renderList([{}]);
    expect(html.match(/class="phone-meter"/g)).toHaveLength(2);
    expect(html).toContain('5時間枠 0%, 週間 80%');
  });
});
