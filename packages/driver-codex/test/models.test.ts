import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

afterEach(() => { vi.unstubAllEnvs(); });

function setup() {
  const server = new FakeServer();
  const launch = vi.fn(server.launch);
  const driver = createDriver({ launch, version: async () => 'codex-cli 0.177.0-alpha.2.1' });
  return { server, launch, driver };
}

const model = (name: string, priority: number) => ({
  id: `id-${name}`, model: name, displayName: `表示名 ${name}`, description: `${name} の説明`,
  visibility: 'list', priority, isDefault: false, defaultReasoningEffort: 'medium',
  supportedReasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    .map((reasoningEffort) => ({ reasoningEffort, description: '説明' })),
});

it('同一アカウントの連続起動だけで一覧を使い回し、認証は毎回確認する', async () => {
  const servers: FakeServer[] = [];
  const driver = createDriver({
    launch: () => {
      const server = new FakeServer();
      server.account = { type: 'chatgpt', email: servers.length < 2 ? 'first' : 'second' };
      servers.push(server);
      return server.launch();
    },
    version: async () => 'test',
  });
  for (const id of ['a', 'b', 'c']) {
    const session = await driver.start({ sessionId: id, cwd: '.', permissionMode: 'ask' }, () => {});
    await session.stop();
  }
  const calls = (method: string) => servers.map(s => s.messages.filter(m => m.method === method).length);
  expect(calls('model/list')).toEqual([1, 0, 1]);
  expect(calls('account/read')).toEqual([1, 1, 1]);
});

describe('モデルの一覧', () => {
  it('全ページから表示対象を優先順に返し、共有型のエフォートだけを残す', async () => {
    const { driver, server, launch } = setup();
    server.handler = (message) => message.method === 'model/list' ? message.params.cursor
      ? { data: [{ ...model('first', 1), isDefault: true }, model('same-priority', 3)], nextCursor: null }
      : { data: [model('last', 10), model('middle', 3), { ...model('hidden', 0), visibility: 'hide' },
        { ...model('hidden-flag', 0), hidden: true }], nextCursor: 'next-page' } : undefined;
    expect(await driver.listModels!('.')).toEqual(['first', 'middle', 'same-priority', 'last'].map((name) => ({
      value: name, label: `表示名 ${name}`, description: `${name} の説明`,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', isDefault: name === 'first',
    })));
    expect(launch).toHaveBeenCalledWith(path.resolve('.'));
    expect(server.messages.filter((m) => m.method === 'model/list').map((m) => m.params))
      .toEqual([{}, { cursor: 'next-page' }]);
    expect(server.messages.find((m) => m.method === 'config/read')?.params.cwd).toBe(path.resolve('.'));
    expect(server.messages.filter((m) => m.method).map((m) => m.method)).toEqual([
      'initialize', 'initialized', 'config/read', 'account/read', 'model/list', 'model/list',
    ]);
    expect(server.child.exitCode).toBe(0);
  });

  it('visibility と priority がない版は hidden と返却順を使い、エフォートなしも保持する', async () => {
    const { driver, server } = setup();
    const { visibility: _visibility, priority: _priority, ...visible } = model('visible', 1);
    server.models = [
      { ...visible, model: 'second', hidden: false, defaultReasoningEffort: 'ultra', supportedReasoningEfforts: [{ reasoningEffort: 'none' }] },
      { ...visible, model: 'first', hidden: false, supportedReasoningEfforts: [] },
      { ...visible, model: 'hidden', hidden: true },
    ];
    const result = await driver.listModels!('.');
    expect(result.map((m) => m.value)).toEqual(['second', 'first']);
    expect(result[0]).toMatchObject({ efforts: [] });
    expect(result[0]).not.toHaveProperty('defaultEffort');
    expect(result[1]).toMatchObject({ efforts: [], defaultEffort: 'medium' });
    expect(server.child.exitCode).toBe(0);
  });

  it('空の一覧も成功として返す', async () => {
    const { driver, server } = setup(); server.models = [];
    expect(await driver.listModels!('.')).toEqual([]);
    expect(server.child.exitCode).toBe(0);
  });

  it('省略された表示情報を補い、不正なモデル名を一覧にしない', async () => {
    const { driver, server } = setup();
    server.models = [null!, {}, { model: '' }, { model: 1 }, { model: 'valid', supportedReasoningEfforts: [null, {}, { reasoningEffort: 'high' }] }];
    expect(await driver.listModels!('.')).toEqual([{ value: 'valid', label: 'valid', efforts: ['high'] }]);
  });

  it.each(['apiKey', 'amazonBedrock', 'gcp', 'unknown', null])('認証が %s のとき取得せず接続を閉じる', async (type) => {
    const { driver, server } = setup(); server.account = type ? { type } : null;
    await expect(driver.listModels!('.')).rejects.toThrow();
    expect(server.messages.some((m) => m.method === 'model/list')).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });

  it.each([
    { model_provider: 'custom' }, { model_providers: { openai: {} } },
    { forced_login_method: 'api' }, { openai_base_url: 'https://example.invalid' },
  ])('独自接続先や API 設定では一覧を取得しない: %j', async (config) => {
    const { driver, server } = setup(); server.config = config;
    await expect(driver.listModels!('.')).rejects.toThrow('標準接続');
    expect(server.messages.some((m) => m.method === 'model/list')).toBe(false);
    expect(server.child.exitCode).toBe(0);
  });

  it('環境の API キーがあれば CLI 自体を起動しない', async () => {
    const { driver, launch } = setup(); vi.stubEnv('OPENAI_API_KEY', 'test-key');
    await expect(driver.listModels!('.')).rejects.toThrow('OPENAI_API_KEY');
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(['rpc-error', 'missing-data', 'bad-cursor', 'empty-cursor', 'repeated-cursor'])('%s のとき部分的な一覧を返さず、接続を閉じる', async (scenario) => {
    const { driver, server } = setup();
    server.handler = (message) => {
      if (message.method !== 'model/list') return;
      if (!message.params.cursor) return { data: [model('first', 1)], nextCursor: 'next' };
      if (scenario === 'rpc-error') return { error: { code: -32601 } };
      if (scenario === 'missing-data') return { nextCursor: null };
      return { data: [], nextCursor: scenario === 'bad-cursor' ? 1 : scenario === 'empty-cursor' ? '' : 'next' };
    };
    await expect(driver.listModels!('.')).rejects.toThrow();
    expect(server.messages.filter((m) => m.method === 'model/list')).toHaveLength(2);
    expect(server.child.exitCode).toBe(0);
  });

  it('セッション開始でも全ページを使ってモデルとエフォートを検証する', async () => {
    const { driver, server } = setup();
    server.handler = (message) => message.method === 'model/list' ? message.params.cursor
      ? { data: [{ ...model('chosen', 1), isDefault: true }], nextCursor: null }
      : { data: [], nextCursor: 'next' } : undefined;
    const session = await driver.start({ sessionId: 'models', cwd: '.', permissionMode: 'ask', model: 'chosen', effort: 'max' }, () => {});
    try {
      expect(server.messages.find((m) => m.method === 'thread/start')?.params.model).toBe('chosen');
    } finally { await session.stop(); }
  });
});
