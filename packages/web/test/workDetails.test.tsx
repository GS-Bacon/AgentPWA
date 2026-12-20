import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DriverEvent, SessionEvent } from '@agentpwa/shared';
import { buildItems, reuseItems, rewoundEvents } from '../src/lib/transcript.ts';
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
  it('初期状態では本文を描画せず、失敗があるときだけ件数を残す', () => {
    const render = (n: number) => renderToStaticMarkup(<WorkDetails failed={n}>途中の文章</WorkDetails>);
    expect(render(0)).toContain('aria-expanded="false"');
    expect(render(0)).toContain('作業詳細');
    expect(render(0)).not.toMatch(/途中の文章|失敗/);
    expect(render(2)).toContain('ツール失敗 2件');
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
