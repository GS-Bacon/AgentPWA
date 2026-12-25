import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

const sessions: DriverSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map((s) => s.stop())); vi.unstubAllEnvs(); });
function setup() {
  const server = new FakeServer();
  const driver = createDriver({ launch: server.launch, version: async () => 'codex-cli 0.174.0-alpha.17' });
  const events: DriverEvent[] = [];
  const start = async (resumeToken?: string) => {
    const session = await driver.start({ sessionId: 'features', cwd: process.cwd(), permissionMode: 'ask', resumeToken }, (e) => events.push(e));
    sessions.push(session);
    return session;
  };
  return { server, driver, events, start };
}
const skill = { name: 'review', path: '/skills/review/SKILL.md', enabled: true, description: 'レビューする' };
const turn = (clientId: string, id = 'saved-turn') => ({ id, status: 'completed', items: [
  { type: 'userMessage', id: 'saved-user', clientId, content: [] }, { type: 'agentMessage', id: 'saved-assistant', text: '報告' },
] });

describe('スラッシュ補完と実行', () => {
  it('有効なスキルと設定コマンドだけを返し、推論せずに終了する', async () => {
    const { driver, server } = setup();
    server.skills = [skill, { ...skill, description: '重複' }, { ...skill, name: 'disabled', enabled: false },
      { ...skill, name: 'bad name' }, { ...skill, name: 'model' }];
    expect(await driver.listCommands!(process.cwd())).toEqual([
      expect.objectContaining({ name: 'model' }), expect.objectContaining({ name: 'effort' }), { name: 'review', description: 'レビューする' },
    ]);
    expect(server.messages.some((m) => m.method === 'turn/start' || m.method === 'thread/start')).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });
  it('スキルは明示的な skill 入力で渡し、元の発言を残す', async () => {
    const { start, server, events } = setup(); server.skills = [skill];
    const session = await start();
    await session.send({ type: 'send', text: '/review 変更点を確認' });
    expect(server.messages.find((m) => m.method === 'turn/start')?.params.input).toContainEqual({ type: 'skill', name: 'review', path: skill.path });
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', role: 'user', text: '/review 変更点を確認' }));
  });
  it('/model と /effort は設定を変え、モデルへの指示を発生させない', async () => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'send', text: '/model gpt-test' });
    await session.send({ type: 'send', text: '/effort high' });
    expect(events.at(-1)).toMatchObject({ type: 'model', model: 'gpt-test', effort: 'high' });
    await session.send({ type: 'send', text: '/effort default' });
    expect(events.at(-1)).toMatchObject({ type: 'model', effort: undefined });
    await expect(session.send({ type: 'send', text: '/effort invalid' })).rejects.toThrow('エフォート');
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it('無効なスキルや未知の / は通常の本文にする', async () => {
    const { start, server } = setup(); server.skills = [{ ...skill, enabled: false }]; const session = await start();
    await session.send({ type: 'send', text: '/review' });
    expect(server.messages.find((m) => m.method === 'turn/start')?.params.input).toEqual([{ type: 'text', text: '/review', text_elements: [] }]);
  });
  it('補完でも API キー認証を拒否して終了する', async () => {
    const { driver, server } = setup(); server.account = { type: 'apiKey' };
    await expect(driver.listCommands!('.')).rejects.toThrow('従量課金');
    expect(server.child.exitCode).toBe(0);
    expect(server.messages.some((m) => m.method === 'skills/list')).toBe(false);
  });
  it('実行中のスキルも本文と明示入力を steer に渡す', async () => {
    const { start, server } = setup(); server.skills = [skill]; const session = await start();
    await session.send({ type: 'send', text: '開始' });
    await session.send({ type: 'send', text: '/review 途中の確認' });
    expect(server.messages.find((m) => m.method === 'turn/steer')?.params).toMatchObject({
      expectedTurnId: 'turn-1', input: [
        { type: 'text', text: '/review 途中の確認', text_elements: [] },
        { type: 'skill', name: 'review', path: skill.path },
      ],
    });
  });
});

describe('コンテキスト使用量', () => {
  it('累計ではなく直近のトークン数を使い、不正値・他スレッドを除外する', async () => {
    const { start, server, events } = setup(); await start();
    const usage = { threadId: 'thread-test', tokenUsage: { total: { totalTokens: 999999 }, last: { totalTokens: 420 }, modelContextWindow: 1000 } };
    server.notify('thread/tokenUsage/updated', usage);
    server.notify('thread/tokenUsage/updated', usage);
    server.notify('thread/tokenUsage/updated', { ...usage, threadId: 'unrelated' });
    server.notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: -1 } } });
    server.notify('thread/tokenUsage/updated', { threadId: 'thread-test', tokenUsage: { last: { totalTokens: 430 }, modelContextWindow: null } });
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', usedTokens: 420, windowTokens: 1000 },
      { type: 'context', usedTokens: 420, windowTokens: 1000 }, { type: 'context', usedTokens: 430 },
    ]);
  });
});

describe('会話の巻き戻しとフォーク', () => {
  it('再開後も clientId とページを使って対象を見つけ、会話だけを戻す', async () => {
    const { start, server, events } = setup(); const session = await start('saved-thread');
    server.handler = (m) => m.method === 'thread/turns/list' ? m.params.cursor
      ? { data: [turn('saved-message')], nextCursor: null } : { data: [turn('newer')], nextCursor: 'next-page' } : undefined;
    await session.send({ type: 'rewind', messageId: 'saved-message', restore: 'conversation' });
    expect(server.messages.find((m) => m.method === 'thread/revert')?.params).toEqual({ threadId: 'saved-thread', beforeTurnId: 'saved-turn' });
    expect(events.at(-1)).toEqual({ type: 'rewound', messageId: 'saved-message' });
  });
  it.each(['code', 'both'] as const)('対象が見つからないときは %s でも何も戻さない', async (restore) => {
    const { start, server, events } = setup(); const session = await start();
    await expect(session.send({ type: 'rewind', messageId: 'saved-message', restore })).rejects.toThrow('ターンが見つかりません');
    expect(server.messages.some((m) => m.method === 'thread/revert')).toBe(false);
    expect(events.some((e) => e.type === 'rewound')).toBe(false);
  });
  it('新しいターンだけを対象にし、実行中の追加指示は rewindable にしない', async () => {
    const { start, events } = setup(); const session = await start();
    await session.send({ type: 'send', text: '開始' }); await session.send({ type: 'send', text: '追加' });
    expect(events.flatMap((e) => e.type === 'message' && e.role === 'user' ? [e.rewindable] : [])).toEqual([true, undefined]);
    await expect(session.send({ type: 'rewind', messageId: 'anything', restore: 'conversation' })).rejects.toThrow('作業中');
  });
  it('フォークは指定ターンの終わりまでとし、元のスレッドを変えない', async () => {
    const { driver, server } = setup(); server.turns = [turn('saved-message')];
    expect(await driver.forkToken!({ cwd: '.', resumeToken: 'original', messageId: 'saved-message' })).toBe('thread-fork');
    expect(server.messages.find((m) => m.method === 'thread/fork')?.params).toMatchObject({ threadId: 'original', lastTurnId: 'saved-turn', deferGoalContinuation: true });
    expect(server.messages.some((m) => m.method === 'thread/revert' || m.method === 'turn/start')).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });
  it('同じターンの追加指示まで写してしまうフォークを拒否する', async () => {
    const { driver, server } = setup(); const saved = turn('saved-message');
    saved.items.push({ type: 'userMessage', id: 'steer-user', clientId: 'steer-message', content: [] }); server.turns = [saved];
    await expect(driver.forkToken!({ cwd: '.', resumeToken: 'original', messageId: 'saved-message' })).rejects.toThrow('追加指示');
    expect(server.messages.some((m) => m.method === 'thread/fork')).toBe(false);
  });
  it('巻き戻しがサーバーで失敗したら成功を通知しない', async () => {
    const { start, server, events } = setup(); const session = await start(); server.turns = [turn('saved-message')];
    server.handler = (m) => m.method === 'thread/revert' ? { error: { code: -32602 } } : undefined;
    await expect(session.send({ type: 'rewind', messageId: 'saved-message', restore: 'conversation' })).rejects.toThrow();
    expect(events.some((e) => e.type === 'rewound')).toBe(false);
  });
  it('legacy の再開を変換せず、対象にできない発言には印を付けない', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/resume' ? {
      thread: { id: m.params.threadId, historyMode: 'legacy', turns: [] },
    } : undefined;
    const session = await start('legacy-thread');
    await session.send({ type: 'send', text: '開始' });
    expect(server.messages.find((m) => m.method === 'thread/resume')?.params).not.toHaveProperty('historyMode');
    expect(events.find((e) => e.type === 'message' && e.role === 'user')).not.toHaveProperty('rewindable');
  });
  it.each(['missing', 'inProgress', 'duplicate'] as const)('対象が %s のときは履歴を変更せず、接続を閉じる', async (scenario) => {
    const { driver, server } = setup();
    const saved = { ...turn('saved-message'), status: 'inProgress' };
    server.handler = (m) => m.method === 'thread/turns/list' ? {
      data: scenario === 'inProgress' ? [saved] : [], nextCursor: scenario === 'duplicate' ? 'repeated' : null,
    } : undefined;
    await expect(driver.forkToken!({ cwd: '.', resumeToken: 'original', messageId: 'saved-message' })).rejects.toThrow();
    expect(server.messages.some((m) => ['thread/fork', 'thread/revert', 'turn/start'].includes(m.method))).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });
  it('フォークの前にも認証を検査し、API キーでは履歴も取得しない', async () => {
    const { driver, server } = setup(); server.account = { type: 'apiKey' };
    await expect(driver.forkToken!({ cwd: '.', resumeToken: 'original', messageId: 'saved-message' })).rejects.toThrow('従量課金');
    expect(server.messages.some((m) => ['thread/turns/list', 'thread/fork'].includes(m.method))).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });
});

function spawn(server: FakeServer) {
  server.notify('item/completed', { threadId: 'thread-test', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent',
    status: 'completed', receiverThreadIds: ['child'], prompt: '原因を調べる', agentsStates: { child: { status: 'running', message: null } } } });
}
describe('サブエージェント', () => {
  it('子の発話・ツールを分け、子の使用量と完了で本流の状態を変えない', async () => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'send', text: '開始' }); spawn(server);
    expect(server.messages.find((m) => m.method === 'thread/resume' && m.params.threadId === 'child')?.params)
      .toEqual({ threadId: 'child', excludeTurns: true });
    const at = events.length;
    server.notify('item/agentMessage/delta', { threadId: 'child', itemId: 'answer', delta: '途中' });
    server.notify('item/completed', { threadId: 'child', item: { type: 'agentMessage', id: 'answer', text: '原因の報告' } });
    server.notify('item/completed', { threadId: 'child', item: { type: 'commandExecution', id: 'read', command: 'cat a.ts' } });
    server.notify('thread/tokenUsage/updated', { threadId: 'child', tokenUsage: { last: { totalTokens: 999 } } });
    server.notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', parentToolId: 'subagent:child', text: '原因の報告' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool', parentToolId: 'subagent:child', toolId: 'read' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent', toolId: 'subagent:child', state: 'done', result: '原因の報告' }));
    expect(events.slice(at).some((e) => e.type === 'context' || e.type === 'status' && e.status === 'idle')).toBe(false);
    await session.send({ type: 'interrupt' });
    expect(server.messages.find((m) => m.method === 'turn/interrupt')?.params.turnId).toBe('turn-1');
  });
  it('子からの承認・質問を本流の完了で消さず、子の完了で解決する', async () => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'send', text: '開始' }); spawn(server);
    server.request(800, 'item/commandExecution/requestApproval', { threadId: 'child', command: 'npm test' });
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'waiting_approval' });
    const approval = events.find((e) => e.type === 'approval_request')!;
    await session.send({ type: 'approve', requestId: approval.requestId, decision: 'deny' });
    expect(server.messages.find((m) => m.id === 800)?.result).toEqual({ decision: 'decline' });
    server.request(801, 'item/tool/requestUserInput', { threadId: 'child', questions: [{ id: 'q', question: '形式は？' }] });
    server.notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
    expect(events).toContainEqual({ type: 'question_resolved', requestId: 'rpc:number:801' });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
  });
  it('subAgentActivity と thread/started に対応し、停止時に断片と子の状態を確定する', async () => {
    const { start, server, events } = setup(); const session = await start();
    server.notify('item/started', { threadId: 'thread-test', item: { type: 'subAgentActivity', id: 'activity', kind: 'started', agentThreadId: 'child', agentPath: '/root/review' } });
    server.notify('thread/started', { thread: { id: 'grandchild', parentThreadId: 'child', agentRole: 'explorer', agentNickname: '調査役' } });
    server.notify('item/agentMessage/delta', { threadId: 'grandchild', itemId: 'partial', delta: '途中の調査' });
    await session.stop();
    expect(events).toContainEqual({ type: 'message', role: 'assistant', messageId: 'partial', text: '途中の調査', parentToolId: 'subagent:grandchild' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent', toolId: 'subagent:grandchild', agentType: 'explorer', state: 'stopped' }));
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });
  it('終了後に開始・進捗が届いても状態を戻さず、遅れた報告は反映する', async () => {
    const { start, server, events } = setup(); await start(); spawn(server);
    server.notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
    const at = events.length;
    spawn(server);
    server.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
    server.notify('item/completed', { threadId: 'child', item: { type: 'agentMessage', id: 'late', text: '遅れて届いた報告' } });
    expect(events.slice(at).filter((e) => e.type === 'subagent').every((e) => e.state === 'done' && !e.progress)).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent', state: 'done', result: '遅れて届いた報告' }));
  });
  it('子が親へ送った指示で本流を子として購読しない', async () => {
    const { start, server, events } = setup(); await start(); spawn(server);
    server.notify('item/completed', { threadId: 'child', item: { type: 'collabAgentToolCall', id: 'reply', tool: 'sendInput',
      status: 'completed', receiverThreadIds: ['thread-test'], prompt: '親への報告' } });
    expect(server.messages.filter((m) => m.method === 'thread/resume').map((m) => m.params.threadId)).toEqual(['child']);
    expect(events.some((e) => e.type === 'subagent' && e.toolId === 'subagent:thread-test')).toBe(false);
  });
});
