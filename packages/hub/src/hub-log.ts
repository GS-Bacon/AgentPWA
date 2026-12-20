// Hub の常設ログ。夜の自動作業（scripts/nightly）が、不具合と性能の手がかりとして集計する。
// - hub-YYYY-MM-DD.log: console の出力（警告・例外を含む）に時刻を付けて写す
// - stats-YYYY-MM-DD.jsonl: API の応答時間と、プロセスの状態（メモリ・イベントループの遅れ）を 1 時間ごとにまとめる
// - client-YYYY-MM-DD.jsonl: ブラウザから届いたエラーと表示の速さ（POST /api/client-log）
// 置き場所は dataDir/logs。日付はこの PC の日付で、keepDays 日より古いファイルは消す。
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { safeDiagnostic } from './redact.ts';
import { format } from 'node:util';

const DAY_MS = 24 * 60 * 60 * 1000;
/** これより遅い応答はログにも 1 行書く */
export const SLOW_MS = 1000;
/** ブラウザからのログを受け付ける上限（1 時間あたり。おかしなループで溢れないように） */
const CLIENT_LOG_PER_HOUR = 300;
const MAX_TEXT = 2000;
/** count() の種類の上限（1 時間あたり。超えた分は「(その他)」にまとめる） */
const MAX_COUNT_KEYS = 100;

/**
 * 1 つの API の中の段ごとの時間を計る。合計が SLOW_MS 以上なら、内訳を 1 行書く
 * （遅い応答の WARN だけでは、どの段が遅いのか分からないため）。段の名前には ID や本文を入れない。
 */
export class StepTimer {
  private readonly start: number;
  private last: number;
  private readonly steps: [string, number][] = [];
  private warned = false;

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.start = this.last = clock();
  }

  /** 前の lap（または作ったとき）からの時間を、name の段として記録する */
  lap(name: string): void {
    const now = this.clock();
    this.steps.push([name, now - this.last]);
    this.last = now;
  }

  /** ここまでの合計（ミリ秒） */
  total(): number {
    return this.last - this.start;
  }

  /** 内訳の文（例: 「認証 12ms・Driver の起動 1500ms」） */
  describe(): string {
    return this.steps.map(([n, ms]) => `${n} ${Math.round(ms)}ms`).join('・');
  }

  /** 合計が SLOW_MS 以上なら、内訳を WARN で 1 行書く（1 回だけ） */
  warnIfSlow(label: string): void {
    if (this.warned || this.total() < SLOW_MS) return;
    this.warned = true;
    console.warn(`[hub] 遅い処理の内訳: ${label} ${Math.round(this.total())}ms（${this.describe()}）`);
  }
}

function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface RouteStat {
  method: string;
  route: string;
  count: number;
  /** 5xx の数 */
  errors: number;
  /** 4xx の数 */
  clientErrors: number;
  totalMs: number;
  maxMs: number;
  /** SLOW_MS 以上かかった数 */
  slow: number;
}

/** ブラウザから届く 1 件（形は packages/web/src/lib/clientLog.ts） */
export interface ClientLogEntry {
  kind: 'error' | 'perf';
  /** error: エラーの文。perf: 測ったものの名前（load・ws_connect など） */
  message: string;
  stack?: string;
  /** perf の値（ミリ秒） */
  ms?: number;
  /** 画面の種類（phone / desktop）など、短い付帯情報 */
  detail?: string;
  /** Web の版（assets の名前） */
  build?: string;
}

export class HubLog {
  private routes = new Map<string, RouteStat>();
  private counts = new Map<string, number>();
  private loop = monitorEventLoopDelay({ resolution: 20 });
  private flushTimer: NodeJS.Timeout | undefined;
  private periodStart = Date.now();
  private clientCount = 0;
  private clientWindow = Date.now();
  private lastPruneDay = '';
  private restoreConsole: (() => void) | undefined;
  private onCrash: ((err: Error, origin: string) => void) | undefined;

  constructor(
    readonly dir: string,
    private readonly opts: { keepDays?: number; flushMs?: number; extra?: () => Record<string, unknown> } = {},
  ) {
    fs.mkdirSync(dir, { recursive: true });
    this.prune();
  }

  /** console の出力をファイルにも写し、落ちる直前の例外を書き残し、1 時間ごとの集計を始める */
  start(): this {
    const levels = ['log', 'info', 'warn', 'error'] as const;
    const originals = levels.map((l) => console[l]);
    levels.forEach((level, i) => {
      const orig = originals[i]!;
      console[level] = (...args: unknown[]) => {
        const safe = safeDiagnostic(format(...args));
        orig.call(console, '%s', safe);
        this.write('hub', `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${safe}\n`);
      };
    });
    this.restoreConsole = () => levels.forEach((l, i) => (console[l] = originals[i]!));
    // uncaughtExceptionMonitor は既定の動き（表示して終了）を変えずに、終了の前に書き残すだけ
    this.onCrash = (err, origin) => this.write('hub', `${new Date().toISOString()} FATAL ${origin}: ${safeDiagnostic(err?.stack ?? String(err))}\n`);
    process.on('uncaughtExceptionMonitor', this.onCrash);
    this.loop.enable();
    this.flushTimer = setInterval(() => this.flush(), this.opts.flushMs ?? 60 * 60 * 1000);
    this.flushTimer.unref();
    return this;
  }

  stop(): void {
    this.flush();
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.loop.disable();
    this.restoreConsole?.();
    if (this.onCrash) process.off('uncaughtExceptionMonitor', this.onCrash);
  }

  /**
   * API の応答を 1 件数える。route はパターン（/api/sessions/:id など。ID や本文は残さない）。
   * detail は遅い応答の 1 行にだけ添える（aidb の中継の操作の種類など。集計の区分は route のまま）
   */
  record(method: string, route: string, status: number, ms: number, detail?: string): void {
    const key = `${method} ${route}`;
    let s = this.routes.get(key);
    if (!s) {
      s = { method, route, count: 0, errors: 0, clientErrors: 0, totalMs: 0, maxMs: 0, slow: 0 };
      this.routes.set(key, s);
    }
    s.count++;
    if (status >= 500) s.errors++;
    else if (status >= 400) s.clientErrors++;
    s.totalMs += ms;
    s.maxMs = Math.max(s.maxMs, ms);
    if (ms >= SLOW_MS) {
      s.slow++;
      // ファイルの配信は大きさしだいで長くかかるので、1 行は書かない（集計には入れる）
      if (!route.startsWith('/files/')) console.warn(`[hub] 遅い応答: ${method} ${route}${detail ? ` [${detail}]` : ''} ${Math.round(ms)}ms（${status}）`);
    }
  }

  /**
   * 出どころを調べるための数を 1 つ足す（1 時間ごとに stats の counts に書いて数え直す）。
   * key には ID・フィルターの値・本文を入れない（形だけ。例: `aidb GET c/<collection> 404`）
   */
  count(key: string, n = 1): void {
    if (!this.counts.has(key) && this.counts.size >= MAX_COUNT_KEYS) key = '(その他)';
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }

  /** ブラウザからの 1 件を書く。形がおかしいものと、上限を超えた分は捨てて false */
  client(raw: unknown, ua?: string): boolean {
    const now = Date.now();
    if (now - this.clientWindow > 60 * 60 * 1000) {
      this.clientWindow = now;
      this.clientCount = 0;
    }
    if (this.clientCount >= CLIENT_LOG_PER_HOUR) return false;
    const e = parseClientLog(raw);
    if (!e) return false;
    this.clientCount++;
    this.write('client', JSON.stringify({ at: new Date(now).toISOString(), ...e, message: safeDiagnostic(e.message), stack: e.stack && safeDiagnostic(e.stack), ua: ua && safeDiagnostic(ua.slice(0, 300)) }) + '\n');
    return true;
  }

  /** ここまでの集計を stats に 1 行書いて、数え直す */
  flush(): void {
    const now = Date.now();
    const mem = process.memoryUsage();
    const ns = (v: number) => Math.round(v / 1e4) / 100; // ナノ秒 → ミリ秒（小数 2 桁）
    let extra: Record<string, unknown> = {};
    try {
      extra = this.opts.extra?.() ?? {};
    } catch {
      /* 付帯情報が取れなくても集計は書く */
    }
    const line = {
      at: new Date(now).toISOString(),
      periodMs: now - this.periodStart,
      rssMb: Math.round(mem.rss / 1048576),
      heapUsedMb: Math.round(mem.heapUsed / 1048576),
      eventLoop: { meanMs: ns(this.loop.mean || 0), p99Ms: ns(this.loop.percentile(99) || 0), maxMs: ns(this.loop.max || 0) },
      routes: [...this.routes.values()].map((s) => ({ ...s, totalMs: Math.round(s.totalMs), maxMs: Math.round(s.maxMs) })),
      ...(this.counts.size ? { counts: Object.fromEntries(this.counts) } : {}),
      ...extra,
    };
    this.write('stats', JSON.stringify(line) + '\n');
    this.routes.clear();
    this.counts.clear();
    this.loop.reset();
    this.periodStart = now;
  }

  private write(kind: 'hub' | 'stats' | 'client', text: string): void {
    const day = localDate();
    if (day !== this.lastPruneDay) this.prune();
    const ext = kind === 'hub' ? 'log' : 'jsonl';
    try {
      fs.appendFileSync(path.join(this.dir, `${kind}-${day}.${ext}`), text);
    } catch {
      /* ログが書けなくても Hub は止めない */
    }
  }

  /** keepDays 日より古いログを消す */
  private prune(): void {
    this.lastPruneDay = localDate();
    const limit = localDate(new Date(Date.now() - (this.opts.keepDays ?? 14) * DAY_MS));
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) {
      const m = /^(hub|stats|client)-(\d{4}-\d{2}-\d{2})\.(log|jsonl)$/.exec(n);
      if (m && m[2]! < limit) fs.rmSync(path.join(this.dir, n), { force: true });
    }
  }
}

/**
 * aidb の中継のサブパスを、数えるための形にする（例: `r/AP-1A2B/history` → `r/:id/history`）。
 * 小文字・数字・_ だけの短い部分（describe・c・コレクションの名前など）は残し、ほかは :id にする
 */
export function aidbPathShape(sub: string): string {
  const parts = sub.split('?')[0]!.split('/').filter(Boolean).slice(0, 4);
  if (parts.length === 0) return '/';
  return parts.map((p) => (/^[a-z][a-z0-9_]{0,39}$/.test(p) ? p : ':id')).join('/');
}

function text(v: unknown, max = MAX_TEXT): string | undefined {
  return typeof v === 'string' && v ? v.slice(0, max) : undefined;
}

export function parseClientLog(raw: unknown): ClientLogEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if (b.kind !== 'error' && b.kind !== 'perf') return null;
  const message = text(b.message, 500);
  if (!message) return null;
  const e: ClientLogEntry = { kind: b.kind, message };
  const stack = text(b.stack);
  if (stack) e.stack = stack;
  if (typeof b.ms === 'number' && Number.isFinite(b.ms) && b.ms >= 0) e.ms = Math.round(b.ms);
  const detail = text(b.detail, 200);
  if (detail) e.detail = detail;
  const build = text(b.build, 100);
  if (build) e.build = build;
  if (e.kind === 'perf' && e.ms === undefined) return null;
  return e;
}
