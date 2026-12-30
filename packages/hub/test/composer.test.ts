// 入力欄の機能（プロトコル v7）: 添付ファイルつきの送信と、スラッシュコマンドの一覧。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver, DriverSession, SlashCommand, UserAction } from '@agentpwa/shared';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

let dir: string;
let store: Store;
let app: FastifyInstance;
let sent: UserAction[];
let listCalls: number;
let claudeSid: string;
let codexSid: string;

const H = { 'tailscale-user-login': 'me@example.com', host: 'testhost.example.ts.net', 'content-type': 'application/json' };

function driver(kind: 'claude' | 'codex', extra: Partial<AgentDriver>): AgentDriver {
  return {
    kind,
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async (_, emit): Promise<DriverSession> => ({
      send: async (a) => {
        sent.push(a);
        if (a.type !== 'send' || !a.attachments) return;
        await Promise.resolve();
        emit({ type: 'resume_token', token: 'sample' });
        emit({ type: 'message', role: 'user', messageId: 'm' + sent.indexOf(a), text: a.text, rewindable: true,
          attachments: a.attachments.map(f => ({ name: f.name, mimeType: f.mimeType.toLowerCase(), size: Buffer.from(f.data, 'base64').length })) });
        emit({ type: 'status', status: 'idle' });
      },
      stop: async () => {},
    }),
    ...extra,
  };
}

beforeEach(async () => {
  sent = [];
  listCalls = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-composer-'));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.mkdirSync(path.join(dir, 'b'));
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: true,
    folders: [
      { name: 'a', path: path.join(dir, 'a'), agent: 'claude' },
      { name: 'b', path: path.join(dir, 'b'), agent: 'codex' },
    ],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as unknown as HubConfig;
  const commands: SlashCommand[] = [{ name: 'compact', description: '会話を要約' }];
  const claude = driver('claude', {
    supportsAttachments: true,
    forkToken: async () => 'copy',
    listCommands: async () => {
      listCalls++;
      return commands;
    },
  });
  const codex = driver('codex', {});
  store = new Store(path.join(dir, 'hub.db'));
  const manager = new SessionManager(store, new Map([['claude', claude], ['codex', codex]]), config);
  manager.init();
  claudeSid = (await manager.create({ cwd: config.folders[0].path })).id;
  codexSid = (await manager.create({ cwd: config.folders[1].path })).id;
  app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [] });
});

afterEach(async () => {
  await app.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const action = (sid: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/sessions/${sid}/action`, headers: H, payload: payload as object });

describe('添付ファイルつきの送信', () => {
  it('縮小表示には小さい WebP を返し、拡大用の元画像を残す', async () => {
    const sharp = (await import('sharp')).default;
    const source = await sharp({ create: { width: 1000, height: 600, channels: 3, background: 'red' } }).png().toBuffer();
    const file = { name: 'a.png', mimeType: 'image/png', data: source.toString('base64') };
    await action(claudeSid, { type: 'send', text: '', attachments: [file] });
    const message = store.eventsAfter(claudeSid, 0).find(e => e.type === 'message');
    const url = '/api/sessions/' + claudeSid + '/images/' + message?.attachments?.[0].imageId;
    const small = await app.inject({ url: url + '?thumb=1', headers: H });
    expect(small.headers['content-type']).toBe('image/webp');
    expect(small.headers['cache-control']).toContain('no-store');
    expect(small.rawPayload.length).toBeLessThan(source.length);
    expect(await sharp(small.rawPayload).metadata()).toMatchObject({ width: 320, height: 192 });
    expect((await app.inject({ url, headers: H })).rawPayload).toEqual(source);
  });

  it('画像だけを別保存し、同名の添付を区別する。フォーク後に元を削除しても開ける', async () => {
    const file = { name: 'a.png', mimeType: 'image/png', data: 'AQID' };
    const r = await action(claudeSid, { type: 'send', text: '', attachments: [
      file, { ...file, mimeType: 'text/html' }, { ...file, data: 'BAUG' },
    ] });
    expect(r.statusCode).toBe(200);
    const message = store.eventsAfter(claudeSid, 0).find(e => e.type === 'message');
    if (message?.type !== 'message' || !message.attachments) throw Error('発言がありません');
    expect(JSON.stringify(message)).not.toContain(file.data);
    const [one, other, two] = message.attachments;
    expect(other.imageId).toBeUndefined();
    const image = (sid: string, imageId = one.imageId) =>
      app.inject({ method: 'GET', url: `/api/sessions/${sid}/images/${imageId}`, headers: H });
    const first = await image(claudeSid);
    expect(first.headers['content-type']).toBe('image/png');
    expect(first.headers['content-security-policy']).toContain('sandbox');
    expect(first.headers['cache-control']).toContain('no-store');
    const url = `/api/sessions/${claudeSid}/images/${one.imageId}`;
    expect((await app.inject({ url, headers: { host: H.host } })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { host: 'localhost' } })).statusCode).toBe(403);
    expect((await app.inject({ url, headers: { host: 'localhost', 'sec-fetch-site': 'same-origin' } })).statusCode).toBe(200);
    expect((await app.inject({ url: url + '?thumb=1', headers: H })).statusCode).toBe(204);
    expect(first.rawPayload).toEqual(Buffer.from([1, 2, 3]));
    expect((await image(claudeSid, two.imageId)).rawPayload).toEqual(Buffer.from([4, 5, 6]));
    expect((await image(codexSid)).statusCode).toBe(404);
    const fork = await app.inject({ method: 'POST', url: `/api/sessions/${claudeSid}/fork`, headers: H, payload: { messageId: message.messageId } });
    expect(fork.statusCode).toBe(200);
    store.deleteSession(claudeSid);
    expect((await image(claudeSid)).statusCode).toBe(404);
    expect((await image(fork.json().id)).rawPayload).toEqual(first.rawPayload);
  });

  it('本文が空でも添付があれば送れる', async () => {
    const r = await action(claudeSid, { type: 'send', text: '', attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'iVBORw0K' }] });
    expect(r.statusCode).toBe(200);
    expect(sent.at(-1)).toEqual({ type: 'send', text: '', attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'iVBORw0K' }] });
  });

  it('本文も添付も無い送信は断る', async () => {
    expect((await action(claudeSid, { type: 'send', text: '  ' })).statusCode).toBe(400);
    expect((await action(claudeSid, { type: 'send', text: '', attachments: [] })).statusCode).toBe(400);
  });

  it('形の正しくない添付・多すぎる添付は断る', async () => {
    expect((await action(claudeSid, { type: 'send', text: 'x', attachments: [{ name: '', mimeType: 'image/png', data: 'AA==' }] })).statusCode).toBe(400);
    expect((await action(claudeSid, { type: 'send', text: 'x', attachments: [{ name: 'a', mimeType: 'image/png', data: '<script>' }] })).statusCode).toBe(400);
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, mimeType: 'text/plain', data: 'AA==' }));
    expect((await action(claudeSid, { type: 'send', text: 'x', attachments: many })).statusCode).toBe(400);
  });

  it('1MB を超える本文（添付）も受け付ける', async () => {
    const data = Buffer.alloc(2 * 1024 * 1024, 1).toString('base64');
    const r = await action(claudeSid, { type: 'send', text: 'x', attachments: [{ name: 'big.bin', mimeType: 'application/octet-stream', data }] });
    expect(r.statusCode).toBe(200);
  });

  it('添付に対応していない Driver のセッションでは断る', async () => {
    const r = await action(codexSid, { type: 'send', text: 'x', attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'AA==' }] });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('添付');
  });
});

describe('スラッシュコマンド', () => {
  it('Driver に聞いた一覧を返し、作業フォルダごとに覚えておく', async () => {
    const get = () => app.inject({ method: 'GET', url: `/api/sessions/${claudeSid}/commands`, headers: H });
    const [a, b] = await Promise.all([get(), get()]);
    expect(a.json()).toEqual([{ name: 'compact', description: '会話を要約' }]);
    expect(b.json()).toEqual(a.json());
    await get();
    expect(listCalls).toBe(1);
  });

  it('対応していない Driver では空', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/sessions/${codexSid}/commands`, headers: H });
    expect(r.json()).toEqual([]);
  });

  it('info で Driver の対応を知らせる', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/info', headers: H });
    expect(r.json().agents.claude).toMatchObject({ attachments: true, commands: true });
    expect(r.json().agents.codex).toMatchObject({ attachments: false, commands: false });
  });
});

describe('@ の候補（作業フォルダのファイル）', () => {
  const mentions = async (sid: string, q: string) =>
    (await app.inject({ method: 'GET', url: `/api/sessions/${sid}/mentions?q=${encodeURIComponent(q)}`, headers: H })).json();

  beforeEach(() => {
    const a = path.join(dir, 'a');
    fs.mkdirSync(path.join(a, 'src', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(a, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(a, 'README.md'), '');
    fs.writeFileSync(path.join(a, 'src', 'main.ts'), '');
    fs.writeFileSync(path.join(a, 'src', 'lib', 'store.ts'), '');
    fs.writeFileSync(path.join(a, 'node_modules', 'pkg', 'store.js'), '');
  });

  it('空なら直下だけ（フォルダが先）。名前の前方一致を先に、node_modules は出さない', async () => {
    expect(await mentions(claudeSid, '')).toEqual([
      { path: 'src/', kind: 'dir' },
      { path: 'README.md', kind: 'file' },
    ]);
    expect(await mentions(claudeSid, 'sto')).toEqual([{ path: 'src/lib/store.ts', kind: 'file' }]);
    expect((await mentions(claudeSid, 's')).map((m: { path: string }) => m.path).slice(0, 2)).toEqual(['src/', 'src/lib/store.ts']);
    expect(await mentions(claudeSid, 'src/li')).toEqual([
      { path: 'src/lib/', kind: 'dir' },
      { path: 'src/lib/store.ts', kind: 'file' },
    ]);
  });

  it('AI によらず使える', async () => {
    expect(await mentions(codexSid, '')).toEqual([]);
  });
});
