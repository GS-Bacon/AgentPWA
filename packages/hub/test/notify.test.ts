// 通知（docs/architecture.md の 5.3）: 出来事の見つけ方、見ている人への出し分け、Windows のトースト、設定の API。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentDriver, SessionEvent } from '@agentpwa/shared';
import type { Notice, SessionSummary } from '../src/api.ts';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { DesktopNotifier, toastTag, toastXml } from '../src/desktop-notify.ts';
import { todoNotice, detectNotices, isLocalClient, Notifier, Presence, PUSH_TTL } from '../src/notifier.ts';
import type { PushService, PushSubRecord } from '../src/push.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

function summary(p: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    agent: 'claude',
    title: '設計の見直し',
    cwd: 'C:\\work\\demo',
    folderName: 'demo',
    machine: 'local',
    permissionMode: 'default',
    status: 'running',
    statusSince: '2026-12-01T00:00:00Z',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    lastSeq: 1,
    readSeq: 1,
    unread: false,
    markedUnread: false,
    pinned: false,
    rank: 4,
    resumable: true,
    live: true,
    archived: false,
    empty: false,
    pendingApprovals: [],
    pendingQuestions: [],
    ...p,
  } as SessionSummary;
}

const approval = (id: string) => ({ type: 'approval_request' as const, requestId: id, kind: 'command' as const, title: 'コマンドを実行してよいですか？', command: 'npm test', choices: ['allow' as const, 'deny' as const], at: 'x' });

describe('出来事を見つける', () => {
  const snap = (s: SessionSummary) => ({ status: s.status, approvals: new Set(s.pendingApprovals.map((a) => a.requestId)), questions: new Set(s.pendingQuestions.map((q) => q.requestId)) });

  it('新しい許可・質問、返答の終わり（未読）、エラーを知らせる', () => {
    const run = summary();
    const ap = summary({ status: 'waiting_approval', pendingApprovals: [approval('r1')] as never });
    expect(detectNotices(snap(run), ap).map((n) => n.kind)).toEqual(['approval']);
    expect(detectNotices(snap(run), ap)[0]).toMatchObject({ url: '/#/s/s1', tag: 'session:s1', sessionId: 's1', body: 'demo · npm test' });
    // 同じ許可は2度知らせない
    expect(detectNotices(snap(ap), ap)).toEqual([]);
    const q = summary({ status: 'waiting_input', pendingQuestions: [{ type: 'question', requestId: 'q1', prompt: 'どちらにしますか', at: 'x' }] as never });
    expect(detectNotices(snap(run), q).map((n) => n.kind)).toEqual(['question']);
    const done = summary({ status: 'idle', unread: true });
    expect(detectNotices(snap(run), done, '終わりました。\n確認してください')[0]).toMatchObject({ kind: 'done', title: '完了: 設計の見直し', body: 'demo · 終わりました。 確認してください' });
    expect(detectNotices(snap(run), summary({ status: 'error', statusReason: '落ちました' }))[0]).toMatchObject({ kind: 'error' });
  });

  it('既読の終わり・あとで返信・アーカイブ・前の状態が分からないときの完了は知らせない', () => {
    const run = summary();
    expect(detectNotices(snap(run), summary({ status: 'idle', unread: false }))).toEqual([]);
    expect(detectNotices(snap(run), summary({ status: 'idle', unread: true, laterSince: 'x' }))).toEqual([]);
    expect(detectNotices(snap(run), summary({ status: 'waiting_input', laterSince: 'x', pendingQuestions: [{ type: 'question', requestId: 'q1', prompt: '?', at: 'x' }] as never }))).toEqual([]);
    // 許可待ちは「あとで返信」でも知らせる
    expect(detectNotices(snap(run), summary({ status: 'waiting_approval', laterSince: 'x', pendingApprovals: [approval('r1')] as never })).map((n) => n.kind)).toEqual(['approval']);
    expect(detectNotices(snap(run), summary({ status: 'idle', unread: true, archived: true }))).toEqual([]);
    expect(detectNotices(undefined, summary({ status: 'idle', unread: true }))).toEqual([]);
    expect(detectNotices(snap(summary({ status: 'idle' })), summary({ status: 'idle', unread: true }))).toEqual([]);
  });
});

describe('このPCのブラウザか', () => {
  const own = new Set(['127.0.0.1', '::1', '100.64.0.5']);
  it('tailscale serve の X-Forwarded-For がこのPCの IP なら同じPC', () => {
    expect(isLocalClient('100.64.0.5', '127.0.0.1', own)).toBe(true);
    expect(isLocalClient('100.64.0.9', '127.0.0.1', own)).toBe(false);
    expect(isLocalClient(undefined, '127.0.0.1', own)).toBe(true);
    expect(isLocalClient(undefined, '::ffff:127.0.0.1', own)).toBe(true);
    expect(isLocalClient(undefined, '192.168.0.3', own)).toBe(false);
  });
});

describe('Windows のトースト', () => {
  it('文字を XML の文字参照にし、押すと URL を開く', () => {
    const x = toastXml({ title: 'a<b>&"c"', body: "it's", url: 'https://pc.example.ts.net/#/s/1?a=1&b=2' });
    expect(x).toContain('activationType="protocol"');
    expect(x).toContain('launch="https://pc.example.ts.net/#/s/1?a=1&amp;b=2"');
    expect(x).toContain('<text>a&lt;b&gt;&amp;&quot;c&quot;</text><text>it&apos;s</text>');
    expect(toastTag('x'.repeat(80))).toHaveLength(64);
  });

  it('Windows 以外では出さない。1件ずつ順に出す', async () => {
    expect(new DesktopNotifier({ platform: 'linux' }).available).toBe(false);
    const order: string[] = [];
    const d = new DesktopNotifier({
      platform: 'win32',
      run: async (payload) => {
        const p = JSON.parse(Buffer.from(payload, 'base64').toString()) as { tag: string; appId: string };
        order.push(`start ${p.tag}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end ${p.tag}`);
      },
    });
    const r = await Promise.all([d.show({ title: 't', body: '', url: 'http://x/', tag: 'a' }), d.show({ title: 't', body: '', url: 'http://x/', tag: 'b' })]);
    expect(r).toEqual([true, true]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });
});

describe('配る', () => {
  class Source extends EventEmitter {
    sessions = new Map<string, SessionSummary>();
    list() {
      return [...this.sessions.values()];
    }
    get(id: string) {
      const s = this.sessions.get(id);
      if (!s) throw new Error('none');
      return s;
    }
    put(s: SessionSummary) {
      this.sessions.set(s.id, s);
      this.emit('session', s);
    }
  }

  const sub = (endpoint: string, events?: PushSubRecord['events']): PushSubRecord => ({ subscription: { endpoint, keys: { p256dh: 'x', auth: 'y' } }, origin: 'https://pc', createdAt: 'x', ...(events ? { events } : {}) });

  function setup(opts: { desktop?: boolean } = {}) {
    const source = new Source();
    source.sessions.set('s1', summary());
    source.sessions.set('s2', summary({ id: 's2', title: '別の作業' }));
    const presence = new Presence();
    const pushed: { endpoint: string; tag?: string; kind?: string; ttl?: number }[] = [];
    const push = {
      list: () => [sub('https://push/a'), sub('https://push/b', ['approval']), sub('https://push/c')],
      sendTo: async (rec: PushSubRecord, payload: { tag?: string; kind?: string }, o: { ttl?: number } = {}) => {
        pushed.push({ endpoint: rec.subscription.endpoint, tag: payload.tag, kind: payload.kind, ttl: o.ttl });
        return { ok: true, status: 201 };
      },
    } as unknown as PushService;
    const toasts: string[] = [];
    const desktop = new DesktopNotifier({
      platform: 'win32',
      run: async (p) => {
        toasts.push(JSON.parse(Buffer.from(p, 'base64').toString()).xml as string);
      },
    });
    const notifier = new Notifier({
      source,
      presence,
      push,
      desktop,
      desktopSettings: () => (opts.desktop ? { enabled: true, events: ['approval', 'done'] } : undefined),
      publicOrigin: () => 'https://pc.example.ts.net',
      delayMs: 5,
    });
    const notices: Notice[] = [];
    notifier.on('notice', (n) => notices.push(n));
    return { source, presence, pushed, toasts, notices, notifier };
  }
  const wait = () => new Promise((r) => setTimeout(r, 30));

  it('全部の経路に配る。Web Push は端末の種類で選び、画面を見ている端末には送らない', async () => {
    const t = setup({ desktop: true });
    // 端末 c は画面を見ている（別のセッションを表示）
    t.presence.set({}, { active: true, sessions: ['s2'], endpoint: 'https://push/c', local: false });
    t.source.emit('event', { type: 'message', role: 'assistant', text: 'できました', messageId: 'm', sessionId: 's1', seq: 2, at: 'x' } as SessionEvent);
    t.source.put(summary({ status: 'idle', unread: true }));
    await wait();
    expect(t.notices.map((n) => n.kind)).toEqual(['done']);
    expect(t.notices[0].body).toBe('demo · できました');
    expect(t.pushed.map((p) => p.endpoint)).toEqual(['https://push/a']);
    // 完了は TTL を短くして、つながっていない端末に後からまとめて届かないようにする。種類も添える（画面を開いたときに済んだ通知を閉じる）
    expect(t.pushed[0]).toMatchObject({ kind: 'done', ttl: PUSH_TTL.done });
    expect(PUSH_TTL.done).toBeLessThan(PUSH_TTL.approval);
    expect(t.toasts).toHaveLength(1);
    expect(t.toasts[0]).toContain('launch="https://pc.example.ts.net/#/s/s1"');
  });

  it('そのセッションを見ている人がいれば、どこにも出さない', async () => {
    const t = setup({ desktop: true });
    t.presence.set({}, { active: true, sessions: ['s1'], local: false });
    t.source.put(summary({ status: 'waiting_approval', pendingApprovals: [approval('r1')] as never }));
    await wait();
    expect(t.notices).toEqual([]);
    expect(t.pushed).toEqual([]);
    expect(t.toasts).toEqual([]);
  });

  it('見ていない画面（フォーカスが無い）なら出す。このPCで画面を見ている間はデスクトップ通知を出さない', async () => {
    const t = setup({ desktop: true });
    const conn = {};
    t.presence.set(conn, { active: false, sessions: ['s1'], local: true });
    t.source.put(summary({ status: 'waiting_approval', pendingApprovals: [approval('r1')] as never }));
    await wait();
    expect(t.notices).toHaveLength(1);
    expect(t.toasts).toHaveLength(1);
    expect(t.pushed.map((p) => p.endpoint)).toEqual(['https://push/a', 'https://push/b', 'https://push/c']);
    t.presence.set(conn, { active: true, sessions: [], local: true });
    t.source.put(summary({ status: 'waiting_approval', pendingApprovals: [approval('r1'), approval('r2')] as never }));
    await wait();
    expect(t.notices).toHaveLength(2);
    expect(t.toasts).toHaveLength(1);
  });

  it('待つ間に許可が済んだ・既読になったものは知らせない', async () => {
    const t = setup();
    t.source.put(summary({ status: 'waiting_approval', pendingApprovals: [approval('r1')] as never }));
    t.source.sessions.set('s1', summary({ status: 'running' }));
    await wait();
    expect(t.notices).toEqual([]);
  });

  it('起動した時点の状態は知らせない', async () => {
    const t = setup();
    t.source.put(summary({ status: 'running' }));
    await wait();
    expect(t.notices).toEqual([]);
    t.notifier.close();
  });
});

describe('設定の API', () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-notify-'));
    store = new Store(path.join(dir, 'hub.db'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('デスクトップ通知の設定を設定ファイルに書き、/api/info に出す', async () => {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ allowedUsers: ['me@example.com'], folders: [] }));
    const config = loadConfig(configPath).config;
    const driver = (kind: 'claude' | 'codex'): AgentDriver => ({ kind, checkAuth: async () => ({ ok: true, auth: 'subscription' }), start: async () => ({ send: async () => {}, stop: async () => {} }) });
    const manager = new SessionManager(store, new Map([['claude', driver('claude')], ['codex', driver('codex')]]), config);
    manager.init();
    const desktop = new DesktopNotifier({ platform: 'win32', run: async () => {} });
    const app = await buildServer({ manager, config, configPath, fakeAgents: [], desktop });
    const as = { 'tailscale-user-login': 'me@example.com', host: 'pc.example.ts.net', 'content-type': 'application/json' };
    try {
      const before = await app.inject({ method: 'GET', url: '/api/info', headers: as });
      expect(before.json().notify).toEqual({ desktopAvailable: true, desktop: { enabled: false, events: ['approval', 'question', 'done', 'error', 'todo'] } });
      const bad = await app.inject({ method: 'PATCH', url: '/api/notify', headers: as, payload: { desktop: { events: ['nope'] } } });
      expect(bad.statusCode).toBe(400);
      const ok = await app.inject({ method: 'PATCH', url: '/api/notify', headers: as, payload: { desktop: { enabled: true, events: ['done', 'approval', 'done'] } } });
      expect(ok.json()).toEqual({ desktop: { enabled: true, events: ['approval', 'done'] } });
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).desktopNotify).toEqual({ enabled: true, events: ['approval', 'done'] });
      expect(loadConfig(configPath).config.desktopNotify).toEqual({ enabled: true, events: ['approval', 'done'] });
    } finally {
      await app.close();
    }
  });
});

it('通知の題名、コマンドと質問に含まれる資格情報を配信前に伏せる', () => {
  const item = summary({title:'token=MARKER',pendingApprovals:[{...approval('a'),command:'example --token MARKER'}]});
  const n = detectNotices(undefined, item);
  expect(n).toHaveLength(1);
  expect(JSON.stringify(n)).not.toContain('MARKER');
  const todo = todoNotice({kind:'question',title:'password=MARKER',db:'demo',id:'T-1'}, {url:'#',project:'test'});
  expect(todo.title).not.toContain('MARKER');
});
