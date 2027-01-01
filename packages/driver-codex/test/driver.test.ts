import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatPeerMessage, type DriverEvent, type DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';
import { RpcClient } from '../src/rpc.ts';
import { approvalPrefix, commandRule } from '../src/approval.ts';

const sessions: DriverSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map((s) => s.stop())); vi.unstubAllEnvs(); });
function setup() {
  const server = new FakeServer();
  const driver = createDriver({ launch: server.launch, version: async () => 'codex-cli 0.171.0-alpha.13' });
  const events: DriverEvent[] = [];
  const start = async (overrides = {}) => {
    const session = await driver.start({ sessionId: 'hub-test', cwd: process.cwd(), permissionMode: 'ask', ...overrides }, (event) => events.push(event));
    sessions.push(session);
    return session;
  };
  return { server, driver, events, start };
}

describe('課金経路の拒否', () => {
  it.each(['OPENAI_API_KEY', 'CODEX_API_KEY', 'AZURE_OPENAI_API_KEY', 'OPENAI_BASE_URL', 'openai_api_key'])('%s があれば CLI を起動しない', async (key) => {
    vi.stubEnv(key, '秘密の値');
    const launch = vi.fn();
    const driver = createDriver({ launch, version: async () => 'test' });
    const auth = await driver.checkAuth();
    expect(auth).toMatchObject({ ok: false, auth: 'api_key' });
    expect(JSON.stringify(auth)).not.toContain('秘密の値');
    await expect(driver.start({ sessionId: 's', cwd: '.', permissionMode: 'ask' }, () => {})).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
  });
  it.each(['apiKey', 'amazonBedrock', 'gcp', 'unknown'])('アカウント %s では開始しない', async (type) => {
    const { server, start } = setup(); server.account = { type };
    await expect(start({ initialPrompt: '送らない' })).rejects.toThrow();
    expect(server.messages.some((m) => /thread\/start|turn\/start/.test(m.method))).toBe(false);
  });
  it('未ログインを none として返し接続を閉じる', async () => {
    const { server, driver } = setup(); server.account = null;
    expect(await driver.checkAuth()).toMatchObject({ ok: false, auth: 'none' });
    expect(server.child.exitCode).toBe(0);
  });
  it.each([{ model_provider: 'custom' }, { model_providers: { openai: { env_key: 'OTHER_API_KEY' } } }, { forced_login_method: 'api' }])('独自接続設定を拒否する', async (config) => {
    const { server, driver } = setup(); server.config = config;
    expect(await driver.checkAuth()).toMatchObject({ ok: false, auth: 'api_key' });
  });
  it('ChatGPT ログインを返す', async () => {
    const { driver, server } = setup();
    expect(await driver.checkAuth()).toMatchObject({ ok: true, auth: 'subscription' });
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it.each([100, 101, NaN])('利用枠 %s なら送信しない', async (usedPercent) => {
    const { start, server } = setup(); const session = await start();
    server.quota = { rateLimits: { primary: { usedPercent } } };
    await expect(session.send({ type: 'send', text: '送らない' })).rejects.toThrow('追加クレジット');
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it('利用枠を確認できないと送信しない', async () => {
    const { start, server } = setup(); const session = await start(); server.quota = {};
    await expect(session.send({ type: 'send', text: '送らない' })).rejects.toThrow();
  });
  it.each([false, null, undefined])('ordinaryUsageAllowed が %s の場合は残り枠があっても拒否する', async (allowed) => {
    const { start, server } = setup(); const session = await start(); server.quota.ordinaryUsageAllowed = allowed;
    await expect(session.send({ type: 'send', text: '送らない' })).rejects.toThrow('追加クレジット');
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it.each([{ hasCredits: true }, { hasCredits: false, unlimited: true }, null])('追加クレジットや不明な残高 %j を拒否する', async (credits) => {
    const { start, server } = setup(); const session = await start(); server.quota.rateLimits.credits = credits;
    await expect(session.send({ type: 'send', text: '送らない' })).rejects.toThrow();
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it('開始後の認証の変更も毎回検査する', async () => {
    const { start, server, events } = setup(); const session = await start(); server.account = { type: 'apiKey' };
    await expect(session.send({ type: 'send', text: '送らない' })).rejects.toThrow();
    server.notify('account/updated', { authMode: 'apikey' });
    await session.stop();
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });
});

it('起動時に認証済みの設定を再利用し、送信前に再検査する', async () => {
  const { start, server } = setup();
  const session = await start();
  const count = () => server.messages.filter(m => m.method === 'config/read').length;
  expect(count()).toBe(1);
  await session.send({ type: 'send', text: '確認' });
  expect(count()).toBe(2);
  expect(server.messages.some(m => m.method === 'account/rateLimits/read')).toBe(true);
});

describe('コンテキストの使用量（v12）', () => {
  const tokens = { input: 8000, cached: 6000, output: 2000 };
  const totals = { input: 80000, cached: 60000, output: 10000 };
  const last = { inputTokens: 8_000, cachedInputTokens: 6_000, cacheWriteInputTokens: 1_000, outputTokens: 2_000, reasoningOutputTokens: 500, totalTokens: 10_000 };

  it('返答ごとに本流の直近の合計を送り、累計やキャッシュ・推論を二重に数えない', async () => {
    const { start, server, events } = setup();
    const session = await start({ initialPrompt: '最初の指示' });
    const total = { inputTokens: totals.input, cachedInputTokens: totals.cached, outputTokens: totals.output, totalTokens: 90_000 };
    for (const [i, usedTokens] of [10_000, 12_000].entries()) {
      const turnId = `turn-${i + 1}`;
      server.notify('item/completed', { threadId: 'thread-test', item: { type: 'agentMessage', id: `answer-${i}`, text: '返答' } });
      server.tokenUsage('thread-test', turnId, { ...last, totalTokens: usedTokens }, 200_000, total);
      expect(events.at(-1)).toEqual({ type: 'context', usedTokens, windowTokens: 200_000, tokens, totals });
      server.notify('turn/completed', { threadId: 'thread-test', turn: { id: turnId, status: 'completed' } });
      expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
      if (i === 0) await session.send({ type: 'send', text: '次の指示' });
    }
    // 完了通知の後の使用量や、圧縮で減った値も現在値として扱う。
    server.tokenUsage('thread-test', 'turn-2', { ...last, totalTokens: 500 });
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', usedTokens: 10_000, windowTokens: 200_000, tokens, totals },
      { type: 'context', usedTokens: 12_000, windowTokens: 200_000, tokens, totals },
      { type: 'context', usedTokens: 500, windowTokens: 200_000, tokens, totals: tokens },
    ]);
  });

  it('上限不明でも使用量を送り、0 トークンも現在値として扱う', async () => {
    const { start, server, events } = setup(); await start();
    server.tokenUsage('thread-test', 'turn-1', last, null);
    server.tokenUsage('thread-test', 'turn-1', { ...last, totalTokens: 0 }, null);
    expect(events.slice(-2)).toEqual([
      { type: 'context', usedTokens: 10_000, tokens, totals: tokens }, { type: 'context', usedTokens: 0, tokens, totals: tokens },
    ]);
  });

  it.each([undefined, null, {}, { total: last }, { last: null }, ...[-1, 0.5, '100', null, Number.MAX_SAFE_INTEGER + 1].map((totalTokens) => ({ last: { totalTokens } }))])('不明・不正な直近の使用量 %j は送らない', async (tokenUsage) => {
    const { start, server, events } = setup(); await start();
    const count = events.length;
    server.notify('thread/tokenUsage/updated', { threadId: 'thread-test', turnId: 'turn-1', tokenUsage });
    expect(events).toHaveLength(count);
  });

  it.each([undefined, 0, -1, 0.5, '200000', Number.MAX_SAFE_INTEGER + 1])('不明・不正な上限 %j は省略する', async (modelContextWindow) => {
    const { start, server, events } = setup(); await start();
    server.notify('thread/tokenUsage/updated', { threadId: 'thread-test', turnId: 'turn-1', tokenUsage: { last, modelContextWindow } });
    expect(events.at(-1)).toEqual({ type: 'context', usedTokens: 10_000, tokens });
  });

  it('子スレッド・別スレッド・スレッド ID のない通知は使用量を上書きしない', async () => {
    const { start, server, events } = setup(); await start();
    server.tokenUsage('thread-test', 'turn-1', last);
    const count = events.length;
    for (const threadId of ['child-thread', 'other-thread', '', undefined, null]) {
      server.notify('thread/tokenUsage/updated', { threadId, turnId: 'turn-1', tokenUsage: { last, modelContextWindow: 200_000 } });
    }
    expect(events).toHaveLength(count);
  });

  it.each([undefined, 'saved-thread'])('開始・再開（%s）の応答より先に届いた通知から本流の最新値だけを送る', async (resumeToken) => {
    const { start, server, events } = setup();
    const threadId = resumeToken ?? 'thread-test';
    server.handler = (m) => {
      if (!['thread/start', 'thread/resume'].includes(m.method)) return;
      server.tokenUsage(threadId, 'saved-turn', last);
      server.tokenUsage(threadId, 'saved-turn', { ...last, totalTokens: 11_000 });
      server.tokenUsage('child-thread', 'child-turn', { ...last, totalTokens: 999 });
      return undefined;
    };
    await start({ resumeToken });
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', usedTokens: 11_000, windowTokens: 200_000, tokens, totals: tokens },
    ]);
    expect(events.findIndex((e) => e.type === 'context')).toBeGreaterThan(events.findIndex((e) => e.type === 'resume_token'));
    server.tokenUsage(threadId, 'next-turn', last);
    expect(events.at(-1)).toEqual({ type: 'context', usedTokens: 10_000, windowTokens: 200_000, tokens, totals: tokens });
  });

  it('使用量の通知がない再開では推測値を送らず、停止後の通知も送らない', async () => {
    const { start, server, events } = setup();
    const session = await start({ resumeToken: 'saved-thread' });
    expect(events.some((e) => e.type === 'context')).toBe(false);
    expect(server.messages.some((m) => m.method === 'thread/read')).toBe(false);
    await session.stop();
    const count = events.length;
    server.tokenUsage('saved-thread', 'saved-turn', last);
    expect(events).toHaveLength(count);
  });
});

describe('Hub の説明（v13）', () => {
  it('専用操作は新規スレッドで登録し、同じ本流にだけ結果を渡す', async () => {
    const { start, server } = setup();
    const projectOperation = vi.fn().mockResolvedValue({ status: 'pending' });
    await start({ projectOperation });
    const thread = server.messages.find(m => m.method === 'thread/start')!;
    expect(thread.params.dynamicTools).toMatchObject([{ name: 'agentpwa_operation' }]);
    const p = { tool: 'agentpwa_operation', threadId: 'thread-test',
      arguments: { input: '{}', operation: 'project.sessions', requestId: 'request-01' } };
    server.notify('item/completed', { threadId: p.threadId, item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed',
      receiverThreadIds: ['other'], agentsStates: { other: { status: 'running' } },
    } });
    server.request(71, 'item/tool/call', { ...p, threadId: 'other' });
    server.request(72, 'item/tool/call', p);
    await vi.waitFor(() => expect(server.messages.find(m => m.id === 72)?.result.success).toBe(true));
    expect(server.messages.find(m => m.id === 71)?.result.success).toBe(false);
    expect(projectOperation.mock.calls).toEqual([[{ ...p.arguments, input: {} }]]);
    expect(server.messages.find(m => m.id === 72)?.result.contentItems[0].text).toContain('pending');
  });
  it.each([undefined, 'saved-thread'])('初回の命名を本流だけから受け付ける（%s）', async resumeToken => {
    const { start, server } = setup();
    const registerTitle = vi.fn().mockResolvedValue(true);
    await start({ resumeToken, registerTitle });
    const thread = server.messages.find(m => m.method === (resumeToken ? 'thread/resume' : 'thread/start'))!;
    if (resumeToken) expect(thread.params.dynamicTools).toBeUndefined();
    else expect(thread.params.dynamicTools).toMatchObject([{ name: 'agentpwa_title', type: 'function' }]);
    const params = { threadId: resumeToken ?? 'thread-test', tool: 'agentpwa_title', arguments: { title: '動作確認' } };
    server.request(81, 'item/tool/call', { ...params, arguments: { ...params.arguments, sessionId: 'other' } });
    server.request(82, 'item/tool/call', { ...params, namespace: 'other' });
    server.notify('item/completed', { threadId: params.threadId, item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed',
      receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } },
    } });
    server.request(85, 'item/tool/call', { ...params, threadId: 'child' });
    server.request(83, 'item/tool/call', params);
    await vi.waitFor(() => expect(server.messages.find(m => m.id === 83)?.result.success).toBe(true));
    expect(registerTitle.mock.calls).toEqual([['動作確認']]);
    for (const id of [81, 82, 85]) expect(server.messages.find(m => m.id === id)?.result.success).toBe(false);
    registerTitle.mockRejectedValueOnce(new Error('内部情報'));
    server.request(84, 'item/tool/call', params);
    await vi.waitFor(() => expect(server.messages.find(m => m.id === 84)?.result.success).toBe(false));
    expect(JSON.stringify(server.messages)).not.toContain('内部情報');
  });

  const hubGuide = '# Hub の API\nこのセッションの ID: hub-test\n```powershell\nInvoke-RestMethod -Uri http://127.0.0.1:8787/api/info\n```';

  it.each([undefined, 'saved-thread'])('開始・再開（%s）で既存の指示に説明をそのまま足す', async (resumeToken) => {
    const { start, server } = setup();
    server.config.developer_instructions = '既存の開発者向けの指示';
    await start({ hubGuide, resumeToken });
    const thread = server.messages.find((m) => m.method === (resumeToken ? 'thread/resume' : 'thread/start'))!;
    expect(thread.params.developerInstructions).toBe('既存の開発者向けの指示\n\n' + hubGuide);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });

  it.each([undefined, 'saved-thread'])('説明なしの開始・再開（%s）では指示を上書きしない', async (resumeToken) => {
    for (const guide of [undefined, '']) {
      const { start, server } = setup();
      server.config.developer_instructions = '既存の指示';
      await start({ hubGuide: guide, resumeToken });
      const thread = server.messages.find((m) => m.method === (resumeToken ? 'thread/resume' : 'thread/start'))!;
      expect(thread.params).not.toHaveProperty('developerInstructions');
    }
  });

  it('再開を繰り返しても説明を重複させず、新しい説明へ置き換える', async () => {
    let resumeToken: string | undefined;
    for (const guide of [hubGuide, hubGuide, '# 新しい Hub の説明']) {
      const { start, server, events } = setup();
      const session = await start({ hubGuide: guide, resumeToken });
      const thread = server.messages.find((m) => m.method === (resumeToken ? 'thread/resume' : 'thread/start'))!;
      expect(thread.params.developerInstructions).toBe(guide);
      resumeToken = events.find((e) => e.type === 'resume_token')!.token;
      await session.stop();
    }
  });

  it.each(['ask', 'plan'] as const)('%s のターンとモード切り替えではスレッドの説明を再送しない', async (permissionMode) => {
    const { start, server } = setup();
    const session = await start({ hubGuide, permissionMode, initialPrompt: '最初の指示' });
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    const nextMode = permissionMode === 'plan' ? 'ask' : 'plan';
    await session.send({ type: 'set_permission_mode', mode: nextMode });
    await session.send({ type: 'send', text: '次の指示' });
    const turns = server.messages.filter((m) => m.method === 'turn/start');
    expect(turns).toHaveLength(2);
    expect(turns.map((m) => m.params.collaborationMode.mode)).toEqual([
      permissionMode === 'plan' ? 'plan' : 'default', nextMode === 'plan' ? 'plan' : 'default',
    ]);
    for (const turn of turns) {
      expect(turn.params.collaborationMode.settings.developer_instructions).toBeNull();
      expect(turn.params).not.toHaveProperty('developerInstructions');
      expect(JSON.stringify(turn.params)).not.toContain(hubGuide);
    }
    expect(server.messages.find((m) => m.method === 'thread/start')!.params.developerInstructions).toBe(hubGuide);
  });

  it.each(['拒否', '未反映'])('自動承認のフォールバック（%s）でも説明を1回分だけ渡す', async (failure) => {
    const { start, server } = setup();
    server.handler = (m) => {
      if (m.method !== 'thread/start' || m.params.approvalsReviewer !== 'auto_review') return;
      return failure === '拒否'
        ? { error: { code: -32602, message: 'unknown variant `auto_review`' } }
        : { thread: { id: 'thread-test', turns: [] }, approvalsReviewer: 'user' };
    };
    await start({ hubGuide, permissionMode: 'auto' });
    const threads = server.messages.filter((m) => ['thread/start', 'thread/resume'].includes(m.method));
    expect(threads).toHaveLength(2);
    expect(threads.map((m) => m.params.developerInstructions)).toEqual([hubGuide, hubGuide]);
    expect(threads[1].params.approvalsReviewer).toBe('user');
  });

  it('他セッションからの本文を send と steer と user イベントにそのまま渡す', async () => {
    const { start, server, events } = setup();
    const session = await start({ hubGuide });
    const text = formatPeerMessage({ sessionId: 'peer-id', title: '依頼元', agent: 'claude' }, '対応をお願いします');
    await session.send({ type: 'send', text });
    await session.send({ type: 'send', text });
    const turns = server.messages.filter((m) => ['turn/start', 'turn/steer'].includes(m.method));
    expect(turns.map((m) => m.params.input)).toEqual([
      [{ type: 'text', text, text_elements: [] }], [{ type: 'text', text, text_elements: [] }],
    ]);
    expect(events.filter((e) => e.type === 'message' && e.role === 'user')).toEqual([
      expect.objectContaining({ text }), expect.objectContaining({ text }),
    ]);
  });
});

describe('セッションと状態遷移', () => {
  it('初期化、開始、再開トークン、追加指示、中断、再送信', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '最初の指示', resumeToken: 'saved-thread' });
    expect(server.messages.slice(0, 2).map((m) => m.method)).toEqual(['initialize', 'initialized']);
    expect(events).toContainEqual({ type: 'resume_token', token: 'saved-thread' });
    await session.send({ type: 'send', text: '追加指示' });
    expect(server.messages.find((m) => m.method === 'turn/steer')?.params).toMatchObject({ threadId: 'saved-thread', expectedTurnId: 'turn-1' });
    await session.send({ type: 'interrupt' });
    expect(server.messages.find((m) => m.method === 'turn/interrupt')?.params.turnId).toBe('turn-1');
    server.notify('turn/completed', { threadId: 'saved-thread', turn: { id: 'turn-1', status: 'interrupted' } });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
    await session.send({ type: 'send', text: '次の指示' });
    expect(server.messages.filter((m) => m.method === 'turn/start')).toHaveLength(2);
  });
  it('並行送信でも turn/start を重複させない', async () => {
    const { start, server } = setup(); const session = await start();
    await Promise.all([session.send({ type: 'send', text: 'a' }), session.send({ type: 'send', text: 'b' })]);
    expect(server.messages.filter((m) => m.method === 'turn/start')).toHaveLength(1);
    expect(server.messages.filter((m) => m.method === 'turn/steer')).toHaveLength(1);
  });
  it('開始応答と started 通知の間に中断を送らない', async () => {
    const { start, server } = setup(); const session = await start();
    const originalNotify = server.notify.bind(server);
    server.notify = (method, params) => {
      if (method === 'turn/started') setTimeout(() => originalNotify(method, params), 20);
      else originalNotify(method, params);
    };
    const send = session.send({ type: 'send', text: '開始' });
    const interrupt = session.send({ type: 'interrupt' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(server.messages.some((m) => m.method === 'turn/interrupt')).toBe(false);
    await send; await interrupt;
    expect(server.messages.find((m) => m.method === 'turn/interrupt')?.params.turnId).toBe('turn-1');
  });
  it('応答より完了が先でも running に戻らない', async () => {
    const { start, server, events } = setup(); const session = await start();
    server.handler = (m) => {
      if (m.method !== 'turn/start') return;
      server.notify('turn/completed', { turn: { id: 'fast', status: 'completed' } });
      return { turn: { id: 'fast' } };
    };
    await session.send({ type: 'send', text: '一瞬で完了' });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
  });
  it('断片の後に同じ ID の確定メッセージを送る', async () => {
    const { start, server, events } = setup(); await start();
    server.notify('item/agentMessage/delta', { itemId: 'a', delta: '返答' });
    server.notify('item/completed', { item: { type: 'agentMessage', id: 'a', text: '返答です' } });
    expect(events.slice(-2)).toEqual([{ type: 'message_delta', messageId: 'a', text: '返答' }, { type: 'message', messageId: 'a', role: 'assistant', text: '返答です' }]);
  });
  it.each([
    [{ phase: 'commentary' }, 'progress'],
    [{ phase: 'partial_answer' }, 'answer'],
    [{ phase: 'final_answer' }, 'answer'],
    [{ phase: 'commentary', delivery: 'async' }, 'answer'],
    [{ phase: 'commentary', questions: [{ question: '選択してください' }] }, 'answer'],
  ] as const)('発話の種類 %j を断片と確定の両方に付ける', async (metadata, phase) => {
    const { start, server, events } = setup(); await start({ initialPrompt: '開始' });
    const item = { type: 'agentMessage', id: 'a', ...metadata };
    server.notify('item/started', { item });
    server.notify('item/agentMessage/delta', { itemId: 'a', delta: '本文' });
    server.notify('item/completed', { item: { ...item, text: '本文' } });
    expect(events.slice(-2)).toMatchObject([{ type: 'message_delta', phase }, { type: 'message', phase }]);
  });
  it('確定時に判明した回答を優先し、中断時は開始時の種類を保つ', async () => {
    const { start, server, events } = setup(); await start({ initialPrompt: '開始' });
    const item = { type: 'agentMessage', id: 'a', phase: 'commentary' };
    server.notify('item/started', { item });
    server.notify('item/completed', { item: { ...item, phase: 'final_answer', text: '回答' } });
    expect(events.at(-1)).toMatchObject({ type: 'message', phase: 'answer' });
    server.notify('item/started', { item: { ...item, id: 'b' } });
    server.notify('item/agentMessage/delta', { itemId: 'b', delta: '作業' });
    server.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    expect(events).toContainEqual({ type: 'message', role: 'assistant', messageId: 'b', phase: 'progress', text: '作業' });
  });
  it('予期しないプロセス終了で error と stopped を送る', async () => {
    const { start, server, events } = setup(); const session = await start(); server.close();
    await new Promise((resolve) => setImmediate(resolve)); await session.stop();
    expect(events).toContainEqual({ type: 'status', status: 'error' });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
    await expect(session.send({ type: 'send', text: '再利用しない' })).rejects.toThrow();
  });
  it('利用枠通知で長さを伝え、枠切れでは停止する', async () => {
    const { start, server, events } = setup(); const session = await start();
    server.notify('account/rateLimits/updated', server.quota);
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', windowMinutes: 300 }));
    server.notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 100 } } });
    await session.stop(); expect(events.at(-1)).toMatchObject({ status: 'stopped' });
  });
});

describe('承認と質問', () => {
  const todo = ['.venv/bin/python', '-X', 'utf8', '-m', 'sample', 'todo'];
  const browser = ['pwsh', '-NoProfile', '-File', '/project/scripts/browser.ps1', 'check'];
  const amendment = (rule: string[]) => ({ acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } });
  it.each([['cargo', 'test'], ['python', '-m', 'pytest']].map(rule => ({ rule })))('検査 $rule の候補を実行先全体には保存しない', ({ rule }) => {
    const p = { cwd: '/app', command: rule.join(' ') + ' tests', proposedExecpolicyAmendment: rule,
      availableDecisions: ['accept', amendment(rule), 'cancel'] };
    expect(commandRule(p, '/app')).toEqual(rule);
    expect(approvalPrefix(p)).toBeUndefined();
  });
  it('同じ候補と主作業場所でのみ許可を照合し、実行先には今回限りの決定を返す', async () => {
    const { start, server, events } = setup();
    const check = vi.fn(async () => true);
    await start({ initialPrompt: '開始', checkCommandGrant: check });
    const request = (id: number, changes = {}) => server.request(id, 'item/commandExecution/requestApproval', {
      threadId: 'thread-test', turnId: 'turn-1', cwd: process.cwd(), environmentId: 'local',
      command: '/bin/bash -lc "' + todo.join(' ') + ' add --json \'{\\"title\\":\\"追加です\\"}\'"',
      proposedExecpolicyAmendment: todo, availableDecisions: ['accept', amendment(todo), 'cancel'], ...changes,
    });
    request(101);
    await vi.waitFor(() => expect(server.messages.find(m => m.id === 101 && m.result)).toMatchObject({ result: { decision: 'accept' } }));
    expect(check).toHaveBeenCalledWith(todo, 'ask');
    expect(events.some(e => e.type === 'approval_request')).toBe(false);
    check.mockClear();
    for (const [i, changes] of [
      { cwd: '/elsewhere' }, { command: 'other' }, { command: todo.join(' ') + ' && other' },
      { command: todo.join(' ') + ' $(other)' }, { additionalPermissions: {} }, { networkApprovalContext: {} },
      { availableDecisions: ['accept', 'decline'] }, { kind: 'writeStdin' },
      { command: "/bin/bash -lc '" + todo.join(' ') + " && other'" }, { environmentId: 'elsewhere' },
    ].entries()) request(110 + i, changes);
    expect(check).not.toHaveBeenCalled();
    expect(events.filter(e => e.type === 'approval_request')).toHaveLength(10);
    check.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    request(120);
    await vi.waitFor(() => expect(events.filter(e => e.type === 'approval_request')).toHaveLength(11));
    expect(server.messages.some(m => m.id === 120 && m.result)).toBe(false);
  });
  it.each([todo, browser].map(rule => ({ rule })))('新規セッションで提示した接頭辞だけを明示的な継続許可で返す $rule', async ({ rule }) => {
    const { start, server, events } = setup();
    const session = await start({ initialPrompt: '開始' });
    server.request(71, 'item/commandExecution/requestApproval', {
      kind: 'command', command: rule.join(' '), proposedExecpolicyAmendment: rule,
      availableDecisions: ['accept', amendment(rule), 'cancel'],
    });
    const req = events.find(e => e.type === 'approval_request')!;
    expect(req).toMatchObject({ prefixRule: rule, choices: ['allow', 'deny', 'allow_prefix'] });
    expect(req.requestId).not.toBe('rpc:number:71');
    expect(server.messages.some(m => m.result?.decision)).toBe(false);
    await session.send({ type: 'approve', requestId: req.requestId, decision: 'allow_prefix' });
    expect(server.messages.at(-1)).toMatchObject({ id: 71, result: { decision: amendment(rule) } });
    await expect(session.send({ type: 'approve', requestId: req.requestId, decision: 'allow_prefix' })).rejects.toThrow();
  });
  it('広すぎる候補、別の候補、継続不可の要求では保存を受け付けない', async () => {
    const { start, server, events } = setup();
    const session = await start({ initialPrompt: '開始' });
    const rejected = [
      ...[['python'], ['python', '-c', 'print(1)'], todo.slice(0, -1), ['node'], ['node', '-e', 'fn()'],
        ['node', '/tmp/browser.mjs'], ['bash', '-lc', 'npm test'], ['chromium', '--headless'], ['rm', '-rf'], browser.slice(0, 3)]
        .map(proposedExecpolicyAmendment => ({ proposedExecpolicyAmendment })),
      { proposedExecpolicyAmendment: todo, availableDecisions: ['accept', amendment(browser), 'decline'] },
      { proposedExecpolicyAmendment: todo, availableDecisions: ['accept', 'decline'] },
      { proposedExecpolicyAmendment: todo, kind: 'writeStdin' },
      { proposedExecpolicyAmendment: todo, networkApprovalContext: { host: 'example.org' } },
    ];
    for (const [id, params] of rejected.entries()) {
      server.request(id, 'item/commandExecution/requestApproval', params);
      const req = events.filter(e => e.type === 'approval_request').at(-1)!;
      expect(req.choices).not.toContain('allow_prefix');
      expect(req.prefixRule).toBeUndefined();
      await expect(session.send({ type: 'approve', requestId: req.requestId, decision: 'allow_prefix' })).rejects.toThrow();
    }
  });
  it('複数承認をすべて解決するまで待機し、RPC の ID を区別する', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '開始' });
    for (const id of [1, '1']) server.request(id, 'item/commandExecution/requestApproval', { threadId: 'thread-test', itemId: 'cmd', command: 'npm test', availableDecisions: ['accept', 'decline'] });
    const requests = events.filter((e) => e.type === 'approval_request');
    expect(requests).toHaveLength(2);
    expect(requests[0].requestId).not.toBe(requests[1].requestId);
    await expect(session.send({ type: 'approve', requestId: requests[0].requestId, decision: 'allow_session' })).rejects.toThrow();
    await session.send({ type: 'approve', requestId: requests[0].requestId, decision: 'allow' });
    expect(events.at(-1)).toMatchObject({ status: 'waiting_approval' });
    await session.send({ type: 'approve', requestId: requests[1].requestId, decision: 'deny' });
    expect(events.at(-1)).toMatchObject({ status: 'running' });
    expect(server.messages.filter((m) => m.result?.decision).map((m) => [m.id, m.result.decision])).toEqual([[1, 'accept'], ['1', 'decline']]);
  });
  it('item/started の差分から変更行数と paths を伝える', async () => {
    const { start, server, events } = setup(); await start();
    server.notify('item/started', { item: { id: 'patch', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n' }] } });
    server.request(8, 'item/fileChange/requestApproval', { itemId: 'patch' });
    expect(events.find((e) => e.type === 'approval_request')).toMatchObject({ changes: [{ path: 'src/a.ts', kind: 'modify', additions: 2, deletions: 1 }] });
    expect(events.find((e) => e.type === 'tool')).toMatchObject({ paths: ['src/a.ts'] });
  });
  it.each(['add', 'delete'])('%s の生の本文から unified diff と行数を作る', async (kind) => {
    const { start, server, events } = setup(); await start();
    server.notify('item/started', { item: { id: 'patch', type: 'fileChange', changes: [{ path: 'sample.txt', kind: { type: kind }, diff: '一行目\n二行目\n' }] } });
    server.request(8, 'item/fileChange/requestApproval', { itemId: 'patch' });
    const request = events.find((e) => e.type === 'approval_request');
    expect(request?.changes?.[0]).toMatchObject({ kind, additions: kind === 'add' ? 2 : 0, deletions: kind === 'delete' ? 2 : 0 });
    expect(request?.changes?.[0].diff).toContain(kind === 'add' ? '+一行目' : '-一行目');
  });
  it('diff ヘッダーに似た本文も追加行として数える', async () => {
    const { start, server, events } = setup(); await start();
    server.notify('item/started', { item: { id: 'patch', type: 'fileChange', changes: [{ path: 'sample.txt', kind: { type: 'add' }, diff: '--- ヘッダーに似た本文\n+++ 追加行に似た本文\n' }] } });
    server.request(8, 'item/fileChange/requestApproval', { itemId: 'patch' });
    expect(events.find((e) => e.type === 'approval_request')?.changes?.[0]).toMatchObject({ additions: 2, deletions: 0 });
  });
  it('decline の代わりに cancel で拒否する', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '開始' });
    server.request(91, 'item/commandExecution/requestApproval', { command: 'test', availableDecisions: ['accept', 'cancel'] });
    const request = events.find((e) => e.type === 'approval_request')!;
    await session.send({ type: 'approve', requestId: request.requestId, decision: 'deny' });
    expect(server.messages.find((m) => m.id === 91)?.result).toEqual({ decision: 'cancel' });
  });
  it('追加権限は要求された範囲と指定の寿命だけを返す', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '開始' });
    const permissions = { network: { enabled: true } };
    server.request(92, 'item/permissions/requestApproval', { permissions });
    const request = events.find((e) => e.type === 'approval_request')!;
    await session.send({ type: 'approve', requestId: request.requestId, decision: 'allow_session' });
    expect(server.messages.find((m) => m.id === 92)?.result).toEqual({ permissions, scope: 'session' });
  });
  it('複数質問を ID ごとの回答へ変換する', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '開始' });
    server.request('q', 'item/tool/requestUserInput', { questions: [{ id: 'a', header: '形式', question: '形式は？', options: [{ label: 'JSON', description: '機械向け' }] }, { id: 'b', header: '色', question: '色は？', options: null }] });
    expect(events.at(-1)).toMatchObject({ status: 'waiting_input' });
    const request = events.find((e) => e.type === 'question');
    expect(request).toMatchObject({ questions: [{ options: [{ label: 'JSON', description: '機械向け' }] }, { options: [] }] });
    await expect(session.send({ type: 'answer', requestId: request!.requestId, text: '不完全' })).rejects.toThrow();
    await session.send({ type: 'answer', requestId: request!.requestId, text: '全文', answers: ['JSON', '青'] });
    expect(server.messages.find((m) => m.id === 'q')?.result).toEqual({ answers: { a: { answers: ['JSON'] }, b: { answers: ['青'] } } });
    expect(events.at(-1)).toMatchObject({ status: 'running' });
  });
  it('外部解決、中断の質問を残さない', async () => {
    const { start, server, events } = setup(); await start({ initialPrompt: '開始' });
    server.request(70, 'item/tool/requestUserInput', { questions: [{ id: 'q', question: '選ぶ？' }] });
    server.notify('serverRequest/resolved', { requestId: 70 });
    expect(events.slice(-2)).toEqual([{ type: 'question_resolved', requestId: 'rpc:number:70' }, { type: 'status', status: 'running' }]);
  });
  it('認証の再検査中に解決された質問へ古い回答を返さない', async () => {
    const { start, server, events } = setup(); const session = await start({ initialPrompt: '開始' });
    server.request(71, 'item/tool/requestUserInput', { questions: [{ id: 'q', question: '選ぶ？' }] });
    const request = events.find((e) => e.type === 'question')!;
    server.handler = (m) => {
      if (m.method === 'account/rateLimits/read') server.notify('serverRequest/resolved', { requestId: 71 });
      return undefined;
    };
    await expect(session.send({ type: 'answer', requestId: request.requestId, text: '青' })).rejects.toThrow('解決しています');
    expect(server.messages.some((m) => m.id === 71)).toBe(false);
  });
  it('秘密情報の質問と未知の要求を拒否する', async () => {
    const { start, server, events } = setup(); await start();
    server.request(1, 'item/tool/requestUserInput', { questions: [{ id: 'secret', isSecret: true, question: '秘密の質問' }] });
    server.request(2, 'unknown/method', {});
    expect(events.some((e) => e.type === 'question')).toBe(false);
    expect(server.messages.filter((m) => m.error?.code === -32601)).toHaveLength(2);
  });
});

describe('設定とトランスポート', () => {
  it('次のターンで設定が拒否されたら前の値へ戻す', async () => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'set_permission_mode', mode: 'full_auto' });
    await session.send({ type: 'set_model', effort: 'high' });
    server.handler = (m) => m.method === 'turn/start' ? { error: { code: -32602 } } : undefined;
    await expect(session.send({ type: 'send', text: '開始' })).rejects.toThrow();
    expect(events).toContainEqual({ type: 'permission_mode', mode: 'ask' });
    expect(events.filter((e) => e.type === 'model').at(-1)).toMatchObject({ effort: undefined });
  });
  it.each([
    [-32600, 'thread SECRET already has an active writer', '別のプロセス'],
    [-32602, 'invalid cwd SECRET', 'code: -32602'],
    [-32602, '', 'code: -32602'],
  ] as const)('再開エラー %s %s の本文を隠し、無関係な再試行をしない', async (code, message, reason) => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/resume' ? { error: { code, message } } : undefined;
    await expect(start({ permissionMode: 'auto', resumeToken: 'saved' })).rejects.toThrow(reason);
    expect(server.messages.filter(m => m.method === 'thread/resume')).toHaveLength(1);
    expect(JSON.stringify(events)).toContain('thread/resume');
    expect(JSON.stringify(events)).not.toMatch(/SECRET|毎回確認/);
  });

  it('auto が拒否されたら ask で開始し直す', async () => {
    const { start, server, events } = setup();
    server.handler = (m) => m.method === 'thread/start' && m.params.approvalsReviewer === 'auto_review' ? { error: { code: -32602, message: 'approvalsReviewer is not supported' } } : undefined;
    await start({ permissionMode: 'auto' });
    expect(events).toContainEqual({ type: 'permission_mode', mode: 'ask' });
    expect(server.messages.filter((m) => m.method === 'thread/start')).toHaveLength(2);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
  it.each(['ask', 'auto_edit', 'auto', 'full_auto', 'plan'] as const)('%s の設定を次のターンへ渡す', async (mode) => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'set_permission_mode', mode });
    await session.send({ type: 'send', text: '開始' });
    const params = server.messages.find((m) => m.method === 'turn/start')!.params;
    expect(params.approvalPolicy).toBe(mode === 'ask' ? 'untrusted' : ['full_auto', 'plan'].includes(mode) ? 'never' : 'on-request');
    expect(params.approvalsReviewer).toBe(mode === 'auto' ? 'auto_review' : 'user');
    expect(events).toContainEqual({ type: 'permission_mode', mode });
  });
  it('モデル、エフォートの変更と既定への復帰', async () => {
    const { start, server, events } = setup(); const session = await start();
    await session.send({ type: 'set_model', model: 'gpt-test', effort: 'high' });
    await session.send({ type: 'set_model', effort: 'max' });
    expect(events.at(-1)).toMatchObject({ type: 'model', model: 'gpt-test', effort: 'high' });
    await session.send({ type: 'set_model', model: null, effort: null });
    await session.send({ type: 'send', text: '開始' });
    expect(server.messages.find((m) => m.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-test', effort: 'medium', serviceTier: 'default' });
  });
  it('既定エフォートは選択モデルと有効な設定を使う', async () => {
    const { start, server, events } = setup();
    server.models.push({ id: 'other', model: 'other', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] });
    const session = await start();
    await session.send({ type: 'set_model', model: 'other' });
    expect(events.at(-1)).toMatchObject({ resolvedModel: 'other', resolvedEffort: 'high' });
    await session.send({ type: 'send', text: '開始' });
    expect(server.messages.find((m) => m.method === 'turn/start')?.params.effort).toBe('high');
  });
  it('破損 JSON、RPC エラー、タイムアウトを扱う', async () => {
    const server = new FakeServer(); const rpc = new RpcClient(server.launch(), 15);
    server.handler = () => ({ error: { code: -32602, message: '秘密情報' } });
    await expect(rpc.request('invalid')).rejects.toThrow('code: -32602');
    server.handler = () => ({ hold: true });
    await expect(rpc.request('timeout')).rejects.toThrow('タイムアウト');
    await rpc.close();
    const broken = new FakeServer(); const client = new RpcClient(broken.launch());
    const onFailure = vi.fn(); client.onFailure = onFailure;
    broken.child.stdout.write('invalid json\n'); await client.close();
    expect(onFailure).toHaveBeenCalledOnce();
  });
});

describe('ワークスペースの境界', () => {
  const workspace = [{ path: '/lib', name: '共有', access: 'write' }, { path: '/ref', name: '資料', access: 'read' }];
  it.each([undefined, 'thread-test'])('開始・再開と権限モードの変更で書き込み先を制限する %s', async resumeToken => {
    const { server, start, events } = setup();
    server.handler = m => {
      if (m.method !== (resumeToken ? 'thread/resume' : 'thread/start')) return;
      return { thread: { id: 'thread-test', turns: [] }, model: 'gpt-test', cwd: '/app', approvalsReviewer: 'auto_review', approvalPolicy: 'on-request',
        sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: ['/lib'], excludeSlashTmp: true, excludeTmpdirEnvVar: true } };
    };
    const s = await start({ workspace, resumeToken, cwd: '/app', permissionMode: 'auto', initialPrompt: '確認', checkCommandGrant: async () => false });
    const thread = server.messages.find(m => m.method === (resumeToken ? 'thread/resume' : 'thread/start'))!;
    expect(thread.params.approvalsReviewer).toBe('auto_review');
    expect(thread.params.config.sandbox_workspace_write.writable_roots).toEqual(['/app', '/lib']);
    const turn = () => server.messages.filter(m => m.method === 'turn/start').at(-1)!.params;
    expect(turn().sandboxPolicy).toEqual({ type: 'workspaceWrite', writableRoots: ['/app', '/lib'], excludeSlashTmp: true, excludeTmpdirEnvVar: true, networkAccess: false });
    expect(turn().approvalsReviewer).toBe('auto_review');
    server.request(75, 'item/commandExecution/requestApproval', { proposedExecpolicyAmendment: ['npm', 'test'] });
    await expect(s.send({ type: 'approve', requestId: 'rpc:number:75', decision: 'allow_prefix' })).rejects.toThrow();
    await s.send({ type: 'approve', requestId: 'rpc:number:75', decision: 'deny' });
    server.request(76, 'item/commandExecution/requestApproval', { threadId: 'thread-test', turnId: 'turn-1',
      cwd: '/app', command: "/bin/bash -lc 'npm test'", environmentId: 'local', proposedExecpolicyAmendment: ['npm', 'test'] });
    await vi.waitFor(() => expect(events.filter(e => e.type === 'approval_request')).toHaveLength(2));
    const req = events.filter(e => e.type === 'approval_request').at(-1)!;
    expect(req).toMatchObject({ choices: ['allow', 'deny'], commandRule: { prefix: ['npm', 'test'], mode: 'auto' } });
    expect(req.prefixRule).toBeUndefined();
    await s.send({ type: 'approve', requestId: req.requestId, decision: 'deny' });
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    await s.send({ type: 'set_permission_mode', mode: 'plan' });
    await s.send({ type: 'send', text: '確認' });
    expect(turn().sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
    await expect(s.send({ type: 'set_permission_mode', mode: 'full_auto' })).rejects.toThrow();
  });

  it('追加先が読み取り専用で自動レビュー未対応なら、確認モードで権限を再検査する', async () => {
    const { server, start } = setup();
    server.handler = m => {
      if (!['thread/start', 'thread/resume'].includes(m.method)) return;
      const auto = m.params.approvalsReviewer === 'auto_review';
      return { thread: { id: 'thread-test', turns: [] }, cwd: '/app', approvalsReviewer: 'user',
        approvalPolicy: auto ? 'on-request' : 'untrusted', sandbox: auto
          ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeSlashTmp: true, excludeTmpdirEnvVar: true }
          : { type: 'readOnly', networkAccess: false } };
    };
    await start({ workspace: workspace.slice(1), permissionMode: 'auto', cwd: '/app', initialPrompt: '確認' });
    const thread = server.messages.find(m => m.method === 'thread/start')!;
    expect(thread.params.approvalsReviewer).toBe('auto_review');
    expect(thread.params.config.sandbox_workspace_write.writable_roots).toEqual(['/app']);
    expect(server.messages.find(m => m.method === 'turn/start')!.params).toMatchObject({
      approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
  });

  it('以前の許可先が残るサーバーでは送信しない', async () => {
    const { server, start } = setup();
    server.handler = m => m.method === 'thread/resume' ? {
      thread: { id: 'thread-test', turns: [] }, sandbox: { type: 'workspaceWrite', writableRoots: ['/lib', '/ref'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    } : undefined;
    await expect(start({ workspace, resumeToken: 'thread-test', cwd: '/app', permissionMode: 'auto', initialPrompt: '確認' })).rejects.toThrow(/追加フォルダ/);
    expect(server.messages.some(m => m.method === 'turn/start')).toBe(false);
  });
});
