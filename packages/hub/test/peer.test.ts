// セッション間のメッセージ（v13）と、AI に伝える Hub の説明（StartOptions.hubGuide）の確認。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatPeerMessage, parsePeerMessage, type AgentDriver, type AgentKind, type DriverSession, type StartOptions, type UserAction } from '@agentpwa/shared';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildHubGuide } from '../src/hub-guide.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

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
      emit({ type: 'status', status: 'idle' });
      return { send: async (action) => void actions.push({ sessionId: opts.sessionId, action }), stop: async () => {} };
    },
  };
  return { driver, starts, actions };
}

let dir: string;
let store: Store | undefined;
const prevUrl = process.env.AGENTPWA_HUB_URL;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-peer-'));
  process.env.AGENTPWA_HUB_URL = 'http://127.0.0.1:8787';
});

afterEach(() => {
  store?.close();
  store = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
  if (prevUrl === undefined) delete process.env.AGENTPWA_HUB_URL;
  else process.env.AGENTPWA_HUB_URL = prevUrl;
});

async function setup() {
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: ['me@example.com'],
    allowLocalhost: false,
    folders: [
      { name: 'cl', path: path.join(dir, 'p'), agent: 'claude' },
      { name: 'cx', path: path.join(dir, 'p'), agent: 'codex' },
    ],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as HubConfig;
  const claude = recorder('claude');
  const codex = recorder('codex');
  store = new Store(path.join(dir, 'hub.db'));
  const manager = new SessionManager(store, new Map([['claude', claude.driver], ['codex', codex.driver]]), config);
  manager.init();
  const a = await manager.create({ agent: 'claude', cwd: config.folders[0].path, permissionMode: 'ask', title: '設計' });
  const b = await manager.create({ agent: 'codex', cwd: config.folders[1].path, permissionMode: 'ask', title: '実装' });
  return { manager, config, claude, codex, a, b };
}

describe('セッション間のメッセージ', () => {
  it('Hub 再起動後も保存した会話に送り元付きで一度だけ届ける', async () => {
    const { manager, claude, codex, a, b, config } = await setup();
    await manager.action(a.id, { type: 'send', text: '準備' });
    await manager.shutdown();
    const next = new SessionManager(store!, new Map([['claude', claude.driver], ['codex', codex.driver]]), config);
    next.init();
    const before = claude.starts.length;
    await next.action(a.id, { type: 'send', text: '続けて' }, b.id);
    expect(claude.starts.slice(before)).toMatchObject([{ sessionId: a.id, resumeToken: 't-' + a.id }]);
    const sent = claude.actions.filter(x => x.action.type === 'send' && x.action.text?.includes('続けて'));
    expect(sent).toMatchObject([{ sessionId: a.id, action: { text: formatPeerMessage({ sessionId: b.id, title: b.title, agent: 'codex' }, '続けて') } }]);
    await next.shutdown();
  });

  it('送り元を書いた段落を先頭に付けて、相手の Driver に send で渡す', async () => {
    const { manager, codex, a, b } = await setup();
    await manager.action(b.id, { type: 'send', text: 'テストを足して' }, a.id);
    const sent = codex.actions.at(-1)!.action;
    expect(sent.type).toBe('send');
    const text = (sent as { text: string }).text;
    expect(text).toBe(formatPeerMessage({ sessionId: a.id, title: '設計', agent: 'claude' }, 'テストを足して'));
    expect(parsePeerMessage(text)).toEqual({ from: { sessionId: a.id, title: '設計', agent: 'claude' }, text: 'テストを足して' });
  });

  it('送り元の履歴にだけ宛先と元の全文を残し、Driver に送り返さない', async () => {
    const { manager, claude, a, b } = await setup();
    const text = 'テストをお願いします。\n補足です。';
    const before = manager.get(a.id);
    await manager.action(b.id, { type: 'send', text }, a.id);
    expect(manager.events(a.id, before.lastSeq)).toMatchObject([
      { type: 'peer_sent', to: { sessionId: b.id, agent: 'codex', title: b.title }, text },
    ]);
    expect(manager.events(b.id, 0).some((e) => e.type === 'peer_sent')).toBe(false);
    expect(claude.actions).toHaveLength(0);
    expect(manager.get(a.id).status).toBe(before.status);
  });

  it('宛先が受け付けなかったときや通常の発言は送信記録を残さない', async () => {
    const { manager, a, b } = await setup();
    await manager.action(a.id, { type: 'send', text: '通常の発言' });
    await manager.update(b.id, { title: '保管済み', archived: true });
    await expect(manager.action(b.id, { type: 'send', text: '依頼' }, a.id)).rejects.toThrow('アーカイブ');
    expect(manager.events(a.id, 0).some((e) => e.type === 'peer_sent')).toBe(false);
  });

  it('送り元が無い・自分宛て・send 以外は受け付けない', async () => {
    const { manager, a, b } = await setup();
    await expect(manager.action(b.id, { type: 'send', text: 'x' }, 'nope')).rejects.toThrow('送り元');
    await expect(manager.action(a.id, { type: 'send', text: 'x' }, a.id)).rejects.toThrow('自分');
    await expect(manager.action(b.id, { type: 'interrupt' }, a.id)).rejects.toThrow('send だけ');
  });

  it('HTTP: X-AgentPWA-Session 付きの action で届き、brief=1 で宛先を探せる', async () => {
    const { manager, config, claude, a, b } = await setup();
    const app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [] });
    const H = { 'tailscale-user-login': 'me@example.com', host: 'testhost.example.ts.net' };
    try {
      const list = await app.inject({ method: 'GET', url: '/api/sessions?brief=1', headers: H });
      expect(list.json()).toEqual(
        expect.arrayContaining([{ id: b.id, title: '実装', agent: 'codex', project: 'cx', cwd: path.join(dir, 'p'), status: 'idle' }]),
      );
      const r = await app.inject({
        method: 'POST',
        url: `/api/sessions/${a.id}/action`,
        headers: { ...H, 'content-type': 'application/json', 'x-agentpwa-session': b.id, 'x-agentpwa-token': manager.sessionToken(b.id) },
        payload: JSON.stringify({ type: 'send', text: '終わりました' }),
      });
      expect(r.statusCode).toBe(200);
      expect(manager.events(b.id, 0).at(-1)).toMatchObject({ type: 'peer_sent', to: { sessionId: a.id, agent: 'claude' }, text: '終わりました' });
      expect(parsePeerMessage((claude.actions.at(-1)!.action as { text: string }).text)?.from).toEqual({ sessionId: b.id, title: '実装', agent: 'codex' });
    } finally {
      await app.close();
    }
  });

  it('題名に括弧や改行があっても分けられる。書式が違えば null', () => {
    const t = formatPeerMessage({ sessionId: 'abc-1', title: '「A」\n（B）', agent: 'codex' }, '本文\n\n2段落目');
    expect(parsePeerMessage(t)).toEqual({ from: { sessionId: 'abc-1', title: '「A」 （B）', agent: 'codex' }, text: '本文\n\n2段落目' });
    expect(parsePeerMessage('[AgentPWA] ただの文')).toBeNull();
  });
});

describe('Hub の説明（hubGuide）', () => {
  it('Git Bash では curl に JSON を引数で渡さず、標準入力を使うよう明記する', () => {
    const guide = buildHubGuide('http://localhost', 'self', 'claude', { titlePending: true })!;
    expect(guide.includes('Git Bash の curl')).toBe(process.platform === 'win32');
    expect(guide).toContain("--data-binary @- <<'JSON'");
  });

  it('SSH 先の自動命名には中継の URL と合言葉を使う', () => {
    for (const agent of ['codex', 'claude'] as const) {
      const guide = buildHubGuide('$AGENTPWA_HUB_URL', 'self', agent, { relayed: true, titlePending: true, jobs: null })!;
      const prefix = agent === 'codex' ? '$env:' : '$';
      expect(guide).toContain(prefix + 'AGENTPWA_HUB_URL/api/sessions/self/auto-title');
      expect(guide).toContain(prefix + 'AGENTPWA_HUB_URL/api/sessions/self/jobs');
      expect(guide).toContain(prefix + 'AGENTPWA_HUB_URL/api/sessions/self/job"');
      expect(guide).toContain(prefix + 'AGENTPWA_HUB_TOKEN');
    }
  });

  it.each(['claude', 'codex'] as const)('%s にこのPCでだけ共通の検証環境と対象 OS の手順を伝える', (agent) => {
    const local = buildHubGuide('http://localhost', 'test', agent)!;
    expect(local).toContain('playwright-core');
    expect(local.includes('Select-Object -First')).toBe(process.platform === 'win32');
    expect(local.includes('command -v')).toBe(process.platform === 'win32');
    const remote = buildHubGuide('$AGENTPWA_HUB_URL', 'test', agent, { relayed: true })!;
    expect(remote).not.toMatch(/playwright-core|Select-Object -First|command -v/);
  });

  it.each(['claude', 'codex'] as const)('%s に一覧の形式を示し、Claude にだけ編集前の読み取りを案内する', (agent) => {
    for (const relayed of [false, true]) {
      const guide = buildHubGuide(relayed ? '$AGENTPWA_HUB_URL' : 'http://localhost', 'test', agent, { relayed })!;
      expect(guide).toContain('JSON 配列');
      expect(/Read .*Edit/.test(guide)).toBe(agent === 'claude');
      expect(guide.includes('heredoc')).toBe(agent === 'claude');
    }
  });
    it.each(['claude', 'codex'] as const)('%s のローカルの本体開発に限り準備手順を案内する', (agent) => {
      const cwd = path.resolve(import.meta.dirname, '../../..');
      const guide = (dir: string, relayed = false) => buildHubGuide('http://localhost', 'test', agent, { cwd: dir, relayed });
      expect(guide(cwd)).toContain('scripts/work.mjs');
      expect(guide(cwd, true)).not.toContain('scripts/work.mjs');
      expect(guide(os.tmpdir())).not.toContain('scripts/work.mjs');
    });
    it.each(['claude', 'codex'] as const)('%s に途中経過だけを短くする指示を一度渡す', (agent) => {
    const guide = buildHubGuide('http://localhost', 'test', agent)!;
    expect(guide.match(/必要な経過報告は原則一文/g)).toHaveLength(1);
    expect(guide).toContain('質問・承認・重要な問題はすぐに伝え');
    expect(guide).toContain('最終回答の内容と詳しさは従来どおり');
  });

  it('起動のたびに、セッション ID とエージェントに合わせた説明を渡す', async () => {
    const { claude, codex, a, b } = await setup();
    expect(claude.starts[0].hubGuide).toContain(`X-AgentPWA-Session: ${a.id}`);
    expect(claude.starts[0].hubGuide).toContain('curl -sS');
    expect(codex.starts[0].hubGuide).toContain(`'X-AgentPWA-Session' = '${b.id}'`);
    expect(codex.starts[0].hubGuide).toContain('Invoke-RestMethod');
    for (const start of [claude.starts[0], codex.starts[0]]) expect(start.hubGuide).toContain('冒頭の1文');
  });

  it('このPCのセッションには、そのセッションの合言葉を X-AgentPWA-Token として伝える', async () => {
    const { manager, claude, codex, a, b } = await setup();
    expect(claude.starts[0].hubGuide).toContain(`-H "X-AgentPWA-Token: ${manager.sessionToken(a.id)}"`);
    expect(codex.starts[0].hubGuide).toContain(`'X-AgentPWA-Token' = '${manager.sessionToken(b.id)}'`);
    expect(manager.sessionToken(a.id)).not.toBe(manager.sessionToken(b.id));
    // SSH 先は Runner の中継の合言葉（環境変数）を使い、セッションの合言葉は書かない
    const relayed = buildHubGuide('$AGENTPWA_HUB_URL', 's', 'claude', { relayed: true, token: 'secret-token' })!;
    expect(relayed).toContain('X-AgentPWA-Token: $AGENTPWA_HUB_TOKEN');
    expect(relayed).not.toContain('secret-token');
  });

  it('Hub の URL が分からなければ何も渡さない', () => {
    expect(buildHubGuide(undefined, 's', 'claude')).toBeUndefined();
  });
});
