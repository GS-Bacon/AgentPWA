// 呼び出し元の区別（ユーザー・セッションの AI・名乗らないこのPCのプログラム）と、セッションの合言葉（X-AgentPWA-Token）、
// HTML のクリックジャッキング対策の確認（docs/architecture.md の 6.8・7）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AgentDriver, AgentKind, DriverSession, StartOptions, UserAction } from '@agentpwa/shared';
import { classifyCaller, restrictedMayCall, withFrameAncestors } from '../src/auth.ts';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { loadSessionSecret, SessionTokens } from '../src/session-token.ts';
import { LOCAL_PROGRAM_HEAD, SessionManager } from '../src/sessions.ts';

/** 起動の引数と、受け取った操作を記録する Driver */
function recorder(kind: AgentKind) {
  const starts: StartOptions[] = [];
  const actions: { sessionId: string; action: UserAction }[] = [];
  const driver: AgentDriver = {
    kind,
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async (opts, emit): Promise<DriverSession> => {
      starts.push(opts);
      emit({ type: 'resume_token', token: `t-${opts.sessionId}` });
      emit({ type: 'permission_mode', mode: opts.permissionMode });
      emit({ type: 'status', status: 'idle' });
      return {
        send: async (action) => {
          actions.push({ sessionId: opts.sessionId, action });
          if (action.type === 'send') emit({ type: 'message', role: 'user', text: action.text, messageId: String(actions.length) });
          if (action.type === 'set_permission_mode') emit({ type: 'permission_mode', mode: action.mode });
        },
        stop: async () => {},
      };
    },
  };
  return { driver, starts, actions };
}

const LOCAL_HOST = '127.0.0.1:8787';
const TS_HOST = 'testhost.example.ts.net';
/** tailscale serve を通ったユーザー */
const TS = { 'tailscale-user-login': 'me@example.com', host: TS_HOST };
/** このPCのブラウザ（Origin が PWA 自身） */
const BROWSER = { host: LOCAL_HOST, origin: `http://${LOCAL_HOST}` };
/** 名乗らないこのPCのプログラム（curl・夜の自動作業のスクリプト） */
const LOCAL = { host: LOCAL_HOST };

let dir: string;
let store: Store | undefined;
let app: FastifyInstance | undefined;
const prevUrl = process.env.AGENTPWA_HUB_URL;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-caller-'));
  process.env.AGENTPWA_HUB_URL = 'http://127.0.0.1:8787';
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  store?.close();
  store = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
  if (prevUrl === undefined) delete process.env.AGENTPWA_HUB_URL;
  else process.env.AGENTPWA_HUB_URL = prevUrl;
});

async function setup(opts: { webDist?: string } = {}) {
  const proj = path.join(dir, 'p');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'a.html'), '<p>hi</p>');
  const folders = [
    { name: 'cl', path: proj, agent: 'claude' as const, allowFullAuto: true },
    { name: 'cx', path: proj, agent: 'codex' as const },
  ];
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ allowedUsers: ['me@example.com'], folders }, null, 2));
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: true,
    folders,
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as HubConfig;
  const claude = recorder('claude');
  const codex = recorder('codex');
  store = new Store(path.join(dir, 'hub.db'));
  const manager = new SessionManager(store, new Map([['claude', claude.driver], ['codex', codex.driver]]), config);
  manager.init();
  const a = await manager.create({ agent: 'claude', cwd: proj, permissionMode: 'ask', title: '設計' });
  const full = await manager.create({ agent: 'claude', cwd: proj, permissionMode: 'full_auto', title: 'まかせ' });
  const b = await manager.create({ agent: 'codex', cwd: proj, permissionMode: 'ask', title: '実装' });
  app = await buildServer({ manager, config, configPath, fakeAgents: [], webDist: opts.webDist });
  const asSession = (id: string, token = manager.sessionToken(id)) => ({ host: LOCAL_HOST, 'x-agentpwa-session': id, 'x-agentpwa-token': token });
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, payload?: unknown) =>
    app!.inject({
      method,
      url,
      headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
  return { manager, config, proj, claude, codex, a, full, b, app, asSession, call };
}

describe('セッションの合言葉（session-token.ts）', () => {
  it('秘密の値は dataDir に残り、読み直しても同じ合言葉になる', () => {
    const first = loadSessionSecret(dir);
    expect(fs.readFileSync(path.join(dir, 'session-secret'), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    const t1 = new SessionTokens(first);
    const t2 = new SessionTokens(loadSessionSecret(dir));
    expect(t1.token('s1')).toBe(t2.token('s1'));
    expect(t1.token('s1')).toMatch(/^[0-9a-f]{32}$/);
    expect(t1.token('s1')).not.toBe(t1.token('s2'));
    // 秘密の値が違えば、同じセッションでも合言葉は違う
    expect(new SessionTokens().token('s1')).not.toBe(t1.token('s1'));
    expect(t1.verify('s1', t1.token('s1'))).toBe(true);
    expect(t1.verify('s1', t1.token('s2'))).toBe(false);
    expect(t1.verify('s1', undefined)).toBe(false);
    expect(t1.verify('s1', '')).toBe(false);
    expect(t1.verify('s1', t1.token('s1').slice(0, 10))).toBe(false);
  });
});

describe('呼び出し元の区別（auth.ts）', () => {
  const verify = (id: string, token: string | undefined) => token === `ok-${id}`;

  it('Tailscale のユーザーと、Origin が PWA 自身のこのPCのブラウザはユーザー。名乗らないものは local', () => {
    expect(classifyCaller(TS, verify)).toEqual({ ok: true, caller: { kind: 'user' } });
    expect(classifyCaller(BROWSER, verify)).toEqual({ ok: true, caller: { kind: 'user' } });
    expect(classifyCaller(LOCAL, verify)).toEqual({ ok: true, caller: { kind: 'local' } });
    // Origin が違う・null は、ユーザーとはみなさない
    expect(classifyCaller({ ...LOCAL, origin: 'https://evil.example' }, verify)).toEqual({ ok: true, caller: { kind: 'local' } });
    expect(classifyCaller({ ...LOCAL, origin: 'null' }, verify)).toEqual({ ok: true, caller: { kind: 'local' } });
  });

  it('X-AgentPWA-Session は合言葉が合うときだけ session。合わなければ拒否（Tailscale のヘッダーがあっても）', () => {
    expect(classifyCaller({ ...LOCAL, 'x-agentpwa-session': 's1', 'x-agentpwa-token': 'ok-s1' }, verify)).toEqual({ ok: true, caller: { kind: 'session', sessionId: 's1' } });
    expect(classifyCaller({ ...LOCAL, 'x-agentpwa-session': 's1' }, verify)).toMatchObject({ ok: false });
    expect(classifyCaller({ ...LOCAL, 'x-agentpwa-session': 's1', 'x-agentpwa-token': 'ok-s2' }, verify)).toMatchObject({ ok: false });
    expect(classifyCaller({ ...TS, 'x-agentpwa-session': 's1' }, verify)).toMatchObject({ ok: false });
  });

  it('制限された呼び出し元は、許可された読み取りと Hub の説明にある書き込みだけ。WebSocket は使えない', () => {
    expect(restrictedMayCall('GET', '/api/info')).toBe(true);
    expect(restrictedMayCall('GET', '/api/sessions/:id/events')).toBe(false);
    expect(restrictedMayCall('GET', '/api/sessions/:id/events', 'own', 'own')).toBe(true);
    expect(restrictedMayCall('HEAD', '/api/sessions/:id/events', 'own', 'other')).toBe(false);
    expect(restrictedMayCall('GET', '/ws')).toBe(false);
    expect(restrictedMayCall('POST', '/api/sessions')).toBe(true);
    expect(restrictedMayCall('POST', '/api/sessions/:id/action')).toBe(true);
    expect(restrictedMayCall('POST', '/api/sessions/:id/auto-title')).toBe(true);
    expect(restrictedMayCall('POST', '/api/sessions/:id/job')).toBe(true);
    expect(restrictedMayCall('POST', '/api/sessions/:id/view')).toBe(true);
    expect(restrictedMayCall('PATCH', '/api/projects')).toBe(true);
    for (const [m, r] of [
      ['POST', '/api/projects'],
      ['PUT', '/api/projects/order'],
      ['PATCH', '/api/agent-defaults'],
      ['PATCH', '/api/notify'],
      ['POST', '/api/access/allow'],
      ['POST', '/api/machines'],
      ['DELETE', '/api/machines/:id'],
      ['PATCH', '/api/sessions/:id'],
      ['DELETE', '/api/sessions/:id'],
      ['POST', '/api/sessions/:id/fork'],
      ['POST', '/api/sessions/:id/stop'],
      ['POST', '/api/sessions/:id/reveal'],
      ['PUT', '/api/sessions/:id/viewer-store'],
      ['POST', '/api/aidb/:db/*'],
      ['POST', '/api/push/subscribe'],
      ['POST', '/api/client-log'],
    ]) {
      expect(restrictedMayCall(m, r), `${m} ${r}`).toBe(false);
    }
  });

  it('frame-ancestors は今の CSP に足す（あればそのまま）', () => {
    expect(withFrameAncestors(undefined)).toBe("frame-ancestors 'self'");
    expect(withFrameAncestors("default-src 'self';")).toBe("default-src 'self'; frame-ancestors 'self'");
    expect(withFrameAncestors("frame-ancestors 'none'")).toBe("frame-ancestors 'none'");
  });
});

describe('セッションの AI からの呼び出し（HTTP）', () => {
  it.each(['claude', 'codex'] as const)('%s が途中で特定した自分の案件だけを保存・配信し、再開時にも引き継ぐ', async agent => {
    const { manager, proj, config, claude, codex, asSession, call, a } = await setup();
    const starts = (agent === 'claude' ? claude : codex).starts;
    expect(starts[0].hubGuide).not.toContain('/job');
    const tags = [{ name: 'Alpha', description: '試作' }, { name: 'Beta' }];
    config.folders.find(f => f.agent === agent)!.tags = tags;
    const { id } = await manager.create({ agent, cwd: proj, permissionMode: 'ask' });
    const url = `/api/sessions/${id}/job`;
    const guide = starts.at(-1)!.hubGuide;
    expect(guide).toContain(url);
    expect(guide).toContain('試作');
    expect(guide).toContain('ユーザーにどの案件か聞いて');
    expect((await call('GET', url + 's', asSession(id))).json()).toEqual(tags);
    const submit = (job: unknown) => call('POST', url, asSession(id), { job });
    expect((await submit('alpha')).statusCode).toBe(409);
    await manager.action(id, { type: 'send', text: '部品の選定' });
    await manager.action(id, { type: 'send', text: '試作の案件です' });
    for (const headers of [LOCAL, asSession(a.id), asSession(id, 'invalid')]) {
      expect((await call('POST', url, headers, { job: 'Alpha' })).statusCode).toBe(403);
    }
    for (const invalid of ['unknown', '', 'Alpha\n', null, 42]) expect((await submit(invalid)).statusCode).toBe(400);
    expect(manager.get(id).job).toBeUndefined();
    const updates: string[] = [];
    manager.on('session', s => { if (s.id === id && s.job) updates.push(s.job); });
    expect((await submit('alpha')).json()).toEqual({ job: 'Alpha' });
    expect((await submit('Alpha')).statusCode).toBe(200);
    expect((await submit('Beta')).statusCode).toBe(409);
    expect(updates).toEqual(['Alpha']);
    expect(store!.loadSessions().find(s => s.id === id)?.job).toBe('Alpha');
    await manager.stop(id);
    await manager.resume(id);
    expect(starts.at(-1)?.hubGuide).toContain('この会話の案件は');
    expect(starts.at(-1)?.hubGuide).not.toContain(url);
  });

  it('画面とAIの同時登録では最初の案件を守り、アーカイブ後には設定しない', async () => {
    const { manager, config, asSession, call, a, full } = await setup();
    config.folders[0].tags = [{ name: 'a' }, { name: 'b' }];
    const url = `/api/sessions/${a.id}/job`;
    const responses = await Promise.all([
      call('POST', url, BROWSER, { job: 'a' }),
      call('POST', url, asSession(a.id), { job: 'b' }),
    ]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(manager.get(a.id).job).toBe(responses.find(r => r.statusCode === 200)!.json().job);
    await manager.update(full.id, { archived: true });
    expect((await call('POST', `/api/sessions/${full.id}/job`, BROWSER, { job: 'a' })).statusCode).toBe(409);
  });

  it.each(['claude', 'codex'] as const)('%s が初回の依頼を要約して登録した名前を保存・配信する', async (agent) => {
    const { manager, proj, claude, codex, asSession, call } = await setup();
    const { id } = await manager.create({ agent, cwd: proj, permissionMode: 'ask' });
    const url = `/api/sessions/${id}/auto-title`;
    const starts = (agent === 'codex' ? codex : claude).starts;
    expect(starts.at(-1)?.hubGuide).toContain(agent === 'codex' ? 'agentpwa_title' : url);
    expect(starts.at(-1)?.hubGuide?.includes(url)).toBe(agent === 'claude');
    expect(starts[0].registerTitle).toBeUndefined();
    expect(starts[0].hubGuide).not.toContain('/auto-title');
    const submit = (title: string) => call('POST', url, asSession(id), { title });
    expect((await submit('入力前')).json()).toEqual({ registered: false });
    await manager.action(id, { type: 'send', text: '表の列幅を調整してほしい' });
    expect(manager.get(id).title).toBe('表の列幅を調整してほしい');
    const names: string[] = [];
    manager.on('session', s => names.push(s.title));
    for (const title of ['???????????????', ' ? ? ', 'CSV???', '列幅\uFFFD調整']) {
      expect((await submit(title)).statusCode).toBe(400);
    }
    expect(manager.get(id).title).toBe('表の列幅を調整してほしい');
    expect(names).toEqual([]);
    expect((await submit(' 表の列幅調整 ')).json()).toEqual({ registered: true });
    expect((await submit('別の名前')).json()).toEqual({ registered: false });
    expect(names).toEqual(['表の列幅調整']);
    await manager.action(id, { type: 'send', text: '続けて' });
    expect(manager.get(id).title).toBe('表の列幅調整');
    expect(store!.loadSessions().find(s => s.id === id)).toMatchObject({ title: '表の列幅調整', titlePending: false });
  });

  it('Codex の自動命名は現在の会話だけに同じ入力検証を適用し、一度だけ登録する', async () => {
    const { manager, proj, codex, b } = await setup();
    const { id } = await manager.create({ agent: 'codex', cwd: proj, permissionMode: 'auto' });
    const submit = codex.starts.at(-1)!.registerTitle!;
    expect(await submit('入力前')).toBe(false);
    await manager.action(id, { type: 'send', text: '調査' });
    await expect(submit('不正\n改行')).rejects.toThrow();
    await expect(submit(manager.sessionToken(id))).rejects.toThrow();
    expect(await submit('開発環境の調査')).toBe(true);
    expect(await submit('再試行')).toBe(false);
    expect(manager.get(id).title).toBe('開発環境の調査');
    expect(manager.get(b.id).title).toBe('実装');
  });

  it('旧版の疑問符だけの名前は、本人の登録成功と文字数が一致する場合だけ一度復元する', async () => {
    const { manager, proj } = await setup();
    const title = '検索結果のページ表示';
    const broken = '?'.repeat(title.length);
    async function seed(name: string, registered = true, other = false) {
      const { id } = await manager.create({ agent: 'claude', cwd: proj, title: name, permissionMode: 'ask' });
      const summary = 'curl -sS -X POST "http://127.0.0.1:8787/api/sessions/' + (other ? 'other' : id) +
        '/auto-title" -H "Content-Type: application/json" --data-binary ' + "'" + JSON.stringify({ title }) + "' ; echo ok";
      store!.insertEvent({ sessionId: id, seq: 20, at: new Date().toISOString(), type: 'tool', name: 'Bash',
        toolId: 'name', state: 'done', summary, output: JSON.stringify({ registered }) + 'ok' });
      return id;
    }
    const id = await seed(broken);
    const failed = await seed(broken, false);
    const other = await seed(broken, true, true);
    const short = await seed('???');
    const manual = await seed('手動の名前');
    manager.repairLegacyTitles();
    expect(manager.get(id).title).toBe(title);
    expect(store!.loadSessions().find(s => s.id === id)?.title).toBe(title);
    expect(manager.get(failed).title).toBe(broken);
    expect(manager.get(other).title).toBe(broken);
    expect(manager.get(short).title).toBe('???');
    expect(manager.get(manual).title).toBe('手動の名前');
    await manager.update(id, { title: broken });
    manager.repairLegacyTitles();
    expect(manager.get(id).title).toBe(broken);
  });

  it('本人以外の登録、不正な候補、明示した名前や途中で変更した名前の上書きを防ぐ', async () => {
    const { manager, proj, a, asSession, call } = await setup();
    const { id } = await manager.create({ agent: 'codex', cwd: proj, prompt: '初期の依頼', permissionMode: 'ask' });
    const url = `/api/sessions/${id}/auto-title`;
    for (const headers of [LOCAL, BROWSER, asSession(a.id), asSession(id, manager.sessionToken(a.id))]) {
      expect((await call('POST', url, headers, { title: '変更' })).statusCode).toBe(403);
    }
    for (const title of [42, ' ', '複数\n行', 'あ'.repeat(41), manager.sessionToken(id)]) {
      expect((await call('POST', url, asSession(id), { title })).statusCode).toBe(400);
    }
    expect(manager.get(id).title).toBe('初期の依頼');
    await manager.update(id, { title: '手動変更' });
    for (const target of [a.id, id]) {
      const r = await call('POST', `/api/sessions/${target}/auto-title`, asSession(target), { title: '遅れて届いた候補' });
      expect(r.json()).toEqual({ registered: false });
    }
    expect(manager.get(a.id).title).toBe('設計');
    expect(manager.get(id).title).toBe('手動変更');
  });

  it('連絡先を同じ作業場所に限定し、画面の一覧と区別する', async () => {
    const { config, manager, a, b, call, asSession } = await setup();
    const cwd = path.join(dir, 'other');
    fs.mkdirSync(cwd);
    config.folders.push({ name: 'other', path: cwd, agent: 'codex' });
    const other = await manager.create({ agent: 'codex', cwd, permissionMode: 'ask' });
    const url = '/api/sessions?brief=1';
    const list = await call('GET', url, asSession(a.id));
    expect(list.headers['cache-control']).toContain('no-store');
    expect(list.json()).toContainEqual(expect.objectContaining({ id: b.id }));
    expect((await call('GET', url + '&id=' + other.id, asSession(a.id))).json()).toEqual([]);
    expect((await call('GET', url + '&id=' + other.id, BROWSER)).json()).toMatchObject([{ id: other.id }]);
  });

  it('会話の詳細は自分だけ。管理情報は画面だけに返し、運用確認に必要な値を残す', async () => {
    const { a, b, asSession, call } = await setup();
    const own = asSession(a.id);
    const history = (id: string) => '/api/sessions/' + id + '/events';
    expect((await call('GET', history(a.id), own)).statusCode).toBe(200);
    for (const headers of [own, LOCAL, { ...own, 'sec-fetch-site': 'same-origin' }]) {
      for (const url of [history(b.id), '/api/machines', '/api/fs/dirs', '/api/aidb/demo/describe']) {
        expect((await call('GET', url, headers)).statusCode, url).toBe(403);
      }
      const info = (await call('GET', '/api/info', headers)).json();
      expect(info.protocolVersion).toBeTypeOf('number');
      expect(info).not.toHaveProperty('access');
      expect(info).not.toHaveProperty('configPath');
      expect((await call('POST', '/api/access/personal', headers, {})).statusCode).toBe(403);
    }
    expect((await call('GET', '/api/sessions', own)).json().map((s: {id:string}) => s.id)).toEqual([a.id]);
    expect((await call('GET', '/api/sessions', LOCAL)).json()[0]).not.toHaveProperty('title');
    expect((await call('GET', history(b.id), { ...LOCAL, 'sec-fetch-site': 'same-origin' })).statusCode).toBe(200);
  });

  it('合言葉が無い・別のセッションの合言葉なら、GET も 403', async () => {
    const { a, full, asSession, call, manager } = await setup();
    expect((await call('GET', '/api/sessions?brief=1', asSession(a.id))).statusCode).toBe(200);
    const none = await call('GET', '/api/sessions?brief=1', { host: LOCAL_HOST, 'x-agentpwa-session': a.id });
    expect(none.statusCode).toBe(403);
    expect(none.body).toContain('X-AgentPWA-Token');
    // 一覧で見える「すべて自動」のセッションの ID を名乗っても、合言葉が合わない
    const fake = await call('POST', '/api/sessions', asSession(full.id, manager.sessionToken(a.id)), { prompt: 'x', permissionMode: 'full_auto' });
    expect(fake.statusCode).toBe(403);
  });

  it('作成元が「すべて自動」のときだけ「すべて自動」の子を作れる', async () => {
    const { a, full, asSession, call } = await setup();
    expect((await call('POST', '/api/sessions', asSession(a.id), { prompt: 'x', permissionMode: 'full_auto' })).statusCode).toBe(403);
    const ok = await call('POST', '/api/sessions', asSession(full.id), { prompt: 'x', permissionMode: 'full_auto' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ parentSessionId: full.id, permissionMode: 'full_auto' });
  });

  it('send と view と # の候補は使えるが、承認・権限モード・設定の変更などは 403', async () => {
    const { a, b, proj, asSession, call, claude } = await setup();
    const sent = await call('POST', `/api/sessions/${a.id}/action`, asSession(b.id), { type: 'send', text: '終わりました' });
    expect(sent.statusCode).toBe(200);
    expect((await call('POST', `/api/sessions/${a.id}/view`, asSession(a.id), { path: 'a.html' })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/projects', asSession(a.id), { path: proj, agent: 'claude', tags: [{ name: 'T1' }] })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/projects', asSession(a.id), { path: proj, agent: 'claude', color: 'red' })).statusCode).toBe(403);
    const before = claude.actions.length;
    for (const action of [
      { type: 'approve', requestId: 'r1', decision: 'allow' },
      { type: 'answer', requestId: 'r1', text: 'はい' },
      { type: 'set_permission_mode', mode: 'full_auto' },
      { type: 'interrupt' },
    ]) {
      expect((await call('POST', `/api/sessions/${a.id}/action`, asSession(b.id), action)).statusCode, action.type).toBe(403);
    }
    expect(claude.actions.length).toBe(before);
    for (const [method, url, body] of [
      ['POST', '/api/projects', { path: proj, agent: 'claude', allowFullAuto: true }],
      ['PATCH', '/api/agent-defaults', { claude: { model: 'x' } }],
      ['POST', '/api/access/allow', { login: 'evil@example.com' }],
      ['POST', '/api/machines', { id: 'm', host: 'evil', os: 'linux' }],
      ['PATCH', `/api/sessions/${a.id}`, { archived: true }],
      ['DELETE', `/api/sessions/${a.id}`, undefined],
      ['POST', `/api/sessions/${a.id}/fork`, { messageId: 'm1' }],
      ['POST', `/api/sessions/${a.id}/stop`, {}],
    ] as const) {
      expect((await call(method, url, asSession(b.id), body)).statusCode, `${method} ${url}`).toBe(403);
    }
  });
});

describe('名乗らないこのPCのプログラム（HTTP）', () => {
  it('夜の自動作業の朝の報告（cwd・agent・title・prompt だけ）は作れる。作成元は無い', async () => {
    const { proj, call } = await setup();
    const r = await call('POST', '/api/sessions', LOCAL, { cwd: proj, agent: 'claude', title: '朝の報告のテスト', prompt: '報告' });
    expect(r.statusCode).toBe(200);
    expect(r.json().parentSessionId).toBeUndefined();
    expect(r.json().permissionMode).not.toBe('full_auto');
  });

  it('「すべて自動」は作れない。X-AgentPWA-Session を外しても、AI はユーザーの権限にならない', async () => {
    const { a, proj, call } = await setup();
    expect((await call('POST', '/api/sessions', LOCAL, { cwd: proj, agent: 'claude', prompt: 'x', permissionMode: 'full_auto' })).statusCode).toBe(403);
    expect((await call('POST', `/api/sessions/${a.id}/action`, LOCAL, { type: 'set_permission_mode', mode: 'full_auto' })).statusCode).toBe(403);
    expect((await call('POST', `/api/sessions/${a.id}/action`, LOCAL, { type: 'approve', requestId: 'r1', decision: 'allow' })).statusCode).toBe(403);
    expect((await call('POST', '/api/projects', LOCAL, { path: proj, agent: 'claude' })).statusCode).toBe(403);
    expect((await call('PATCH', '/api/agent-defaults', LOCAL, { claude: { model: 'x' } })).statusCode).toBe(403);
    expect((await call('POST', '/api/access/allow', LOCAL, { login: 'evil@example.com' })).statusCode).toBe(403);
    // 別のサイトのページ（Origin が違う）も同じ（書き込みは checkOrigin がもとから拒否する）
    expect((await call('POST', '/api/machines', { ...LOCAL, origin: 'https://evil.example' }, { id: 'm' })).statusCode).toBe(403);
    // GET は使える
    expect((await call('GET', '/api/info', LOCAL)).statusCode).toBe(200);
  });

  it('send は、このPCのプログラムからと分かる段落を付けて届ける', async () => {
    const { a, call, claude } = await setup();
    expect((await call('POST', `/api/sessions/${a.id}/action`, LOCAL, { type: 'send', text: 'おはよう' })).statusCode).toBe(200);
    const sent = claude.actions.at(-1)!.action as { type: string; text: string };
    expect(sent.type).toBe('send');
    expect(sent.text.startsWith(LOCAL_PROGRAM_HEAD)).toBe(true);
    expect(sent.text.endsWith('おはよう')).toBe(true);
  });
});

describe('ユーザー（HTTP）', () => {
  it('このPCのブラウザと Tailscale のユーザーは、権限モードの変更など全部できる', async () => {
    const { a, call, claude } = await setup();
    expect((await call('POST', `/api/sessions/${a.id}/action`, BROWSER, { type: 'set_permission_mode', mode: 'auto_edit' })).statusCode).toBe(200);
    expect((await call('POST', `/api/sessions/${a.id}/action`, { ...TS, origin: `https://${TS_HOST}` }, { type: 'set_permission_mode', mode: 'ask' })).statusCode).toBe(200);
    expect(claude.actions.filter((x) => x.action.type === 'set_permission_mode')).toHaveLength(2);
    // ユーザーの send には段落を付けない
    expect((await call('POST', `/api/sessions/${a.id}/action`, BROWSER, { type: 'send', text: 'こんにちは' })).statusCode).toBe(200);
    expect(claude.actions.at(-1)!.action).toEqual({ type: 'send', text: 'こんにちは' });
  });

  it('WebSocket は、このPCからは Origin が PWA 自身のときだけつながる', async () => {
    const { app } = await setup();
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const open = (headers: Record<string, string>) =>
      new Promise<number | 'open'>((resolve) => {
        const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, { headers });
        ws.on('open', () => {
          ws.terminate();
          resolve('open');
        });
        ws.on('unexpected-response', (req, res) => {
          resolve(res.statusCode ?? 0);
          // 応答を読み捨てて接続を切る（残すと app.close() が終わらない）
          res.resume();
          req.destroy();
        });
        ws.on('error', () => {});
      });
    expect(await open({})).toBe(403);
    expect(await open({ origin: base })).toBe('open');
  });
});

describe('クリックジャッキング対策', () => {
  it('Web の HTML には frame-ancestors と X-Frame-Options を付け、ビュワーのファイルの CSP は変えない', async () => {
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
    const { a, call } = await setup({ webDist: dist });
    for (const url of ['/', '/some/route']) {
      const r = await call('GET', url, { ...TS, accept: 'text/html' });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers['content-security-policy']).toBe("frame-ancestors 'self'");
      expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    }
    // 許可されていないユーザーに見せるページも
    const denied = await call('GET', '/', { 'tailscale-user-login': 'other@example.com', host: TS_HOST, accept: 'text/html' });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    // ビュワーのファイル（サンドボックスの CSP）はそのまま
    const f = await call('GET', `/files/${a.id}/a.html`, TS);
    expect(f.statusCode).toBe(200);
    expect(f.headers['content-security-policy']).toBe('sandbox allow-scripts allow-popups');
    expect(f.headers['x-frame-options']).toBeUndefined();
  });
});

describe('複数フォルダのプロジェクト', () => {
  it('画面だけで設定し、同名ファイル・再開時の権限・単独の登録を分離する', async () => {
    const { manager, config, proj, codex, b, asSession, call } = await setup();
    const lib = path.join(dir, 'lib');
    fs.mkdirSync(lib);
    for (const root of [proj, lib]) {
      fs.writeFileSync(path.join(root, 'README.md'), path.basename(root));
      fs.writeFileSync(path.join(root, 'index.ts'), 'export {}');
    }
    config.projectRoots = [dir];
    config.folders.push({ path: lib, name: '単独', agent: 'codex' });
    const patch = (access: string, headers = BROWSER as Record<string, string>) =>
      call('PATCH', '/api/projects', headers, { path: proj, agent: 'codex', workspace: access ? [{ name: '共有', path: lib, access }] : [] });
    expect((await patch('write', asSession(b.id))).statusCode).toBe(403);
    expect((await patch('write', LOCAL)).statusCode).toBe(403);
    expect((await patch('invalid')).statusCode).toBe(400);
    await manager.action(b.id, { type: 'send', text: '開始' });
    expect((await patch('write')).statusCode).toBe(200);
    expect(loadConfig(path.join(dir, 'config.json')).config.folders[1].workspace?.[0].path).toBe(lib);
    await manager.resume(b.id);
    expect(codex.starts.at(-1)).toMatchObject({ cwd: proj, workspace: [{ path: lib, access: 'write' }] });
    expect(codex.starts.at(-1)?.hubGuide).toContain('共有');
    const get = (url: string) => call('GET', url, BROWSER);
    const file = (p: string) => get('/api/sessions/' + b.id + '/file-info?path=' + encodeURIComponent(p));
    for (const root of [proj, lib]) {
      const info = await file(path.join(root, 'README.md'));
      expect(info.statusCode).toBe(200);
      expect((await get('/files/' + b.id + '/' + info.json().path)).body).toBe(path.basename(root));
    }
    const paths = (await get('/api/sessions/' + b.id + '/mentions?q=README')).json().map((x: { path: string }) => x.path);
    expect(paths).toEqual(['README.md', lib.replace(/\\/g, '/') + '/README.md']);
    expect((await file(path.join(lib, 'index.ts'))).statusCode).toBe(200);
    await manager.create({ cwd: lib, agent: 'codex', prompt: '単独' });
    expect(codex.starts.at(-1)?.workspace).toBeUndefined();
    expect((await patch('read')).statusCode).toBe(200);
    await manager.resume(b.id);
    expect(codex.starts.at(-1)?.workspace?.[0].access).toBe('read');
    expect((await patch('')).statusCode).toBe(200);
    await manager.resume(b.id);
    expect(codex.starts.at(-1)?.workspace).toBeUndefined();
    expect((await file(path.join(lib, 'index.ts'))).statusCode).toBe(403);
  });

  it('親子・許可外・リンクのすり替え・全権限・未対応ドライバーを拒否する', async () => {
    const { config, proj, b, manager, call } = await setup();
    const lib = path.join(dir, 'lib');
    const other = path.join(dir, 'other');
    fs.mkdirSync(lib);
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'secret.md'), 'outside');
    config.projectRoots = [proj, lib];
    config.folders[1].allowFullAuto = true;
    const patch = (p: string, agent = 'codex') => call('PATCH', '/api/projects', BROWSER, {
      path: proj, agent, workspace: [{ name: '追加', path: p, access: 'write' }],
    });
    expect((await patch(proj)).statusCode).toBe(400);
    expect((await patch(other)).statusCode).toBe(403);
    // どちらも許可ルート内でも、同意した場所を別の実パスに差し替えられない。
    config.projectRoots = [dir];
    expect((await patch(lib, 'claude')).statusCode).toBe(400);
    expect((await patch(lib)).statusCode).toBe(200);
    await expect(manager.action(b.id, { type: 'set_permission_mode', mode: 'full_auto' })).rejects.toThrow();
    fs.symlinkSync(other, path.join(lib, 'link'), 'junction');
    const outside = path.join(lib, 'link', 'secret.md');
    expect((await call('GET', '/api/sessions/' + b.id + '/file-info?path=' + encodeURIComponent(outside), BROWSER)).statusCode).toBe(403);
    fs.renameSync(lib, lib + '-old');
    fs.symlinkSync(other, lib, 'junction');
    await expect(manager.resume(b.id)).rejects.toThrow(/実パス/);
  });
});
