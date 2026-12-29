// 応答の無い WebSocket を切り、接続ごとのリスナーを外す（server.ts の /ws）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver, DriverSession } from '@agentpwa/shared';
import WebSocket from 'ws';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

const silentDriver: AgentDriver = {
  kind: 'claude',
  checkAuth: async () => ({ ok: true, auth: 'subscription' }),
  start: async (): Promise<DriverSession> => ({ send: async () => {}, stop: async () => {} }),
};

const HOST = 'testhost.example.ts.net';
const H = { 'tailscale-user-login': 'me@example.com', host: HOST, origin: `https://${HOST}` };

let dir: string;
let store: Store;
let manager: SessionManager;
let app: FastifyInstance;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-ws-'));
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: false,
    folders: [],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as unknown as HubConfig;
  store = new Store(path.join(dir, 'hub.db'));
  manager = new SessionManager(store, new Map([['claude', silentDriver]]), config);
  manager.init();
  app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'], wsPingMs: 40 });
});

afterEach(async () => {
  await app.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const until = async (ok: () => boolean, ms = 2000) => {
  for (let i = 0; i < ms / 10 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('WebSocket の生存確認', () => {
  it('受信上限超過で接続を閉じ、リスナーを解放する', async () => {
    const before = manager.listenerCount('config');
    const base = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/^http/, 'ws');
    const ws = new WebSocket(`${base}/ws`, { headers: H });
    try {
      const closed = new Promise<number>((resolve, reject) => {
        ws.once('close', resolve);
        ws.once('error', reject);
        ws.once('message', () => ws.send(Buffer.alloc(64 * 1024 + 1)));
      });
      expect(await closed).toBe(1009);
      await until(() => manager.listenerCount('config') === before);
      expect(manager.listenerCount('config')).toBe(before);
    } finally { ws.terminate(); }
  });

  it('pong を返さない接続は切り、リスナーを外す。pong を返す接続は残す', async () => {
    const base = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/^http/, 'ws');
    // 接続ごとに付くのは config のリスナー（イベントは WsBroadcaster がまとめて配る）
    const before = manager.listenerCount('config');
    const open = (autoPong: boolean) => {
      const ws = new WebSocket(`${base}/ws`, { headers: H, autoPong });
      const s = { ws, hello: false, closed: false };
      ws.on('message', () => (s.hello = true));
      ws.on('close', () => (s.closed = true));
      ws.on('error', () => {});
      return s;
    };
    const dead = open(false);
    const live = open(true);
    await until(() => dead.hello && live.hello);
    expect(manager.listenerCount('config')).toBe(before + 2);

    await until(() => dead.closed);
    expect(dead.closed).toBe(true);
    await until(() => manager.listenerCount('config') === before + 1);
    expect(manager.listenerCount('config')).toBe(before + 1);
    // ping を何回か挟んでも、pong を返す接続は残る
    await new Promise((r) => setTimeout(r, 200));
    expect(live.closed).toBe(false);
    live.ws.close();
    await until(() => manager.listenerCount('config') === before);
    expect(manager.listenerCount('config')).toBe(before);
  });

  it('接続ごとのリスナーが 10 本を超えても MaxListenersExceededWarning を出さない', () => {
    const warnings: Error[] = [];
    const on = (w: Error) => warnings.push(w);
    process.on('warning', on);
    try {
      const fns = Array.from({ length: 20 }, () => () => {});
      for (const f of fns) manager.on('event', f);
      for (const f of fns) manager.off('event', f);
    } finally {
      process.off('warning', on);
    }
    expect(manager.getMaxListeners()).toBe(0);
    expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toEqual([]);
  });
});
