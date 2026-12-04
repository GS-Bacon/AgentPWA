// ブラウザで起きたエラーと表示の速さを Hub に送る（POST /api/client-log）。
// Hub は dataDir/logs/client-*.jsonl に書き、夜の自動作業（scripts/nightly）が不具合と性能の手がかりとして集計する。
// 送るのはエラーの文・スタック・時間だけ。会話の中身は送らない。

/** 1 回の読み込みで送る上限（同じエラーが繰り返しても溢れないように） */
const MAX_PER_LOAD = 30;
let sent = 0;
const seen = new Set<string>();

/** この画面の Web のビルドの印（読み込んだ assets の JS のファイル名）。Hub の /api/info の webBuild と同じ取り方 */
export function webBuild(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const src = document.querySelector<HTMLScriptElement>('script[src*="/assets/"]')?.src;
  return src ? src.slice(src.lastIndexOf('/') + 1) : undefined;
}

function screenDetail(): string {
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches;
  return `${window.innerWidth}x${window.innerHeight}${standalone ? ' pwa' : ''}`;
}

function post(body: Record<string, unknown>): void {
  if (sent >= MAX_PER_LOAD) return;
  sent++;
  try {
    void fetch('/api/client-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, build: webBuild() }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* 送れなくても画面には影響させない */
  }
}

/** エラーを 1 件送る（同じ文は 1 回の読み込みで 1 回だけ） */
export function logClientError(message: string, stack?: string, detail?: string): void {
  const key = `${detail ?? ''}|${message}`;
  if (seen.has(key)) return;
  seen.add(key);
  post({ kind: 'error', message, stack, detail: detail ?? screenDetail() });
}

/** 時間を 1 件送る（name: load・ws_hello・ws_reconnect など） */
export function logClientPerf(name: string, ms: number, detail?: string): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  post({ kind: 'perf', message: name, ms, detail: detail ?? screenDetail() });
}

export function installClientLog(): void {
  window.addEventListener('error', (ev) => {
    const err = ev.error as Error | undefined;
    logClientError(err?.message ?? ev.message ?? 'error', err?.stack ?? (ev.filename ? `${ev.filename}:${ev.lineno}:${ev.colno}` : undefined));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason as Error | string | undefined;
    if (r instanceof Error) logClientError(r.message, r.stack, `unhandledrejection ${screenDetail()}`);
    else logClientError(String(r), undefined, `unhandledrejection ${screenDetail()}`);
  });
  // 読み込みの速さ（読み込みが済んで、load の処理が終わってから測る）
  window.addEventListener('load', () => {
    setTimeout(() => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      if (!nav) return;
      logClientPerf('dom_content_loaded', nav.domContentLoadedEventEnd);
      logClientPerf('load', nav.loadEventEnd);
    }, 0);
  });
}
