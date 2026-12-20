// モデルの一覧（プロトコル v17）: Driver の listModels を Hub が覚えておき、Web に渡す。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver, DriverSession, ModelInfo } from '@agentpwa/shared';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager, cleanModels } from '../src/sessions.ts';

let dir: string;
let store: Store;
let app: FastifyInstance;
let calls: string[];
let fail: boolean;

const H = { 'tailscale-user-login': 'me@example.com', host: 'testhost.example.ts.net' };

function driver(kind: 'claude' | 'codex', extra: Partial<AgentDriver>): AgentDriver {
  return {
    kind,
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async (): Promise<DriverSession> => ({ send: async () => {}, stop: async () => {} }),
    ...extra,
  };
}

const LIST: ModelInfo[] = [
  { value: 'gpt-a', label: 'GPT-A', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium', isDefault: true },
  { value: 'gpt-b', label: 'GPT-B', efforts: ['low', 'high'] },
];

beforeEach(async () => {
  calls = [];
  fail = false;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-models-'));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.mkdirSync(path.join(dir, 'b'));
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: false,
    folders: [
      { name: 'a', path: path.join(dir, 'a'), agent: 'claude' },
      { name: 'r', path: '/remote/b', agent: 'codex', machine: 'far' },
      { name: 'b', path: path.join(dir, 'b'), agent: 'codex' },
    ],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as unknown as HubConfig;
  const codex = driver('codex', {
    listModels: async (cwd) => {
      calls.push(cwd);
      if (fail) throw new Error('起動できない');
      return LIST;
    },
  });
  store = new Store(path.join(dir, 'hub.db'));
  const manager = new SessionManager(store, new Map([['claude', driver('claude', {})], ['codex', codex]]), config);
  manager.init();
  app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [] });
});

afterEach(async () => {
  await app.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (agent: string) => app.inject({ method: 'GET', url: `/api/agents/${agent}/models`, headers: H });

describe('モデルの一覧', () => {
  it('Driver に聞いた一覧を返し、同時の問い合わせはまとめて覚えておく', async () => {
    const [a, b] = await Promise.all([get('codex'), get('codex')]);
    expect(a.statusCode).toBe(200);
    expect(a.json()).toEqual(LIST);
    expect(b.json()).toEqual(LIST);
    await get('codex');
    // このPCのプロジェクトの作業フォルダで聞く（SSH 先のマシンのプロジェクトは使わない）
    expect(calls).toEqual([path.join(dir, 'b')]);
  });

  it('対応していない Driver は null、知らない AI は 404', async () => {
    const r = await get('claude');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toBeNull();
    expect((await get('gemini')).statusCode).toBe(404);
  });

  it('取れなければ 502', async () => {
    fail = true;
    const r = await get('codex');
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toContain('モデルの一覧');
  });

  it('取れた一覧は DB に残り、Hub の再起動のあとは待たずに返して裏で 1 回だけ取り直す', async () => {
    expect((await get('codex')).json()).toEqual(LIST);
    // 再起動: 同じ DB を開き直し、新しい SessionManager にする。CLI は返事をしないままにする
    const store2 = new Store(path.join(dir, 'hub.db'));
    const later: string[] = [];
    let release: (v: ModelInfo[]) => void = () => {};
    const slow = driver('codex', {
      listModels: (cwd) => {
        later.push(cwd);
        return new Promise<ModelInfo[]>((r) => (release = r));
      },
    });
    const config = { folders: [{ name: 'b', path: path.join(dir, 'b'), agent: 'codex' }] } as unknown as HubConfig;
    const m2 = new SessionManager(store2, new Map([['codex', slow]]), config);
    // 保存した時刻を 2 時間前にして、古い一覧にする
    const saved = JSON.parse(store2.cacheValue('models:codex')!);
    store2.setCacheValue('models:codex', JSON.stringify({ ...saved, at: Date.now() - 2 * 60 * 60_000 }));
    const [x, y] = await Promise.all([m2.models('codex'), m2.models('codex')]);
    expect(x).toEqual(LIST);
    expect(y).toEqual(LIST);
    expect(later).toHaveLength(1);
    // 取り直しが済むと新しい一覧になり、DB にも残る
    const next: ModelInfo[] = [{ value: 'gpt-c', label: 'GPT-C' }];
    release(next);
    await new Promise((r) => setTimeout(r, 0));
    expect(await m2.models('codex')).toEqual(next);
    expect(later).toHaveLength(1);
    expect(JSON.parse(store2.cacheValue('models:codex')!).value).toEqual(next);
    store2.close();
  });

  it('古い一覧の取り直しに失敗しても古い一覧のまま返す', async () => {
    await get('codex');
    const store2 = new Store(path.join(dir, 'hub.db'));
    const saved = JSON.parse(store2.cacheValue('models:codex')!);
    store2.setCacheValue('models:codex', JSON.stringify({ ...saved, at: 0 }));
    const broken = driver('codex', { listModels: async () => { throw new Error('起動できない'); } });
    const config = { folders: [] } as unknown as HubConfig;
    const m2 = new SessionManager(store2, new Map([['codex', broken]]), config);
    expect(await m2.models('codex')).toEqual(LIST);
    await new Promise((r) => setTimeout(r, 0));
    expect(await m2.models('codex')).toEqual(LIST);
    store2.close();
  });

  it('/api/info の agents に models（対応しているか）が出る', async () => {
    const info = (await app.inject({ method: 'GET', url: '/api/info', headers: H })).json();
    expect(info.agents.codex.models).toBe(true);
    expect(info.agents.claude.models).toBe(false);
  });
});

describe('cleanModels', () => {
  it('使えない名前・重なり・共有型に無いエフォートを除いてそろえる', () => {
    expect(
      cleanModels([
        { value: 'gpt-a', label: ' GPT-A ', efforts: ['max', 'ultra', 'low', 'none'], defaultEffort: 'ultra', resolvedModel: 'gpt-a' },
        { value: 'gpt-a', label: '重なり' },
        { value: 'bad name', label: 'x' },
        { value: 'gpt-c', label: '', more: true, isDefault: 'yes' },
        null,
      ]),
    ).toEqual([
      { value: 'gpt-a', label: 'GPT-A', efforts: ['low', 'max'] },
      { value: 'gpt-c', label: 'gpt-c', more: true },
    ]);
    expect(cleanModels('x')).toEqual([]);
  });
});
