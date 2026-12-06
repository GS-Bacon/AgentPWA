// 全部の読み直しをまとめる。aidb の変更の通知が続けて届いても、少し待って 1 回にし、
// 画面が隠れている（document.hidden）あいだは読まずに覚えておき、見えたときに 1 回だけ読む。

export interface ReloadScheduler {
  /** 読み直しを頼む（まとめて後で 1 回） */
  request(): void;
  /** 頼んだ読み直しを取り消す（画面を閉じたとき） */
  dispose(): void;
}

export function createReloadScheduler(run: () => void, opts: { delayMs?: number; doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> } = {}): ReloadScheduler {
  const delay = opts.delayMs ?? 500;
  const doc = opts.doc ?? (typeof document !== 'undefined' ? document : undefined);
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 隠れているあいだに頼まれた */
  let dirty = false;

  const fire = () => {
    timer = null;
    if (doc?.hidden) {
      dirty = true;
      return;
    }
    run();
  };
  const onVisible = () => {
    if (doc?.hidden || !dirty) return;
    dirty = false;
    if (!timer) timer = setTimeout(fire, 0);
  };
  doc?.addEventListener('visibilitychange', onVisible);

  return {
    request() {
      if (doc?.hidden) {
        dirty = true;
        return;
      }
      // 最初に頼まれてから delay 後に 1 回（通知が続いても、待ち続けないように延ばさない）
      if (!timer) timer = setTimeout(fire, delay);
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = null;
      dirty = false;
      doc?.removeEventListener('visibilitychange', onVisible);
    },
  };
}
