// イベントループの止まりの見張り（AP-1G11）。
// stats の eventLoop.maxMs は「どこかで止まった」ことしか分からないので、止まったときに WARN を 1 行書き、
// その間に始まった処理の名前（markWork で残した印）・CPU 時間・GC の時間を添える。
// - CPU 時間が止まりとほぼ同じなら、JS の計算か同期の処理（SQLite など）で止まっている
// - CPU 時間がほとんど無ければ、同期の I/O の待ち・ページの読み戻し・PC の一時停止など、計算以外で止まっている
// 印の名前には ID・本文を入れない（形だけ。例: `HTTP GET /api/sessions/:id`、`DB overviewEvents`）。
import diagnostics from 'node:diagnostics_channel';
import { PerformanceObserver } from 'node:perf_hooks';

/** これより長くかかった同期の処理（DB の文など）は、それだけで WARN を書く */
export const SLOW_SYNC_MS = 200;
/** 見張りの間隔と、止まりとみなす遅れ */
const TICK_MS = 100;
export const STALL_MS = 500;
const RING = 64;
/** 1 時間に書く止まりの WARN の上限（おかしなときにログが溢れないように） */
const MAX_WARN_PER_HOUR = 60;

interface Mark {
  at: number;
  label: string;
  /** 測った処理なら、かかった時間 */
  ms?: number;
}

const ring: Mark[] = [];
let ringPos = 0;
let clock: () => number = () => performance.now();

/** 処理を始めた印を残す（止まりの WARN に、止まっていた間に始まったものとして出る） */
export function markWork(label: string, ms?: number): void {
  const m: Mark = { at: clock() - (ms ?? 0), label, ...(ms === undefined ? {} : { ms }) };
  if (ring.length < RING) ring.push(m);
  else ring[ringPos] = m;
  ringPos = (ringPos + 1) % RING;
}

/** 同期の処理を測る。SLOW_SYNC_MS 以上かかったら WARN を書き、印にも残す */
export function timeSync<T>(label: string, fn: () => T, detail?: () => string): T {
  const start = clock();
  try {
    return fn();
  } finally {
    noteSync(label, clock() - start, detail);
  }
}

/** 測り終えた同期の処理を記録する（timeSync を使えないジェネレーターなど） */
export function noteSync(label: string, ms: number, detail?: () => string): void {
  if (ms < SLOW_SYNC_MS) return;
  markWork(label, ms);
  let extra = '';
  try {
    extra = detail?.() ?? '';
  } catch {
    /* 付帯情報が取れなくても書く */
  }
  console.warn(`[hub] 遅い同期処理: ${label} ${Math.round(ms)}ms${extra ? `（${extra}）` : ''}`);
}

/** from〜to（clock の値）の間に始まった印を、古い順に返す */
export function marksBetween(from: number, to: number): Mark[] {
  const all = ring.length < RING ? ring.slice() : [...ring.slice(ringPos), ...ring.slice(0, ringPos)];
  return all.filter((m) => m.at >= from && m.at <= to).sort((a, b) => a.at - b.at);
}

/** 止まりの WARN の文（テストのために分けてある） */
export function describeStall(s: { gapMs: number; cpuMs: number; gcMs: number; wallMs: number; marks: Mark[]; start: number }): string {
  const parts = [`CPU ${Math.round(s.cpuMs)}ms`];
  if (s.gcMs > 0) parts.push(`GC ${Math.round(s.gcMs)}ms`);
  // 実時間（Date）と単調な時計がずれていれば、PC の一時停止や時計の調整
  if (Math.abs(s.wallMs - s.gapMs) > 1000) parts.push(`実時間 ${Math.round(s.wallMs)}ms`);
  const shown = s.marks.slice(-8).map((m) => `${m.label}${m.ms === undefined ? '' : ` ${Math.round(m.ms)}ms`} @${Math.round(m.at - s.start)}ms`);
  if (s.marks.length > 8) shown.unshift(`ほか ${s.marks.length - 8} 件`);
  parts.push(`この間に始まった処理: ${shown.length ? shown.join('・') : '（記録なし）'}`);
  return `[hub] イベントループが止まりました: ${Math.round(s.gapMs)}ms（${parts.join('、')}）`;
}

export interface StallWatchOptions {
  tickMs?: number;
  stallMs?: number;
  clock?: () => number;
  /** 既定は console.warn */
  warn?: (line: string) => void;
}

/** 見張りを始める。戻り値は止める関数 */
export function startStallWatch(opts: StallWatchOptions = {}): () => void {
  const tick = opts.tickMs ?? TICK_MS;
  const limit = opts.stallMs ?? STALL_MS;
  if (opts.clock) clock = opts.clock;
  const warn = opts.warn ?? ((l: string) => console.warn(l));
  let last = clock();
  let lastWall = Date.now();
  let lastCpu = process.cpuUsage();
  let gcMs = 0;
  let warned = 0;
  let window = Date.now();

  const gc = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      gcMs += e.duration;
      if (e.duration >= SLOW_SYNC_MS) markWork('GC', e.duration);
    }
  });
  try {
    gc.observe({ entryTypes: ['gc'] });
  } catch {
    /* GC を見られない環境でも見張りは続ける */
  }

  // コードに印を入れていない処理も拾う（子プロセスの起動・外への fetch）
  const onChild = (msg: unknown) => {
    const p = (msg as { process?: { spawnfile?: string } }).process;
    markWork(`子プロセスの起動 ${baseName(p?.spawnfile)}`);
  };
  const onFetch = (msg: unknown) => {
    const r = (msg as { request?: { method?: string; origin?: string } }).request;
    markWork(`fetch ${r?.method ?? ''} ${r?.origin ?? ''}`.trim());
  };
  diagnostics.subscribe('child_process', onChild);
  diagnostics.subscribe('undici:request:create', onFetch);

  const timer = setInterval(() => {
    const now = clock();
    const wall = Date.now();
    const cpu = process.cpuUsage(lastCpu);
    const gap = now - last - tick;
    if (gap >= limit) {
      if (wall - window > 60 * 60 * 1000) {
        window = wall;
        warned = 0;
      }
      if (warned++ < MAX_WARN_PER_HOUR) {
        warn(describeStall({ gapMs: gap, cpuMs: (cpu.user + cpu.system) / 1000, gcMs, wallMs: wall - lastWall - tick, marks: marksBetween(last, now), start: last }));
      }
    }
    last = now;
    lastWall = wall;
    lastCpu = process.cpuUsage();
    gcMs = 0;
  }, tick);
  timer.unref();

  return () => {
    clearInterval(timer);
    gc.disconnect();
    diagnostics.unsubscribe('child_process', onChild);
    diagnostics.unsubscribe('undici:request:create', onFetch);
  };
}

function baseName(file: string | undefined): string {
  if (!file) return '';
  return file.split(/[\\/]/).pop() ?? '';
}
