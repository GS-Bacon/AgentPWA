// ファイルビュワー用のファイル配信と、書き込み系 API の Origin の確認（docs/architecture.md の 5.1、6.7、7）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver, DriverSession } from '@agentpwa/shared';
import { checkOrigin } from '../src/auth.ts';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import WebSocket from 'ws';

/** 起動しても何も送らない Driver（ファイル配信の確認にはセッションがあればよい） */
const silentDriver: AgentDriver = {
  kind: 'claude',
  checkAuth: async () => ({ ok: true, auth: 'subscription' }),
  start: async (): Promise<DriverSession> => ({ send: async () => {}, stop: async () => {} }),
};

let dir: string;
let proj: string;
let store: Store;
let app: FastifyInstance;
let sid: string;
/** sid のセッションの合言葉（X-AgentPWA-Token） */
let sidToken: string;
/** POST /api/sessions/:id/reveal で開いたもの（実際にはエクスプローラーを開かない） */
let revealed: { real: string; dir: boolean }[];

const HOST = 'testhost.example.ts.net';
const H = { 'tailscale-user-login': 'me@example.com', host: HOST };

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-files-')));
  proj = path.join(dir, 'proj');
  fs.mkdirSync(path.join(proj, 'slides', 'img'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'slides', 'index.html'), '<html><img src="img/a.png"></html>');
  fs.writeFileSync(path.join(proj, 'slides', 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  fs.writeFileSync(path.join(proj, 'README.md'), '# 見出し');
  fs.writeFileSync(path.join(proj, 'スライド 1.txt'), 'あいう');
  fs.writeFileSync(path.join(proj, 'doc.pdf'), '%PDF-1.4');
  fs.writeFileSync(path.join(proj, 'video.mp4'), Buffer.alloc(100, 7));
  fs.writeFileSync(path.join(proj, 'noext'), 'plain text');
  fs.writeFileSync(path.join(proj, 'blob.bin'), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
  // プロジェクトの外の一般的なファイル（画像・Markdown・HTML）と、外では開かない種類
  fs.mkdirSync(path.join(dir, 'outside', 'img'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'outside', 'note.md'), '# 外のメモ');
  fs.writeFileSync(path.join(dir, 'outside', 'page.html'), '<html><img src="img/b.png"></html>');
  fs.writeFileSync(path.join(dir, 'outside', 'img', 'b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(dir, 'outside', 'data.json'), '{"token":"x"}');
  fs.writeFileSync(path.join(dir, 'outside', '.hidden.md'), 'hidden');
  fs.writeFileSync(path.join(dir, 'outside', 'id_rsa'), 'key');
  const drive = path.join(dir, 'drive');
  fs.mkdirSync(path.join(drive, 'マイドライブ', 'cup', 'img'), { recursive: true });
  fs.writeFileSync(path.join(drive, 'マイドライブ', 'cup', 'concept.html'), '<html><img src="img/a.png"></html>');
  fs.writeFileSync(path.join(drive, 'マイドライブ', 'cup', 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const config: HubConfig = {
    viewerRoots: [drive],
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: false,
    folders: [{ name: 'proj', path: proj, agent: 'claude' }],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as HubConfig;
  store = new Store(path.join(dir, 'hub.db'));
  const manager = new SessionManager(store, new Map([['claude', silentDriver]]), config);
  manager.init();
  sid = (await manager.create({ agent: 'claude', cwd: proj, permissionMode: 'ask' })).id;
  sidToken = manager.sessionToken(sid);
  revealed = [];
  app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'], reveal: (real, d) => revealed.push({ real, dir: d }) });
});

afterEach(async () => {
  await app.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { ...H, ...headers } });

describe('ファイルの配信', () => {
  it('file-info は相対パスと絶対パスのどちらでも、相対パスと種類を返す', async () => {
    const a = await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent('slides/index.html')}`);
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ path: 'slides/index.html', kind: 'html' });
    const b = await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(path.join(proj, 'README.md'))}`);
    expect(b.json()).toMatchObject({ path: 'README.md', kind: 'markdown' });
    expect((await get(`/api/sessions/${sid}/file-info?path=doc.pdf`)).json().kind).toBe('pdf');
    expect((await get(`/api/sessions/${sid}/file-info?path=video.mp4`)).json().kind).toBe('media');
    expect((await get(`/api/sessions/${sid}/file-info?path=noext`)).json().kind).toBe('text');
    expect((await get(`/api/sessions/${sid}/file-info?path=blob.bin`)).json().kind).toBe('binary');
  });

  it('プロジェクトの外、無いファイル、フォルダは開けない', async () => {
    expect((await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent('../secret.txt')}`)).statusCode).toBe(403);
    expect((await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(path.join(dir, 'secret.txt'))}`)).statusCode).toBe(403);
    expect((await get(`/files/${sid}/..%2Fsecret.txt`)).statusCode).toBe(403);
    expect((await get(`/api/sessions/${sid}/file-info?path=nothing.txt`)).statusCode).toBe(404);
    expect((await get(`/api/sessions/${sid}/file-info?path=slides`)).statusCode).toBe(400);
    expect((await get(`/api/sessions/no-such-session/file-info?path=README.md`)).statusCode).toBe(404);
  });

  it('viewerRoots（Google ドライブなど）の下なら、プロジェクトの外でも絶対パスで開ける', async () => {
    const abs = path.join(dir, 'drive', 'マイドライブ', 'cup', 'concept.html');
    const info = (await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(abs)}`)).json();
    expect(info.path).toBe(fs.realpathSync(abs).split(path.sep).join('/'));
    expect(info.kind).toBe('html');
    // Web と同じ組み立て方の URL で、HTML から相対パスの画像も読める
    const url = (rel: string) => `/files/${sid}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    expect((await get(url(info.path))).body).toContain('img/a.png');
    expect((await get(url(info.path.replace(/concept\.html$/, 'img/a.png')))).statusCode).toBe(200);
    // viewerRoots の外は今までどおり開けない
    expect((await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(path.join(dir, 'secret.txt'))}`)).statusCode).toBe(403);
    expect((await get(url(info.path.replace(/drive\/マイドライブ\/cup\/concept\.html$/, 'secret.txt')))).statusCode).toBe(403);
  });

  it('プロジェクトの外でも、画像・Markdown・HTML など一般的なファイルは絶対パスで開ける', async () => {
    const url = (rel: string) => `/files/${sid}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    const md = (await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(path.join(dir, 'outside', 'note.md'))}`)).json();
    expect(md.kind).toBe('markdown');
    expect(md.path).toBe(fs.realpathSync(path.join(dir, 'outside', 'note.md')).split(path.sep).join('/'));
    expect((await get(url(md.path))).body).toBe('# 外のメモ');
    // HTML から相対パスの画像も読め、HTML にはサンドボックスの CSP が付く
    const html = (await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(path.join(dir, 'outside', 'page.html'))}`)).json();
    const page = await get(url(html.path));
    expect(page.headers['content-security-policy']).toContain('sandbox');
    expect((await get(url(html.path.replace(/page\.html$/,'img/b.png')))).statusCode).toBe(200);
    // ../ で外に出る相対パスでも、種類が合えば開ける
    expect((await get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent('../outside/note.md')}`)).statusCode).toBe(200);
  });

  it('プロジェクトの外の .json・.txt・隠しファイル・拡張子の無いファイル・UNC パスは開けない', async () => {
    const info = (p: string) => get(`/api/sessions/${sid}/file-info?path=${encodeURIComponent(p)}`);
    for (const name of ['data.json', '.hidden.md', 'id_rsa']) {
      const r = await info(path.join(dir, 'outside', name));
      expect(r.statusCode, name).toBe(403);
      expect(r.body).toContain('画像・HTML・Markdown');
    }
    expect((await info(path.join(dir, 'secret.txt'))).statusCode).toBe(403);
    expect((await info('\\\\evil.example.com\\share\\a.png')).statusCode).toBe(403);
    expect((await info('//evil.example.com/share/a.png')).statusCode).toBe(403);
  });

  it('シンボリックリンクでプロジェクトの外を指すファイルは開けない', async (ctx) => {
    try {
      fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(proj, 'link.txt'), 'file');
    } catch {
      ctx.skip(); // Windows でシンボリックリンクを作る権限が無い場合
      return;
    }
    expect((await get(`/files/${sid}/link.txt`)).statusCode).toBe(403);
  });

  it('/files/ はパスで指定でき、HTML にはサンドボックスの CSP を付ける', async () => {
    const r = await get(`/files/${sid}/slides/index.html`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.headers['content-security-policy']).toBe('sandbox allow-scripts allow-popups');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toContain('img/a.png');
    const img = await get(`/files/${sid}/slides/img/a.png`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.rawPayload.length).toBe(8);
  });

  it('?download=1 を付けると、元のファイルを元のファイル名で保存させる', async () => {
    const r = await get(`/files/${sid}/slides/index.html?download=1`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-disposition']).toBe(`attachment; filename="index.html"; filename*=UTF-8''index.html`);
    expect(r.body).toContain('img/a.png');
    const ja = await get(`/files/${sid}/${encodeURIComponent('スライド 1.txt')}?download=1`);
    expect(ja.headers['content-disposition']).toBe(`attachment; filename="____ 1.txt"; filename*=UTF-8''${encodeURIComponent('スライド 1.txt')}`);
    expect(ja.body).toBe('あいう');
    // 付けないときは、これまでどおり表示する
    expect((await get(`/files/${sid}/slides/index.html`)).headers['content-disposition']).toBeUndefined();
  });

  it('日本語や空白を含むファイル名も開ける', async () => {
    const r = await get(`/files/${sid}/${encodeURIComponent('スライド 1.txt')}`);
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('あいう');
  });

  it('PDF にはサンドボックスの CSP を付けない（ブラウザ内蔵の PDF 表示が動かなくなるため）', async () => {
    const r = await get(`/files/${sid}/doc.pdf`);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['content-security-policy']).toBeUndefined();
  });

  it('Range で一部だけ返す（Safari の動画再生用）', async () => {
    const r = await get(`/files/${sid}/video.mp4`, { range: 'bytes=10-19' });
    expect(r.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 10-19/100');
    expect(r.rawPayload.length).toBe(10);
    const tail = await get(`/files/${sid}/video.mp4`, { range: 'bytes=-5' });
    expect(tail.headers['content-range']).toBe('bytes 95-99/100');
    expect((await get(`/files/${sid}/video.mp4`, { range: 'bytes=200-' })).statusCode).toBe(416);
  });
});

describe('Origin の確認', () => {
  it('書き込み系の API は、別のオリジンと null を拒否し、同じオリジンと Origin なしは通す', async () => {
    const post = (origin?: string) =>
      app.inject({ method: 'POST', url: `/api/sessions/${sid}/read`, headers: { ...H, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, payload: { seq: 0 } });
    expect((await post(`https://${HOST}`)).statusCode).toBe(200);
    expect((await post()).statusCode).toBe(200);
    expect((await post('null')).statusCode).toBe(403);
    expect((await post('https://evil.example.com')).statusCode).toBe(403);
  });

  it('GET は Origin を問わない（読み取りは CORS で守られる）', async () => {
    expect((await get('/api/sessions', { origin: 'null' })).statusCode).toBe(200);
  });

  it('text/plain の本文は受け付けない', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/sessions/${sid}/action`, headers: { ...H, 'content-type': 'text/plain' }, payload: '{"type":"interrupt"}' });
    expect(r.statusCode).toBe(415);
  });

  it('WebSocket も同じ規則', () => {
    expect(checkOrigin('GET', '/ws', { host: HOST, origin: 'null' }).ok).toBe(false);
    expect(checkOrigin('GET', '/ws', { host: HOST, origin: `https://${HOST}` }).ok).toBe(true);
    expect(checkOrigin('GET', '/files/x/a.html', { host: HOST, origin: 'null' }).ok).toBe(true);
    expect(checkOrigin('DELETE', '/api/sessions/x', { host: HOST, origin: 'https://evil.example.com' }).ok).toBe(false);
  });
});

describe('AI からのセッション作成と空のセッション（HTTP）', () => {
  const postJson = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, headers: { ...H, 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) });

  it('X-AgentPWA-Session を付けると cwd を省けて、作成元が記録される', async () => {
    const r = await postJson('/api/sessions', { prompt: '別の作業' }, { 'x-agentpwa-session': sid, 'x-agentpwa-token': sidToken });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ parentSessionId: sid, cwd: proj, empty: false });
    // 作成元なしで cwd を省くと 400
    expect((await postJson('/api/sessions', { prompt: 'x' })).statusCode).toBe(400);
  });

  it('discard は空のセッションだけを消す', async () => {
    const full = (await postJson('/api/sessions', { cwd: proj, prompt: 'hi' })).json() as { id: string };
    expect((await postJson(`/api/sessions/${full.id}/discard`, {})).json()).toEqual({ removed: false });
    expect((await postJson(`/api/sessions/${sid}/discard`, {})).json()).toEqual({ removed: true });
    expect((await get(`/api/sessions/${sid}`)).statusCode).toBe(404);
  });
});

describe('ビュワーの HTML の保存（viewer-store）', () => {
  const put = (id: string, body: unknown) => app.inject({ method: 'PUT', url: `/api/sessions/${id}/viewer-store`, headers: { ...H, origin: `https://${HOST}` }, payload: body as object });
  const read = (id: string, p: string, key: string) => get(`/api/sessions/${id}/viewer-store?path=${encodeURIComponent(p)}&key=${encodeURIComponent(key)}`);

  it('保存した値は、別のセッション・別の書き方のパスで開いても同じ HTML なら戻る', async () => {
    expect((await read(sid, 'slides/index.html', 'swmarkup')).json()).toEqual({ key: 'swmarkup', value: null });
    const r = await put(sid, { path: 'slides/index.html', key: 'swmarkup', value: '[{"no":1}]' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ key: 'swmarkup', value: '[{"no":1}]' });
    const sid2 = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { ...H, origin: `https://${HOST}` }, payload: { agent: 'claude', cwd: proj } })).json().id as string;
    expect(sid2).not.toBe(sid);
    expect((await read(sid2, path.join(proj, 'slides', 'index.html'), 'swmarkup')).json().value).toBe('[{"no":1}]');
    // キーが違えば別、null で消す
    expect((await read(sid, 'slides/index.html', 'swmarkup:b')).json().value).toBeNull();
    expect((await put(sid, { path: 'slides/index.html', key: 'swmarkup', value: null })).statusCode).toBe(200);
    expect((await read(sid, 'slides/index.html', 'swmarkup')).json().value).toBeNull();
  });

  it('HTML 以外・開けないファイル・おかしな key や value は断る', async () => {
    expect((await put(sid, { path: 'README.md', key: 'k', value: 'x' })).statusCode).toBe(400);
    expect((await put(sid, { path: '../secret.txt', key: 'k', value: 'x' })).statusCode).toBe(403);
    expect((await put(sid, { path: 'slides/index.html', key: '', value: 'x' })).statusCode).toBe(400);
    expect((await put(sid, { path: 'slides/index.html', key: 'k'.repeat(201), value: 'x' })).statusCode).toBe(400);
    expect((await put(sid, { path: 'slides/index.html', key: 'k', value: { a: 1 } })).statusCode).toBe(400);
    expect((await read(sid, 'README.md', 'k')).statusCode).toBe(400);
  });
});

describe('ペインに URL・ファイルを開かせる（POST /api/sessions/:id/view）', () => {
  const view = (id: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/api/sessions/${id}/view`, headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

  it('つながっている画面に view で配る', async () => {
    // 実際に待ち受けて、tailscale serve を通ったときと同じヘッダーでつなぐ
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, { headers: { ...H, origin: `https://${HOST}` } });
    const got: unknown[] = [];
    ws.on('message', (d: Buffer) => got.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    // hello が届くまで待つ（届いた時点で view の購読も済んでいる）
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await until(() => got.length > 0);
    const r = await view(sid, { url: 'https://example.ts.net:8443/propose.html#study=s1' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, screens: 1, outdated: 0 });
    const p = await view(sid, { path: 'slides/index.html' });
    expect(p.statusCode).toBe(200);
    await until(() => got.length >= 3);
    ws.terminate();
    expect(got.filter((m) => (m as { type: string }).type === 'view')).toEqual([
      { type: 'view', sessionId: sid, url: 'https://example.ts.net:8443/propose.html#study=s1' },
      { type: 'view', sessionId: sid, path: 'slides/index.html' },
    ]);
  });

  it('画面が無ければ screens は 0', async () => {
    expect((await view(sid, { url: 'http://100.64.0.1:8780/' })).json()).toEqual({ ok: true, screens: 0, outdated: 0 });
  });

  it('Web の版の印を /api/info で返し、view の outdated に古い版の画面を数える。index.html は毎回確かめさせる', async () => {
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), '<html><head><script type="module" crossorigin src="/assets/index-NEW1.js"></script></head></html>');
    fs.writeFileSync(path.join(dist, 'assets', 'index-NEW1.js'), '');
    await app.close();
    const config = { allowedUsers: ['me@example.com'], allowLocalhost: false, folders: [{ name: 'proj', path: proj, agent: 'claude' }], projectRoots: [], codex: 'fake', dataDir: dir, port: 0, machineName: 'testhost' } as unknown as HubConfig;
    const manager = new SessionManager(store, new Map([['claude', silentDriver]]), config);
    manager.init();
    const sid2 = (await manager.create({ agent: 'claude', cwd: proj, permissionMode: 'ask' })).id;
    app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: ['claude'], webDist: dist });

    expect((await get('/api/info')).json()).toMatchObject({ webBuild: 'index-NEW1.js' });
    for (const url of ['/', '/index.html', '/s/abc']) {
      const r = await get(url);
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-cache');
    }

    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const open = (q: string) => {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws${q}`, { headers: { ...H, origin: `https://${HOST}` } });
      const got: unknown[] = [];
      ws.on('message', (d: Buffer) => got.push(d));
      ws.on('error', () => {});
      return { ws, got };
    };
    const a = open('?build=index-NEW1.js');
    const b = open('?build=index-OLD0.js');
    const c = open('');
    for (let i = 0; i < 100 && [a, b, c].some((x) => x.got.length === 0); i++) await new Promise((r) => setTimeout(r, 10));
    expect((await view(sid2, { path: 'README.md' })).json()).toEqual({ ok: true, screens: 3, outdated: 2 });
    for (const x of [a, b, c]) x.ws.terminate();
  });

  it('http(s) 以外の URL・無いファイル・プロジェクトの外・両方の指定は断る', async () => {
    expect((await view(sid, { url: 'javascript:alert(1)' })).statusCode).toBe(400);
    expect((await view(sid, { url: 'file:///C:/a.html' })).statusCode).toBe(400);
    expect((await view(sid, { url: 'https://u:p@example.com/' })).statusCode).toBe(400);
    expect((await view(sid, { url: 'not a url' })).statusCode).toBe(400);
    expect((await view(sid, { url: `https://example.com/${'a'.repeat(5000)}` })).statusCode).toBe(400);
    expect((await view(sid, {})).statusCode).toBe(400);
    expect((await view(sid, { url: 'https://example.com/', path: 'README.md' })).statusCode).toBe(400);
    expect((await view(sid, { path: 'nothing.html' })).statusCode).toBe(404);
    expect((await view(sid, { path: '../secret.txt' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await view('nope', { url: 'https://example.com/' })).statusCode).toBe(404);
  });
});

describe('エクスプローラーで表示（POST /api/sessions/:id/reveal）', () => {
  const reveal = (id: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/api/sessions/${id}/reveal`, headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

  it('相対パス・絶対パスのファイルとフォルダを、実パスで開く（プロジェクトの外も）', async () => {
    expect((await reveal(sid, { path: 'slides/index.html' })).statusCode).toBe(200);
    expect((await reveal(sid, { path: path.join(dir, 'secret.txt') })).statusCode).toBe(200);
    expect((await reveal(sid, { path: 'slides' })).statusCode).toBe(200);
    expect(revealed).toEqual([
      { real: fs.realpathSync(path.join(proj, 'slides', 'index.html')), dir: false },
      { real: fs.realpathSync(path.join(dir, 'secret.txt')), dir: false },
      { real: fs.realpathSync(path.join(proj, 'slides')), dir: true },
    ]);
  });

  it('無いファイル・UNC パス・引用符を含むパスは断る', async () => {
    expect((await reveal(sid, { path: 'nothing.txt' })).statusCode).toBe(404);
    expect((await reveal(sid, { path: '\\\\evil.example.com\\share\\a.png' })).statusCode).toBe(403);
    expect((await reveal(sid, { path: 'a".txt' })).statusCode).toBe(400);
    expect((await reveal(sid, {})).statusCode).toBe(400);
    expect(revealed).toEqual([]);
  });

  it('別のオリジンからは呼べない', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sid}/reveal`,
      headers: { ...H, 'content-type': 'application/json', origin: 'https://evil.example.com' },
      payload: JSON.stringify({ path: 'README.md' }),
    });
    expect(r.statusCode).toBe(403);
    expect(revealed).toEqual([]);
  });
});
