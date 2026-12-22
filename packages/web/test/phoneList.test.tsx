import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { projectKey } from '../src/lib/projects.ts';
import { PhoneApp } from '../src/phone/PhoneApp.tsx';

const sample = vi.hoisted(() => ({ sessions: {} as Record<string, SessionSummary> }));
vi.mock('../src/lib/store.ts', async original => {
  const store = await original<typeof import('../src/lib/store.ts')>();
  const state = { ...store.getState(), ready: true, get sessions() { return sample.sessions; } };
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

afterEach(() => vi.unstubAllGlobals());

describe('スマホのセッション一覧', () => {
  const running = { status: 'running', rank: 4, activity: 'sample-command' } as const;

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
