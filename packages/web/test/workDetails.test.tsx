import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DriverEvent, SessionEvent } from '@agentpwa/shared';
import { buildItems, reuseItems, rewoundEvents, workStartedAt } from '../src/lib/transcript.ts';
import { WorkDetails } from '../src/components/WorkDetails.tsx';

const message = (messageId: string, phase?: 'progress' | 'answer'): DriverEvent =>
  ({ type: 'message', messageId, role: 'assistant', text: messageId, phase });
const tool = (toolId: string, state: 'running' | 'failed' | 'done' = 'done'): DriverEvent =>
  ({ type: 'tool', toolId, name: 'Read', summary: '例', state });
const rows = (list: DriverEvent[], running = false) => {
  const events: SessionEvent[] = list.map((e, seq) => ({ ...e, seq, sessionId: 's', at: '' }));
  return buildItems(rewoundEvents(events), { foldWork: { running } });
};

describe('会話の作業詳細', () => {
  it('完了したツールがなくても経過か失敗件数を残し、本文は描画しない', () => {
    const render = (n: number) => renderToStaticMarkup(<WorkDetails done={0} failed={n} cwd="">途中の文章</WorkDetails>);
    expect(render(0)).toContain('aria-expanded="false"');
    expect(render(0)).toContain('<span class="sr-only">作業詳細</span>');
    expect(render(0)).toContain('作業経過');
    expect(render(0)).not.toMatch(/途中の文章|失敗|完了/);
    expect(render(2)).toContain('ツール失敗 2件');
    expect(render(2)).not.toMatch(/作業経過|完了/);
  });

  it('次の依頼でプレビューが消えても、正常終了したツールを重複なく数えて表示する', () => {
    const [work] = rows([
      tool('1', 'running'), tool('1'), message('途中', 'progress'), tool('2'),
      message('回答', 'answer'), { type: 'message', role: 'user', messageId: 'u', text: '次' },
    ]);
    if (work.kind !== 'work') throw new Error('作業詳細がない');
    const html = renderToStaticMarkup(<WorkDetails done={work.done} failed={work.failed} previewText={work.previewText} previewTool={work.previewTool} cwd="">詳細本文</WorkDetails>);
    expect(html).toContain('<span>ツール完了 2件</span>');
    expect(html).not.toMatch(/途中|詳細本文|失敗|Read/);
  });

  it('最後の1文だけを、長い場合も配信途中でも省略せずに出す', () => {
    const render = (text: string) => renderToStaticMarkup(
      <WorkDetails done={1} failed={0} previewText={text} cwd="">詳細本文</WorkDetails>,
    );
    const latest = '結果を' + '順番に'.repeat(40) + '確認します。';
    const html = render('前の経過です。' + latest + '\n');
    expect(html).toContain(`<span class="work-text">${latest}</span>`);
    expect(html).not.toMatch(/前の経過|ツール完了/);
    expect(render('変更しました。次に v1.2 を確認')).toContain('>次に v1.2 を確認</span>');
  });

  it('折りたたみ中も最新の経過と最後に開始したツールを更新し、過去の経過や生の出力を出さない', () => {
    const list: DriverEvent[] = [
      message('最初', 'progress'), tool('1', 'running'),
      { type: 'message_delta', messageId: 'm', phase: 'progress', text: 'テスト' },
      { type: 'message_delta', messageId: 'm', text: 'を確認' },
      { type: 'tool', toolId: '2', name: 'commandExecution', summary: '"C:\\Program Files\\pwsh.exe" -Command npm test', state: 'running' },
      tool('1', 'failed'),
    ];
    const render = () => {
      const [work] = rows(list, true);
      if (work.kind !== 'work') throw new Error('作業詳細がない');
      return renderToStaticMarkup(
        <WorkDetails done={work.done} failed={work.failed} previewText={work.previewText} previewTool={work.previewTool} cwd="">詳細本文</WorkDetails>,
      );
    };
    const html = render();
    expect(html).toContain('テストを確認');
    expect(html).toContain('実行中');
    expect(html).toContain('npm test');
    expect(html).toContain('ツール失敗 1件');
    expect(html).not.toMatch(/最初|Read|詳細本文|pwsh/);
    list.push({ type: 'tool', toolId: '2', name: 'commandExecution', summary: 'npm test', state: 'done', output: '生の出力' });
    expect(render()).toContain('完了');
    expect(render()).not.toMatch(/実行中|生の出力/);
  });

  it('質問で分かれても最新各1件だけを残し、次の依頼では前のプレビューを消す', () => {
    const list: DriverEvent[] = [
      message('経過', 'progress'), tool('1'), { type: 'question', requestId: 'q', prompt: '選択' }, tool('2'),
    ];
    const previews = () => rows(list).filter(i => i.kind === 'work').map(i => [i.previewText, i.previewTool?.toolId]);
    expect(previews()).toEqual([['経過', undefined], [undefined, '2']]);
    list.push({ type: 'message', role: 'user', messageId: 'u', text: '続き' }, tool('3'));
    expect(previews()).toEqual([[undefined, undefined], [undefined, undefined], [undefined, '3']]);
  });

  it('今回の実行開始から待ち時間を含めて数え、履歴の途中からなら状態の開始時刻を使う', () => {
    const events = (['running', 'idle', 'running', 'waiting_approval', 'running', 'waiting_input', 'running'] as const)
      .map((status, seq): SessionEvent => ({ type: 'status', status, sessionId: 's', seq, at: new Date(seq * 1000).toISOString() }));
    expect(workStartedAt(events, events[6].at)).toBe(events[2].at);
    expect(workStartedAt([], events[6].at)).toBe(events[6].at);
    expect(workStartedAt(events.slice(6), events[2].at)).toBe(events[2].at);
  });

  it('Codexの経過とツールを交互に受けても1行で、部分回答と最終回答はそのまま出す', () => {
    const events = [message('調査', 'progress'), tool('1', 'running')];
    const before = rows(events, true);
    const list = [...events, tool('1', 'failed'), message('確認', 'progress'), tool('2'), message('回答', 'answer')];
    const after = rows(list, true);
    expect(after).toMatchObject([
      { kind: 'work', key: before[0].key, failed: 1, entries: [{ text: '調査' }, { kind: 'tools' }, { text: '確認' }, { kind: 'tools' }] },
      { kind: 'assistant', text: '回答' },
    ]);
    expect(reuseItems(after, rows(list, false))).toBe(after);
  });

  it('質問の後に別の経過とツールが続いても、作業中と履歴のどちらでも説明ごと表示する', () => {
    const question = '候補を比較しました。\n\n**このまま進めてよいですか？**\n';
    const list: DriverEvent[] = [
      tool('1'), { type: 'message_delta', messageId: question, text: '候補' }, message(question),
      message('別の項目を調べます。'), tool('2'),
    ];
    for (const running of [true, false]) {
      expect(rows(list, running)).toMatchObject([
        { kind: 'work', done: 1 }, { kind: 'assistant', text: question, streaming: false },
        { kind: 'work', done: 1, previewText: '別の項目を調べます。' },
      ]);
    }
  });

  it('Claudeと旧履歴は末尾の全ブロックを完了時に戻し、次の作業中も残す', () => {
    const list = [message('作業'), tool('1'), message('回答'), message('補足')];
    expect(rows(list, true).map(i => i.kind)).toEqual(['work']);
    expect(rows(list)).toMatchObject([{ kind: 'work' }, { text: '回答' }, { text: '補足' }]);
    expect(rows([...list, { type: 'status', status: 'idle' }, tool('2')], true).map(i => i.kind))
      .toEqual(['work', 'assistant', 'assistant', 'work']);
  });

  it('単独のツールも畳み、質問・承認・エラーを隠さず、巻き戻した作業は消す', () => {
    const list: DriverEvent[] = [
      tool('1'), { type: 'question', requestId: 'q', prompt: '選択' },
      { type: 'approval_request', requestId: 'a', title: '実行', kind: 'command', choices: ['allow', 'deny'] },
      { type: 'error', message: '失敗', fatal: false },
      { type: 'message', messageId: 'u', role: 'user', text: '次' }, tool('2'), { type: 'rewound', messageId: 'u' },
    ];
    expect(rows(list, true).map(i => i.kind)).toEqual(['work', 'question', 'approval', 'error', 'note']);
  });
});
