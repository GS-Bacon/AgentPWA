// このPCの Runner を通す起動役を用意する（設定ファイルの localRunner が true のときだけ）。
// docs/architecture.md の 6.4「同じPCでの Runner」。今の環境を壊さないよう、どこで失敗しても直接起動に戻る。
// 直接起動に戻っている間は、設定タブの「マシン」（/api/info の localRunner）に示し、長く続けばログに WARN を 1 回出す。
import { EventEmitter } from 'node:events';
import { createLocalLauncher, type ProcessLauncher } from '@agentpwa/driver-claude';
import type * as RunnerModule from '@agentpwa/runner';
import type { LocalRunnerStatus } from './api.ts';

export interface LocalRunner {
  launcher: ProcessLauncher;
  /** 接続中のローカル Runner だけを計測する。 */
  memoryPid(): number | undefined;
  /** いまの接続状態（/api/info の localRunner） */
  status(): LocalRunnerStatus;
  /** 接続状態が変わったら呼ぶ（画面の info を送り直すのに使う）。外す関数を返す */
  onChange(fn: () => void): () => void;
  close(): void;
}

/** Hub の起動時に、Runner につながるのを待つ時間（ミリ秒）。つながらなくても、その後も裏でつなぎ直し続ける */
const INITIAL_WAIT_MS = 3000;
/** Runner につながらない状態がこれだけ続いたら、ログに WARN を 1 回出す（つながるたびに数え直す） */
export const WARN_AFTER_MS = 2 * 60_000;

/** 見張る相手（RunnerClient のうち使うところだけ。テストで差し替える） */
export interface WatchedClient {
  readonly ready: boolean;
  readonly version: string | undefined;
  on(event: 'ready' | 'disconnected', fn: () => void): unknown;
  off(event: 'ready' | 'disconnected', fn: () => void): unknown;
}

/**
 * このPCの Runner との接続を見張る。つながっていない間は「直接起動中」として、最後に分かった問題を覚える。
 * つながらない状態が warnAfterMs 続いたら、つながらない間に 1 回だけ WARN を出す
 */
export class LocalRunnerWatch extends EventEmitter {
  private lastError: string | undefined;
  private downSince: number;
  private warnTimer: NodeJS.Timeout | null = null;
  private readonly onReady = () => this.changed();
  private readonly onDown = () => this.changed();

  constructor(
    private readonly client: WatchedClient,
    private readonly opts: { socketPath: string; warn?: (msg: string) => void; warnAfterMs?: number; now?: () => number } = { socketPath: '' },
  ) {
    super();
    this.downSince = this.now();
    client.on('ready', this.onReady);
    client.on('disconnected', this.onDown);
    this.armWarn();
  }

  /** Runner のクライアントのログの 1 行を受け取る（つながらない理由を画面に出すため） */
  noteLog(msg: string): void {
    if (this.client.ready || /とつながりました/.test(msg)) return;
    if (msg === this.lastError) return;
    this.lastError = msg;
    this.emit('change');
  }

  status(): LocalRunnerStatus {
    if (this.client.ready) return { state: 'ready', ...(this.client.version ? { runnerVersion: this.client.version } : {}) };
    return { state: 'fallback', since: this.downSince, ...(this.lastError ? { error: this.lastError } : {}) };
  }

  close(): void {
    this.client.off('ready', this.onReady);
    this.client.off('disconnected', this.onDown);
    if (this.warnTimer) clearTimeout(this.warnTimer);
    this.warnTimer = null;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private changed(): void {
    if (this.client.ready) {
      this.lastError = undefined;
      if (this.warnTimer) clearTimeout(this.warnTimer);
      this.warnTimer = null;
    } else {
      this.downSince = this.now();
      this.armWarn();
    }
    this.emit('change');
  }

  private armWarn(): void {
    if (this.warnTimer || this.client.ready) return;
    const ms = this.opts.warnAfterMs ?? WARN_AFTER_MS;
    this.warnTimer = setTimeout(() => {
      this.warnTimer = null;
      if (this.client.ready) return;
      const warn = this.opts.warn ?? ((m: string) => console.warn(`[hub] ${m}`));
      warn(
        `設定は localRunner: true ですが、このPCの Runner（${this.opts.socketPath}）に ${Math.round(ms / 60_000)} 分以上つながっていません。` +
          `CLI は直接起動しています（Runner が動いているか、ログオン時のタスクを確かめてください）` +
          (this.lastError ? `: ${this.lastError}` : ''),
      );
    }, ms);
    this.warnTimer.unref?.();
  }
}

export async function setupLocalRunner(log: (msg: string) => void = (m) => console.log(`[hub] ${m}`)): Promise<LocalRunner | null> {
  let mod: typeof RunnerModule;
  try {
    // Runner のパッケージが無い環境（依存を入れ直していない作業フォルダなど）でも Hub が起動するよう、動的に読む
    mod = await import('@agentpwa/runner');
  } catch (e) {
    log(`Runner のパッケージを読み込めないため、CLI を直接起動します: ${(e as Error).message}`);
    return null;
  }
  const socketPath = mod.defaultSocketPath();
  let watch: LocalRunnerWatch | null = null;
  const client = new mod.RunnerClient({
    transport: mod.socketTransport(socketPath),
    token: () => mod.readToken(),
    log: (m) => {
      log(`Runner: ${m}`);
      watch?.noteLog(m);
    },
  });
  watch = new LocalRunnerWatch(client, { socketPath });
  let pid: number | undefined;
  let generation = 0;
  client.on('disconnected', () => { generation++; pid = undefined; });
  client.on('ready', () => {
    const current = ++generation;
    pid = undefined;
    void client.request('info', {}).then(info => {
      if (current === generation && client.ready && Number.isSafeInteger(info.pid) && info.pid > 0) pid = info.pid;
    }).catch(() => { /* 計測できなくても起動には影響させない */ });
  });
  client.start();
  const ok = await client.waitReady(INITIAL_WAIT_MS);
  if (!ok) log(`このPCの Runner（${socketPath}）にまだつながりません。つながるまでは CLI を直接起動します`);
  const launcher = mod.createLocalRunnerLauncher(client, { fallback: createLocalLauncher(), log: (m) => log(m) });
  const w = watch;
  return {
    launcher,
    memoryPid: () => client.ready ? pid : undefined,
    status: () => w.status(),
    onChange: (fn) => {
      w.on('change', fn);
      return () => w.off('change', fn);
    },
    close: () => {
      w.close();
      client.close();
    },
  };
}
