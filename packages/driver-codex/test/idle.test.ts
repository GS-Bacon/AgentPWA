import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

const servers: FakeServer[] = [];
const events: DriverEvent[] = [];
let session: DriverSession;
const beforeResume = vi.fn(async () => {});

beforeEach(() => {
  beforeResume.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

async function start(initialPrompt?: string, resumeToken?: string) {
  const driver = createDriver({
    beforeResume,
    idleTimeoutMs: 20 * 60_000,
    launch: () => {
      const server = new FakeServer();
      servers.push(server);
      return server.launch();
    },
    version: async () => 'test',
  });
  session = await driver.start({ sessionId: 'idle', cwd: '.', permissionMode: 'ask', initialPrompt, resumeToken },
    (event) => events.push(event));
}

afterEach(async () => {
  await session.stop();
  servers.length = events.length = 0;
  vi.useRealTimers();
});

const wait = () => vi.advanceTimersByTimeAsync(20 * 60_000);
function complete() {
  servers[0].notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
}

describe('発言前の自動休止', () => {
  it('初回の送信は新規スレッドに一度だけ渡し、次の休止からその履歴を再開する', async () => {
    await start();
    await session.send({ type: 'set_model', effort: 'high' });
    await wait();
    expect(servers[0].child.exitCode).toBe(0);
    await session.send({ type: 'send', text: '最初の依頼' });
    expect(beforeResume).toHaveBeenCalledOnce();
    const calls = servers[1].messages.filter((m) => /^(thread|turn)\//.test(m.method));
    expect(calls.map((m) => m.method)).toEqual(['thread/start', 'turn/start']);
    expect(calls[0].params).toMatchObject({ historyMode: 'paginated', config: { model_reasoning_effort: 'high' } });
    expect(calls[0].params).not.toHaveProperty('threadId');
    expect(events.filter((e) => e.type === 'message')).toMatchObject([{ role: 'user', text: '最初の依頼' }]);
    servers[1].notify('turn/completed', { threadId: 'thread-test', turn: { id: 'turn-1', status: 'completed' } });
    await wait();
    await session.send({ type: 'send', text: '続き' });
    expect(servers[2].messages.find((m) => m.method === 'thread/resume')?.params.threadId).toBe('thread-test');
  });

  it('既存の履歴を開いて発言せずに休止しても同じ ID を再開する', async () => {
    await start(undefined, 'saved');
    await wait();
    await session.send({ type: 'send', text: '続き' });
    expect(servers[1].messages.find((m) => m.method === 'thread/resume')?.params.threadId).toBe('saved');
  });
});

describe('Codex の自動休止', () => {
  beforeEach(() => start('初回'));

  it('起動補助が消えたら本流の終了を待って休止し、次の送信で探索先を確認する', async () => {
    servers[0].notify('item/completed', { threadId: 'thread-test', item: {
      id: 'cmd', type: 'commandExecution', command: 'example', status: 'failed', exitCode: -1,
      aggregatedOutput: 'Failed to create unified exec process: sandbox: setup refresh failed to launch helper: helper=codex-windows-sandbox-setup.exe, error=program not found',
    } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(servers[0].child.exitCode).toBeNull();
    complete();
    await vi.advanceTimersByTimeAsync(1100);
    expect(servers[0].child.exitCode).toBe(0);
    expect(beforeResume).not.toHaveBeenCalled();
    await session.send({ type: 'send', text: '次' });
    expect(beforeResume).toHaveBeenCalledOnce();
    expect(servers[1].messages.filter((m) => m.method === 'turn/start')).toHaveLength(1);
    expect(events.find((e) => e.type === 'tool')).toMatchObject({ state: 'failed', exitCode: -1 });
  });
  it('実行中は維持し、20分待機後は停止表示にせず解放し、同時に届く送信を一度の再開で処理する', async () => {
    await wait();
    expect(servers[0].child.exitCode).toBeNull();
    complete();
    await session.send({ type: 'set_model', effort: 'high' });
    await vi.advanceTimersByTimeAsync(20 * 60_000 - 1);
    expect(servers[0].child.exitCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(servers[0].child.exitCode).toBe(0);
    expect(events.filter((e) => e.type === 'status').at(-1)).toMatchObject({ status: 'idle' });
    await Promise.all(['続き', '追加'].map((text) => session.send({ type: 'send', text })));
    expect(servers).toHaveLength(2);
    const messages = servers[1].messages;
    expect(messages.find((m) => m.method === 'thread/resume')?.params).toMatchObject({
      threadId: 'thread-test', config: { model_reasoning_effort: 'high' },
    });
    expect(messages.filter((m) => m.method.startsWith('turn/')).map((m) => m.method)).toEqual(['turn/start', 'turn/steer']);
    expect(JSON.stringify(messages)).not.toContain('初回');
  });

  it('本流が終わっても実行中の子がいれば休止しない', async () => {
    servers[0].notify('item/completed', { threadId: 'thread-test', item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed',
      receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } },
    } });
    complete();
    await wait();
    expect(servers[0].child.exitCode).toBeNull();
    servers[0].notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
    await wait();
    expect(servers[0].child.exitCode).toBe(0);
  });

  it('質問待ちは休止しない', async () => {
    servers[0].request(2, 'tool/requestUserInput', { threadId: 'thread-test', questions: [{ question: '確認' }] });
    await wait();
    expect(servers[0].child.exitCode).toBeNull();
    expect(events.at(-1)).toMatchObject({ status: 'waiting_input' });
  });

  it('休止中の中断と停止は再起動しない', async () => {
    complete();
    await wait();
    await session.send({ type: 'interrupt' });
    await session.stop();
    expect(servers).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ status: 'stopped' });
  });
});

it('同じ起動先で古い待機だけを順番に休止し、作業中と直近の会話を残す', async () => {
  const driver = createDriver({
    launch: () => {
      const server = new FakeServer();
      servers.push(server);
      return server.launch();
    },
    version: async () => 'test',
  });
  const startOne = (sessionId: string, initialPrompt?: string) =>
    driver.start({ sessionId, cwd: '.', permissionMode: 'ask', initialPrompt }, () => {});
  session = await startOne('active', '作業中');
  const others = [await startOne('first'), await startOne('second'), await startOne('recent')];
  try {
    await vi.advanceTimersByTimeAsync(180_000);
    expect(servers.map(s => s.child.exitCode)).toEqual([null, 0, null, null]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(servers[1].child.exitCode).toBe(0);
    expect(servers[2].child.exitCode).toBe(0);
    expect(servers[0].child.exitCode).toBeNull();
  } finally { await Promise.all(others.map(s => s.stop())); }
});

it('待機中に空きが減ったら休止を早め、回復すれば元の期限を保つ', async () => {
  let free = 1500;
  const driver = createDriver({
    launch: () => {
      const server = new FakeServer();
      servers.push(server);
      return server.launch();
    },
    available: () => free * 2 ** 20,
    version: async () => 'test',
  });
  session = await driver.start({ sessionId: 'pressure', cwd: '.', permissionMode: 'ask' }, () => {});
  free = 600;
  await vi.advanceTimersByTimeAsync(45_000);
  free = 1200;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(servers[0].child.exitCode).toBeNull();
  free = 450;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(servers[0].child.exitCode).toBe(0);
});
