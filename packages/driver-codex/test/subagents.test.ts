import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';
import type { Wire } from '../src/rpc.ts';

const sessions: DriverSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map((s) => s.stop())); vi.unstubAllEnvs(); });
function setup() {
  const server = new FakeServer();
  const events: DriverEvent[] = [];
  const driver = createDriver({ launch: server.launch, version: async () => 'codex-cli 0.177.0-alpha.2.1' });
  const start = async (resumeToken?: string) => {
    const session = await driver.start({ sessionId: 'subagent-test', cwd: process.cwd(), permissionMode: 'ask', resumeToken }, (e) => events.push(e));
    sessions.push(session);
    return session;
  };
  return { server, events, start };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function collab(id = 'spawn', tool = 'spawnAgent', child = 'child', status = 'running'): Wire {
  return { id, type: 'collabAgentToolCall', tool, status: 'completed', receiverThreadIds: [child],
    prompt: id === 'spawn' ? '調査する' : '追加の調査', agentsStates: { [child]: { status, message: null } } };
}
function notify(server: FakeServer, item = collab(), threadId = 'thread-test') {
  server.notify('item/completed', { threadId, item });
}
function finish(server: FakeServer, status = 'completed', id = 'child-turn', threadId = 'child') {
  server.notify('turn/completed', { threadId, turn: { id, status } });
}
const subevents = (events: DriverEvent[], id = 'subagent:child') => events.filter((e): e is Extract<DriverEvent, { type: 'subagent' }> => e.type === 'subagent' && e.toolId === id);
const savedTurn = (id: string, items: Wire[], status = 'completed') => ({ id, status, items });

describe('子の依頼と状態の分離', () => {
  it.each(['sendInput', 'followupTask', 'resumeAgent'])('完了後の %s を別の依頼として表示する', async (tool) => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
    finish(server);
    const at = events.length;
    notify(server, collab('followup', tool));
    server.notify('turn/started', { threadId: 'child', turn: { id: 'next-turn' } });
    server.notify('item/agentMessage/delta', { threadId: 'child', turnId: 'next-turn', itemId: 'next-answer', delta: '追加の報告' });
    // 古いターンや起動項目が再送されても、新しい依頼を終わらせない。
    notify(server); finish(server);
    expect(subevents(events, 'subagent:child:followup').at(-1)).toMatchObject({ state: 'running', prompt: '追加の調査', progress: '返答を作成中' });
    expect(events.slice(at)).toContainEqual(expect.objectContaining({ type: 'message_delta', parentToolId: 'subagent:child:followup' }));
    expect(subevents(events.slice(at)).every((e) => e.state !== 'running')).toBe(true);
    finish(server, 'completed', 'next-turn');
    expect(subevents(events, 'subagent:child:followup').at(-1)).toMatchObject({ state: 'done' });
    expect(server.messages.filter((m) => m.method === 'thread/resume' && m.params.threadId === 'child')).toHaveLength(1);
  });

  it('親の追加依頼通知より先に新しい子のターンが届いても表示を二重に作らない', async () => {
    const { start, server, events } = setup(); await start(); notify(server); finish(server);
    server.notify('turn/started', { threadId: 'child', turn: { id: 'new-turn' } });
    notify(server, collab('followup', 'followupTask'));
    expect(subevents(events, 'subagent:child:new-turn').at(-1)).toMatchObject({ state: 'running', prompt: '追加の調査' });
    expect(subevents(events, 'subagent:child:followup')).toHaveLength(0);
  });

  it('前の依頼で始まった wait の遅い完了を追加依頼へ適用しない', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    const waiting = collab('wait-old', 'wait');
    server.notify('item/started', { threadId: 'thread-test', item: { ...waiting, status: 'inProgress' } });
    finish(server);
    notify(server, collab('followup', 'followupTask'));
    notify(server, { ...waiting, agentsStates: { child: { status: 'completed', message: '前の報告' } } });
    expect(subevents(events, 'subagent:child:followup').at(-1)).toMatchObject({ state: 'running', prompt: '追加の調査' });
  });

  it('孫の起動ツールを子のペインへ置き、孫の発話も分ける', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    notify(server, collab('grand-spawn', 'spawnAgent', 'grandchild'), 'child');
    server.notify('item/completed', { threadId: 'grandchild', item: { id: 'grand-answer', type: 'agentMessage', text: '孫の報告' } });
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool', toolId: 'subagent:grandchild', parentToolId: 'subagent:child' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'grand-answer', parentToolId: 'subagent:grandchild' }));
  });

  it('孫が子へ連絡しても、子を孫の下へ移さない', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    notify(server, collab('grand-spawn', 'spawnAgent', 'grandchild'), 'child');
    notify(server, collab('to-parent', 'sendMessage', 'child'), 'grandchild');
    expect(events.every((e) => e.type !== 'tool' || e.toolId !== 'subagent:child' || !e.parentToolId)).toBe(true);
  });

  it.each(['interrupted', 'failed'])('子の %s で断片と未解決要求を確定し、本流の中断先を維持する', async (status) => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'send', text: '開始' }); notify(server);
    server.notify('item/agentMessage/delta', { threadId: 'child', turnId: 'child-turn', itemId: 'partial', delta: '断片' });
    server.request(800, 'item/tool/requestUserInput', { threadId: 'child', turnId: 'child-turn', questions: [{ id: 'q', question: '形式は？' }] });
    finish(server, status);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'partial', text: '断片', parentToolId: 'subagent:child' }));
    expect(events).toContainEqual({ type: 'question_resolved', requestId: 'rpc:number:800' });
    expect(subevents(events).at(-1)).toMatchObject({ state: status === 'failed' ? 'failed' : 'stopped' });
    await session.send({ type: 'interrupt' });
    expect(server.messages.find((m) => m.method === 'turn/interrupt')?.params).toEqual({ threadId: 'thread-test', turnId: 'turn-1' });
  });

  it.each(['closeAgent', 'interruptAgent'])('%s の結果でも発話の断片を確定する', async (tool) => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.notify('item/agentMessage/delta', { threadId: 'child', itemId: 'partial', delta: '断片' });
    notify(server, { ...collab('stop', tool), agentsStates: {} });
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'partial', parentToolId: 'subagent:child' }));
    expect(subevents(events).at(-1)).toMatchObject({ state: 'stopped' });
  });

  it('再試行しない子のエラーでも質問を閉じ、再試行中は保持する', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.request(800, 'item/tool/requestUserInput', { threadId: 'child', questions: [{ id: 'q', question: '形式は？' }] });
    server.notify('error', { threadId: 'child', willRetry: true });
    expect(events.some((e) => e.type === 'question_resolved')).toBe(false);
    server.notify('error', { threadId: 'child', willRetry: false });
    expect(events).toContainEqual({ type: 'question_resolved', requestId: 'rpc:number:800' });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
  });

  it('古い子のターン完了で新しい質問を閉じない', async () => {
    const { start, server, events } = setup(); await start(); notify(server); finish(server);
    notify(server, collab('followup', 'followupTask'));
    server.request(801, 'item/tool/requestUserInput', { threadId: 'child', turnId: 'next-turn', questions: [{ id: 'q', question: '形式は？' }] });
    finish(server);
    expect(events.some((e) => e.type === 'question_resolved' && e.requestId === 'rpc:number:801')).toBe(false);
    finish(server, 'completed', 'next-turn');
    expect(events).toContainEqual({ type: 'question_resolved', requestId: 'rpc:number:801' });
  });

  it('前の子ターンのエラーで、新しい依頼を失敗にしたり質問を閉じたりしない', async () => {
    const { start, server, events } = setup(); await start(); notify(server); finish(server);
    notify(server, collab('followup', 'followupTask'));
    server.notify('turn/started', { threadId: 'child', turn: { id: 'next-turn' } });
    server.request(801, 'item/tool/requestUserInput', { threadId: 'child', turnId: 'next-turn', questions: [{ id: 'q', question: '形式は？' }] });
    server.notify('error', { threadId: 'child', turnId: 'child-turn', willRetry: false });
    expect(subevents(events, 'subagent:child:followup').at(-1)).toMatchObject({ state: 'running' });
    expect(events.some((e) => e.type === 'question_resolved' && e.requestId === 'rpc:number:801')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'waiting_input' });
  });
});

describe('子の承認・質問の保全', () => {
  it('同じ項目 ID の本流と子で、ファイル差分を取り違えない', async () => {
    const { start, server, events } = setup(); const session = await start(); notify(server);
    for (const [threadId, path] of [['child', 'child.ts'], ['thread-test', 'root.ts']]) {
      server.notify('item/started', { threadId, item: { id: 'edit', type: 'fileChange', changes: [{ path, kind: { type: 'add' }, diff: '追加\n' }] } });
    }
    server.request(800, 'item/fileChange/requestApproval', { threadId: 'child', itemId: 'edit' });
    const approval = events.find((e) => e.type === 'approval_request');
    expect(approval).toMatchObject({ changes: [{ path: 'child.ts', additions: 1, deletions: 0 }] });
    finish(server, 'completed', 'root-turn', 'thread-test');
    await session.send({ type: 'approve', requestId: approval!.requestId, decision: 'allow' });
    expect(server.messages.find((m) => m.id === 800)?.result).toEqual({ decision: 'accept' });
  });

  it('本流が終わった後も子の回答を正しい RPC に返す', async () => {
    const { start, server, events } = setup(); const session = await start(); notify(server);
    server.request('child-question', 'item/tool/requestUserInput', { threadId: 'child', questions: [{ id: 'format', question: '形式は？' }] });
    finish(server, 'completed', 'root-turn', 'thread-test');
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'waiting_input' });
    await session.send({ type: 'answer', requestId: 'rpc:string:child-question', text: '表' });
    expect(server.messages.find((m) => m.id === 'child-question')?.result).toEqual({ answers: { format: { answers: ['表'] } } });
  });

  it('本流が失敗しても、子の未解決の質問を待機状態に残す', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.request(800, 'item/tool/requestUserInput', { threadId: 'child', questions: [{ id: 'q', question: '形式は？' }] });
    finish(server, 'failed', 'root-turn', 'thread-test');
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'waiting_input' });
    expect(events.some((e) => e.type === 'question_resolved')).toBe(false);
  });

  it('別スレッドの解決通知では子の要求を閉じない', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.request(800, 'item/commandExecution/requestApproval', { threadId: 'child', command: 'npm test' });
    server.notify('serverRequest/resolved', { threadId: 'thread-test', requestId: 800 });
    expect(events.some((e) => e.type === 'approval_resolved')).toBe(false);
    server.notify('serverRequest/resolved', { threadId: 'child', requestId: 800 });
    expect(events).toContainEqual({ type: 'approval_resolved', requestId: 'rpc:number:800', decision: 'deny' });
  });

  it('要求より先に解決通知が来ても、解決済みカードを表示しない', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    server.notify('serverRequest/resolved', { threadId: 'child', requestId: 800 });
    server.request(800, 'item/commandExecution/requestApproval', { threadId: 'child', command: 'npm test' });
    expect(events.some((e) => e.type === 'approval_request')).toBe(false);
  });

  it('回答済み要求の再送で確認カードを開き直さない', async () => {
    const { start, server, events } = setup(); const session = await start(); notify(server);
    const params = { threadId: 'child', command: 'npm test' };
    server.request(800, 'item/commandExecution/requestApproval', params);
    await session.send({ type: 'approve', requestId: 'rpc:number:800', decision: 'deny' });
    server.request(800, 'item/commandExecution/requestApproval', params);
    expect(events.filter((e) => e.type === 'approval_request' && e.requestId === 'rpc:number:800')).toHaveLength(1);
  });
});

describe('子の通知の到着順と履歴復元', () => {
  it('親の起動通知より先に届く子と孫の通知・要求を保持する', async () => {
    const { start, server, events } = setup(); await start();
    server.notify('item/agentMessage/delta', { threadId: 'grandchild', itemId: 'early', delta: '先着' });
    server.request(800, 'item/commandExecution/requestApproval', { threadId: 'child', command: 'npm test' });
    server.notify('thread/started', { thread: { id: 'grandchild', parentThreadId: 'child', agentRole: 'explorer' } });
    notify(server);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message_delta', messageId: 'early', parentToolId: 'subagent:grandchild' }));
    expect(events.at(-1)).not.toMatchObject({ type: 'status', status: 'stopped' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_request', requestId: 'rpc:number:800' }));
    expect(events.some((e) => e.type === 'message_delta' && !e.parentToolId)).toBe(false);
  });

  it('本流の開始応答より先着した子の完了で本流を完了扱いにしない', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => {
      if (m.method !== 'thread/start') return;
      notify(server); finish(server);
      server.notify('item/completed', { threadId: 'child', item: { id: 'early-answer', type: 'agentMessage', text: '先着の報告' } });
      return undefined;
    };
    const session = await start();
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'early-answer', parentToolId: 'subagent:child' }));
    await session.send({ type: 'send', text: '本流の作業' });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'running' });
  });

  it('ページ付きの本流から子と孫を発見し、子の最新報告を復元する', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => {
      if (m.method !== 'thread/turns/list') return;
      if (m.params.threadId === 'saved-root') return m.params.cursor
        ? { data: [savedTurn('new-root', [{ id: 'root-answer', type: 'agentMessage', text: '本流の過去' }])], nextCursor: null }
        : { data: [savedTurn('old-root', [collab()])], nextCursor: 'next' };
      if (m.params.threadId === 'child') return { data: [savedTurn('old-child', [collab('grand-spawn', 'spawnAgent', 'grandchild')]),
        savedTurn('child-latest', [{ id: 'child-answer', type: 'agentMessage', text: '子の最新報告' }])], nextCursor: null };
      return { data: [savedTurn('grand-turn', [{ id: 'grand-answer', type: 'agentMessage', text: '孫の報告' }])], nextCursor: null };
    };
    await start('saved-root');
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'child-answer', parentToolId: 'subagent:child' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'grand-answer', parentToolId: 'subagent:grandchild' }));
    expect(events.some((e) => e.type === 'message' && e.messageId === 'root-answer')).toBe(false);
    expect(subevents(events).at(-1)).toMatchObject({ state: 'done', result: '子の最新報告' });
    expect(server.messages.filter((m) => m.method === 'thread/resume' && m.params.threadId !== 'saved-root').map((m) => m.params)).toEqual([
      { threadId: 'child', excludeTurns: true }, { threadId: 'grandchild', excludeTurns: true },
    ]);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });

  it('legacy の再開応答からも子を復元し、追加の履歴取得をしない', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/resume' ? { thread: {
      id: m.params.threadId, historyMode: 'legacy', turns: m.params.threadId === 'saved-root'
        ? [savedTurn('root', [collab()])] : [savedTurn('child-turn', [{ id: 'answer', type: 'agentMessage', text: '保存済みの報告' }])],
    } } : undefined;
    await start('saved-root');
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'answer', parentToolId: 'subagent:child' }));
    expect(server.messages.some((m) => m.method === 'thread/turns/list')).toBe(false);
  });

  it('legacy の本文を除いた購読応答では、thread/read で子の履歴を読む', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => {
      if (m.method === 'thread/resume' && m.params.threadId === 'child') return {
        thread: { id: 'child', historyMode: 'legacy', turns: [] },
      };
      if (m.method === 'thread/read') return { thread: { id: 'child', historyMode: 'legacy', turns: [savedTurn('child-turn', [
        { id: 'answer', type: 'agentMessage', text: '保存済みの報告' },
      ])] } };
    };
    await start(); notify(server); await tick();
    expect(server.messages.find((m) => m.method === 'thread/read')?.params).toEqual({ threadId: 'child', includeTurns: true });
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', messageId: 'answer', parentToolId: 'subagent:child' }));
  });

  it('ページ付き履歴の実行中ターンを再開し、追加指示を steer へ渡す', async () => {
    const { start, server } = setup();
    server.turns = [savedTurn('saved-active', [], 'inProgress')];
    const session = await start('saved-root');
    await session.send({ type: 'send', text: '追加の指示' });
    expect(server.messages.find((m) => m.method === 'turn/steer')?.params).toMatchObject({ threadId: 'saved-root', expectedTurnId: 'saved-active' });
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });

  it('取得中の本流の完了を、履歴の古い実行中状態で巻き戻さない', async () => {
    const { start, server } = setup();
    server.handler = (m) => {
      if (m.method !== 'thread/turns/list') return;
      finish(server, 'completed', 'saved-active', 'saved-root');
      return { data: [savedTurn('saved-active', [], 'inProgress')], nextCursor: null };
    };
    const session = await start('saved-root');
    await session.send({ type: 'send', text: '次の指示' });
    expect(server.messages.some((m) => m.method === 'turn/steer')).toBe(false);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(true);
  });

  it('再開応答の後に履歴で完了を確認した本流には、新しいターンを始める', async () => {
    const { start, server } = setup();
    server.handler = (m) => {
      if (m.method === 'thread/resume') return { thread: { id: 'saved-root', historyMode: 'paginated', turns: [savedTurn('saved-active', [], 'inProgress')] } };
      if (m.method === 'thread/turns/list') return { data: [savedTurn('saved-active', [])], nextCursor: null };
    };
    const session = await start('saved-root');
    await session.send({ type: 'send', text: '次の指示' });
    expect(server.messages.some((m) => m.method === 'turn/steer')).toBe(false);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(true);
  });

  it('復元した子の実行中ファイル差分を後続の承認に使う', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/turns/list' && m.params.threadId === 'child' ? {
      data: [savedTurn('child-turn', [{ id: 'saved-edit', type: 'fileChange', status: 'inProgress',
        changes: [{ path: 'saved.ts', kind: { type: 'add' }, diff: '追加\n' }] }], 'inProgress')], nextCursor: null,
    } : undefined;
    await start(); notify(server); await tick();
    server.request(800, 'item/fileChange/requestApproval', { threadId: 'child', itemId: 'saved-edit' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_request', changes: [expect.objectContaining({ path: 'saved.ts', additions: 1 })] }));
  });

  it('取得中に届いた新しい子の通知を古い履歴で上書きしない', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => {
      if (m.method !== 'thread/turns/list') return;
      if (m.params.threadId === 'saved-root') {
        notify(server, collab('live-spawn'), 'saved-root');
        server.notify('turn/started', { threadId: 'child', turn: { id: 'live-turn' } });
        server.notify('item/completed', { threadId: 'child', turnId: 'live-turn', item: { id: 'live-answer', type: 'agentMessage', text: '新しい報告' } });
        return { data: [savedTurn('old-root', [collab('old-spawn', 'spawnAgent', 'child', 'completed')])], nextCursor: null };
      }
      return { data: [savedTurn('old-child', [{ id: 'old-answer', type: 'agentMessage', text: '古い報告' }])], nextCursor: null };
    };
    await start('saved-root');
    expect(subevents(events).at(-1)).toMatchObject({ state: 'running', result: '新しい報告' });
    expect(events.filter((e) => e.type === 'message' && e.messageId === 'live-answer')).toHaveLength(1);
    expect(events.some((e) => e.type === 'message' && e.messageId === 'old-answer')).toBe(false);
  });

  it('確定メッセージとツールの再送、確定後の断片を重複配信しない', async () => {
    const { start, server, events } = setup(); await start(); notify(server);
    for (let i = 0; i < 2; i++) {
      server.notify('item/completed', { threadId: 'child', item: { id: 'answer', type: 'agentMessage', text: '報告' } });
      server.notify('item/completed', { threadId: 'child', item: { id: 'tool', type: 'commandExecution', command: 'npm test' } });
    }
    server.notify('item/agentMessage/delta', { threadId: 'child', itemId: 'answer', delta: '遅れた断片' });
    expect(events.filter((e) => e.type === 'message' && e.messageId === 'answer')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'tool' && e.toolId === 'tool')).toHaveLength(1);
    expect(events.some((e) => e.type === 'message_delta' && e.messageId === 'answer')).toBe(false);
  });

  it.each(['failed', 'duplicate'])('履歴の %s を非致命エラーにし、本流は操作できる', async (scenario) => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/turns/list' ? scenario === 'failed'
      ? { error: { code: -32601 } } : { data: [], nextCursor: 'same' } : undefined;
    const session = await start('saved-root');
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', fatal: false, message: 'サブエージェントの履歴を復元できませんでした' }));
    await session.send({ type: 'send', text: '作業する' });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'running' });
  });

  it('購読に失敗しても本流を止めず、購読失敗を通知する', async () => {
    const { start, server, events } = setup(); await start();
    server.handler = (m) => m.method === 'thread/resume' ? { error: { code: -32602 } } : undefined;
    notify(server); await tick();
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', fatal: false, message: 'サブエージェントの詳細を購読できませんでした' }));
    expect(events.some((e) => e.type === 'status' && e.status === 'stopped')).toBe(false);
  });

  it('停止中に購読応答が来ても、停止後にイベントを出さない', async () => {
    const { start, server, events } = setup(); const session = await start();
    server.handler = (m) => m.method === 'thread/resume' ? { hold: true } : undefined;
    notify(server); await tick();
    await session.stop();
    const at = events.length;
    await tick();
    expect(events.slice(at)).toEqual([]);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });
});
