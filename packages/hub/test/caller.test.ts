// 呼び出し元の区別（ユーザー・セッションの AI・名乗らないこのPCのプログラム）と、セッションの合言葉（X-AgentPWA-Token）、
// HTML のクリックジャッキング対策の確認（docs/architecture.md の 6.8・7）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AgentDriver, AgentKind, DriverEvent, DriverSession, StartOptions, UserAction } from '@agentpwa/shared';
import { migrateDelegations } from '../src/delegation-store.ts';
import { AidbHub } from '../src/aidb.ts';
import * as aidbSetup from '../src/aidb-setup.ts';
import { catalog, requestFor } from '../src/operation-catalog.ts';
import { classifyCaller, restrictedMayCall, withFrameAncestors } from '../src/auth.ts';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { loadSessionSecret, SessionTokens } from '../src/session-token.ts';
import type { Notifier } from '../src/notifier.ts';
import { HttpError, LOCAL_PROGRAM_HEAD, SessionManager } from '../src/sessions.ts';

/** 起動の引数と、受け取った操作を記録する Driver */
function recorder(kind: AgentKind) {
  const starts: StartOptions[] = [];
  const statuses = new Map<string, (status: 'running' | 'idle' | 'waiting_input') => void>();
  const actions: { sessionId: string; action: UserAction }[] = [];
  const emits = new Map<string, (ev: DriverEvent) => void>();
  const driver: AgentDriver = {
    kind,
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async (opts, emit): Promise<DriverSession> => {
      starts.push(opts);
      emits.set(opts.sessionId, emit);
      statuses.set(opts.sessionId, status => emit({ type: 'status', status }));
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
  return { driver, starts, actions, statuses, emits };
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

async function setup(opts: { webDist?: string; aidb?: AidbHub; notifier?: Notifier } = {}) {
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
  app = await buildServer({ manager, config, configPath, fakeAgents: [], webDist: opts.webDist, aidb: opts.aidb, notifier: opts.notifier });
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

it('担当範囲の確認・変更は画面だけ。フォルダが同じでも AI ごとに分ける', async () => {
  const { a, proj, asSession, call } = await setup();
  const url = '/api/project-scope?path=' + encodeURIComponent(proj) + '&agent=';
  const body = { path: proj, agent:'codex', scope:'写真の編集' };
  expect((await call('PATCH','/api/projects',asSession(a.id),body)).statusCode).toBe(403);
  expect((await call('GET',url+'codex',asSession(a.id))).statusCode).toBe(403);
  expect((await call('PATCH','/api/projects',BROWSER,body)).statusCode).toBe(200);
  expect((await call('GET',url+'codex',BROWSER)).json()).toEqual({scope:body.scope});
  expect((await call('GET',url+'claude',BROWSER)).json()).toEqual({scope:'cl'});
  fs.writeFileSync(path.join(proj,'AGENTS.md'), '# 例\n## 担当範囲\n- 翻訳\n- 記事の校正\n');
  expect((await call('GET',url+'claude',BROWSER)).json().scope).toBe('翻訳 / 記事の校正');
});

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

  it('登録先の連絡先を取得し、here で同じ作業場所に限定できる', async () => {
    const { config, manager, a, b, call, asSession } = await setup();
    const cwd = path.join(dir, 'other');
    fs.mkdirSync(cwd);
    config.folders.push({ name: 'other', path: cwd, agent: 'codex' });
    const other = await manager.create({ agent: 'codex', cwd, permissionMode: 'ask' });
    const url = '/api/sessions?brief=1';
    const list = await call('GET', url, asSession(a.id));
    expect(list.headers['cache-control']).toContain('no-store');
    expect(list.json()).toContainEqual(expect.objectContaining({ id: b.id }));
    expect((await call('GET', url + '&id=' + other.id, asSession(a.id))).json()).toMatchObject([{ id: other.id }]);
    expect((await call('GET', url + '&here=1&id=' + other.id, asSession(a.id))).json()).toEqual([]);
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
  it('画面にだけ登録直下のリポジトリを返し、worktree と補助フォルダを区別する', async () => {
    const { config, proj, b, asSession, call } = await setup();
    const lib = path.join(dir, 'lib');
    const docs = path.join(dir, 'docs');
    fs.mkdirSync(path.join(proj, '.git'));
    fs.mkdirSync(lib);
    fs.writeFileSync(path.join(lib, '.git'), 'gitdir: ../main/.git/worktrees/lib');
    fs.mkdirSync(path.join(docs, 'nested', '.git'), { recursive: true });
    config.projectRoots = [dir];
    config.folders[1].workspace = [
      { name: '部品', path: lib, access: 'read' },
      { name: '資料', path: docs, access: 'write' },
    ];
    const url = '/api/workspace-repositories?path=' + encodeURIComponent(proj);
    expect((await call('GET', url, BROWSER)).json()).toEqual([proj, lib]);
    expect((await call('GET', url, LOCAL)).statusCode).toBe(403);
    expect((await call('GET', url, asSession(b.id))).statusCode).toBe(403);
    expect((await call('GET', '/api/workspace-repositories?path=' + encodeURIComponent(lib), BROWSER)).statusCode).toBe(404);
    config.projectRoots = [lib];
    expect((await call('GET', url, BROWSER)).statusCode).toBe(403);
  });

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

describe('本人が委任した操作', () => {
  const web = { ...BROWSER, 'sec-fetch-site': 'same-origin' };
  const base = '/api/delegations';
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  function nextDay() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 86_400_000);
  }
  async function fixture(aidb?: AidbHub, notifier?: Notifier) {
    const ctx = await setup({ aidb, notifier });
    const { config, b, call, asSession } = ctx;
    const tokens = new SessionTokens(loadSessionSecret(dir));
    ctx.manager.setSessionTokens(tokens);
    config.projectRoots = [dir];
    const workspace = ['one', 'two', 'three'].map((name, i) => {
      const folder = path.join(dir, name);
      fs.mkdirSync(folder);
      return { name, path: folder, access: i === 1 ? 'read' : 'write' } as const;
    });
    const ai = asSession(b.id);
    const propose = (operation = 'workspace.add', input: unknown = { workspace }, requestId = 'request-1', headers = ai) =>
      call('POST', base, headers, { operation, input, requestId });
    const review = async () => (await call('POST', base + '/review', web, {})).json();
    const decide = async (id: string, key: string, decision = 'approve', headers: Record<string, string> = web) => {
      if (decision === 'cancel') return call('POST', base + '/' + id + '/cancel', headers, { key });
      const session = (await review()).find((r: { id: string }) => r.id === id).sessionId;
      return call('POST', '/api/sessions/' + session + '/action', headers, {
        type: 'approve', requestId: 'delegation:' + key, decision: decision === 'approve' ? 'allow' : decision,
      });
    };
    const state = async (headers = ai) => (await call('GET', base, headers)).json();
    const withdraw = (id: string, headers = ai, body = {}) => call('POST', base + '/' + id + '/withdraw', headers, body);
    async function restart() {
      await app!.close();
      store!.close();
      store = new Store(path.join(dir, 'hub.db'));
      const manager = new SessionManager(store, new Map([['codex', ctx.codex.driver]]), config);
      manager.setSessionTokens(tokens);
      manager.init();
      app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [] });
      return manager;
    }
    return { ...ctx, workspace, ai, propose, review, decide, state, withdraw, restart };
  }

  describe('ツールログ', () => {
    async function logFixture(aidb?: AidbHub) {
      const ctx = await fixture(aidb);
      const emit = ctx.codex.emits.get(ctx.b.id) ?? ctx.claude.emits.get(ctx.b.id)!;
      const tool = (toolId: string, name: string, state: 'running' | 'done' | 'failed', extra: { summary?: string; output?: string } = {}) =>
        emit({ type: 'tool', toolId, name, summary: name, state, ...extra });
      const events = () => ctx.manager.events(ctx.b.id, 0);
      const last = (toolId: string) => events().filter(e => e.type === 'tool' && e.toolId === toolId).at(-1);
      return { ...ctx, emit, tool, events, last, native: (operation: string, input: unknown, requestId: string) =>
        ctx.manager.projectOperation!(ctx.b.id, { operation, input, requestId }) };
    }
    const curl = 'curl -sS -X POST "http://127.0.0.1:8787/api/delegations"';

    it('専用ツールは操作名で表示し、Driver が完了と伝えた失敗も理由付きの失敗にする', async () => {
      const aidb = new AidbHub({} as HubConfig, { rescanMs: 0 });
      const cli = vi.spyOn(aidbSetup, 'cli').mockImplementation(async args => {
        if (args.includes('describe')) return { collections: [{ name: 'todo', prefix: 'T' }] };
        throw new HttpError(503, 'aidb の操作に失敗しました', 'aidb が終了コード 1 で失敗しました');
      });
      try {
        const { proj, tool, last, native } = await logFixture(aidb);
        vi.spyOn(aidb, 'dbForPath').mockImplementation(folder => folder === proj ? 'demo' : undefined);
        tool('ok', 'agentpwa_operation', 'running');
        await native('project.sessions', {}, 'log-sessions');
        expect(last('ok')).toMatchObject({ name: 'AgentPWA', state: 'running' });
        tool('ok', 'agentpwa_operation', 'done', { output: '{}' });
        expect(last('ok')).toMatchObject({ name: 'AgentPWA', state: 'done', output: '{}' });
        expect(last('ok')).not.toMatchObject({ summary: 'agentpwa_operation' });

        tool('ng', 'agentpwa_operation', 'running');
        expect(await native('project.todo', { id: 'T-1' }, 'log-todo-1')).toMatchObject({ status: 'failed' });
        tool('ng', 'agentpwa_operation', 'done', { output: '{"status":"failed"}' });
        expect(last('ng')).toMatchObject({ name: 'AgentPWA', state: 'failed',
          summary: '関連 Todo を参照 — 失敗: 実行できませんでした（aidb が終了コード 1 で失敗しました）' });

        tool('bad', 'agentpwa_operation', 'running');
        await expect(native('access.read', {}, 'log-invalid')).rejects.toThrow();
        tool('bad', 'agentpwa_operation', 'failed');
        expect(last('bad')).toMatchObject({ state: 'failed', summary: expect.stringContaining('— 失敗: '), output: expect.stringContaining('— 失敗: ') });
      } finally { cli.mockRestore(); }
    });

    it('シェルからの依頼も同じ表示にし、コマンドは出力に残す。関係のないコマンドは変えない', async () => {
      const { tool, last, propose } = await logFixture();
      tool('other', 'Bash', 'running', { summary: 'sleep 1' });
      tool('curl', 'Bash', 'running', { summary: curl });
      await propose('project.sessions', {}, 'log-shell-1');
      await propose('device.todo', { target: 'here', path: '/none', db: 'none' }, 'log-shell-2');
      tool('curl', 'Bash', 'done', { summary: curl, output: '結果' });
      tool('other', 'Bash', 'done', { summary: 'sleep 1' });
      expect(last('curl')).toMatchObject({ name: 'AgentPWA', state: 'failed', output: curl + '\n\n結果',
        summary: expect.stringMatching(/ \/ .+ — 失敗: 操作・対象・引数を確認してください$/) });
      expect(last('other')).toMatchObject({ name: 'Bash', summary: 'sleep 1', state: 'done' });
      tool('get', 'Bash', 'running', { summary: curl });
      tool('get', 'Bash', 'done', { summary: curl });
      expect(last('get')).toMatchObject({ name: 'Bash', summary: curl });
    });

    it('ツールの終了後に決まった結果も同じ行に反映し、巻き戻した行は書き足さない', async () => {
      const { emit, tool, last, events, native, review, decide } = await logFixture();
      for (const id of ['first', 'second']) {
        tool(id, 'agentpwa_operation', 'running');
        await native('workspace.add', { workspace: [{ name: id, path: path.join(dir, 'one'), access: 'read' }] }, 'log-' + id);
        tool(id, 'agentpwa_operation', 'done', { output: '{"status":"pending"}' });
        expect(last(id)).toMatchObject({ state: 'done', summary: expect.stringMatching(/ — 権限の確認待ち$/) });
        if (id === 'second') {
          emit({ type: 'rewound', messageId: 'none' });
        }
        const row = (await review()).find((r: { status: string }) => r.status === 'pending');
        const count = events().length;
        await decide(row.id, row.review.key, 'deny');
        if (id === 'first') expect(last(id)).toMatchObject({ state: 'failed', output: '{"status":"pending"}', summary: expect.stringMatching(/ — 拒否$/) });
        else expect(events()).toHaveLength(count);
      }
    });
  });

  it('自動操作は失敗してもプッシュ通知を送らず、本人の確認が要るときだけ送る', async () => {
    const dispatch = vi.fn(async (_: { kind: string }) => {});
    const { b, propose } = await fixture(undefined, { dispatch } as unknown as Notifier);
    expect(b.agent).toBe('codex');
    expect((await propose('session.send', { id: 'missing', text: '確認' }, 'push-failed')).json().status).not.toBe('applied');
    expect(dispatch).not.toHaveBeenCalled();
    expect((await propose()).json().status).toBe('pending');
    expect(dispatch.mock.calls.map(([n]) => n.kind)).toEqual(['approval']);
  });

  it('毎回確認でも連携した Todo は自動で読み書きし、計画では読むだけ。継続許可を外すと確認する', async () => {
    const aidb = new AidbHub({} as HubConfig, { rescanMs: 0 });
    const cli = vi.spyOn(aidbSetup, 'cli').mockImplementation(async args =>
      args.includes('describe') ? { collections: [{ name: 'todo', prefix: 'T' }, { name: 'comment', prefix: 'C' }] }
        : { id: args.includes('comment') ? 'C-1' : 'T-1', rev: 2 });
    try {
      const { b, proj, manager, propose, call, state } = await fixture(aidb);
      vi.spyOn(aidb, 'dbForPath').mockImplementation(folder => folder === proj ? 'demo' : undefined);
      const read = { id: 'T-1' };
      const write = { ...read, rev: 1, values: { title: '変更' } };
      expect(manager.get(b.id).permissionMode).toBe('ask');
      expect(await manager.projectOperation!(b.id, { operation: 'project.todo', input: read, requestId: 'todo-read' }))
        .toMatchObject({ status: 'applied', result: { id: 'T-1' } });
      expect((await propose('project.saveTodo', write, 'todo-edit')).json().status).toBe('applied');
      expect((await state()).requests).toMatchObject([{ automatic: true }, { automatic: true }]);
      const comment = { collection: 'comment', values: { todo: 'T-1', body: '追記' } };
      expect(await manager.projectOperation!(b.id, { operation: 'project.saveTodo', input: comment, requestId: 'comment-add' }))
        .toMatchObject({ status: 'applied', result: { id: 'C-1' } });
      expect((await propose('todo.read', { db: 'demo', ...read }, 'other-read')).json().status).toBe('pending');
      expect((await propose('project.sessions', {}, 'other-op')).json().status).toBe('applied');
      await manager.action(b.id, { type: 'set_permission_mode', mode: 'plan' });
      expect((await propose('project.todo', read, 'plan-read')).json().status).toBe('applied');
      expect((await propose('project.saveTodo', write, 'plan-edit')).json().status).toBe('denied');
      await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto' });
      const options = { path: proj, agent: 'codex' };
      const { policy } = (await call('POST', '/api/project-operations', web, options)).json();
      expect((await call('POST', '/api/project-operations', web, { ...options,
        settings: { revision: policy.revision, enabled: [], sources: [] } })).statusCode).toBe(200);
      expect((await propose('project.todo', read, 'held-read')).json().status).toBe('pending');
      expect((await propose('project.saveTodo', write, 'held-edit')).json().status).toBe('pending');
      expect(cli.mock.calls.filter(([args]) => args.includes('set'))).toHaveLength(1);
    } finally {
      cli.mockRestore();
      aidb.close();
    }
  });

  it('別プロジェクトへの連絡・参照に個別確認は不要で、参照を無効にすると確認を待つ', async () => {
    const { b, a, manager, config, proj, review, decide, call, ai, propose } = await fixture();
    await manager.action(a.id, { type: 'send', text: '同じ場所の検証' });
    await manager.action(a.id, { type: 'send', text: 'password=sample' });
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    config.folders.push({ name: '別', path: other, agent: 'codex' });
    const target = await manager.create({ agent: 'codex', cwd: other, title: '別会話' });
    await manager.action(target.id, { type: 'send', text: '参照先' });
    const perform = (requestId: string, operation: string, input = {}) => manager.projectOperation!(b.id, { requestId, operation, input });
    const read = (id: string, requestId: string) => perform(requestId, 'project.messages', { id });
    expect(await read(a.id, 'request-01')).toMatchObject({ status: 'applied', result: [{ text: '同じ場所の検証' }] });
    expect(await read(target.id, 'request-02')).toMatchObject({ status: 'applied', result: [{ text: '参照先' }] });
    const own = await perform('request-03', 'project.sessions');
    expect(JSON.stringify(own)).not.toContain(target.id);
    expect(own).toMatchObject({ status: 'applied' });
    expect(await perform('list-all', 'project.sessions', { all: true })).toMatchObject({
      status: 'applied', result: expect.arrayContaining([expect.objectContaining({ id: target.id })]),
    });
    expect(await perform('list-sessions', 'session.list')).toMatchObject({ status: 'applied' });
    expect((await propose('session.search', { id: target.id, q: '参照先' }, 'search-id')).json().status).toBe('applied');
    expect(await perform('handoff-id', 'session.handoff', { id: target.id, topic: '検証', text: '申し送り' }))
      .toMatchObject({ status: 'applied' });
    expect(manager.storage.handoffs(target.id).notes).toMatchObject([{ text: '申し送り' }]);
    expect(await perform('send-now', 'session.send', { id: target.id, text: '即時連絡' })).toMatchObject({ status: 'applied' });
    const access = (headers: Record<string,string>, settings?: object) => call('POST', '/api/project-operations', headers,
      { path: proj, agent: 'codex', settings });
    expect((await access(ai)).statusCode).toBe(403);
    const { policy } = (await access(web)).json();
    const update = { revision: policy.revision, enabled: ['todo'], sources: [] };
    expect((await access(web, update)).statusCode).toBe(200);
    expect((await access(web, update)).statusCode).toBe(409);
    expect(await read(target.id, 'request-04')).toMatchObject({ status: 'pending' });
    const [held] = await review();
    const waiting = perform('request-04', 'result', { wait: true });
    expect((await decide(held.id, held.review.key)).json().status).toBe('applied');
    expect(await waiting).toMatchObject({ status: 'applied', result: [
      { text: expect.stringContaining(b.id) }, { text: '参照先' },
    ] });
    expect((await decide(held.id, held.review.key)).statusCode).toBe(409);
    expect(await read(a.id, 'request-05')).toMatchObject({ status: 'pending' });
    config.folders.at(-1)!.archived = true;
    await expect(read(target.id, 'request-06')).rejects.toThrow();
    expect((await call('GET', '/api/sessions/' + a.id + '/events', ai)).statusCode).toBe(403);
  });

  it('複数フォルダでも専用操作は自動判定し、計画モードの書き込みと本人の権限操作を分離する', async () => {
    const { b, manager, config, workspace, propose, ai, call, review } = await fixture();
    await manager.stop(b.id);
    config.folders[1].workspace = workspace;
    await manager.resume(b.id);
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto' });
    expect((await propose('project.info', {})).json().status).toBe('applied');
    expect((await propose('project.sessions', {}, 'session-02')).json().status).toBe('applied');
    expect((await propose('workspace.add', undefined, 'grant-001')).statusCode).toBeGreaterThanOrEqual(400);
    expect((await call('POST', '/api/project-operations', ai, {})).statusCode).toBe(403);
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'plan' });
    expect((await propose('device.layout', { action: 'equalize', target: 'desktop' }, 'layout-01')).json().status).toBe('denied');
    expect((await review())[0].status).toBe('denied');
    expect((await propose('project.sessions', {}, 'list-plan')).json().status).toBe('applied');
    expect((await propose('access.read', {}, 'read-plan')).json().status).toBe('pending');
    const held = manager.projectOperation!(b.id, { requestId: 'read-plan', operation: 'result', input: { wait: true } });
    await manager.stop(b.id);
    expect(await held).toMatchObject({ status: 'pending' });
  });

  it('全操作で許可の持ち込みを拒否し、既存 API の経路は固定する', async () => {
    const { app, propose, review, b, state } = await fixture();
    expect(Object.keys((await state()).operations).sort()).toEqual(Object.keys(catalog).sort());
    for (const [name, spec] of Object.entries(catalog)) {
      expect((await propose(name, { approved: true })).statusCode, name).toBe(400);
      if (spec.method === 'HUB' || spec.method === 'DEVICE') continue;
      const input = { id: b.id, db: 'demo', collection: 'todo', agent: 'codex', rev: 1, values: {} };
      const { url } = requestFor(name, input);
      expect(url, name).not.toMatch(/delegations|\.\.|%2f/i);
      expect(app.findRoute({ method: spec.method, url: url.split('?')[0] }), name).toBeTruthy();
    }
    expect(await review()).toEqual([]);
  });

  it('表示設定は直ちに適用し、アーカイブと権限拡大は標準の権限確認に限る', async () => {
    const { b, a, manager, propose, review, decide, call } = await fixture();
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto_edit' });
    expect((await propose('session.update', { id: b.id, pinned: true })).json().status).toBe('applied');
    expect(manager.get(b.id).pinned).toBe(true);
    expect((await propose('session.update', { id: a.id, archived: true }, 'other-session')).json().status).toBe('pending');
    const [other] = await review();
    expect((await decide(other.id, other.review.key, 'allow_session')).statusCode).toBe(403);
    expect((await call('POST', '/api/sessions/' + a.id + '/action', web, {
      type: 'approve', requestId: 'delegation:' + other.review.key, decision: 'allow',
    })).statusCode).toBe(409);
    expect(manager.get(a.id).archived).toBeFalsy();
    expect((await propose('workspace.add', undefined, 'workspace-1')).json().status).toBe('pending');
  });

  it('旧方式で暗号化保存された期限なしの依頼を再起動で実行しない', async () => {
    const { b, manager, propose, review, restart, codex } = await fixture();
    codex.statuses.get(b.id)!('running');
    const { id } = (await propose()).json();
    const item = manager.delegations.get(id)!;
    delete item.scope;
    item.row.status = 'queued';
    await propose('access.read', {}, 'save-again');
    await restart();
    expect((await review())[1]).toMatchObject({ id, status: 'expired' });
    expect((await propose()).json()).toEqual({ id, status: 'expired' });
  });

  it.skipIf(process.platform === 'win32')('実行環境のフックが許可した対象だけを予約し、適用時の拒否や不明な応答を守る', async () => {
    const { b, config, manager, propose, review, codex, workspace } = await fixture();
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto' });
    const hook = path.join(dir, 'hook');
    vi.stubEnv('AGENTPWA_DELEGATION_HOOK', hook);
    const set = (result: string) => fs.writeFileSync(hook, [
      '#!/usr/bin/env node', "const data = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));",
      "if (data.operation !== 'workspace.add' || data.mode !== 'auto' || data.input.workspace.length !== 3) process.exit(1);",
      'console.log(JSON.stringify({ scope: data.scope, ' + result + ' }));',
    ].join('\n'), { mode: 0o700 });
    codex.statuses.get(b.id)!('running');
    set("decision: 'allow'");
    expect((await propose()).json().status).toBe('queued');
    set("decision: 'deny'");
    codex.statuses.get(b.id)!('idle');
    await expect.poll(async () => (await review())[0].status, { timeout: 3500 }).toBe('denied');
    set("decision: 'allow', scope: 'other'");
    expect((await propose('workspace.add', { workspace }, 'wrong-scope')).json().status).toBe('denied');
    set("decision: 'invalid'");
    expect((await propose('workspace.add', { workspace }, 'malformed')).json().status).toBe('denied');
    expect(config.folders[1].workspace).toBeUndefined();
    set("decision: 'allow'");
    expect((await propose('workspace.add', { workspace }, 'new-request')).json().status).toBe('applied');
    expect(config.folders[1].workspace).toEqual(workspace);
  });

  it('承認画面の同時操作で二重実行せず、別の利用者や他のオリジンに許可を渡さない', async () => {
    const { propose, review, decide, config, call } = await fixture();
    config.ownerLogin = TS['tailscale-user-login'];
    config.allowedUsers.push('another@example.com');
    await propose('agent.defaults', { agent: 'codex', effort: 'medium' });
    const [{ id, review: { key } }] = await review();
    const phone = { ...TS, origin: 'https://' + TS_HOST, 'sec-fetch-site': 'same-origin' };
    expect((await call('POST', base + '/review', { ...phone, 'tailscale-user-login': 'another@example.com' }, {})).statusCode).toBe(403);
    expect((await decide(id, key, 'approve', { ...phone, origin: 'null' })).statusCode).toBe(403);
    const decisions = await Promise.all([decide(id, key, 'approve', phone), decide(id, key)]);
    expect(decisions.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(config.agentDefaults?.codex.effort).toBe('medium');
  });

  it('3フォルダをまとめて予約し、待機後に再開して権限を確認。重複送信・別会話・権限変更を分離', async () => {
    const { propose, decide, review, state, b, a, asSession, manager, codex, config, workspace, call, ai } = await fixture();
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto_edit' });
    codex.statuses.get(b.id)!('running');
    const orig = structuredClone(config.folders);
    const r = await propose();
    expect(r.statusCode).toBe(200);
    const { id } = r.json();
    expect((await propose()).json().id).toBe(id);
    expect((await propose('workspace.replace')).statusCode).toBe(409);
    expect((await state()).requests[0]).not.toHaveProperty('review');
    expect((await state(asSession(a.id))).requests).toEqual([]);
    expect((await state(asSession(a.id))).operations).not.toHaveProperty('workspace.add');
    nextDay();
    const [{ review: { key, input } }] = await review();
    expect(input.workspace).toEqual(workspace);
    for (const headers of [ai, asSession(a.id), LOCAL, BROWSER, { ...web, ...ai }]) {
      expect((await decide(id, key, 'approve', headers)).statusCode).toBe(403);
      expect((await call('POST', base + '/review', headers, {})).statusCode).toBe(403);
    }
    expect((await decide(id, 'other')).statusCode).toBe(409);
    expect((await call('POST', base + '/' + id + '/decision', web, { key, decision: 'approve', workspace: [] })).statusCode).toBe(404);
    expect((await decide(id, key)).json().status).toBe('queued');
    expect((await decide(id, key)).statusCode).toBe(409);
    expect(config.folders).toEqual(orig);
    expect(codex.starts).toHaveLength(1);
    vi.setSystemTime(Date.now() + 86_400_000);
    expect((await review())[0]).toMatchObject({ status: 'queued', review: { input } });
    codex.statuses.get(b.id)!('idle');
    await expect.poll(async () => (await state()).requests[0].status, { timeout: 3500 }).toBe('applied');
    expect(config.folders).toEqual([orig[0], { ...orig[1], workspace }]);
    expect(codex.starts.at(-1)?.workspace).toEqual(workspace);
    expect((await state()).workspace).toMatchObject({ current: true, effective: workspace });
    expect((await review())[0]).not.toHaveProperty('review');
    expect((await decide(id, key)).statusCode).toBe(409);
    expect((await propose()).json()).toEqual({ id, status: 'applied' });
  });

  it('拒否・取り下げ・競合で保存しない。Claude では追加フォルダ不可', async () => {
    const { propose, decide, review, a, asSession, config, b, codex, workspace } = await fixture();
    expect((await propose('workspace.add', { workspace }, 'request-cl', asSession(a.id))).statusCode).toBe(400);
    for (const kind of ['deny', 'cancel', 'withdraw', 'conflict']) {
      const { id } = (await propose('workspace.add', { workspace }, 'request-' + kind)).json();
      const [{ review: { key } }] = await review();
      if (kind === 'deny') expect((await decide(id, key, 'deny')).json().status).toBe('denied');
      if (kind === 'cancel') {
        codex.statuses.get(b.id)!('waiting_input');
        expect((await decide(id, key)).json().status).toBe('queued');
        expect((await decide(id, key, 'cancel')).json().status).toBe('canceled');
        codex.statuses.get(b.id)!('idle');
      }
      if (kind === 'withdraw') expect((await decide(id, key, 'cancel')).json().status).toBe('canceled');
      if (kind === 'conflict') {
        fs.appendFileSync(path.join(dir, 'config.json'), ' ');
        expect((await decide(id, key)).json().status).toBe('conflict');
      }
      expect((await decide(id, key)).statusCode).toBe(409);
      expect(config.folders[1].workspace).toBeUndefined();
    }
  });

  it('依頼元の会話だけが確認待ちと予約を取り下げられ、古い画面や再送では実行できない', async () => {
    const { propose, review, decide, withdraw, workspace, asSession, a, b, codex, config, state, ai } = await fixture();
    for (const queued of [false, true]) {
      const send = () => propose('workspace.add', { workspace }, 'request-' + queued);
      const { id } = (await send()).json();
      const [{ review: { key } }] = await review();
      if (queued) {
        codex.statuses.get(b.id)!('running');
        expect((await decide(id, key)).json().status).toBe('queued');
      }
      expect((await withdraw(id, asSession(a.id))).statusCode).toBe(409);
      expect((await withdraw(id, ai, { decision: 'approve' })).statusCode).toBe(400);
      expect((await withdraw(id)).json().status).toBe('canceled');
      expect((await withdraw(id)).statusCode).toBe(409);
      expect((await decide(id, key)).statusCode).toBe(409);
      expect((await send()).json()).toEqual({ id, status: 'canceled' });
      expect((await state()).requests.at(-1).detail).toContain('取り下げ');
      codex.statuses.get(b.id)!('idle');
    }
    expect(config.folders[1].workspace).toBeUndefined();
  });

  it('再起動で確認内容と予約を復元し、古い印・二重許可・終了した依頼の再利用を防ぐ', async () => {
    const { propose, review, decide, b, codex, config, restart, workspace, manager } = await fixture();
    await manager.action(b.id, { type: 'send', text: '確認' });
    codex.statuses.get(b.id)!('running');
    const { id } = (await propose()).json();
    const [{ review: { key } }] = await review();
    expect((await decide(id, key)).json().status).toBe('queued');
    await propose('access.read', {}, 'another-id');
    const [other] = await review();
    nextDay();
    await restart();
    const [pending, queued] = await review();
    expect(pending).toMatchObject({ status: 'pending', id: other.id });
    expect(queued).toMatchObject({ id, status: 'queued', review: { input: { workspace }, before: { workspace: [] } } });
    expect((await decide(other.id, other.review.key)).statusCode).toBe(409);
    expect((await decide(other.id, pending.review.key, 'cancel')).json().status).toBe('canceled');
    expect((await decide(id, queued.review.key)).statusCode).toBe(409);
    await expect.poll(async () => (await review())[1].status, { timeout: 3500 }).toBe('applied');
    expect(config.folders[1].workspace).toEqual(workspace);
    await restart();
    expect((await review()).map((r: { status: string }) => r.status)).toEqual(['canceled', 'applied']);
    expect((await decide(id, key)).statusCode).toBe(409);
  });

  it('稼働中の更新でも旧方式の確認待ち・予約を実行せず履歴を残す', async () => {
    const { manager, propose, review, decide, restart } = await fixture();
    await propose();
    await propose('access.read', {}, 'timed-out');
    await propose('access.read', {}, 'rejected');
    const [denied, old, active] = await review();
    await decide(denied.id, denied.review.key, 'deny');
    manager.delegations.get(old.id)!.row.expires = Date.now() - 1;
    const legacy = manager.delegations.get(active.id)!;
    legacy.row.status = 'queued';
    delete legacy.scope;
    migrateDelegations(manager.storage, dir, manager.delegations);
    nextDay();
    await restart();
    const rows = await review();
    expect(rows.map((r: { status: string }) => r.status)).toEqual(['denied', 'expired', 'expired']);
    expect(rows[2].review).toBeUndefined();
    expect((await decide(old.id, old.review.key)).statusCode).toBe(409);
    expect((await decide(active.id, active.review.key)).statusCode).toBe(409);
  });

  it('予約後に設定の版が変わった場合は再起動後も適用しない', async () => {
    const { b, codex, config, propose, review, decide, restart } = await fixture();
    codex.statuses.get(b.id)!('running');
    await propose();
    const [row] = await review();
    expect((await decide(row.id, row.review.key)).json().status).toBe('queued');
    fs.appendFileSync(path.join(dir, 'config.json'), ' ');
    await restart();
    await expect.poll(async () => (await review())[0].status, { timeout: 3500 }).toBe('conflict');
    expect(config.folders[1].workspace).toBeUndefined();
  });

  it('復元不能な予約を失効させ、古い保存内容だけが戻っても再実行しない', async () => {
    const { propose, review, decide, restart, b, codex, manager, config } = await fixture();
    codex.statuses.get(b.id)!('running');
    await propose();
    const [row] = await review();
    expect((await decide(row.id, row.review.key)).json().status).toBe('queued');
    const cache = 'delegations.resume.v1';
    const saved = manager.storage.cacheValue(cache)!;
    manager.storage.setCacheValue(cache, '');
    const restored = await restart();
    expect((await review())[0].status).toBe('expired');
    restored.storage.setCacheValue(cache, saved);
    await restart();
    expect((await review())[0].status).toBe('expired');
    expect((await decide(row.id, row.review.key)).statusCode).toBe(409);
    expect(config.folders[1].workspace).toBeUndefined();
  });

  it('履歴を整理しても未処理を残し、取り下げた依頼の再送を断る', async () => {
    const { propose, review, decide, manager } = await fixture();
    await propose();
    const [waiting] = await review();
    const send = () => propose('access.read', {}, 'withdrawn');
    await send();
    const [other] = await review();
    await decide(other.id, other.review.key, 'cancel');
    for (let i = 0; i < 198; i++) {
      manager.delegations.set(String(i), { row: { ...manager.delegations.get(other.id)!.row, id: String(i) },
        revision: '', digest: '', requestId: '' });
    }
    expect((await propose('access.read', {}, 'next-request')).statusCode).toBe(200);
    expect((await review()).at(-1)).toEqual(waiting);
    expect((await send()).statusCode).toBe(409);
  });

  it('認証・承認・経路の指定を拒否し、両 AI の設定と共有の範囲を固定する', async () => {
    const { propose, review, decide, asSession, state, manager, a, b, config } = await fixture();
    for (const [op, body] of [
      ['session.action', { id: a.id, type: 'approve' }], ['session.action', { id: a.id, type: 'answer' }],
      ['session.update', { id: b.id, title: 'password=sample' }], ['agent.defaults', { agent: 'codex', url: '/api/access/allow' }],
      ['session.stop', { id: '../access/allow' }], ['constructor', {}], ['project.update', { workspace: [] }],
    ] as const) expect((await propose(op, body)).statusCode).toBeGreaterThanOrEqual(400);
    for (const [op, input] of [
      ['session.update', { id: b.id, pinned: true }], ['project.update', { path: a.cwd, agent: a.agent, color: 'blue' }],
      ['agent.defaults', { agent: b.agent, effort: 'low' }], ['notify.desktop', { desktop: { enabled: true } }],
      ['session.list', {}], ['access.read', {}], ['machine.list', {}],
    ] as const) {
      const result = await propose(op, input, 'request-' + op.replace('.', '-'), asSession(a.id));
      expect(result.statusCode, op).toBe(200);
      if (op === 'session.update' || op === 'session.list') {
        expect(result.json().status, op).toBe('applied');
      } else {
        const [{ id, review: { key } }] = await review();
        expect((await decide(id, key)).json().status, op).toBe('applied');
      }
    }
    expect(manager.get(b.id).pinned).toBe(true);
    expect(config.folders[0].color).toBe('blue');
    expect(config.desktopNotify?.enabled).toBe(true);
    expect(config.agentDefaults?.codex.effort).toBe('low');
    expect((await state()).requests).toEqual([]);
    expect((await state(asSession(a.id))).requests[4].result).toHaveLength(3);
  });

  it('フォルダのすり替えを拒否し、依頼本文・許可用の印を永続化しない', async () => {
    const { workspace, propose, review, decide, config, manager } = await fixture();
    const { id } = (await propose()).json();
    const [{ review: { key } }] = await review();
    fs.renameSync(workspace[0].path, workspace[0].path + '-old');
    fs.mkdirSync(workspace[0].path);
    expect((await decide(id, key)).json().status).toBe('conflict');
    expect(config.folders[1].workspace).toBeUndefined();
    const history = manager.storage.cacheValue('delegations.history.v1')!;
    expect(history).toContain('conflict');
    expect(history).not.toContain(workspace[0].path);
    expect(history).not.toContain(key);
  });

  it('自分の会話の権限設定は実行終了まで保留。権限が広がる不正な指定は Driver に送らない', async () => {
    const { b, manager, codex, propose, review, decide, state } = await fixture();
    codex.statuses.get(b.id)!('running');
    const change = (mode: string) => propose('session.action', { id: b.id, type: 'set_permission_mode', mode }, 'request-' + mode);
    const { id } = (await change('plan')).json();
    const [{ review: { key } }] = await review();
    expect((await decide(id, key)).json().status).toBe('queued');
    expect(manager.get(b.id).permissionMode).toBe('ask');
    codex.statuses.get(b.id)!('idle');
    await expect.poll(async () => (await state()).requests[0].status, { timeout: 3500 }).toBe('applied');
    expect(manager.get(b.id).permissionMode).toBe('plan');
    await change('full_auto');
    expect((await review())[0].status).toBe('denied');
    expect(manager.get(b.id).permissionMode).toBe('plan');
  });

  it('左ペインのワークスペースを端末から読み、表示の開閉だけを委任できる', async () => {
    const { propose, review, manager, b, call, state, ai, config } = await fixture();
    const target = 'desktop';
    const input = { target, action: 'workspace', projectKey: 'codex:/sample', open: false };
    expect((await call('GET', '/api/guide', ai)).body).toContain('result.layout.workspaces');
    expect((await state()).options['device.layout']).toContain('workspace');
    for (const extra of [{ target: 'phone' }, { open: 0 }, { projectKey: '' }, { collapsed: [] }, { workspace: [] }]) {
      expect((await propose('device.layout', { ...input, ...extra })).statusCode).toBe(400);
    }
    const original = structuredClone(config.folders);
    const result = { layout: { workspaces: [{ name: '例', projectKey: input.projectKey, open: true }] } };
    for (const op of ['device.read', 'device.layout']) {
      const read = op === 'device.read';
      const { id } = (await propose(op, read ? { target } : input, read ? 'read-display' : 'set-display')).json();
      const [row] = await review();
      expect(row).toMatchObject({ id, status: 'ready', automatic: true });
      const key = row.review.key;
      const waiting = manager.projectOperation!(b.id, { requestId: read ? 'read-display' : 'set-display', operation: 'result', input: { wait: true } });
      const { receipt } = (await call('POST', base + '/' + id + '/claim', web, { key, screen: target })).json();
      const report = await call('POST', base + '/' + id + '/report', web, { receipt, ok: true, result: read ? result : undefined });
      expect(report.json().status).toBe('applied');
      expect(await waiting).toMatchObject({ status: 'applied' });
      if (read) expect((await state()).requests[0].result).toEqual(result);
    }
    expect(config.folders).toEqual(original);
  });

  it('別会話の表示やペインの操作は自動で進み、無効化もできる', async () => {
    const { b, a, manager, proj, call } = await fixture();
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto' });
    const target = 'desktop';
    const perform = (requestId: string, operation: string, input: object) => manager.projectOperation!(b.id, { requestId, operation, input });
    expect(await perform('open-pane', 'device.open', { target, sessionId: a.id })).toMatchObject({ status: 'ready' });
    for (const action of ['close', 'closeOthers', 'reset']) {
      expect(await perform('pane-' + action, 'device.layout', { target, action, pane: 'pane1' })).toMatchObject({ status: 'ready' });
    }
    const settings = (settings?: object) => call('POST', '/api/project-operations', web, { path: proj, agent: 'codex', settings });
    const { policy } = (await settings()).json();
    expect((await settings({ revision: policy.revision, enabled: [] })).statusCode).toBe(200);
    expect(await perform('manual-open', 'device.open', { target, sessionId: a.id })).toMatchObject({ status: 'pending' });
  });

  it('自動承認でも会話削除や権限変更は本人を待つ', async () => {
    const { b, a, manager, propose } = await fixture();
    await manager.action(b.id, { type: 'set_permission_mode', mode: 'auto' });
    expect((await propose('session.delete', { id: a.id }, 'delete-id')).json().status).toBe('pending');
    expect((await propose('session.action', { id: b.id, type: 'set_permission_mode', mode: 'ask' }, 'mode-test')).json().status).toBe('pending');
  });

  it('端末の操作は判定後に対象端末1台だけに結果報告用の印を渡す', async () => {
    const { propose, review, decide, call, ai } = await fixture();
    await propose('device.shortcut', { target: 'desktop', reset: true });
    const [{ id, review: { key } }] = await review();
    nextDay();
    const decision = (screen: string) => call('POST', base + '/' + id + '/claim', web, { key, screen });
    expect((await decision('desktop')).statusCode).toBe(409);
    expect((await decide(id, key)).json().status).toBe('ready');
    expect((await call('POST', base + '/' + id + '/claim', ai, { key, screen: 'desktop' })).statusCode).toBe(403);
    expect((await decision('phone')).statusCode).toBe(409);
    const { receipt, expires } = (await decision('desktop')).json();
    expect(expires).toBe(Date.now() + 15 * 60_000);
    expect(receipt).toBeTruthy();
    expect((await decision('desktop')).statusCode).toBe(409);
    const url = base + '/' + id + '/report';
    expect((await call('POST', url, ai, { receipt, ok: true })).statusCode).toBe(403);
    expect((await call('POST', url, web, { receipt: key, ok: true })).statusCode).toBe(409);
    expect((await call('POST', url, web, { receipt, ok: true })).json().status).toBe('applied');
    expect((await call('POST', url, web, { receipt, ok: true })).statusCode).toBe(409);
  });
});

it('ACP 登録はこの PC の画面の固定候補だけ。実行中の接続は維持する', async () => {
  const { call, asSession, a, b, manager, config, codex } = await setup();
  const url = '/api/agents/acp';
  const headers = { ...BROWSER, 'sec-fetch-site': 'same-origin' };
  const body = { name: 'Gemini' };
  for (const h of [asSession(a.id), LOCAL, TS, BROWSER]) expect((await call('POST', url, h, body)).statusCode).toBe(403);
  expect((await call('POST', url, headers, { name: '../x' })).statusCode).toBe(400);
  expect((await call('POST', url, headers, body)).statusCode).toBe(200);
  expect((await call('POST', url, headers, body)).statusCode).toBe(409);
  expect(config.acpAgents).toEqual([{ name: 'Gemini', command: 'gemini', args: ['--acp'] }]);
  const info = (await call('GET', '/api/info', BROWSER)).json();
  expect(info.agents['acp-Gemini']).toMatchObject({ rewind: false, fork: false, attachments: false });
  await manager.action(b.id, { type: 'send', text: '続き' });
  expect(codex.starts).toHaveLength(1);
  expect(codex.actions.at(-1)?.sessionId).toBe(b.id);
});
