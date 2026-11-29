import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { LaunchedProcess, ProcessLauncher } from '@agentpwa/driver-claude';
import { commandTransport, RunnerClient, socketTransport, type RunnerProcess } from '../src/client.ts';
import { createLocalRunnerLauncher } from '../src/launcher.ts';
import { ensureToken } from '../src/paths.ts';
import { RunnerServer } from '../src/server.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;

function tempSocket(dir: string): string {
  const id = crypto.randomBytes(6).toString('hex');
  return process.platform === 'win32' ? `\\\\.\\pipe\\agentpwa-runner-test-${id}` : path.join(dir, `r-${id}.sock`);
}

interface Env {
  dir: string;
  socketPath: string;
  token: string;
  server: RunnerServer;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startServer(opts: { disconnectTimeoutMs?: number; socketPath?: string; dir?: string } = {}): Promise<Env> {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-runner-'));
  const token = ensureToken(path.join(dir, 'token'));
  const socketPath = opts.socketPath ?? tempSocket(dir);
  const server = new RunnerServer({ socketPath, token, disconnectTimeoutMs: opts.disconnectTimeoutMs, idleTimeoutMs: 5000 });
  await server.listen();
  cleanups.push(() => server.close());
  return { dir, socketPath, token, server };
}

function client(env: Pick<Env, 'socketPath' | 'token'>, token = env.token): RunnerClient {
  const c = new RunnerClient({ transport: socketTransport(env.socketPath), token: () => token, backoffMs: [50] });
  cleanups.push(() => c.close());
  return c;
}

function collect(proc: RunnerProcess | LaunchedProcess): { out: () => string; err: () => string; exit: Promise<number | null> } {
  let out = '';
  let err = '';
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (d: string) => (out += d));
  proc.stderr.on('data', (d: string) => (err += d));
  const exit = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
  return { out: () => out, err: () => err, exit };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Runner', () => {
  it('CLI を起動して、標準入出力と終了コードを中継する', async () => {
    const env = await startServer();
    const c = client(env);
    c.start();
    expect(await c.waitReady(3000)).toBe(true);
    const proc = c.spawn({
      command: NODE,
      args: ['-e', "process.stdin.on('data', d => process.stdout.write('echo:' + d)); process.stdin.on('end', () => process.exit(3))"],
      env: { ...process.env },
      envMode: 'replace',
    });
    const r = collect(proc);
    proc.stdin.write('こんにちは\n');
    await sleep(200);
    proc.stdin.end();
    expect(await r.exit).toBe(3);
    expect(r.out()).toBe('echo:こんにちは\n');
  });

  it('短いコマンドを実行する（run）', async () => {
    const env = await startServer();
    const c = client(env);
    c.start();
    await c.waitReady(3000);
    const r = await c.request('run', { command: NODE, args: ['-e', "console.log('ok'); process.exit(4)"] });
    expect(r.code).toBe(4);
    expect(r.stdout.trim()).toBe('ok');
  });

  it('通り道が切れても、CLI は止まらず、出力を取りこぼさずに続きから受け取る', async () => {
    const env = await startServer();
    const c = client(env);
    c.start();
    await c.waitReady(3000);
    const proc = c.spawn({
      command: NODE,
      args: ['-e', 'let i = 0; const t = setInterval(() => { console.log(++i); if (i === 60) { clearInterval(t); } }, 10)'],
      env: { ...process.env },
      envMode: 'replace',
    });
    const r = collect(proc);
    await sleep(150);
    c.dropTransport();
    await sleep(150);
    c.dropTransport();
    expect(await r.exit).toBe(0);
    const lines = r.out().trim().split(/\r?\n/).map(Number);
    expect(lines).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
  });

  it('切れている間に書いた標準入力も、つながったら届く', async () => {
    const env = await startServer();
    const c = client(env);
    c.start();
    await c.waitReady(3000);
    const proc = c.spawn({
      command: NODE,
      args: ['-e', "process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase())); process.stdin.on('end', () => process.exit(0))"],
      env: { ...process.env },
      envMode: 'replace',
    });
    const r = collect(proc);
    await sleep(100);
    c.dropTransport();
    proc.stdin.write('abc\n');
    proc.stdin.end();
    expect(await r.exit).toBe(0);
    expect(r.out()).toBe('ABC\n');
  });

  it('新しい Hub がつないだら、前の Hub の CLI を終わらせる', async () => {
    const env = await startServer();
    const a = client(env);
    a.start();
    await a.waitReady(3000);
    const proc = a.spawn({ command: NODE, args: ['-e', 'setInterval(() => {}, 1000)'], env: { ...process.env }, envMode: 'replace' });
    await sleep(300);
    const pid = proc.pid!;
    expect(alive(pid)).toBe(true);
    a.close();
    const b = client(env);
    b.start();
    await b.waitReady(3000);
    for (let i = 0; i < 30 && alive(pid); i++) await sleep(100);
    expect(alive(pid)).toBe(false);
    expect(env.server.channelCount).toBe(0);
  });

  it('Runner が起動し直したら、CLI を失ったものとして終了を知らせる', async () => {
    const first = await startServer();
    const c = client(first);
    c.start();
    await c.waitReady(3000);
    const proc = c.spawn({ command: NODE, args: ['-e', 'setInterval(() => {}, 1000)'], env: { ...process.env }, envMode: 'replace' });
    const r = collect(proc);
    await sleep(200);
    await first.server.close();
    await startServer({ socketPath: first.socketPath, dir: first.dir });
    expect(await r.exit).toBe(null);
    expect(r.err()).toContain('Runner が起動し直した');
    expect(await c.waitReady(3000)).toBe(true);
  });

  it('切れたまま時間が過ぎたら、Runner は CLI を終わらせる', async () => {
    const env = await startServer({ disconnectTimeoutMs: 200 });
    const c = client(env);
    c.start();
    await c.waitReady(3000);
    c.spawn({ command: NODE, args: ['-e', 'setInterval(() => {}, 1000)'], env: { ...process.env }, envMode: 'replace' });
    await sleep(200);
    expect(env.server.channelCount).toBe(1);
    c.close();
    await sleep(600);
    expect(env.server.channelCount).toBe(0);
  });

  it('合言葉が違えば、つながらない', async () => {
    const env = await startServer();
    const c = client(env, 'wrong');
    c.start();
    expect(await c.waitReady(500)).toBe(false);
  });

  it('attach（ssh の代わりにコマンドの標準入出力）を通しても動く', async () => {
    const env = await startServer();
    const saved = { socket: process.env.AGENTPWA_RUNNER_SOCKET, dir: process.env.AGENTPWA_RUNNER_DIR };
    process.env.AGENTPWA_RUNNER_SOCKET = env.socketPath;
    process.env.AGENTPWA_RUNNER_DIR = env.dir;
    cleanups.push(() => {
      process.env.AGENTPWA_RUNNER_SOCKET = saved.socket;
      process.env.AGENTPWA_RUNNER_DIR = saved.dir;
      if (saved.socket === undefined) delete process.env.AGENTPWA_RUNNER_SOCKET;
      if (saved.dir === undefined) delete process.env.AGENTPWA_RUNNER_DIR;
    });
    const bin = path.resolve(here, '../src/bin.ts');
    const c = new RunnerClient({ transport: commandTransport(NODE, ['--import', 'tsx', bin, 'attach']), backoffMs: [50] });
    cleanups.push(() => c.close());
    c.start();
    expect(await c.waitReady(15_000)).toBe(true);
    const r = await c.request('run', { command: NODE, args: ['-e', "console.log('via attach')"] });
    expect(r.stdout.trim()).toBe('via attach');
  }, 20_000);
});

describe('このPCの Runner を通す起動役', () => {
  function fakeFallback(): { launcher: ProcessLauncher; spawned: number } {
    const state = { spawned: 0 };
    const launcher: ProcessLauncher = {
      os: 'windows',
      local: true,
      homeDir: async () => 'C:/Users/x',
      spawn: () => {
        state.spawned++;
        return { stdin: null, stdout: null } as unknown as LaunchedProcess;
      },
      run: async () => ({ code: 0, stdout: 'fallback', stderr: '' }),
      remove: async () => {},
      readText: async () => 'text',
    };
    return {
      launcher,
      get spawned() {
        return state.spawned;
      },
    };
  }

  it('Runner につながっていなければ、直接起動に戻る', () => {
    const fb = fakeFallback();
    const c = new RunnerClient({ transport: () => Promise.reject(new Error('no')) });
    const l = createLocalRunnerLauncher(c, { fallback: fb.launcher });
    expect(l.local).toBe(true);
    l.spawn({ command: 'claude', args: [], env: {} });
    expect(fb.spawned).toBe(1);
  });

  it('Runner につながっていれば、Runner で起動する（コマンドの実行やファイルは直接）', async () => {
    const env = await startServer();
    const c = client(env);
    c.start();
    await c.waitReady(3000);
    const fb = fakeFallback();
    const l = createLocalRunnerLauncher(c, { fallback: fb.launcher });
    const proc = l.spawn({ command: NODE, args: ['-e', 'process.exit(7)'], env: { ...process.env } });
    const r = collect(proc);
    expect(await r.exit).toBe(7);
    expect(fb.spawned).toBe(0);
    expect((await l.run({ command: 'x', args: [], env: {} })).stdout).toBe('fallback');
    expect(await l.readText!('a')).toBe('text');
  });
});
