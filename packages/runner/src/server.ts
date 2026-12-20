import { projectIdentity, moveProjectFolder, type TrashMove } from './trash.ts';
// Runner 本体: そのマシンの中からだけつなげる口で待ち受け、Hub の代わりに CLI を起動して入出力を中継する。
//
// - Hub とのつながりは1本だけ。新しい Hub がつないだら、前のつながりは切る。
// - Hub から切れている間も CLI は動かし続け、出力は控えておく（ReliableLink）。つなぎ直したら続きから送る。
// - 切れたまま disconnectTimeoutMs を過ぎたら、CLI をすべて終わらせて最初からやり直す。
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { onLines, ReliableLink } from './link.ts';
import { buildEnv, mkdirOp, OpError, readdirOp, readFileOp, realpathOp, resolveCommand, runCommand, statOp, tempDirSync, writeTempSync } from './ops.ts';
import { HubRelay } from './relay.ts';
import { sameToken } from './paths.ts';
import {
  currentOs,
  RUNNER_PROTOCOL,
  RUNNER_VERSION,
  type ChannelInfo,
  type ClientHello,
  type ClientMsg,
  type RunArgs,
  type RunnerHello,
  type RunnerMsg,
  type Sequenced,
  type SpawnArgs,
} from './protocol.ts';

export interface RunnerServerOptions {
  socketPath: string;
  token: string;
  /** Hub から切れたまま CLI を動かしておく時間（ミリ秒）。既定は 24 時間 */
  disconnectTimeoutMs?: number;
  /** Hub から何も届かなければ切れたとみなす時間（ミリ秒）。既定は 45 秒 */
  idleTimeoutMs?: number;
  /** 控えの上限（バイト） */
  maxBufferBytes?: number;
  log?: (msg: string) => void;
  /** Hub の API の中継を使うか（既定は使う） */
  relay?: boolean;
}

interface Child {
  proc: ChildProcessWithoutNullStreams;
  command: string;
  startedAt: string;
}

const AUTH_TIMEOUT_MS = 10_000;

export class RunnerServer {
  private server: net.Server | null = null;
  private instance = crypto.randomUUID();
  private link: ReliableLink<RunnerMsg>;
  private children = new Map<number, Child>();
  private conn: net.Socket | null = null;
  private disconnectTimer: NodeJS.Timeout | null = null;
  private readonly log: (msg: string) => void;
  private relay: HubRelay | null = null;

  constructor(private readonly options: RunnerServerOptions) {
    this.log = options.log ?? (() => {});
    this.link = new ReliableLink<RunnerMsg>({ maxBytes: options.maxBufferBytes });
  }

  get instanceId(): string {
    return this.instance;
  }

  /** 動いている CLI の数 */
  get channelCount(): number {
    return this.children.size;
  }

  async listen(): Promise<void> {
    if (this.options.relay !== false) {
      const relay = new HubRelay((id, r) => this.link.send({ t: 'http', id, ...r }));
      await relay.listen();
      this.relay = relay;
    }
    const server = net.createServer((sock) => this.accept(sock));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    // Unix ドメインソケットは、そのユーザーだけがつなげるようにする
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.options.socketPath, 0o600);
      } catch {
        /* 抽象ソケットなどは無視 */
      }
    }
    this.log(`待ち受けを始めました: ${this.options.socketPath}`);
  }

  /** 止める。動いている CLI はすべて終わらせる */
  async close(): Promise<void> {
    this.killAll();
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.conn?.destroy();
    this.conn = null;
    this.link.detach();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await this.relay?.close();
    this.relay = null;
  }

  private accept(sock: net.Socket): void {
    let stage: 'auth' | 'hello' | 'ready' = 'auth';
    let lastRx = Date.now();
    const authTimer = setTimeout(() => {
      if (stage !== 'ready') sock.destroy();
    }, AUTH_TIMEOUT_MS);
    const idleMs = this.options.idleTimeoutMs ?? 45_000;
    const idleTimer = setInterval(() => {
      if (Date.now() - lastRx > idleMs) {
        this.log('Hub から応答が無いため、つながりを切ります');
        sock.destroy();
      }
    }, Math.min(5000, idleMs));
    const write = (line: string) => {
      if (!sock.destroyed) sock.write(line + '\n');
    };
    sock.on('error', () => {});
    sock.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(idleTimer);
      if (this.conn === sock) this.onDisconnect();
    });
    onLines(sock, (line) => {
      lastRx = Date.now();
      let f: Record<string, unknown>;
      try {
        f = JSON.parse(line);
      } catch {
        sock.destroy();
        return;
      }
      try {
        if (stage === 'auth') {
          if (f.t !== 'auth' || typeof f.token !== 'string' || !sameToken(f.token, this.options.token)) {
            write(JSON.stringify({ t: 'fatal', error: 'auth', message: 'Runner の合言葉が違います' }));
            sock.end();
            return;
          }
          stage = 'hello';
          return;
        }
        if (stage === 'hello') {
          if (f.t !== 'hello') return;
          const hello = f as unknown as ClientHello;
          if (hello.v !== RUNNER_PROTOCOL) {
            write(
              JSON.stringify({ t: 'fatal', error: 'version', message: `Runner の版が合いません（Runner ${RUNNER_PROTOCOL}、Hub ${hello.v}）` }),
            );
            sock.end();
            return;
          }
          clearTimeout(authTimer);
          stage = 'ready';
          this.takeOver(sock, hello, write);
          return;
        }
        if (this.conn !== sock) return;
        this.onFrame(f, write);
      } catch (e) {
        this.log(`枠を扱えませんでした: ${(e as Error).message}`);
        sock.destroy();
      }
    });
  }

  /** 新しい Hub のつながりに切り替える */
  private takeOver(sock: net.Socket, hello: ClientHello, write: (line: string) => void): void {
    if (this.conn && this.conn !== sock) {
      const old = this.conn;
      this.conn = null;
      this.link.detach();
      old.destroy();
    }
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;

    let reset = false;
    if (hello.fresh || hello.instance !== this.instance || !this.link.canResume(hello.recv)) {
      // Hub が起動し直した（前の CLI にはつなぎ直せない）か、続きから送り直せない
      if (this.children.size > 0) this.log(`前の CLI ${this.children.size} 個を終わらせます（${hello.fresh ? 'Hub が起動し直しました' : '続きから送り直せません'}）`);
      this.killAll();
      this.link.reset();
      reset = !hello.fresh;
    }
    this.conn = sock;
    const reply: RunnerHello = {
      t: 'hello',
      v: RUNNER_PROTOCOL,
      version: RUNNER_VERSION,
      instance: this.instance,
      os: currentOs(),
      homeDir: os.homedir(),
      tmpDir: os.tmpdir(),
      recv: this.link.inRecv,
      reset,
    };
    write(JSON.stringify(reply));
    this.link.attach(write, reset || hello.fresh ? 0 : hello.recv);
    this.log(`Hub とつながりました（${hello.fresh ? '新しく' : 'つなぎ直し'}）`);
  }

  private onDisconnect(): void {
    this.conn = null;
    this.link.detach();
    this.log('Hub から切れました');
    const ms = this.options.disconnectTimeoutMs ?? 24 * 60 * 60 * 1000;
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (this.conn) return;
      if (this.children.size > 0) this.log(`Hub から切れたまま時間が過ぎたため、CLI ${this.children.size} 個を終わらせます`);
      this.killAll();
      this.link.reset();
      // 前の Hub の状態は使えないので、別の Runner として扱わせる
      this.instance = crypto.randomUUID();
    }, ms);
    this.disconnectTimer.unref?.();
  }

  private onFrame(f: Record<string, unknown>, write: (line: string) => void): void {
    switch (f.t) {
      case 'ping':
        write(JSON.stringify({ t: 'pong' }));
        return;
      case 'pong':
        return;
      case 'ack':
        this.link.ack(Number(f.a) || 0);
        return;
    }
    const msg = f as unknown as ClientMsg & Sequenced;
    if (typeof msg.s !== 'number') return;
    if (!this.link.receive(msg)) return;
    this.handle(msg);
  }

  private handle(msg: ClientMsg): void {
    switch (msg.t) {
      case 'req':
        this.request(msg.id, msg.op, msg.args);
        return;
      case 'in': {
        const c = this.children.get(msg.ch);
        if (c && c.proc.stdin.writable) c.proc.stdin.write(msg.d);
        return;
      }
      case 'eof':
        this.children.get(msg.ch)?.proc.stdin.end();
        return;
      case 'kill':
        { const c = this.children.get(msg.ch); if (c) killTree(c.proc, (msg.sig as NodeJS.Signals | undefined) ?? 'SIGTERM'); }
        return;
      case 'httpres':
        this.relay?.respond(msg.id, { status: msg.status, contentType: msg.contentType, body: msg.body });
        return;
    }
  }

  private reply(id: number, fn: () => unknown | Promise<unknown>): void {
    Promise.resolve()
      .then(fn)
      .then(
        (value) => this.link.send({ t: 'res', id, ok: true, value: value ?? null }),
        (e: Error) => this.fail(id, e),
      );
  }

  private fail(id: number, e: unknown): void {
    const err = e as Error & { code?: string };
    this.link.send({ t: 'res', id, ok: false, error: err?.message ?? String(e), ...(err?.code ? { code: String(err.code) } : {}) });
  }

  /** 続く枠より先に終えたい要求（その場で実行して返事を送る） */
  private now(id: number, fn: () => unknown): void {
    let value: unknown;
    try {
      value = fn();
    } catch (e) {
      this.fail(id, e);
      return;
    }
    this.link.send({ t: 'res', id, ok: true, value: value ?? null });
  }

  private request(id: number, op: string, args: unknown): void {
    switch (op) {
      case 'spawn':
        // 続けて届く in（標準入力）より先に起動しておくため、その場で起動する
        this.now(id, () => this.spawnChild(args as SpawnArgs));
        return;
      case 'tempDir':
        this.now(id, () => tempDirSync((args as { sessionId: string }).sessionId));
        return;
      case 'writeTemp':
        // 続けて届く指示（添付ファイルのパスを書いたもの）より先に書き終える
        this.now(id, () => writeTempSync(args as { sessionId: string; sub: string; name: string; data: string }));
        return;
      case 'projectIdentity':
        this.now(id, () => projectIdentity((args as { path: string }).path));
        return;
      case 'moveProject':
        this.now(id, () => moveProjectFolder(args as TrashMove));
        return;
      case 'realpath':
        this.reply(id, () => realpathOp(args as { path: string }));
        return;
      case 'stat':
        this.reply(id, () => statOp(args as { path: string }));
        return;
      case 'readdir':
        this.reply(id, () => readdirOp(args as { path: string }));
        return;
      case 'mkdir':
        this.reply(id, () => mkdirOp(args as { path: string }));
        return;
      case 'readFile':
        this.reply(id, () => readFileOp(args as { path: string; start?: number; end?: number }));
        return;
      case 'run':
        this.reply(id, () => runCommand(args as RunArgs));
        return;
      case 'info':
        this.reply(id, () => ({ os: currentOs(), homeDir: os.homedir(), version: RUNNER_VERSION, instance: this.instance, pid: process.pid }));
        return;
      case 'list':
        this.reply(id, () => this.list());
        return;
      case 'remove':
        this.reply(id, async () => {
          for (const p of (args as { paths: string[] }).paths) await fs.promises.rm(p, { recursive: true, force: true });
          return null;
        });
        return;
      case 'readText':
        this.reply(id, async () => {
          try {
            return await fs.promises.readFile((args as { path: string }).path, 'utf8');
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw e;
          }
        });
        return;
      default:
        this.fail(id, new OpError(`知らない要求です: ${op}`, 'ENOSYS'));
    }
  }

  private list(): ChannelInfo[] {
    return [...this.children.entries()].map(([ch, c]) => ({ ch, pid: c.proc.pid, command: c.command, startedAt: c.startedAt }));
  }

  private spawnChild(a: SpawnArgs): { pid?: number } {
    if (this.children.has(a.ch)) throw new Error(`チャンネル ${a.ch} は使われています`);
    const env = buildEnv(a.env, a.envMode, a.unset);
    if (a.hubRelay && this.relay) {
      env.AGENTPWA_HUB_URL = this.relay.url;
      env.AGENTPWA_HUB_TOKEN = this.relay.grant(a.ch, a.env.AGENTPWA_SESSION_ID);
    }
    // Linux / macOS では自分のプロセスのまとまりにして、止めるときに子（ツールのコマンドなど）ごと止める
    const proc = spawn(resolveCommand(a.command, env), a.args, { cwd: a.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    const child: Child = { proc, command: a.command, startedAt: new Date().toISOString() };
    this.children.set(a.ch, child);
    this.log(`CLI を起動しました（チャンネル ${a.ch}、pid ${proc.pid ?? '?'}、${path.basename(a.command)}）`);
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    proc.stdout.on('data', (b: Buffer) => {
      const d = outDec.write(b);
      if (d) this.link.send({ t: 'out', ch: a.ch, d });
    });
    proc.stderr.on('data', (b: Buffer) => {
      const d = errDec.write(b);
      if (d) this.link.send({ t: 'err', ch: a.ch, d });
    });
    proc.stdin.on('error', () => {
      /* 終わったプロセスへの書き込み（EPIPE）は exit で扱う */
    });
    proc.on('error', (err) => {
      if (this.children.get(a.ch) !== child) return;
      this.link.send({ t: 'perr', ch: a.ch, message: err.message });
    });
    // close は標準出力・標準エラーを読み終えてから届くので、出力を送り終えてから exit を送れる
    proc.on('close', (code, signal) => {
      if (this.children.get(a.ch) !== child) return;
      this.children.delete(a.ch);
      this.relay?.revoke(a.ch);
      const restOut = outDec.end();
      if (restOut) this.link.send({ t: 'out', ch: a.ch, d: restOut });
      const restErr = errDec.end();
      if (restErr) this.link.send({ t: 'err', ch: a.ch, d: restErr });
      this.link.send({ t: 'exit', ch: a.ch, code, signal });
      this.log(`CLI が終了しました（チャンネル ${a.ch}、code ${code ?? '-'}${signal ? `、${signal}` : ''}）`);
    });
    return { pid: proc.pid };
  }

  private killAll(): void {
    for (const ch of this.children.keys()) this.relay?.revoke(ch);
    for (const c of this.children.values()) {
      try {
        killTree(c.proc, 'SIGTERM');
      } catch {
        /* 終わっていれば無視 */
      }
    }
    this.children.clear();
  }
}

export { runCommand };

/**
 * プロセスを、その子（CLI が起動したツールのコマンドなど）ごと止める。
 * Linux / macOS はプロセスのまとまり（detached で起動したもの）に送り、Windows は taskkill /T を使う
 */
export function killTree(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (pid === undefined || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
      if (err) proc.kill(signal);
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    proc.kill(signal);
  }
}
