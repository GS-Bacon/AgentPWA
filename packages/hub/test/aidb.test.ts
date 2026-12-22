// aidb の Todo（docs/architecture.md の 5.2）: プロジェクトと DB の結び付き、中継、変更の通知と件数。
// aidb サーバーは、ここで作る小さな偽物を使う（本物の DB やデータは使わない）。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver } from '@agentpwa/shared';
import { AidbHub, defaultCollection, isPersonName, isRefused, isTimeout, readSse, sameSchema, type AidbNotice } from '../src/aidb.ts';
import type { AidbChange, AidbDbStatus, AidbDescribe } from '../src/api.ts';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

const TOKEN = 'tok-human-test';

const DESCRIBE: AidbDescribe = {
  db: 'alpha',
  meta_fields: ['id', 'rev'],
  collections: [
    {
      name: 'note',
      prefix: 'N',
      count: 1,
      human_create: false,
      human_delete: false,
      fields: { title: { type: 'text', ai: 'rw', human: 'r' } },
    },
    {
      name: 'todo',
      prefix: 'T',
      label: 'Todo',
      count: 3,
      human_create: true,
      human_delete: false,
      fields: {
        title: { type: 'text', required: true, ai: 'rw', human: 'r' },
        status: { type: 'select', options: ['todo', 'doing', 'done'], ai: 'rw', human: 'rw' },
        kind: { type: 'select', options: ['作業', '質問'], ai: 'rw', human: 'r' },
        assignee: { type: 'text', ai: 'rw', human: 'rw' },
      },
      workflow: { status: 'status', open: ['todo'], active: 'doing', done: ['done'], assignee: 'assignee' },
      ui: { questions: { kind: '質問' } },
    },
  ],
};

/** 偽の aidb サーバー。受けたリクエストを覚え、SSE の接続に通知を送れる */
class FakeAidb {
  server: http.Server;
  requests: { method: string; url: string; auth?: string; actor?: string; body?: string }[] = [];
  streams: http.ServerResponse[] = [];
  records: Record<string, unknown>[] = [
    { id: 'T-1', rev: 1, title: 'a', status: 'todo', kind: '作業' },
    { id: 'T-2', rev: 1, title: 'b', status: 'doing', kind: '質問' },
    { id: 'T-3', rev: 1, title: 'c', status: 'done', kind: '質問' },
  ];
  /** 次のチケットの検証を失敗させる回数（aidb の再起動の真似） */
  rejectTickets = 0;
  tickets = 0;
  /** 次の一覧の問い合わせを失敗させる回数（問い合わせのタイムアウトの真似） */
  failLists = 0;
  /** describe の応答（スキーマの変更の真似で差し替える） */
  describe: AidbDescribe = DESCRIBE;
  /** describe の応答を遅らせる（ミリ秒。aidb サーバーで待たされる真似） */
  describeDelay = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => this.handle(req, res, body));
    });
  }

  listen(port = 0): Promise<string> {
    return new Promise((r) => this.server.listen(port, '127.0.0.1', () => r(`http://127.0.0.1:${(this.server.address() as AddressInfo).port}`)));
  }

  close(): Promise<void> {
    for (const s of this.streams) s.destroy();
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  /** 開いている全部の SSE に通知を送る */
  emit(event: string, data: unknown, id: string) {
    for (const s of this.streams) s.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
    const url = new URL(req.url ?? '/', 'http://x');
    this.requests.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, actor: req.headers['x-aidb-actor'] as string | undefined, body });
    const p = url.pathname;
    if (p.endsWith('/events') && req.method === 'GET') {
      if (this.rejectTickets > 0) {
        this.rejectTickets--;
        return this.send(res, 401, { error: { code: 'unauthorized', message: 'bad ticket' } });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('retry: 2000\n\n');
      res.write(`id: b-0\nevent: ready\ndata: {"db":"alpha"}\n\n`);
      this.streams.push(res);
      res.on('close', () => (this.streams = this.streams.filter((s) => s !== res)));
      return;
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return this.send(res, 401, { error: { code: 'unauthorized', message: 'unknown token' } });
    if (p.endsWith('/events/ticket')) {
      this.tickets++;
      return this.send(res, 200, { ticket: `tk_${this.tickets}` });
    }
    if (p.endsWith('/describe')) {
      const body = this.describe;
      if (this.describeDelay) return void setTimeout(() => this.send(res, 200, body), this.describeDelay);
      return this.send(res, 200, body);
    }
    const m = /\/c\/(\w+)$/.exec(p);
    if (m && req.method === 'GET') {
      if (this.failLists > 0) {
        this.failLists--;
        return this.send(res, 502, { error: { code: 'aidb_unreachable', message: 'The operation was aborted due to timeout' } });
      }
      const f = url.searchParams.get('filter');
      let items = this.records;
      if (f) {
        const filter = JSON.parse(f) as Record<string, unknown>;
        const conds = (filter.and as Record<string, unknown>[] | undefined) ?? [filter];
        items = items.filter((r) =>
          conds.every((c) =>
            Object.entries(c).every(([k, v]) => {
              const val = (r as Record<string, unknown>)[k];
              if (v && typeof v === 'object' && 'nin' in v) return !(v as { nin: unknown[] }).nin.includes(val);
              return val === v;
            }),
          ),
        );
      }
      const limit = Number(url.searchParams.get('limit') ?? 100);
      return this.send(res, 200, { items: items.slice(0, limit), total: items.length, limit, offset: 0 });
    }
    if (m && req.method === 'POST') return this.send(res, 201, { id: 'T-9', rev: 1, ...JSON.parse(body || '{}') });
    if (/\/r\/[^/]+$/.test(p) && req.method === 'PATCH') {
      if (url.searchParams.get('if_rev') === '0') return this.send(res, 409, { error: { code: 'conflict', message: 'rev mismatch' } });
      return this.send(res, 200, { id: 'T-1', rev: 2, ...JSON.parse(body || '{}') });
    }
    return this.send(res, 404, { error: { code: 'not_found', message: p } });
  }
}

let dir: string;
let fake: FakeAidb;
let base: string;
let registryPath: string;
let config: HubConfig;
let hub: AidbHub;

function writeConfig(extra: Record<string, unknown>) {
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ allowedUsers: ['me@example.com'], ...extra }, null, 2));
  return loadConfig(configPath).config;
}

async function until<T>(fn: () => T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('待ちきれませんでした');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-aidb-'));
  fake = new FakeAidb();
  base = await fake.listen();
  const projA = path.join(dir, 'projA');
  const projB = path.join(dir, 'projB');
  fs.mkdirSync(path.join(projA, '.aidb'), { recursive: true });
  fs.mkdirSync(projB);
  registryPath = path.join(dir, 'registry.json');
  fs.writeFileSync(registryPath, JSON.stringify({ dbs: { alpha: path.join(projA, '.aidb'), other: path.join(dir, 'elsewhere', '.aidb') } }));
  config = writeConfig({
    aidb: { token: TOKEN, url: base },
    folders: [
      { path: projA, agent: 'claude' },
      { path: projA, agent: 'codex' },
      { path: projB, agent: 'claude', aidb: { db: 'beta' } },
      { path: path.join(dir, 'projC'), agent: 'claude' },
    ],
  });
  hub = new AidbHub(config, { registryPath, retryMs: [20, 50], rescanMs: 0 });
});

afterEach(async () => {
  hub.close();
  await fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('設定', () => {
  it('aidb のトークンが無い・url がこのPCでなければ使わない', () => {
    expect(writeConfig({ aidb: { url: base } }).aidb).toBeUndefined();
    expect(writeConfig({ aidb: { token: 't', url: 'http://192.168.0.5:7621' } }).aidb).toBeUndefined();
    expect(writeConfig({ aidb: { token: ' t ' } }).aidb).toEqual({ token: 't', url: 'http://127.0.0.1:7621' });
  });

  it('folders の aidb の形を確かめ、読み込み後も残す', () => {
    expect(config.folders.find((f) => f.aidb)?.aidb).toEqual({ db: 'beta' });
    expect(() => writeConfig({ folders: [{ path: dir, agent: 'claude', aidb: { db: '../x' } }] })).toThrow(/aidb/);
  });
});

describe('プロジェクトと DB の結び付き', () => {
  it('フォルダの .aidb を登録から探し、設定の aidb を優先する。同じフォルダは1つにまとめる', () => {
    hub.sync();
    expect(hub.info()?.links).toEqual([
      { path: config.folders[0].path, db: 'alpha' },
      { path: config.folders[2].path, db: 'beta' },
    ]);
  });

  it('SSH のマシンのプロジェクトは結び付けない', () => {
    config.folders = config.folders.map((f) => ({ ...f, machine: 'srv' }));
    expect(hub.computeLinks()).toEqual([]);
  });

  it('トークンが無ければ何もしない', () => {
    config.aidb = undefined;
    hub.sync();
    expect(hub.info()).toBeUndefined();
    expect(hub.statuses()).toEqual([]);
  });
});

describe('中継', () => {
  beforeEach(() => hub.sync());

  it('同じ一覧だけをまとめ、更新時は通知を待たずに読み直す', async () => {
    await until(() => hub.statuses().every(s => s.state === 'ok'));
    const count = () => fake.requests.filter(q => q.url.includes('/c/todo?') && q.url.includes('limit=37')).length;
    const read = () => hub.relay('alpha', 'GET', 'c/todo', { limit: '37', offset: '0' });
    const results = await Promise.all([read(), hub.relay('alpha', 'GET', 'c/todo', { offset: '0', limit: '37' })]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    await read();
    expect(count()).toBe(1);
    await hub.relay('alpha', 'GET', 'c/todo', { limit: '37', offset: '1' });
    expect(count()).toBe(2);
    await hub.relay('alpha', 'PATCH', 'r/T-1', {}, { title: '更新' });
    await read();
    expect(count()).toBe(3);
    let changed = false;
    hub.on('change', (db: string) => { if (db === 'alpha') changed = true; });
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-1', rev: 3, ts: 't' }, 'a-3');
    await until(() => changed);
    await read();
    expect(count()).toBe(4);
  });

  it('結び付いた DB の決まったパスだけを、トークンを付けて送る', async () => {
    const r = await hub.relay('alpha', 'GET', 'c/todo', { filter: '{"status":"todo"}', limit: '5', token: 'x', evil: 'y' });
    expect(r.status).toBe(200);
    const sent = fake.requests.find((q) => q.url.includes('/c/todo?'))!;
    expect(sent.auth).toBe(`Bearer ${TOKEN}`);
    expect(sent.actor).toBe('agentpwa');
    expect(sent.url).toContain('limit=5');
    expect(sent.url).not.toContain('token');
    expect(sent.url).not.toContain('evil');
  });

  it('結び付いていない DB・決まっていない操作は通さない', async () => {
    expect((await hub.relay('other', 'GET', 'describe', {})).status).toBe(404);
    expect((await hub.relay('alpha', 'DELETE', 'r/T-1', {})).status).toBe(404);
    expect((await hub.relay('alpha', 'POST', 'r/T-1/claim', {})).status).toBe(404);
    expect((await hub.relay('alpha', 'PUT', 'schemas/todo', {})).status).toBe(404);
    expect((await hub.relay('alpha', 'GET', 'c/../../dbs', {})).status).toBe(404);
  });

  it('aidb の応答（409 など）はそのまま返す', async () => {
    const ok = await hub.relay('alpha', 'PATCH', 'r/T-1', { if_rev: '1' }, { status: 'done' });
    expect(ok).toMatchObject({ status: 200, body: { rev: 2, status: 'done' } });
    const ng = await hub.relay('alpha', 'PATCH', 'r/T-1', { if_rev: '0' }, { status: 'done' });
    expect(ng).toMatchObject({ status: 409, body: { error: { code: 'conflict' } } });
  });

  it('aidb サーバーが止まっていれば 502', async () => {
    config.aidb = { token: TOKEN, url: 'http://127.0.0.1:1' };
    const r = await hub.relay('alpha', 'GET', 'describe', {});
    expect(r.status).toBe(502);
  });
});

describe('aidb サーバーの起動', () => {
  /** 偽の aidb を止め、startServer で同じポートに立て直す Hub に差し替える */
  async function stopped(start: () => Promise<void>) {
    const port = Number(new URL(base).port);
    await fake.close();
    hub.close();
    hub = new AidbHub(config, { registryPath, retryMs: [20, 50], rescanMs: 0, startServer: start });
    return port;
  }

  it('止まっていれば 1 回だけ起動して送り直す（同時に来た分もまとめる）', async () => {
    let starts = 0;
    const port = await stopped(async () => {
      starts++;
      await fake.listen(port);
    });
    hub.sync();
    const rs = await Promise.all([hub.relay('alpha', 'GET', 'describe', {}), hub.relay('alpha', 'GET', 'c/todo', {}), hub.relay('beta', 'GET', 'describe', {})]);
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(starts).toBe(1);
    await until(() => hub.statuses().every((s) => s.state === 'ok'));
    expect(starts).toBe(1);
  });

  it('起動できなければ 502 のままで、間を空けずには試し直さない', async () => {
    let starts = 0;
    await stopped(async () => {
      starts++;
      throw new Error('aidb が見つかりません');
    });
    hub.sync();
    expect((await hub.relay('alpha', 'GET', 'describe', {})).status).toBe(502);
    expect((await hub.relay('alpha', 'GET', 'describe', {})).status).toBe(502);
    expect(starts).toBe(1);
  });

  it('通知を受けている途中で止まったら、起動してつなぎ直す', async () => {
    let starts = 0;
    const port = Number(new URL(base).port);
    hub.close();
    hub = new AidbHub(config, {
      registryPath,
      retryMs: [20, 50],
      rescanMs: 0,
      startServer: async () => {
        starts++;
        await fake.listen(port);
      },
    });
    hub.sync();
    await until(() => hub.statuses().every((s) => s.state === 'ok'));
    await fake.close();
    await until(() => starts === 1 && hub.statuses().every((s) => s.state === 'ok') && fake.streams.length >= 2);
    expect(starts).toBe(1);
  });

  it('接続を断られたかの見分け（fetch の cause、localhost の AggregateError）', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(isRefused(new TypeError('fetch failed', { cause: refused }))).toBe(true);
    expect(isRefused(new TypeError('fetch failed', { cause: new AggregateError([refused]) }))).toBe(true);
    expect(isRefused(new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }))).toBe(false);
    expect(isRefused(new Error('The operation was aborted due to timeout'))).toBe(false);
  });
});

describe('aidb サーバーが応答しないとき', () => {
  let hang: boolean;
  let healthy: boolean;
  let sent: { method: string; url: string }[];

  beforeEach(() => {
    hang = true;
    healthy = false;
    sent = [];
    // 受け付けたまま返事をしない aidb サーバーを、fetch の差し替えで再現する（時間切れの合図までは返さない）
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return new Response('{}', { status: healthy ? 200 : 503 });
      sent.push({ method: init?.method ?? 'GET', url });
      if (!hang) return fetch(input, init);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    hub.close();
    hub = new AidbHub(config, { registryPath, rescanMs: 0, fetch: f, timeoutMs: { read: 50, write: 80 }, stallMs: 60_000, probeMs: 20 });
  });

  it('時間切れが 2 回続いたら、その後は待たずに 503 を返し、回復したら通常に戻す', async () => {
    const r1 = await hub.call('alpha', 'GET', 'describe');
    expect(r1).toMatchObject({ status: 503, body: { error: { code: 'aidb_timeout' } } });
    expect((await hub.call('alpha', 'GET', 'describe')).status).toBe(503);
    expect(sent).toHaveLength(2);
    // 「応答なし」の間は aidb サーバーに送らず、すぐ返す
    const t = Date.now();
    const rs = await Promise.all([hub.call('alpha', 'GET', 'describe'), hub.call('alpha', 'GET', 'c/todo')]);
    expect(Date.now() - t).toBeLessThan(40);
    expect(rs.map((r) => r.status)).toEqual([503, 503]);
    expect(sent).toHaveLength(2);
    // 回復の確かめ（/api/health）が通ったら、通常どおり中継する
    hang = false;
    healthy = true;
    expect((await hub.call('alpha', 'GET', 'describe')).status).toBe(503);
    let ok = await hub.call('alpha', 'GET', 'describe');
    for (let i = 0; ok.status !== 200 && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 10));
      ok = await hub.call('alpha', 'GET', 'describe');
    }
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ db: 'alpha' });
  });

  it('書き込みの時間切れは送り直さない', async () => {
    const r = await hub.call('alpha', 'PATCH', 'r/T-1', { status: 'done' });
    expect(r.status).toBe(503);
    expect(sent.filter((q) => q.method === 'PATCH')).toHaveLength(1);
  });

  it('時間切れの見分け', async () => {
    const e = await fetch('http://127.0.0.1:1', { signal: AbortSignal.abort(new DOMException('t', 'TimeoutError')) }).catch((x: unknown) => x);
    expect(isTimeout(e)).toBe(true);
    expect(isTimeout(new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }))).toBe(false);
  });
});

describe('describe の中継をまとめる（AP-92MS）', () => {
  const describes = () => fake.requests.filter((q) => /\/describe(\?|$)/.test(q.url)).length;
  /** 通知を受けて数え終わるまで待つ（数え直しの describe を数に入れないため） */
  async function ready() {
    hub.sync();
    await until(() => hub.statuses().length === 2 && hub.statuses().every((s) => s.state === 'ok' && s.remaining !== undefined));
  }

  it('同時に 4 本来ても aidb サーバーへは 1 本だけ送り、全員に同じ結果を返す', async () => {
    await ready();
    fake.describeDelay = 100;
    const before = describes();
    const rs = await Promise.all([1, 2, 3, 4].map(() => hub.relay('alpha', 'GET', 'describe', {})));
    expect(describes() - before).toBe(1);
    for (const r of rs) expect(r).toMatchObject({ status: 200, body: { db: 'alpha' } });
  });

  it('通知を受けている間は、2 回目からは aidb サーバーへ送らない。クエリ付きはそのまま送る', async () => {
    await ready();
    const before = describes();
    await hub.relay('alpha', 'GET', 'describe', {});
    await hub.relay('alpha', 'GET', 'describe', {});
    await hub.relay('alpha', 'GET', 'describe', {});
    expect(describes() - before).toBe(1);
    await hub.relay('alpha', 'GET', 'describe', { collection: 'todo' });
    expect(describes() - before).toBe(2);
  });

  it('schema が変わったら新しい describe を返し、レコードの変更・reset の後は読み直す', async () => {
    const changes: AidbChange[] = [];
    hub.on('change', (_db: string, c: AidbChange) => changes.push(c));
    await ready();
    await hub.relay('alpha', 'GET', 'describe', {});
    const changed = { ...DESCRIBE, collections: [...DESCRIBE.collections, { ...DESCRIBE.collections[0], name: 'memo', prefix: 'M' }] };
    fake.describe = changed;
    fake.emit('change', { type: 'schema', db: 'alpha', collection: '*', ts: 't' }, 'b-s1');
    await until(() => changes.length >= 2);
    let before = describes();
    const r = await hub.relay('alpha', 'GET', 'describe', {});
    expect((r.body as AidbDescribe).collections.map((c) => c.name)).toEqual(['note', 'todo', 'memo']);
    // schema の比べで読んだものを使う（もう一度は読まない）
    expect(describes() - before).toBe(0);

    // レコードが増えると件数が変わるので読み直す
    fake.describe = { ...changed, collections: changed.collections.map((c) => ({ ...c, count: c.count + 1 })) };
    fake.emit('change', { type: 'created', db: 'alpha', collection: 'todo', id: 'T-4', rev: 1, actor: 'ai:x', ts: 't' }, 'b-2');
    await until(() => changes.some((c) => c.type === 'created'));
    before = describes();
    const r2 = await hub.relay('alpha', 'GET', 'describe', {});
    expect((r2.body as AidbDescribe).collections[0].count).toBe(2);
    expect(describes() - before).toBe(1);

    const resets: string[] = [];
    hub.on('reset', (db: string) => resets.push(db));
    fake.emit('reset', { db: 'alpha' }, 'b-3');
    await until(() => resets.length >= 2);
    before = describes();
    await hub.relay('alpha', 'GET', 'describe', {});
    expect(describes() - before).toBeGreaterThanOrEqual(1);
  });

  it('通知を受けていない DB は手元のものを返さない（毎回 aidb サーバーへ送る）', async () => {
    await ready();
    await hub.relay('alpha', 'GET', 'describe', {});
    for (const s of fake.streams) s.destroy();
    fake.rejectTickets = 1000;
    await until(() => hub.statuses().some((s) => s.db === 'alpha' && s.state === 'error'));
    const before = describes();
    await hub.relay('alpha', 'GET', 'describe', {});
    await hub.relay('alpha', 'GET', 'describe', {});
    expect(describes() - before).toBe(2);
  });
});

describe('変更の通知と件数', () => {
  it('つながったら残りと人に聞くものを数え、変更が届いたら知らせて数え直す', async () => {
    const statuses: AidbDbStatus[][] = [];
    const changes: [string, AidbChange][] = [];
    hub.on('status', (s: AidbDbStatus[]) => statuses.push(s));
    hub.on('change', (db: string, c: AidbChange) => changes.push([db, c]));
    hub.sync();
    const alpha = await until(() => hub.statuses().find((s) => s.db === 'alpha' && s.remaining !== undefined));
    expect(alpha).toMatchObject({ state: 'ok', collection: 'todo', label: 'Todo', remaining: 2, questions: 1 });

    fake.records[0].status = 'done';
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-1', rev: 2, actor: 'ai:x', ts: 't' }, 'b-1');
    await until(() => changes.length > 0);
    expect(changes[0][1]).toMatchObject({ type: 'updated', collection: 'todo', id: 'T-1', rev: 2 });
    await until(() => hub.statuses().find((s) => s.db === 'alpha')?.remaining === 1);
    expect(statuses.length).toBeGreaterThan(0);
  });

  it('数え直しが一度失敗しても、次の変更を待たずに試し直し、エラーの表示を消す', async () => {
    hub.sync();
    await until(() => hub.statuses().find((s) => s.db === 'alpha' && s.state === 'ok' && s.remaining === 2));
    fake.failLists = 2;
    fake.records[0].status = 'done';
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-1', rev: 2, actor: 'ai:x', ts: 't' }, 'b-1');
    const failed = await until(() => hub.statuses().find((s) => s.db === 'alpha' && s.state === 'error'));
    expect(failed.error).toMatch(/timeout/);
    // 変更はもう届かないが、試し直して数え、ok に戻る
    const back = await until(() => hub.statuses().find((s) => s.db === 'alpha' && s.state === 'ok'));
    expect(back).toMatchObject({ remaining: 1 });
    expect(back.error).toBeUndefined();
  });

  it('チケットが使えなくなったら取り直し、続きから受ける', async () => {
    hub.sync();
    await until(() => fake.streams.length >= 2);
    fake.rejectTickets = 2;
    const before = fake.tickets;
    for (const s of fake.streams) s.destroy();
    await until(() => fake.tickets > before && fake.streams.length >= 2);
    const again = fake.requests.filter((q) => q.url.includes('/events?')).at(-1)!;
    expect(again.url).toContain('last_event_id=b-0');
  });

  it('中身の変わらない schema の通知は画面へ流さず、続けて届いたものは describe を 1 回だけ読む。変わったときは流す', async () => {
    const changes: [string, AidbChange][] = [];
    const same: string[] = [];
    hub.on('change', (db: string, c: AidbChange) => changes.push([db, c]));
    hub.on('schema-same', (db: string) => same.push(db));
    hub.sync();
    await until(() => hub.statuses().every((s) => s.remaining !== undefined) && hub.statuses().length === 2);
    const describes = () => fake.requests.filter((q) => q.url.endsWith('/describe')).length;
    const before = describes();
    // 同じ describe（レコードの数だけ違う）の schema が続けて 3 回届く（2 つの DB に届く）
    fake.describe = { ...DESCRIBE, collections: DESCRIBE.collections.map((c) => ({ ...c, count: c.count + 5 })) };
    for (let i = 1; i <= 3; i++) fake.emit('change', { type: 'schema', db: 'alpha', collection: '*', ts: 't' }, `b-s${i}`);
    await until(() => same.length >= 2);
    await new Promise((r) => setTimeout(r, 400));
    expect(changes).toEqual([]);
    expect(same.length).toBe(2);
    expect(describes() - before).toBe(2);

    // 中身が変わったときは流す
    fake.describe = { ...DESCRIBE, collections: [...DESCRIBE.collections, { ...DESCRIBE.collections[0], name: 'memo', prefix: 'M' }] };
    fake.emit('change', { type: 'schema', db: 'alpha', collection: '*', ts: 't' }, 'b-s4');
    await until(() => changes.length >= 2);
    expect(changes.map(([, c]) => c.type)).toEqual(['schema', 'schema']);
    expect(same.length).toBe(2);
  });

  it('スキーマの比べ方（レコードの数は見ない）', () => {
    const more = { ...DESCRIBE, collections: DESCRIBE.collections.map((c) => ({ ...c, count: 99 })) };
    expect(sameSchema(DESCRIBE, more)).toBe(true);
    const relabeled = { ...DESCRIBE, collections: DESCRIBE.collections.map((c) => ({ ...c, label: 'x' })) };
    expect(sameSchema(DESCRIBE, relabeled)).toBe(false);
  });

  it('reset が届いたら知らせる', async () => {
    const resets: string[] = [];
    hub.on('reset', (db: string) => resets.push(db));
    hub.sync();
    await until(() => fake.streams.length >= 2);
    fake.emit('reset', { db: 'alpha' }, 'b-5');
    await until(() => resets.length >= 2);
  });

  it('DB の結び付きが外れたら通知を受けるのをやめる', async () => {
    hub.sync();
    await until(() => fake.streams.length >= 2);
    config.folders = config.folders.filter((f) => !f.aidb);
    hub.sync();
    expect(hub.statuses().map((s) => s.db)).toEqual(['alpha']);
    await until(() => fake.streams.length === 1);
  });
});

describe('通知（Web Push）', () => {
  it('人に聞くものが増えた・AI が担当を人にしたら知らせる。最初と、人が自分で変えたものは知らせない', async () => {
    const notes: AidbNotice[] = [];
    hub.on('notify', (n: AidbNotice) => {
      if (n.db === 'alpha') notes.push(n);
    });
    hub.sync();
    await until(() => hub.statuses().find((s) => s.db === 'alpha' && s.remaining !== undefined));
    await new Promise((r) => setTimeout(r, 100));
    expect(notes).toEqual([]);

    fake.records.push({ id: 'T-4', rev: 1, title: 'd', status: 'todo', kind: '質問' });
    fake.emit('change', { type: 'created', db: 'alpha', collection: 'todo', id: 'T-4', rev: 1, actor: 'ai:claude', ts: 't' }, 'b-1');
    await until(() => notes.length >= 1);
    expect(notes[0]).toMatchObject({ kind: 'question', collection: 'todo', id: 'T-4', title: 'd' });

    fake.records[0].assignee = 'にしべ';
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-1', rev: 2, actor: 'ai:claude', ts: 't' }, 'b-2');
    await until(() => notes.length >= 2);
    expect(notes[1]).toMatchObject({ kind: 'assigned', id: 'T-1', assignee: 'にしべ' });

    // AI の名前への担当替えと、人が自分で変えたものは知らせない
    fake.records[1].assignee = 'claude';
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-2', rev: 2, actor: 'ai:claude', ts: 't' }, 'b-3');
    fake.records[3].assignee = 'にしべ';
    fake.emit('change', { type: 'updated', db: 'alpha', collection: 'todo', id: 'T-4', rev: 2, actor: 'human:agentpwa', ts: 't' }, 'b-4');
    await new Promise((r) => setTimeout(r, 600));
    expect(notes).toHaveLength(2);

    const t = hub.noticeTarget(notes[0]);
    expect(t.url).toMatch(/^\/#\/t\/alpha\?path=.+&agent=claude&coll=todo&id=T-4$/);
  });

  it('人の名前の見分け（設定の people があればそれだけ）', () => {
    expect(isPersonName('にしべ')).toBe(true);
    expect(isPersonName('claude')).toBe(false);
    expect(isPersonName('claude-code')).toBe(false);
    expect(isPersonName('ai')).toBe(false);
    expect(isPersonName('Codex')).toBe(false);
    expect(isPersonName('')).toBe(false);
    expect(isPersonName('伊藤', ['にしべ'])).toBe(false);
    expect(isPersonName('にしべ', ['にしべ'])).toBe(true);
  });
});

describe('小さな部品', () => {
  it('SSE を区切りごとに読む（CRLF・複数行の data・コメント）', async () => {
    const text = ': hi\r\nid: 1\r\nevent: change\r\ndata: {"a":\r\ndata: 1}\r\n\r\nevent: ready\ndata: {}\n\n';
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        // 途中で切れて届いても読めること
        c.enqueue(enc.encode(text.slice(0, 20)));
        c.enqueue(enc.encode(text.slice(20)));
        c.close();
      },
    });
    const got: unknown[] = [];
    await readSse(body, (e) => got.push(e));
    expect(got).toEqual([
      { event: 'change', data: '{"a":\n1}', id: '1' },
      { event: 'ready', data: '{}', id: undefined },
    ]);
  });

  it('既定のコレクションは ui.order、無ければ workflow のあるもの', () => {
    expect(defaultCollection(DESCRIBE)?.name).toBe('todo');
    const ordered = { ...DESCRIBE, collections: DESCRIBE.collections.map((c) => (c.name === 'note' ? { ...c, ui: { order: 1 } } : c)) };
    expect(defaultCollection(ordered)?.name).toBe('note');
  });
});

describe('Hub の API', () => {
  let app: FastifyInstance;
  let store: Store;
  const driver = (kind: 'claude' | 'codex'): AgentDriver => ({
    kind,
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async () => ({ send: async () => {}, stop: async () => {} }),
  });
  const HOST = 'pc.example.ts.net';
  const as = { 'tailscale-user-login': 'me@example.com', host: HOST };

  beforeEach(async () => {
    hub.sync();
    store = new Store(path.join(dir, 'hub.db'));
    const manager = new SessionManager(store, new Map([['claude', driver('claude')], ['codex', driver('codex')]]), config);
    manager.init();
    app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [], aidb: hub });
  });

  afterEach(async () => {
    await app.close();
    store.close();
  });

  it('/api/info に結び付きと状態を載せ、トークンは出さない', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/info', headers: as });
    expect(r.json().aidb.links.map((l: { db: string }) => l.db)).toEqual(['alpha', 'beta']);
    expect(r.body).not.toContain(TOKEN);
  });

  it('プロジェクトの HTML を、プロジェクトのフォルダの下からだけ sandbox で配る', async () => {
    const proj = config.folders[0].path;
    fs.mkdirSync(path.join(proj, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'ui', 'view.html'), '<p>ok</p>');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'no');
    const ok = await app.inject({ method: 'GET', url: '/aidb-files/alpha/ui/view.html', headers: as });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('<p>ok</p>');
    expect(ok.headers['content-security-policy']).toContain('sandbox');
    const out = await app.inject({ method: 'GET', url: '/aidb-files/alpha/..%2Fsecret.txt', headers: as });
    expect(out.statusCode).toBeGreaterThanOrEqual(400);
    expect(out.body).not.toBe('no');
    const other = await app.inject({ method: 'GET', url: '/aidb-files/other/ui/view.html', headers: as });
    expect(other.statusCode).toBe(404);
  });

  it('見た目の好みを Hub に残し、形の誤りと結び付いていない DB を断る', async () => {
    const got: unknown[] = [];
    hub.on('prefs', (db: string, col: string, p: unknown) => got.push([db, col, p]));
    const empty = await app.inject({ method: 'GET', url: '/api/aidb-prefs/alpha/todo', headers: as });
    expect(empty.json()).toEqual({ prefs: null });
    const prefs = { columns: ['title', 'status'], hidden: ['memo'], group: null, tree: false, mixed: true };
    const put = await app.inject({ method: 'PUT', url: '/api/aidb-prefs/alpha/todo', headers: { ...as, 'content-type': 'application/json', origin: `https://${HOST}` }, payload: { prefs } });
    expect(put.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/aidb-prefs/alpha/todo', headers: as })).json()).toEqual({ prefs });
    expect(got).toEqual([['alpha', 'todo', prefs]]);
    const bad = await app.inject({ method: 'PUT', url: '/api/aidb-prefs/alpha/todo', headers: { ...as, 'content-type': 'application/json' }, payload: { prefs: { columns: 'x' } } });
    expect(bad.statusCode).toBe(400);
    const other = await app.inject({ method: 'GET', url: '/api/aidb-prefs/other/todo', headers: as });
    expect(other.statusCode).toBe(404);
    const badName = await app.inject({ method: 'GET', url: '/api/aidb-prefs/alpha/Bad..', headers: as });
    expect(badName.statusCode).toBe(400);
    // 消すと null に戻る
    await app.inject({ method: 'PUT', url: '/api/aidb-prefs/alpha/todo', headers: { ...as, 'content-type': 'application/json' }, payload: { prefs: null } });
    expect((await app.inject({ method: 'GET', url: '/api/aidb-prefs/alpha/todo', headers: as })).json()).toEqual({ prefs: null });
  });

  it('/api/aidb/<db>/... を中継する。別のオリジンからの書き込みは断る', async () => {
    const d = await app.inject({ method: 'GET', url: '/api/aidb/alpha/describe', headers: as });
    expect(d.statusCode).toBe(200);
    expect(d.json().collections).toHaveLength(2);
    const created = await app.inject({ method: 'POST', url: '/api/aidb/alpha/c/todo', headers: { ...as, 'content-type': 'application/json', origin: `https://${HOST}` }, payload: { title: 'x' } });
    expect(created.statusCode).toBe(201);
    const evil = await app.inject({ method: 'PATCH', url: '/api/aidb/alpha/r/T-1?if_rev=1', headers: { ...as, 'content-type': 'application/json', origin: 'https://evil.example' }, payload: { status: 'done' } });
    expect(evil.statusCode).toBe(403);
    const denied = await app.inject({ method: 'GET', url: '/api/aidb/other/describe', headers: as });
    expect(denied.statusCode).toBe(404);
  });
});
