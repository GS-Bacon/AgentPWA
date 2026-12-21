// Hub 側から Runner につなぐ。通り道（このPCの口に直接 / ssh の標準入出力）が切れたら、間をあけてつなぎ直し、
// 通し番号の続きから送り直す。CLI のプロセスは、子プロセスと同じ形（RunnerProcess）で返す。
import { spawn as spawnChild } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { onLines, ReliableLink } from './link.ts';
import {
  RUNNER_PROTOCOL,
  type ClientHello,
  type ClientMsg,
  type RunnerHello,
  type RunnerMsg,
  type RunnerOp,
  type RunnerOps,
  type RunnerOs,
  type Sequenced,
  type SpawnArgs,
} from './protocol.ts';

/** Runner への通り道 */
export interface Transport {
  input: Readable;
  output: Writable;
  close(): void;
  /** 切れたら解決する */
  closed: Promise<void>;
}

export type TransportFactory = () => Promise<Transport>;

/** このPCの Runner の口（ソケット・名前付きパイプ）に直接つなぐ */
export function socketTransport(socketPath: string): TransportFactory {
  return () =>
    new Promise<Transport>((resolve, reject) => {
      const sock = net.connect(socketPath);
      const closed = new Promise<void>((r) => sock.once('close', () => r()));
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.off('error', reject);
        sock.on('error', () => {});
        resolve({ input: sock, output: sock, close: () => sock.destroy(), closed });
      });
    });
}

/** コマンド（`ssh -T <host> -- agentpwa-runner attach` など）の標準入出力を通り道にする */
export function commandTransport(command: string, args: string[], onStderr?: (text: string) => void): TransportFactory {
  return () =>
    new Promise<Transport>((resolve, reject) => {
      const child = spawnChild(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const closed = new Promise<void>((r) => child.once('close', () => r()));
      child.stdin.on('error', () => {});
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => onStderr?.(d));
      child.once('error', reject);
      child.once('spawn', () => {
        child.off('error', reject);
        child.on('error', () => {});
        resolve({ input: child.stdout, output: child.stdin, close: () => child.kill(), closed });
      });
    });
}

/** Hub の API の中継で届いたリクエスト（SSH 先の CLI から） */
export interface RelayedRequest {
  sessionId?: string;
  method: string;
  path: string;
  contentType?: string;
  body: string;
}

export interface RelayedResponse {
  status: number;
  contentType?: string;
  body: string;
}

export interface RunnerClientOptions {
  transport: TransportFactory;
  /** Hub の API の中継で届いたリクエストを扱う（省略時は 503 を返す） */
  onHttp?: (req: RelayedRequest) => Promise<RelayedResponse>;
  /** 合言葉。通り道が自分で送るとき（attach）は省く */
  token?: () => string | null;
  /** つなぎ直すまでの間（ミリ秒）。最後の値を繰り返す */
  backoffMs?: number[];
  pingIntervalMs?: number;
  /** 何も届かなければ切れたとみなす時間 */
  deadAfterMs?: number;
  /** hello の返事を待つ時間 */
  helloTimeoutMs?: number;
  log?: (msg: string) => void;
}

type ClientState = 'idle' | 'connecting' | 'ready' | 'closed';

/** Runner で動く CLI。child_process の子プロセスと同じように使える */
export class RunnerProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  exited = false;

  constructor(
    private readonly client: RunnerClient,
    readonly ch: number,
  ) {
    super();
    const decoder = new StringDecoder('utf8');
    this.stdin = new Writable({
      decodeStrings: false,
      write: (chunk: string | Buffer, _enc, cb) => {
        const d = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        if (d && !this.exited) client.sendMsg({ t: 'in', ch, d });
        cb();
      },
      final: (cb) => {
        if (!this.exited) client.sendMsg({ t: 'eof', ch });
        cb();
      },
    });
    this.stdin.on('error', () => {});
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.exited) return false;
    this.client.sendMsg({ t: 'kill', ch: this.ch, ...(signal !== undefined ? { sig: signal } : {}) });
    return true;
  }

  /** @internal Runner から終了が届いた */
  finish(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code ?? (signal ? null : -1);
    this.stdout.end();
    this.stderr.end();
    // 子プロセスと同じく、出力を読み終える機会を与えてから exit を出す
    // close も出す（Codex の Driver などは close で終わりを見る）
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }
}

export class RunnerClient extends EventEmitter {
  private state: ClientState = 'idle';
  private transport: Transport | null = null;
  private link = new ReliableLink<ClientMsg>();
  private instance: string | undefined;
  private runnerOs: RunnerOs | undefined;
  private runnerVersion: string | undefined;
  private runnerHome: string | undefined;
  private runnerTmp: string | undefined;
  private channels = new Map<number, RunnerProcess>();
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextCh = 0;
  private nextReq = 0;
  private attempt = 0;
  /** つなぎ始めてからつながるまでに試した回数（つながったら 0） */
  private tries = 0;
  /** つながらない理由をもう記録した（つながるまで同じ記録を繰り返さない。AP-PF8X） */
  private quiet = false;
  /** つながらなくなった時刻（つながったら undefined） */
  private downSince: number | undefined;
  private retryTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastRx = 0;
  private readonly log: (msg: string) => void;

  constructor(private readonly options: RunnerClientOptions) {
    super();
    this.log = options.log ?? (() => {});
  }

  /** Runner とつながっていて、CLI を起動できるか */
  get ready(): boolean {
    return this.state === 'ready';
  }

  get os(): RunnerOs | undefined {
    return this.runnerOs;
  }

  get version(): string | undefined {
    return this.runnerVersion;
  }

  /** Runner のマシンのホームフォルダ（つながったことがなければ undefined） */
  get homeDir(): string | undefined {
    return this.runnerHome;
  }

  /** Runner のマシンの一時フォルダ（つながったことがなければ undefined） */
  get tmpDir(): string | undefined {
    return this.runnerTmp;
  }

  /** いまの状態（画面の「● 接続中」などに使う） */
  get status(): 'connecting' | 'ready' | 'closed' | 'idle' {
    return this.state;
  }

  /** つなぎ始める（切れたらつなぎ直し続ける） */
  start(): void {
    if (this.state !== 'idle') return;
    this.state = 'connecting';
    void this.connect();
  }

  /** つながるまで待つ。時間内につながらなければ false */
  waitReady(timeoutMs: number): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off('ready', onReady);
        resolve(false);
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.once('ready', onReady);
    });
  }

  /** 止める。動いている CLI は失ったものとして扱う（Runner 側では、次の Hub がつないだときに終わらせる） */
  close(): void {
    if ((this.state as ClientState) === 'closed') return;
    this.state = 'closed';
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.link.detach();
    this.transport?.close();
    this.transport = null;
    this.loseAll('Runner とのつながりを閉じました');
  }

  /**
   * つなぎ直しを待っていれば、待たずに今つなぐ（新しいセッションの作成・フォルダの参照のとき。
   * つながらない状態が続くと間が数分まで延びるので、使おうとしたときはすぐ試す）。
   * つないでいる途中・つながっているときは何もしない
   */
  retryNow(): void {
    if (this.state !== 'connecting' || !this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    void this.connect();
  }

  /** 試験用: 通り道だけを切る（つなぎ直しを確かめる） */
  dropTransport(): void {
    this.transport?.close();
  }

  request<K extends RunnerOp>(op: K, args: RunnerOps[K]['args']): Promise<RunnerOps[K]['value']> {
    const id = ++this.nextReq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.link.send({ t: 'req', id, op, args });
    });
  }

  /** CLI を起動する。つながっていないときに呼んでも、つながったときに起動する */
  spawn(spec: Omit<SpawnArgs, 'ch'>): RunnerProcess {
    const ch = ++this.nextCh;
    const proc = new RunnerProcess(this, ch);
    this.channels.set(ch, proc);
    this.request('spawn', { ...spec, ch }).then(
      (v) => {
        proc.pid = v.pid;
      },
      (e: Error) => {
        if (proc.exited) return;
        proc.emit('error', e);
        this.channels.delete(ch);
        proc.finish(null, null);
      },
    );
    return proc;
  }

  /** @internal */
  sendMsg(msg: ClientMsg): void {
    this.link.send(msg);
  }

  private scheduleRetry(): void {
    if ((this.state as ClientState) === 'closed') return;
    this.downSince ??= Date.now();
    const list = this.options.backoffMs ?? [1000, 2000, 5000, 10_000, 30_000];
    const ms = list[Math.min(this.attempt, list.length - 1)]!;
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, ms);
    this.retryTimer.unref?.();
  }

  /** つながらない理由を記録する。つながるまでは最初の 1 回だけ（相手が止まっていると、つなぎ直しのたびに同じことが起きるため） */
  private logFailure(msg: string): void {
    if (this.quiet) return;
    this.quiet = true;
    this.log(msg);
  }

  private async connect(): Promise<void> {
    if ((this.state as ClientState) === 'closed') return;
    this.tries++;
    let t: Transport;
    try {
      t = await this.options.transport();
    } catch (e) {
      this.logFailure(`Runner につなげません: ${(e as Error).message}`);
      this.scheduleRetry();
      return;
    }
    if ((this.state as ClientState) === 'closed') {
      t.close();
      return;
    }
    this.transport = t;
    const write = (line: string) => {
      if (this.transport === t && t.output.writable) t.output.write(line + '\n');
    };
    let gotHello = false;
    const helloTimer = setTimeout(() => {
      if (!gotHello) {
        // 相手が止まっていると毎回ここに来る。続くあいだは最初の 1 回だけ記録する
        this.logFailure('Runner から hello が届かないため、つなぎ直します（以後はつながるまで記録しない）');
        t.close();
      }
    }, this.options.helloTimeoutMs ?? 10_000);

    void t.closed.then(() => {
      clearTimeout(helloTimer);
      if (this.transport !== t) return;
      this.transport = null;
      this.link.detach();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if ((this.state as ClientState) === 'closed') return;
      const wasReady = this.state === 'ready';
      this.state = 'connecting';
      if (wasReady) {
        this.log('Runner から切れました。つなぎ直します');
        this.emit('disconnected');
      }
      this.scheduleRetry();
    });

    onLines(t.input, (line) => {
      this.lastRx = Date.now();
      let f: Record<string, unknown>;
      try {
        f = JSON.parse(line);
      } catch {
        return;
      }
      try {
        if (!gotHello) {
          if (f.t === 'fatal') {
            this.logFailure(`Runner につなげません: ${String(f.message)}`);
            t.close();
            return;
          }
          if (f.t !== 'hello') return;
          gotHello = true;
          clearTimeout(helloTimer);
          this.onHello(f as unknown as RunnerHello, write, t);
          return;
        }
        this.onFrame(f);
      } catch (e) {
        this.log(`Runner からの枠を扱えませんでした: ${(e as Error).message}`);
        t.close();
      }
    });

    const token = this.options.token?.();
    if (this.options.token && !token) {
      this.logFailure('Runner の合言葉のファイルがありません（Runner を一度起動すると作られます）');
      t.close();
      return;
    }
    if (token) write(JSON.stringify({ t: 'auth', token }));
    const hello: ClientHello = { t: 'hello', v: RUNNER_PROTOCOL, fresh: this.instance === undefined, recv: this.link.inRecv };
    if (this.instance) hello.instance = this.instance;
    write(JSON.stringify(hello));
  }

  private onHello(h: RunnerHello, write: (line: string) => void, t: Transport): void {
    if (h.v !== RUNNER_PROTOCOL) {
      this.logFailure(`Runner の版が合いません（Runner ${h.v}、Hub ${RUNNER_PROTOCOL}）`);
      t.close();
      return;
    }
    const fresh = this.instance === undefined;
    if (!fresh && (h.reset || h.instance !== this.instance)) {
      // Runner が起動し直したか、Runner が続きから送れない
      this.loseAll('Runner が起動し直したため、CLI の状態が分からなくなりました');
      this.link.reset();
    } else if (!fresh && !this.link.canResume(h.recv)) {
      // こちらの控えが足りない。次は最初から（Runner に前の CLI を終わらせてもらう）
      this.loseAll('Runner への送り直しができないため、CLI の状態が分からなくなりました');
      this.link.reset();
      this.instance = undefined;
      t.close();
      return;
    }
    this.instance = h.instance;
    this.runnerOs = h.os;
    this.runnerVersion = h.version;
    this.runnerHome = h.homeDir;
    this.runnerTmp = h.tmpDir;
    this.link.attach(write, h.recv);
    this.state = 'ready';
    const tries = this.tries;
    const down = this.downSince;
    this.attempt = 0;
    this.tries = 0;
    this.quiet = false;
    this.downSince = undefined;
    this.lastRx = Date.now();
    const interval = this.options.pingIntervalMs ?? 15_000;
    const deadAfter = this.options.deadAfterMs ?? 45_000;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastRx > deadAfter) {
        this.log('Runner から応答が無いため、つなぎ直します');
        t.close();
        return;
      }
      write(JSON.stringify({ t: 'ping' }));
    }, interval);
    this.pingTimer.unref?.();
    const again = tries > 1 && down !== undefined ? `。${tries} 回目でつながった（${formatDuration(Date.now() - down)} 止まっていた）` : '';
    this.log(`Runner とつながりました（${h.os}、Runner ${h.version}${again}）`);
    this.emit('ready');
  }

  private onFrame(f: Record<string, unknown>): void {
    switch (f.t) {
      case 'pong':
      case 'ping':
        return;
      case 'ack':
        this.link.ack(Number(f.a) || 0);
        return;
    }
    const msg = f as unknown as RunnerMsg & Sequenced;
    if (typeof msg.s !== 'number') return;
    if (!this.link.receive(msg)) return;
    switch (msg.t) {
      case 'res': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(Object.assign(new Error(msg.error), msg.code ? { code: msg.code } : {}));
        return;
      }
      case 'http': {
        const handler = this.options.onHttp;
        const req = { sessionId: msg.sessionId, method: msg.method, path: msg.path, contentType: msg.contentType, body: msg.body };
        void (handler ? handler(req) : Promise.resolve<RelayedResponse>({ status: 503, body: 'この Hub は中継を受け付けていません' }))
          .catch((e: Error): RelayedResponse => ({ status: 502, body: e.message }))
          .then((r) => this.link.send({ t: 'httpres', id: msg.id, status: r.status, ...(r.contentType ? { contentType: r.contentType } : {}), body: r.body }));
        return;
      }
      case 'out':
        this.channels.get(msg.ch)?.stdout.write(msg.d);
        return;
      case 'err':
        this.channels.get(msg.ch)?.stderr.write(msg.d);
        return;
      case 'perr':
        this.channels.get(msg.ch)?.emit('error', new Error(msg.message));
        return;
      case 'exit': {
        const proc = this.channels.get(msg.ch);
        this.channels.delete(msg.ch);
        proc?.finish(msg.code, msg.signal);
        return;
      }
    }
  }

  /** 動いている CLI と、返事を待っている要求を、すべて失ったものとして扱う */
  private loseAll(reason: string): void {
    for (const proc of this.channels.values()) {
      if (proc.exited) continue;
      proc.stderr.write(`${reason}\n`);
      proc.finish(null, null);
    }
    this.channels.clear();
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
  }
}

/** 止まっていた時間を「3 分 20 秒」のように */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h} 時間 ${m} 分`;
  if (m) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}
