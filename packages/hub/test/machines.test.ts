import { Store } from '../src/db.ts';
import { SessionManager } from '../src/sessions.ts';
import { previewProject, trashProject, restoreProject } from '../src/project-lifecycle.ts';
// SSH のマシン（MachineManager）の結合テスト。ssh の代わりに、Runner の attach を直接起動するコマンドを通り道にする。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as runner from '@agentpwa/runner';
import type { MachineEntry } from '../src/api.ts';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { resolveProjectFile } from '../src/files.ts';
import { MachineManager, sshArgs, type CodexDriverModule } from '../src/machines.ts';
import { createProject, listDirs, type ProjectDeps } from '../src/projects.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, '../../runner/src/bin.ts');
const NODE = process.execPath;
const machineOs = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanups: (() => unknown)[] = [];
async function cleanupNow() {
  while (cleanups.length) await cleanups.pop()!();
}
afterEach(cleanupNow);

async function setup(opts: { codexModule?: CodexDriverModule | null; codexPath?: string } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-machine-')));
  const runnerDir = path.join(dir, 'runner');
  const socketPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\agentpwa-runner-hubtest-${crypto.randomBytes(5).toString('hex')}` : path.join(dir, 'r.sock');
  const server = new runner.RunnerServer({ socketPath, token: runner.ensureToken(path.join(runnerDir, 'token')) });
  await server.listen();
  cleanups.push(() => server.close());
  // attach（ssh の代わり）が、この Runner につなぐように
  const saved = { s: process.env.AGENTPWA_RUNNER_SOCKET, d: process.env.AGENTPWA_RUNNER_DIR };
  process.env.AGENTPWA_RUNNER_SOCKET = socketPath;
  process.env.AGENTPWA_RUNNER_DIR = runnerDir;
  cleanups.push(() => {
    if (saved.s === undefined) delete process.env.AGENTPWA_RUNNER_SOCKET;
    else process.env.AGENTPWA_RUNNER_SOCKET = saved.s;
    if (saved.d === undefined) delete process.env.AGENTPWA_RUNNER_DIR;
    else process.env.AGENTPWA_RUNNER_DIR = saved.d;
  });

  // Hub の代わり（中継で届いたリクエストを記録して返す）
  const seen: { method: string; url: string; session?: string; token?: string; body: string }[] = [];
  const hub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', session: req.headers['x-agentpwa-session'] as string | undefined, token: req.headers['x-agentpwa-token'] as string | undefined, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise<void>((r) => hub.close(() => r())));
  const hubUrl = `http://127.0.0.1:${(hub.address() as { port: number }).port}`;

  const work = path.join(dir, 'work');
  fs.mkdirSync(path.join(work, 'proj'), { recursive: true });
  fs.writeFileSync(path.join(work, 'proj', 'hello.txt'), 'こんにちは remote');
  const configPath = path.join(dir, 'config.json');
  const machine = { id: 'box', name: '試験機', host: 'box', os: machineOs, roots: [work], ...(opts.codexPath ? { codexPath: opts.codexPath } : {}) };
  fs.writeFileSync(configPath, JSON.stringify({ folders: [{ path: path.join(work, 'proj'), agent: 'claude', machine: 'box' }], machines: [machine] }));
  const config: HubConfig = loadConfig(configPath).config;

  const mod = { ...runner, commandTransport: () => runner.commandTransport(NODE, ['--import', 'tsx', bin, 'attach']) } as typeof runner;
  const machines = new MachineManager(config, {
    hubUrl,
    machineOfSession: (id) => (id === 'sess-box' ? 'box' : undefined),
    sessionToken: (id) => `token-of-${id}`,
    runnerModule: mod,
    codexModule: opts.codexModule === undefined ? null : opts.codexModule,
    log: () => {},
  });
  cleanups.push(() => machines.close());
  await machines.start();
  for (let i = 0; i < 150 && !machines.ready('box'); i++) await sleep(100);
  return { dir, work, config, configPath, machines, seen, server };
}

describe('SSH のマシン', () => {
  it('Runner を通してごみ箱へ移動し同じマシンで復元する', async () => {
    const { config, configPath, machines, work } = await setup();
    const store = new Store(':memory:');
    cleanups.push(() => store.close());
    const manager = new SessionManager(store, new Map(), config);
    const d = {
      config, configPath, onChanged: () => manager.notifyConfigChanged(), agentAvailable: async () => true,
      targetFor: (id: string) => ({ fs: machines.fsFor(id)!, roots: [work], machine: id }),
    };
    const ref = config.folders[0];
    const p = await previewProject(d, ref);
    await trashProject(d, manager, { ...ref, revision: p.revision, confirm: p.folderName });
    expect(fs.existsSync(ref.path)).toBe(false);
    await restoreProject(d, config.projectTrash![0].id);
    expect(fs.readFileSync(path.join(ref.path, 'hello.txt'), 'utf8')).toBe('こんにちは remote');
  }, 30000);

  it('ssh の引数は BatchMode と ServerAlive を付け、host の後ろに Runner の attach を置く', () => {
    const m: MachineEntry = { id: 'u', name: 'u', host: 'ubuntu', os: 'linux', sshArgs: ['-p', '2222'] };
    expect(sshArgs(m)).toEqual([
      '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-p', '2222', 'ubuntu', '--', 'agentpwa-runner', 'attach',
    ]);
  });

  it('設定の誤りのあるマシンと、知らないマシンのプロジェクトは、起動を止めずに除く', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-mcfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        folders: [{ path: '/home/u/a', agent: 'claude', machine: 'u' }, { path: '/home/u/b', agent: 'claude', machine: 'nope' }],
        machines: [{ id: 'u', host: 'ubuntu', os: 'linux', roots: ['/home/u/'] }, { id: 'bad', host: '-oProxyCommand=x', os: 'linux' }],
      }),
    );
    const c = loadConfig(file).config;
    expect(c.machines?.map((m) => m.id)).toEqual(['u']);
    expect(c.machines?.[0]?.roots).toEqual(['/home/u']);
    expect(c.folders.map((f) => f.path)).toEqual(['/home/u/a']);
    expect(c.folders[0]?.machine).toBe('u');
  });

  it('Runner につながり、状態とファイル操作・プロジェクトの作成が SSH 先で動く', async () => {
    const { work, config, configPath, machines } = await setup();
    expect(machines.status()[0]).toMatchObject({ id: 'box', state: 'ready', agents: ['claude'] });
    expect(machines.driverFor('box', 'claude')).toBeDefined();
    expect(machines.driverFor('box', 'codex')).toBeUndefined();

    const deps: ProjectDeps = {
      config,
      configPath,
      agentAvailable: async () => true,
      targetFor: (id) => ({ fs: machines.fsFor(id)!, roots: config.machines!.find((m) => m.id === id)!.roots ?? [], machine: id }),
      onChanged: () => {},
    };
    const t = deps.targetFor!('box');
    const listing = await listDirs(config, work, t);
    expect(listing.entries.map((e) => [e.name, e.registeredAgents])).toEqual([['proj', ['claude']]]);
    const entry = await createProject(deps, { mode: 'new', path: work, folderName: 'made', agent: 'claude', machine: 'box' });
    expect(entry.machine).toBe('box');
    expect(fs.existsSync(path.join(work, 'made'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).folders.at(-1)).toMatchObject({ machine: 'box' });

    // ファイルビュワー: SSH 先で解決して、中身を流す
    const f = await resolveProjectFile(path.join(work, 'proj'), 'hello.txt', [], machines.fsFor('box')!);
    expect(f).toMatchObject({ rel: 'hello.txt', kind: 'text', size: Buffer.byteLength('こんにちは remote') });
    const chunks: Buffer[] = [];
    for await (const c of f.fs.stream(f.real, f.size)) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('こんにちは remote');
    await expect(resolveProjectFile(path.join(work, 'proj'), '../made', [], machines.fsFor('box')!)).rejects.toThrow('外');
  }, 30_000);

  it('Hub の API の中継: 合言葉が合えば、送り元をその CLI のセッションにして Hub へ送る', async () => {
    const { machines, seen } = await setup();
    const mod = { ...runner };
    // SSH 先の起動役で CLI を起動し、中継に GET と POST を送らせる
    const client = (machines as unknown as { conns: Map<string, { client: InstanceType<typeof runner.RunnerClient> }> }).conns.get('box')!.client;
    const { launcher, attachments } = mod.createRemoteRunnerLauncher(client, { os: machineOs, name: 'box' });
    const script = [
      "const h = { 'X-AgentPWA-Token': process.env.AGENTPWA_HUB_TOKEN, 'X-AgentPWA-Session': 'someone-else', 'content-type': 'application/json' };",
      "const u = process.env.AGENTPWA_HUB_URL;",
      "(async () => {",
      "  const a = await fetch(u + '/api/sessions?brief=1', { headers: h });",
      "  const b = await fetch(u + '/api/sessions/x/action', { method: 'POST', headers: h, body: JSON.stringify({ type: 'send', text: 'hi' }) });",
      "  await fetch(u + '/api/delegations', { headers: h });",
      "  await fetch(u + '/api/delegations', { method: 'POST', headers: h, body: '{}' });",
      "  const c = await fetch(u + '/api/info', { headers: { 'X-AgentPWA-Token': 'wrong' } });",
      "  console.log([a.status, b.status, c.status].join(','));",
      "})();",
    ].join('\n');
    const proc = launcher.spawn({ command: NODE, args: ['-e', script], env: { ...process.env, AGENTPWA_SESSION_ID: 'sess-box' } });
    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d: string) => (out += d));
    await new Promise((r) => proc.once('exit', r));
    expect(out.trim()).toBe('200,200,401');
    // Hub には、そのセッションの合言葉（X-AgentPWA-Token）を付けて送る
    expect(seen.map((s) => [s.method, s.url, s.session, s.token])).toEqual([
      ['GET', '/api/sessions?brief=1', 'sess-box', 'token-of-sess-box'],
      ['POST', '/api/sessions/x/action', 'sess-box', 'token-of-sess-box'],
      ['GET', '/api/delegations', 'sess-box', 'token-of-sess-box'],
      ['POST', '/api/delegations', 'sess-box', 'token-of-sess-box'],
    ]);
    expect(seen[1]?.body).toBe(JSON.stringify({ type: 'send', text: 'hi' }));

    // 添付ファイル: SSH 先の一時フォルダに、Hub が決めたパスで置かれる
    const p = attachments.save('sess-box', 'メモ.txt', Buffer.from('添付'));
    for (let i = 0; i < 50 && !fs.existsSync(p); i++) await sleep(50);
    expect(fs.readFileSync(p, 'utf8')).toBe('添付');
    expect(p.startsWith(attachments.dir('sess-box'))).toBe(true);
  }, 30_000);

  it('Codex の Driver が起動役に対応しているときだけ、SSH 先で Codex を使う', async () => {
    const calls: { codexPath?: string; launcher?: unknown; attachments?: unknown }[] = [];
    const fake = { kind: 'codex' } as unknown as import('@agentpwa/shared').AgentDriver;
    const supported: CodexDriverModule = {
      SUPPORTS_LAUNCHER: true,
      createCodexDriver: (o) => {
        calls.push(o);
        return fake;
      },
    };
    const a = await setup({ codexModule: supported, codexPath: '/opt/codex/bin/codex' });
    expect(a.machines.driverFor('box', 'codex')).toBe(fake);
    expect(a.machines.status()[0]?.agents).toEqual(['claude', 'codex']);
    expect(calls[0]?.codexPath).toBe('/opt/codex/bin/codex');
    const launcher = calls[0]?.launcher as { local?: boolean; spawn?: unknown };
    expect(launcher.local).toBe(false);
    expect(typeof launcher.spawn).toBe('function');
    expect(typeof (calls[0]?.attachments as { save?: unknown }).save).toBe('function');
    await cleanupNow();

    // 起動役に対応していない版（SUPPORTS_LAUNCHER が無い）は使わない
    const old: CodexDriverModule = { createCodexDriver: () => fake };
    const b = await setup({ codexModule: old });
    expect(b.machines.driverFor('box', 'codex')).toBeUndefined();
    expect(b.machines.status()[0]?.agents).toEqual(['claude']);
  }, 30_000);

  it('このマシン以外のセッションからの中継は断る', async () => {
    const { machines, seen } = await setup();
    const client = (machines as unknown as { conns: Map<string, { client: InstanceType<typeof runner.RunnerClient> }> }).conns.get('box')!.client;
    const { launcher } = runner.createRemoteRunnerLauncher(client, { os: machineOs, name: 'box' });
    const script =
      "fetch(process.env.AGENTPWA_HUB_URL + '/api/info', { headers: { 'X-AgentPWA-Token': process.env.AGENTPWA_HUB_TOKEN } }).then((r) => console.log(r.status))";
    const proc = launcher.spawn({ command: NODE, args: ['-e', script], env: { ...process.env, AGENTPWA_SESSION_ID: 'other-session' } });
    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d: string) => (out += d));
    await new Promise((r) => proc.once('exit', r));
    expect(out.trim()).toBe('403');
    expect(seen).toEqual([]);
  }, 30_000);
});
