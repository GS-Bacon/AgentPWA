// 常設ログ（hub-log.ts）: console の写し、応答時間の集計、ブラウザからのログ、古いファイルの削除。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver, DriverSession } from '@agentpwa/shared';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { aidbPathShape, HubLog, parseClientLog, StepTimer } from '../src/hub-log.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

let dir: string;
let logDir: string;
let log: HubLog;

const H = { 'tailscale-user-login': 'me@example.com', host: 'testhost.example.ts.net', 'content-type': 'application/json', 'user-agent': 'test-agent' };

function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function lines(kind: 'stats' | 'client'): Record<string, unknown>[] {
  const f = path.join(logDir, `${kind}-${today()}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-hublog-'));
  logDir = path.join(dir, 'logs');
});

afterEach(() => {
  log?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('HubLog', () => {
  it('console の出力を時刻付きでファイルに写し、stop で元に戻す', () => {
    const orig = console.warn;
    log = new HubLog(logDir, { extra: () => ({ dbMb: 1 }) }).start();
    console.warn('[hub] テストの警告', 42);
    log.stop();
    expect(console.warn).toBe(orig);
    const text = fs.readFileSync(path.join(logDir, `hub-${today()}.log`), 'utf8');
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z WARN  \[hub\] テストの警告 42\n/);
  });

  it('応答時間をパターンごとに数え、flush で 1 行にまとめる', () => {
    log = new HubLog(logDir, { extra: () => ({ dbMb: 3 }) });
    log.record('GET', '/api/sessions/:id', 200, 10);
    log.record('GET', '/api/sessions/:id', 500, 30);
    log.record('GET', '/api/sessions/:id', 404, 1500);
    log.flush();
    const [line] = lines('stats');
    expect(line).toMatchObject({ dbMb: 3 });
    expect(line!.routes).toEqual([{ method: 'GET', route: '/api/sessions/:id', count: 3, errors: 1, clientErrors: 1, totalMs: 1540, maxMs: 1500, slow: 1 }]);
    // 数え直している
    log.flush();
    expect(lines('stats')[1]!.routes).toEqual([]);
  });

  it('遅い応答の 1 行に detail（aidb の操作の種類など）を添え、集計の区分は route のまま', () => {
    log = new HubLog(logDir).start();
    log.record('GET', '/api/aidb/:db/*', 200, 2500, 'c/todo');
    log.stop();
    const text = fs.readFileSync(path.join(logDir, `hub-${today()}.log`), 'utf8');
    expect(text).toContain('遅い応答: GET /api/aidb/:db/* [c/todo] 2500ms（200）');
    log.flush();
    expect(lines('stats')[0]!.routes).toMatchObject([{ route: '/api/aidb/:db/*', count: 1, slow: 1 }]);
  });

  it('古いログを消す', () => {
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'hub-2000-01-01.log'), 'old');
    fs.writeFileSync(path.join(logDir, 'stats-2000-01-01.jsonl'), 'old');
    fs.writeFileSync(path.join(logDir, 'other.txt'), 'keep');
    log = new HubLog(logDir);
    expect(fs.readdirSync(logDir).sort()).toEqual(['other.txt']);
  });
});

describe('parseClientLog', () => {
  it('形の正しいものだけ通し、長い文は切る', () => {
    expect(parseClientLog({ kind: 'error', message: 'x'.repeat(900), stack: 's' })).toEqual({ kind: 'error', message: 'x'.repeat(500), stack: 's' });
    expect(parseClientLog({ kind: 'perf', message: 'load', ms: 12.6 })).toEqual({ kind: 'perf', message: 'load', ms: 13 });
    expect(parseClientLog({ kind: 'perf', message: 'load' })).toBeNull();
    expect(parseClientLog({ kind: 'other', message: 'x' })).toBeNull();
    expect(parseClientLog({ kind: 'error', message: '' })).toBeNull();
    expect(parseClientLog('text')).toBeNull();
  });
});

describe('サーバーへの組み込み', () => {
  let app: FastifyInstance;
  let store: Store;

  beforeEach(async () => {
    fs.mkdirSync(path.join(dir, 'a'));
    const config = {
      port: 0,
      machineName: 'testhost',
      allowedUsers: ['me@example.com'],
      allowLocalhost: false,
      folders: [{ name: 'a', path: path.join(dir, 'a'), agent: 'claude' }],
      projectRoots: [],
      codex: 'fake',
      dataDir: dir,
    } as unknown as HubConfig;
    const claude: AgentDriver = {
      kind: 'claude',
      checkAuth: async () => ({ ok: true, auth: 'subscription' }),
      start: async (): Promise<DriverSession> => ({ send: async () => {}, stop: async () => {} }),
    };
    store = new Store(path.join(dir, 'hub.db'));
    const manager = new SessionManager(store, new Map([['claude', claude]]), config);
    manager.init();
    log = new HubLog(logDir);
    app = await buildServer({ manager, config, configPath: path.join(dir, 'config.json'), fakeAgents: [], log });
  });

  afterEach(async () => {
    await app.close();
    store.close();
  });

  it('API の応答時間をパターンで数える（ID は残さない）', async () => {
    await app.inject({ method: 'GET', url: '/api/sessions', headers: H });
    await app.inject({ method: 'GET', url: '/api/sessions/no-such-id', headers: H });
    log.flush();
    const routes = lines('stats')[0]!.routes as { method: string; route: string; count: number }[];
    expect(routes.map((r) => `${r.method} ${r.route} ${r.count}`).sort()).toEqual(['GET /api/sessions 1', 'GET /api/sessions/:id 1']);
    expect(JSON.stringify(routes)).not.toContain('no-such-id');
  });

  it('POST /api/client-log を client-*.jsonl に書く', async () => {
    const ok = await app.inject({ method: 'POST', url: '/api/client-log', headers: H, payload: { kind: 'error', message: 'TypeError: x is undefined', stack: 'at f' } });
    expect(ok.statusCode).toBe(204);
    const bad = await app.inject({ method: 'POST', url: '/api/client-log', headers: H, payload: { kind: 'nope' } });
    expect(bad.statusCode).toBe(202);
    const [line] = lines('client');
    expect(line).toMatchObject({ kind: 'error', message: 'TypeError: x is undefined', stack: 'at f', ua: 'test-agent' });
    expect(lines('client')).toHaveLength(1);
  });
});

describe('出どころを調べる数（count）', () => {
  it('stats の counts に書き、書いたら数え直す。種類が多すぎれば「(その他)」にまとめる', () => {
    log = new HubLog(logDir);
    log.count('aidb change external');
    log.count('aidb change external');
    log.count('aidb GET describe 200');
    log.flush();
    log.flush();
    const [first, second] = lines('stats');
    expect(first!.counts).toEqual({ 'aidb change external': 2, 'aidb GET describe 200': 1 });
    expect(second!.counts).toBeUndefined();
    for (let i = 0; i < 105; i++) log.count(`k${i}`);
    log.flush();
    const counts = lines('stats')[2]!.counts as Record<string, number>;
    expect(Object.keys(counts)).toHaveLength(101);
    expect(counts['(その他)']).toBe(5);
  });

  it('aidb の中継のパスを形にする（ID・クエリは残さない）', () => {
    expect(aidbPathShape('describe')).toBe('describe');
    expect(aidbPathShape('c/todo')).toBe('c/todo');
    expect(aidbPathShape('r/AP-1A2B')).toBe('r/:id');
    expect(aidbPathShape('r/AP-1A2B/history?x=1')).toBe('r/:id/history');
    expect(aidbPathShape('')).toBe('/');
  });
});

describe('StepTimer', () => {
  it('段ごとの時間を記録し、合計が 1 秒以上のときだけ内訳を 1 回書く', () => {
    let t = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fast = new StepTimer(() => t);
      t += 300;
      fast.lap('認証');
      fast.warnIfSlow('作成');
      expect(warn).not.toHaveBeenCalled();

      const slow = new StepTimer(() => t);
      t += 20;
      slow.lap('認証');
      t += 1500;
      slow.lap('Driver の起動');
      expect(slow.total()).toBe(1520);
      expect(slow.describe()).toBe('認証 20ms・Driver の起動 1500ms');
      slow.warnIfSlow('セッションの作成（claude）');
      slow.warnIfSlow('セッションの作成（claude）');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toBe('[hub] 遅い処理の内訳: セッションの作成（claude） 1520ms（認証 20ms・Driver の起動 1500ms）');
    } finally {
      warn.mockRestore();
    }
  });
});
