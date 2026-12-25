import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createCodexDriver, SUPPORTS_LAUNCHER, type AttachmentStore, type LaunchedProcess, type LaunchSpec, type ProcessLauncher } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

// 回帰時にも本物の taskkill / spawn を実行しない。
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }));

/** signalCode と close を持たない、Runner と同じ最小限のプロセス。 */
class RemoteProcess extends EventEmitter implements LaunchedProcess {
  readonly pid = 424242;
  readonly stdin;
  readonly stdout;
  readonly stderr;
  readonly kill;
  get exitCode() { return this.server.child.exitCode; }

  constructor(readonly server: FakeServer) {
    super();
    this.stdin = server.child.stdin;
    this.stdout = server.child.stdout;
    this.stderr = server.child.stderr;
    this.kill = vi.fn((_signal?: NodeJS.Signals | number) => { server.close(); return true; });
    server.close = () => {
      if (server.child.exitCode !== null) return;
      server.child.exitCode = 0;
      server.child.stdout.end(); server.child.stderr.end();
      queueMicrotask(() => this.emit('exit', 0, null));
    };
  }
}

const sessions: DriverSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.stop()));
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function setup(options: { local?: boolean; os?: ProcessLauncher['os']; attachments?: AttachmentStore } = {}) {
  const servers: FakeServer[] = [];
  const processes: RemoteProcess[] = [];
  const spawn = vi.fn((_spec: LaunchSpec) => {
    const server = new FakeServer();
    const proc = new RemoteProcess(server);
    servers.push(server); processes.push(proc);
    return proc;
  });
  const run = vi.fn(async (_spec: LaunchSpec, _timeout?: number) => ({ code: 0, stdout: 'codex-cli 0.171.0\n', stderr: '' }));
  const launcher: ProcessLauncher = {
    os: options.os ?? 'linux', local: options.local,
    homeDir: async () => '/home/demo', remove: async () => {}, spawn, run,
  };
  const command = '/home/demo/.nvm/versions/node/v22.21.1/bin/codex';
  const driver = createCodexDriver({ codexPath: command, launcher, attachments: options.attachments });
  const events: DriverEvent[] = [];
  const start = async (cwd = '/home/demo/project', resumeToken?: string) => {
    const session = await driver.start({ sessionId: 'runner-session', cwd, resumeToken, permissionMode: 'auto_edit' }, (event) => events.push(event));
    sessions.push(session);
    return session;
  };
  return { driver, launcher, run, spawn, servers, processes, events, start, command };
}

describe('Runner 経由の起動', () => {
  it('SSH 先の巻き戻しでこの PC のファイルを操作しない', async () => {
    const { start, servers } = setup();
    const session = await start();
    await expect(session.send({ type: 'rewind', messageId: 'm', restore: 'both' })).rejects.toThrow('SSH');
    expect(servers[0].messages.some((m) => m.method === 'thread/revert')).toBe(false);
  });

  it('モデルの一覧も起動役で取得し、推論せず exit だけで接続を閉じる', async () => {
    const { driver, spawn, command, servers, processes } = setup();
    const result = await driver.listModels!('/workspace/project/../work');
    expect(result).toContainEqual(expect.objectContaining({ value: 'gpt-test', efforts: ['low', 'medium', 'high', 'xhigh'] }));
    expect(spawn.mock.calls[0][0]).toMatchObject({ command, cwd: '/workspace/work' });
    expect(servers[0].messages.find((m) => m.method === 'config/read')?.params.cwd).toBe('/workspace/work');
    expect(servers[0].messages.some((m) => m.method === 'thread/start' || m.method === 'turn/start')).toBe(false);
    expect(processes[0].exitCode).toBe(0);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it('起動役を省略した場合は従来のローカル起動と終了処理を使う', async () => {
    const server = new FakeServer();
    vi.mocked(childProcess.spawn).mockReturnValue(server.child as unknown as ReturnType<typeof childProcess.spawn>);
    const driver = createCodexDriver({ codexPath: 'local-codex' });
    const session = await driver.start({ sessionId: 'local', cwd: process.cwd(), permissionMode: 'ask' }, () => {});
    sessions.push(session);
    expect(driver.supportsAttachments).toBe(true);
    expect(childProcess.spawn).toHaveBeenCalledWith('local-codex', ['app-server', '--listen', 'stdio://'], expect.objectContaining({ cwd: process.cwd(), windowsHide: true }));
    await session.stop();
    expect(server.child.exitCode).toBe(0);
  });

  it('対応フラグを公開し、版と認証を SSH 先の起動役で検査する', async () => {
    vi.stubEnv('AGENTPWA_TEST_ENV', 'hub-value');
    vi.stubEnv('AGENTPWA_HUB_TOKEN', 'PRIVATE_MARKER');
    vi.stubEnv('ANTHROPIC_API_KEY', 'PRIVATE_MARKER');
    const { driver, run, spawn, command, processes } = setup();
    expect(SUPPORTS_LAUNCHER).toBe(true);
    expect(await driver.checkAuth()).toMatchObject({ ok: true, auth: 'subscription', version: 'codex-cli 0.171.0' });
    expect(JSON.stringify([run.mock.calls, spawn.mock.calls])).not.toContain('PRIVATE_MARKER');
    expect(run).toHaveBeenCalledWith({ command, args: ['--version'], env: expect.objectContaining({ AGENTPWA_TEST_ENV: 'hub-value', PATH: process.env.PATH }) }, 10_000);
    expect(spawn).toHaveBeenCalledWith({ command, args: ['app-server', '--listen', 'stdio://'], cwd: undefined, env: expect.objectContaining({ AGENTPWA_TEST_ENV: 'hub-value' }) });
    expect(processes[0].exitCode).toBe(0);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it('POSIX のパスで再開・開始・追加指示・中断し、exit だけで停止できる', async () => {
    const { start, spawn, command, servers, events, processes } = setup();
    const session = await start('/home/demo/project/../work', 'remote-thread');
    const server = servers[0];
    expect(spawn.mock.calls[0][0]).toMatchObject({ command, cwd: '/home/demo/work' });
    expect(server.messages.find((m) => m.method === 'config/read' && m.params.cwd)?.params.cwd).toBe('/home/demo/work');
    expect(server.messages.find((m) => m.method === 'thread/resume')?.params).toMatchObject({ cwd: '/home/demo/work', threadId: 'remote-thread' });
    expect(events).toContainEqual({ type: 'resume_token', token: 'remote-thread' });
    await session.send({ type: 'send', text: '最初の指示' });
    expect(server.messages.find((m) => m.method === 'turn/start')?.params).toMatchObject({ cwd: '/home/demo/work', sandboxPolicy: { writableRoots: ['/home/demo/work'] } });
    await session.send({ type: 'send', text: '追加の指示' });
    expect(server.messages.find((m) => m.method === 'turn/steer')?.params).toMatchObject({ threadId: 'remote-thread', expectedTurnId: 'turn-1' });
    await session.send({ type: 'interrupt' });
    expect(server.messages.find((m) => m.method === 'turn/interrupt')?.params.turnId).toBe('turn-1');
    server.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'idle' });
    await session.stop();
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
    expect(processes[0].kill).not.toHaveBeenCalled();
  });

  it('Windows の SSH 先には Windows のパスを渡す', async () => {
    const { start, spawn } = setup({ os: 'windows' });
    await start('D:\\projects\\old\\..\\work');
    expect(spawn.mock.calls[0][0].cwd).toBe('D:\\projects\\work');
  });

  it('SSH 先の相対パスは手元の作業パスへ解決せず拒否する', async () => {
    const { start, spawn } = setup();
    await expect(start('relative/project')).rejects.toThrow('絶対パス');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([-1, 1])('版取得の終了コード %s なら手元にフォールバックしない', async (code) => {
    const { driver, run, spawn } = setup();
    run.mockResolvedValue({ code, stdout: 'codex-cli 0.171.0', stderr: '' });
    expect(await driver.checkAuth()).toMatchObject({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('SSH の版取得に失敗しても手元で起動しない', async () => {
    const { driver, run, spawn } = setup();
    run.mockRejectedValue(new Error('SSH が切断されました'));
    expect(await driver.checkAuth()).toMatchObject({ ok: false, auth: 'unknown' });
    expect(spawn).not.toHaveBeenCalled();
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('API キーがあれば起動役にも処理を渡さない', async () => {
    const { driver, run, spawn, start } = setup();
    vi.stubEnv('OPENAI_API_KEY', 'test-only');
    expect(await driver.checkAuth()).toMatchObject({ ok: false, auth: 'api_key' });
    await expect(start()).rejects.toThrow();
    expect(run).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled();
  });
});

describe('Runner の停止と切断', () => {
  it('起動時の error と exit を処理して停止する', async () => {
    const { start, spawn, events } = setup();
    spawn.mockImplementationOnce(() => {
      const server = new FakeServer();
      // 起動失敗したプロセスは、初期化要求へ遅れて応答しない。
      server.handler = () => ({ hold: true });
      const proc = new RemoteProcess(server);
      queueMicrotask(() => { proc.emit('error', new Error('起動失敗')); server.close(); });
      return proc;
    });
    await expect(start()).rejects.toThrow('Codex を起動できません');
    expect(events).toContainEqual({ type: 'status', status: 'error' });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });

  it.each([false, true])('local=%s の起動役は PID を手元で使わず proc.kill だけで強制停止する', async (local) => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const { start, processes } = setup({ local });
    const session = await start();
    // EOF で終了しない CLI を再現する。close イベントも signalCode もない。
    processes[0].stdin.removeAllListeners('finish');
    await session.stop();
    expect(processes[0].kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(kill).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it('close がなくても切断の exit を受け、error と stopped を通知する', async () => {
    const { start, servers, events } = setup();
    const session = await start();
    servers[0].close();
    await new Promise((resolve) => setImmediate(resolve));
    await session.stop();
    expect(events).toContainEqual({ type: 'status', status: 'error' });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
    await expect(session.send({ type: 'send', text: '切断後の指示' })).rejects.toThrow('停止');
  });
});

describe('Runner の添付保存先', () => {
  it('同期の保存が終わった SSH 先のパスを画像とファイルへ使う', async () => {
    const saved: string[] = [];
    const attachments = {
      dir: (_sessionId: string) => '/tmp/remote-attachments',
      save: vi.fn((_sessionId: string, name: string, data: Buffer) => {
        expect(Buffer.isBuffer(data)).toBe(true);
        const file = `/tmp/remote-attachments/${name}`;
        saved.push(file);
        return file;
      }),
    };
    const { start, driver, servers, events } = setup({ attachments });
    expect(driver.supportsAttachments).toBe(true);
    const session = await start();
    servers[0].handler = (m) => {
      if (m.method === 'turn/start') expect(saved).toEqual(['/tmp/remote-attachments/screen.png', '/tmp/remote-attachments/note.txt']);
      return undefined;
    };
    await session.send({ type: 'send', text: '', attachments: [
      { name: 'screen.png', mimeType: 'image/png', data: 'YWJj' },
      { name: 'note.txt', mimeType: 'text/plain', data: 'ZGVm' },
    ] });
    expect(attachments.save).toHaveBeenCalledWith('runner-session', 'screen.png', Buffer.from('abc'));
    expect(servers[0].messages.find((m) => m.method === 'turn/start')?.params.input).toEqual([
      { type: 'localImage', path: '/tmp/remote-attachments/screen.png' },
      { type: 'text', text: expect.stringContaining('"/tmp/remote-attachments/note.txt"'), text_elements: [] },
    ]);
    expect(events.find((e) => e.type === 'message')).toMatchObject({ attachments: [{ name: 'screen.png', size: 3 }, { name: 'note.txt', size: 3 }] });
  });

  it('SSH の保存先なしでは添付を無効にし、テキストは送れる', async () => {
    const { driver, start, servers } = setup();
    expect(driver.supportsAttachments).toBe(false);
    const session = await start();
    await expect(session.send({ type: 'send', text: '', attachments: [{ name: 'x.png', mimeType: 'image/png', data: 'YWJj' }] })).rejects.toThrow('保存先');
    expect(servers[0].messages.some((m) => m.method === 'turn/start')).toBe(false);
    await session.send({ type: 'send', text: 'テキストだけ' });
    expect(servers[0].messages.some((m) => m.method === 'turn/start')).toBe(true);
  });
});
