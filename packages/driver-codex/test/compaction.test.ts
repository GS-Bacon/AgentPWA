import { afterEach, describe, expect, it } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

const sessions: DriverSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map((session) => session.stop())); });

async function setup(config: Record<string, unknown> = { model_post_turn_compact_threshold_percent: null }, resumeToken?: string) {
  const server = new FakeServer();
  Object.assign(server.config, config);
  const driver = createDriver({ launch: server.launch, version: async () => 'test' });
  const events: DriverEvent[] = [];
  const session = await driver.start({ sessionId: 'test', cwd: process.cwd(), permissionMode: 'ask', initialPrompt: '開始', resumeToken }, (event) => events.push(event));
  sessions.push(session);
  const item = (method: 'item/started' | 'item/completed', id = 'compact-1', turnId = 'turn-1', threadId = 'thread-test') => {
    server.notify(method, { threadId, turnId, item: { id, type: 'contextCompaction' } });
  };
  const legacy = (turnId = 'turn-1', threadId = 'thread-test') => server.notify('thread/compacted', { threadId, turnId });
  const compactEvents = () => events.filter((e) => e.type === 'compact');
  return { server, session, events, item, legacy, compactEvents };
}

describe('会話の圧縮（v16）', () => {
  it.each(['thread/start', 'thread/resume'])('%s で回答後の自動圧縮を 80%% に設定し、手動の圧縮は重ねない', async (method) => {
    const { server } = await setup(undefined, method === 'thread/resume' ? 'thread-test' : undefined);
    expect(server.messages.find((m) => m.method === method)?.params.config).toMatchObject({
      model_post_turn_compact_threshold_percent: 80, service_tier: 'default', model_reasoning_effort: 'medium',
    });
    server.tokenUsage('thread-test', 'turn-1', { totalTokens: 81_510 }, 95_000);
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    expect(server.messages.some((m) => m.method === 'thread/compact/start')).toBe(false);
  });

  it.each([
    {}, { model_post_turn_compact_threshold_percent: 0 }, { model_post_turn_compact_threshold_percent: 70 },
    { model_post_turn_compact_threshold_percent: null, model_auto_compact_token_limit: 120_000 },
  ])('旧版や圧縮の設定がある場合は上書きしない %j', async (config) => {
    const { server } = await setup(config);
    const overrides = server.messages.find((m) => m.method === 'thread/start')!.params.config;
    expect(overrides).not.toHaveProperty('model_post_turn_compact_threshold_percent');
    expect(overrides).not.toHaveProperty('model_auto_compact_token_limit');
  });

  it('同じ項目 ID で開始と完了を送り、通常のツールや状態の通知にはしない', async () => {
    const { events, item, compactEvents } = await setup();
    const before = events.length;
    item('item/started');
    item('item/completed');
    expect(compactEvents()).toEqual([
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'running' },
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'done' },
    ]);
    // 使用量の通知がない場合はトークン数を推測しない。
    expect(events.slice(before)).toEqual(compactEvents());
  });

  it('開始が無くても完了を送り、重複した通知や遅い開始では状態を戻さない', async () => {
    const { item, compactEvents } = await setup();
    item('item/completed');
    item('item/started');
    item('item/completed');
    expect(compactEvents()).toEqual([{ type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'done' }]);
  });

  it('同じターンの複数の圧縮には別の ID を使う', async () => {
    const { item, compactEvents } = await setup();
    for (const id of ['compact-1', 'compact-2']) {
      item('item/started', id);
      item('item/started', id);
      item('item/completed', id);
    }
    expect(compactEvents().map((e) => [e.compactId, e.state])).toEqual([
      ['compact-1', 'running'], ['compact-1', 'done'], ['compact-2', 'running'], ['compact-2', 'done'],
    ]);
  });

  it('旧通知だけの版では開始なしの完了を送り、繰り返す圧縮の ID を分ける', async () => {
    const { legacy, compactEvents } = await setup();
    legacy(); legacy(); legacy('turn-2');
    expect(compactEvents()).toHaveLength(3);
    expect(new Set(compactEvents().map((e) => e.compactId)).size).toBe(3);
    for (const event of compactEvents()) expect(event).toEqual({ type: 'compact', trigger: 'auto', compactId: expect.any(String), state: 'done' });
  });

  it.each(['項目の前', '項目の間', '項目の後'])('旧通知が%sに来ても同じ区切りにする', async (order) => {
    const { legacy, item, compactEvents } = await setup();
    if (order === '項目の前') legacy();
    item('item/started');
    if (order === '項目の間') legacy();
    item('item/completed');
    if (order === '項目の後') legacy();
    const compact = compactEvents();
    expect(new Set(compact.map((e) => e.compactId)).size).toBe(1);
    expect(compact.map((e) => e.state)).toEqual(order === '項目の前' ? ['done'] : ['running', 'done']);
  });

  it('複数回の項目と旧通知が混在しても圧縮ごとの区切りを保つ', async () => {
    const { legacy, item, compactEvents } = await setup();
    for (const id of ['compact-1', 'compact-2']) {
      item('item/started', id); legacy(); item('item/completed', id); legacy();
    }
    expect(compactEvents().map((e) => [e.compactId, e.state])).toEqual([
      ['compact-1', 'running'], ['compact-1', 'done'], ['compact-2', 'running'], ['compact-2', 'done'],
    ]);
  });

  it.each(['completed', 'interrupted', 'failed'])('圧縮中にターンが %s で終わったら失敗にして、後の通知で戻さない', async (status) => {
    const { server, item, legacy, compactEvents } = await setup();
    item('item/started');
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status } });
    item('item/completed'); legacy(); item('item/started');
    expect(compactEvents()).toEqual([
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'running' },
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'failed', error: expect.any(String) },
    ]);
  });

  it.each(['停止', 'プロセス終了'])('圧縮中の%sでも失敗を送り、最後は stopped にする', async (end) => {
    const { server, session, events, item, compactEvents } = await setup();
    item('item/started');
    if (end === 'プロセス終了') {
      server.close();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await session.stop();
    await session.stop();
    expect(compactEvents()).toEqual([
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'running' },
      { type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'failed', error: expect.any(String) },
    ]);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });

  it('中断の要求だけでは失敗にせず、完了通知を待ってから次のターンで圧縮できる', async () => {
    const { server, session, item, legacy, compactEvents } = await setup();
    item('item/started');
    await session.send({ type: 'interrupt' });
    expect(compactEvents().map((e) => e.state)).toEqual(['running']);
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'interrupted' } });
    await session.send({ type: 'send', text: '続ける' });
    item('item/started', 'compact-2', 'turn-2');
    legacy('turn-1');
    item('item/completed', 'compact-2', 'turn-2');
    legacy('turn-2');
    expect(compactEvents().map((e) => [e.compactId, e.state])).toEqual([
      ['compact-1', 'running'], ['compact-1', 'failed'], ['compact-2', 'running'], ['compact-2', 'done'],
    ]);
  });

  it('圧縮の完了後にターンやプロセスが終わっても失敗にはしない', async () => {
    const { server, session, item, compactEvents } = await setup();
    item('item/started'); item('item/completed');
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    await session.stop();
    expect(compactEvents().map((e) => e.state)).toEqual(['running', 'done']);
  });

  it('別スレッドや別ターンの完了通知で圧縮を終わらせない', async () => {
    const { server, item, legacy, compactEvents } = await setup();
    item('item/started', 'foreign', 'turn-1', 'thread-other');
    legacy('turn-1', 'thread-other');
    item('item/started');
    server.notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-other', status: 'completed' } });
    expect(compactEvents()).toEqual([{ type: 'compact', trigger: 'auto', compactId: 'compact-1', state: 'running' }]);
    item('item/completed');
    expect(compactEvents().map((e) => e.state)).toEqual(['running', 'done']);
  });

  it('圧縮中の最後の使用量を区切りと context に使う（累計は使わない）', async () => {
    const { server, events, item, compactEvents } = await setup();
    const usage = (last: number) => server.notify('thread/tokenUsage/updated', {
      threadId: 'thread-test', turnId: 'turn-1', tokenUsage: { total: { totalTokens: 900000 }, last: { totalTokens: last }, modelContextWindow: 100000 },
    });
    usage(95000); item('item/started'); usage(1600); usage(12000); item('item/completed');
    expect(compactEvents()).toMatchObject([
      { state: 'running', trigger: 'auto', preTokens: 95000 },
      { state: 'done', trigger: 'auto', preTokens: 95000, postTokens: 12000 },
    ]);
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', usedTokens: 95000, windowTokens: 100000 },
      { type: 'context', usedTokens: 1600, windowTokens: 100000 },
      { type: 'context', usedTokens: 12000, windowTokens: 100000 },
    ]);
  });

  it('別ターン・子スレッドの使用量や圧縮前と変わらない値を圧縮後の量にしない', async () => {
    const { server, item, compactEvents } = await setup();
    server.tokenUsage('thread-test', 'turn-1', { totalTokens: 80_000 });
    item('item/started');
    server.tokenUsage('thread-other', 'turn-1', { totalTokens: 200 });
    item('item/completed');
    expect(compactEvents().at(-1)).not.toHaveProperty('postTokens');
    item('item/started', 'compact-2', 'turn-2');
    expect(compactEvents().at(-1)).not.toHaveProperty('preTokens');
  });

  it('不明な文脈上限は省き、不正な使用量は送らない', async () => {
    const { server, events } = await setup();
    for (const used of [undefined, null, -1, '10', 0, 10]) {
      server.notify('thread/tokenUsage/updated', { threadId: 'thread-test', tokenUsage: { last: { totalTokens: used }, modelContextWindow: null } });
    }
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', usedTokens: 0 }, { type: 'context', usedTokens: 10 },
    ]);
  });
});
