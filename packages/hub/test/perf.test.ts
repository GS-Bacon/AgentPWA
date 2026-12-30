// 重さへの対策: イベントのページ送り・断片のまとめ送り・出力の上限・本体の保存の遅延・設定の読み直しの省略。
import { gunzipSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentDriver, DriverEvent, DriverSession, SessionEvent } from '@agentpwa/shared';
import WebSocket from 'ws';
import type { ServerMessage } from '../src/api.ts';
import { watchConfig, type HubConfig } from '../src/config.ts';
import { EVENTS_PAGE, Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager, TOOL_OUTPUT_MAX } from '../src/sessions.ts';
import { coalesceDeltas } from '../src/ws-broadcast.ts';

const HOST = 'testhost.example.ts.net';
const H = { 'tailscale-user-login': 'me@example.com', host: HOST, origin: `https://${HOST}` };

let dir: string;
let store: Store;
let manager: SessionManager;
let config: HubConfig;
let emit: (e: DriverEvent) => void = () => {};

const driver: AgentDriver = {
  kind: 'claude',
  checkAuth: async () => ({ ok: true, auth: 'subscription' }),
  start: async (_o, e): Promise<DriverSession> => {
    emit = e;
    e({ type: 'status', status: 'running' });
    return { send: async () => {}, stop: async () => {} };
  },
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-perf-'));
  config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: false,
    folders: [{ name: 'proj', path: path.join(dir, 'proj'), agent: 'claude' }],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as unknown as HubConfig;
  store = new Store(path.join(dir, 'hub.db'));
  manager = new SessionManager(store, new Map([['claude', driver]]), config);
  manager.init();
});

afterEach(() => {
  manager.flushSaves();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const newSession = () => manager.create({ agent: 'claude', cwd: config.folders[0].path, permissionMode: 'ask', prompt: 'hi' });

const until = async (ok: () => boolean, ms = 2000) => {
  for (let i = 0; i < ms / 10 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('検索', () => {
  it('日本語と全角英字、同名の別ファイル、期間、登録解除を扱う', async () => {
    const s = await newSession();
    emit({type:'message', role:'assistant', messageId:'m', text:'試験Ａ'});
    for (let i = 0; i < 42; ++i) emit({type:'tool', toolId:String(i), name:'Write', summary:'作成', state:'done', paths:[i + '/試験a.txt']});
    const app = await buildServer({manager, config, configPath:path.join(dir, 'config.json'), fakeAgents:['claude']});
    try {
      const find = (kind: string, since = 0) => app.inject({method:'POST', url:'/api/sessions/' + s.id + '/search', headers:H, payload:{q:'試験a',kind,since}});
      expect((await find('message')).json()).toMatchObject([{preview:'試験Ａ'}]);
      const paths = (await find('file')).json().map((x: {path: string}) => x.path);
      expect(new Set(paths).size).toBe(31);
      expect((await find('file', Date.now() + 60000)).json()).toEqual([]);
      config.folders = [];
      expect((await find('message')).statusCode).toBe(403);
    } finally { await app.close(); }
  });
});

describe('イベントのページ送り', () => {
  it(`${EVENTS_PAGE} 件を超えても、after をずらせば最後まで取れる（limit も指定できる）`, async () => {
    const s = await newSession();
    const n = EVENTS_PAGE + 123;
    // ページ送り用のデータはまとめて作り、ディスクへの書き込み待ちを減らす。
    store.transaction(() => {
      for (let i = 0; i < n; i++) emit({ type: 'tool', toolId: `t${i}`, name: 'Read', summary: 'a', state: 'done' });
    });
    const last = manager.get(s.id).lastSeq;
    const app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'] });
    try {
      const get = async (after: number, limit?: number) => {
        const r = await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events?after=${after}${limit ? `&limit=${limit}` : ''}`, headers: H });
        expect(r.statusCode).toBe(200);
        return r.json() as SessionEvent[];
      };
      const seen: number[] = [];
      let after = 0;
      for (;;) {
        const page = await get(after);
        seen.push(...page.map((e) => e.seq));
        if (page.length < EVENTS_PAGE) break;
        after = page[page.length - 1].seq;
      }
      expect(seen).toHaveLength(last);
      expect(seen[seen.length - 1]).toBe(last);
      expect(new Set(seen).size).toBe(seen.length);
      // limit は上限（EVENTS_PAGE）を超えない
      expect(await get(0, 10)).toHaveLength(10);
      expect(await get(0, 999_999)).toHaveLength(EVENTS_PAGE);
      const previous = await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events?before=${last}&limit=501`, headers: H });
      expect(previous.statusCode).toBe(200);
      expect((previous.json() as SessionEvent[]).map((e) => e.seq)).toEqual(seen.slice(-502, -1));
    } finally {
      await app.close();
    }
  });
});

it('履歴の圧縮・省略は送信時だけで、指定したツールの保存内容を取り出せる', async () => {
  const s = await newSession();
  const output = 'テスト'.repeat(3000);
  for (let n = 0; n < 12; ++n) emit({ type: 'tool', toolId: String(n), name: 'test', state: 'done', summary: 'x', output });
  const app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'] });
  try {
    const base = '/api/sessions/' + s.id;
    const headers = { ...H, 'accept-encoding': 'br, gzip' };
    const raw = await app.inject({ url: base + '/events', headers: { ...H, 'accept-encoding': 'gzip;q=0' } });
    const small = await app.inject({ url: base + '/events?preview=1', headers });
    expect(raw.headers['content-encoding']).toBeUndefined();
    expect(small.headers['content-encoding']).toBe('gzip');
    expect(small.headers['cache-control']).toContain('no-store');
    expect(small.rawPayload.length).toBeLessThan(raw.rawPayload.length / 10);
    const events = JSON.parse(gunzipSync(small.rawPayload).toString());
    const last = events.at(-1);
    expect(last.deferred).toBe(true);
    expect(last.output).toBeUndefined();
    const url = base + '/tools/' + last.seq;
    const detail = await app.inject({ url, headers });
    expect(JSON.parse(gunzipSync(detail.rawPayload).toString())).toEqual({ summary: 'x', output });
    expect((await app.inject({ url: base + '/tools/' + (last.seq + 1), headers: H })).statusCode).toBe(404);
    expect((await app.inject({ url, headers: { host: 'localhost' } })).statusCode).not.toBe(200);
  } finally { await app.close(); }
});

it('リモートの圧縮一覧を再接続時に差分へ切り替える', async () => {
  for (let i = 0; i < 16; ++i) await newSession();
  const app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'] });
  try {
    const base = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/^http/, 'ws');
    async function first(cursor = '') {
      const ws = new WebSocket(base + '/ws?traffic=auto&gzip=1&cursor=' + cursor,
        { headers: { ...H, 'x-forwarded-for': '192.0.2.10' } });
      try {
        return await new Promise<{ binary: boolean; hello: Extract<ServerMessage, { type: 'hello' }> }>((resolve, reject) => {
          ws.on('error', reject);
          ws.on('message', (data, binary) => {
            const hello = JSON.parse(binary ? gunzipSync(data as Buffer).toString() : String(data));
            if (hello.type === 'hello') resolve({ binary, hello });
          });
        });
      } finally { ws.close(); }
    }
    const initial = await first();
    expect(initial.binary).toBe(true);
    expect(initial.hello.mode).toBe('saver');
    expect(initial.hello.sessions).toHaveLength(16);
    const created = await newSession();
    const { hello } = await first(initial.hello.cursor);
    expect(hello.sessions.map(s => s.id)).toEqual([created.id]);
    expect(hello.removed).toEqual([]);
  } finally { await app.close(); }
});

describe('ツールの出力の上限', () => {
  it('どの Driver から来ても、長すぎる出力は保存・配信の前に切る', async () => {
    const s = await newSession();
    emit({ type: 'tool', toolId: 't1', name: 'commandExecution', summary: 'x', state: 'done', output: 'x'.repeat(TOOL_OUTPUT_MAX + 500) });
    const ev = manager.events(s.id, 0).find((e) => e.type === 'tool');
    expect(ev?.type === 'tool' && ev.output!.length).toBeLessThan(TOOL_OUTPUT_MAX + 50);
    expect(ev?.type === 'tool' && ev.output).toContain('500 文字省略');
  });
});

describe('セッション本体の保存', () => {
  it('ツールの進み具合では本体の保存を遅らせ、終了時（flushSaves）に書き出す。発言はすぐ保存する', async () => {
    const s = await newSession();
    emit({ type: 'tool', toolId: 't1', name: 'Bash', summary: 'npm test', state: 'running' });
    const saved = () => store.loadSessions().find((r) => r.id === s.id)!;
    expect(saved().activity ?? '').not.toContain('npm test');
    manager.flushSaves();
    expect(saved().activity).toContain('npm test');
    emit({ type: 'message', messageId: 'm1', role: 'assistant', text: 'できました' });
    expect(saved().activity).toBe('できました');
    expect(saved().lastSeq).toBe(manager.get(s.id).lastSeq);
  });
});

describe('断片のまとめ送り', () => {
  const d = (seq: number, text: string, messageId = 'm1'): Extract<SessionEvent, { type: 'message_delta' }> => ({ type: 'message_delta', messageId, text, sessionId: 's', seq, at: `t${seq}` });

  it('続いた同じ発話の断片を1件にまとめる（seq は最後、fromSeq は最初）', () => {
    const out = coalesceDeltas([d(3, 'a'), d(4, 'b'), d(5, 'c', 'm2'), d(6, 'd', 'm2')]);
    expect(out).toEqual([
      { event: { ...d(4, 'ab') }, fromSeq: 3 },
      { event: { ...d(6, 'cd', 'm2') }, fromSeq: 5 },
    ]);
  });

  it('WebSocket では断片をまとめ、ほかのイベントより前に順番どおり送る。stream で伝えたセッションの断片だけを送る', async () => {
    const app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'], wsDeltaFlushMs: 10_000 });
    try {
      const base = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/^http/, 'ws');
      const open = () => {
        const ws = new WebSocket(`${base}/ws`, { headers: H });
        const got: ServerMessage[] = [];
        ws.on('message', (raw) => got.push(JSON.parse(String(raw)) as ServerMessage));
        return { ws, got };
      };
      const a = open();
      const b = open();
      await until(() => a.got.some((m) => m.type === 'hello') && b.got.some((m) => m.type === 'hello'));
      // emit は最後に作ったセッションのもの
      const other = await newSession();
      const s = await newSession();
      // b は other の断片だけを受け取る
      b.ws.send(JSON.stringify({ type: 'stream', sessions: [other.id] }));
      await new Promise((r) => setTimeout(r, 50));
      const start = manager.get(s.id).lastSeq;
      emit({ type: 'message_delta', messageId: 'm1', text: 'こん' });
      emit({ type: 'message_delta', messageId: 'm1', text: 'にち' });
      emit({ type: 'message_delta', messageId: 'm1', text: 'は' });
      emit({ type: 'message', messageId: 'm1', role: 'assistant', text: 'こんにちは' });
      const evs = (got: ServerMessage[]) => got.filter((m): m is Extract<ServerMessage, { type: 'event' }> => m.type === 'event' && m.event.sessionId === s.id && m.event.seq > start);
      await until(() => evs(a.got).length >= 2 && evs(b.got).length >= 1);
      // ためる時間（10 秒）を待たずに、発言の前にまとめた断片が届く
      expect(evs(a.got).map((m) => [m.event.type, m.event.seq, m.fromSeq])).toEqual([
        ['message_delta', start + 3, start + 1],
        ['message', start + 4, undefined],
      ]);
      expect(evs(a.got)[0].event).toMatchObject({ text: 'こんにちは' });
      // b には断片を送らず、発言は送る
      expect(evs(b.got).map((m) => m.event.type)).toEqual(['message']);
      b.ws.send(JSON.stringify({ type: 'stream', sessions: [other.id], details: true }));
      await until(() => b.got.some(m => m.type === 'stream_ready' && other.id in m.latest));
      emit({ type: 'tool', toolId: 'hidden', name: 'test', state: 'done', summary: '非表示' });
      await until(() => b.got.some(m => m.type === 'session' && m.session.id === s.id && m.session.lastSeq === start + 5));
      b.ws.send(JSON.stringify({ type: 'stream', sessions: [s.id], details: true }));
      await until(() => b.got.some(m => m.type === 'stream_ready' && m.latest[s.id] === start + 5));
      emit({ type: 'message', messageId: 'm2', role: 'assistant', text: '表示中' });
      await until(() => evs(b.got).length >= 2);
      expect(evs(b.got).map(m => m.event.seq)).toEqual([start + 4, start + 6]);
      a.ws.close();
      b.ws.close();
    } finally {
      await app.close();
    }
  });
});

describe('設定ファイルの見張り', () => {
  it('中身が変わらない保存と、Hub が書いて反映済みの内容では知らせない', async () => {
    const file = path.join(dir, 'config.json');
    const raw = { allowedUsers: ['me@example.com'], folders: [{ name: 'proj', path: path.join(dir, 'proj'), agent: 'claude' }], projectRoots: [] };
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    const { loadConfig } = await import('../src/config.ts');
    const cfg = loadConfig(file).config;
    const calls: boolean[] = [];
    const unwatch = watchConfig(file, cfg, (changed) => calls.push(changed));
    try {
      // 同じ中身で保存し直す
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
      await new Promise((r) => setTimeout(r, 600));
      expect(calls).toEqual([]);
      // Hub が書いて、先に反映してある（整形だけ違う）
      cfg.allowedUsers = ['me@example.com', 'friend@example.com'];
      fs.writeFileSync(file, JSON.stringify({ ...raw, allowedUsers: cfg.allowedUsers }));
      await until(() => calls.length > 0, 1500);
      expect(calls).toEqual([false]);
      // 手で書き換えた
      fs.writeFileSync(file, JSON.stringify({ ...raw, allowedUsers: ['me@example.com'] }));
      await until(() => calls.length > 1, 1500);
      expect(calls).toEqual([false, true]);
      expect(cfg.allowedUsers).toEqual(['me@example.com']);
    } finally {
      unwatch();
    }
  });
});
