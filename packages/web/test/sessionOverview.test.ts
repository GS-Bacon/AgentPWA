import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PaneHeadInfo } from '../src/desktop/PaneHeadInfo.tsx';
import type { SessionSummary } from '@agentpwa/hub/api';
import { AGENT_KINDS } from '@agentpwa/shared';
import { SessionHeading } from '../src/components/SessionHeading.tsx';
import { describe, expect, it } from 'vitest';
import { sessionDetail, sessionJob } from '../src/lib/sessionOverview.ts';

const session = { title: '調査', folderName: 'サンプル', machine: 'local' };

describe('セッションの見出し', () => {
  it.each([true, false])('案件名はタイトルから分け、プロジェクトはペインだけに表示する（pane=%s）', pane => {
    const job = sessionJob('abc', [{ name: 'ABC', description: '設計' }]);
    expect(job?.label).toBe('ABC 設計');
    const html = renderToStaticMarkup(createElement(SessionHeading, { s: session, job, pane }));
    expect(html).toContain(pane ? '>調査</h2>' : '>調査</h1>');
    expect(html).toMatch(/session-job.*>ABC<.*>設計</);
    expect(html.includes('サンプル · local')).toBe(pane);
  });

  it('未指定は1行、説明のない案件や登録外の案件は記号だけを残す', () => {
    const job = sessionJob(undefined, [{ name: 'ABC' }]);
    expect(job).toBeUndefined();
    expect(renderToStaticMarkup(createElement(SessionHeading, { s: session, job }))).not.toContain('session-job');
    expect(sessionJob('abc', [{ name: 'ABC' }])?.label).toBe('ABC');
    expect(sessionJob('旧案件', [{ name: 'ABC' }])?.label).toBe('旧案件');
  });
});

describe.each(AGENT_KINDS)('%s の会話ペイン', agent => {
  const now = Date.parse('2026-01-01T00:06:00Z');
  function render(extra: Partial<SessionSummary>) {
    const s = {
      ...session, agent, status: 'running', rank: 4, statusSince: '2026-01-01T00:00:00Z',
      pendingApprovals: [], pendingQuestions: [], ...extra,
    } as SessionSummary;
    return renderToStaticMarkup(createElement(PaneHeadInfo, { s, job: sessionJob('ABC'), paneNo: 2, now }));
  }
  it('作業中は番号の枠で状態を示し、名前と案件の後に時間を置く', () => {
    const html = render({});
    expect(html).toContain('aria-label="ペイン2 · 作業中 · 6分"');
    expect(html).toMatch(/srow-status st-running.*<span>2<\/span>.*調査.*ABC.*<time.*>6分</);
    expect(html).not.toContain('st-dot');
  });
  it('後で読むの質問も元の状態色を使い、未解決の間だけ文字を添える', () => {
    const extra = { status: 'waiting_input', rank: 5, laterSince: '2026-01-01T00:01:00Z' } as const;
    const html = render({ ...extra, pendingQuestions: [{} as SessionSummary['pendingQuestions'][number]] });
    expect(html).toContain('srow-status st-question');
    expect(html).toContain('>質問</span>');
    expect(render(extra)).not.toContain('>質問</span>');
  });
  it('許可待ちを文字でも示し、アーカイブ時は待ち表示と時間を外す', () => {
    const s: Partial<SessionSummary> = {
      status: 'waiting_approval', rank: 1, pendingApprovals: [{} as SessionSummary['pendingApprovals'][number]],
    };
    expect(render(s)).toContain('>許可待ち</span>');
    const archived = render({ ...s, archived: true });
    expect(archived).toContain('アーカイブ済み');
    expect(archived).not.toMatch(/>許可待ち<|<time/);
  });
});

describe('セッションの概要', () => {
  it('概要が届かないときは名前を使う', () => {
    expect(sessionDetail({ title: '空', overview: {} })).toBe('空');
  });

  it('概要や返答が届いても見出しは一覧と同じ名前を保ち、詳細に要約と返答を残す', () => {
    const s = { title: '調査', overview: { topic: '表示崩れの調査。表が対象。', summarized: true, reply: '列幅を修正しました。確認済みです。' } };
    const html = renderToStaticMarkup(createElement(SessionHeading, { s: { ...session, ...s }, job: undefined }));
    expect(html).toContain('>調査</h1>');
    expect(sessionDetail(s)).toBe('調査\n要約　表示崩れの調査。表が対象。\n直近の返答　列幅を修正しました。確認済みです。');
  });

  it('自動命名後は元の依頼より先に新しい名前を表示する', () => {
    const topic = '表の幅がずれるので調べてください';
    expect(sessionDetail({ title: topic, overview: { topic } })).toBe(topic);
    expect(sessionDetail({ title: '列幅の調査', overview: { topic } })).toBe(`列幅の調査\n依頼　${topic}`);
    expect(sessionDetail({ title: '表の幅…', overview: { topic } })).toBe(topic);
  });

  it('長い名前は詳細で同じ名前を繰り返さない', () => {
    const topic = '📖'.repeat(50);
    const s = { title: topic, overview: { topic } };
    expect(sessionDetail(s)).toBe(topic);
  });
});
