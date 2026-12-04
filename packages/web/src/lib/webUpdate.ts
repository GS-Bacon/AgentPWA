// Hub の更新の後、開いたままの画面が古い版の JS で動き続けないようにする。
// Hub は今配っている Web のビルドの印を /api/info（hello・info）の webBuild で知らせる。
// 自分の印（clientLog.ts の webBuild）と違えば、画面に「新しい版があります」を出す（App.tsx の UpdateNotice）。
// 入力中の下書きは drafts.ts が保存するので、読み込み直しても残る。勝手には読み込み直さない。

/** 新しい版があるか。どちらかの印が分からない（開発中の Vite・Web が未ビルド）ときは比べない */
export function isOutdated(own: string | undefined, served: string | undefined): boolean {
  return !!own && !!served && own !== served;
}

/** Service Worker の切り替えを待つ上限 */
const SW_WAIT_MS = 5000;

/**
 * 新しい版で読み込み直す。PWA は Service Worker が覚えた古い index.html を出すことがあるので、
 * 先に Service Worker を更新させ、新しいものが動き出してから読み込み直す
 */
export async function reloadToLatest(): Promise<void> {
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (reg) {
      await reg.update();
      const sw = reg.installing ?? reg.waiting;
      if (sw && sw.state !== 'activated') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SW_WAIT_MS);
          sw.addEventListener('statechange', () => {
            if (sw.state === 'activated' || sw.state === 'redundant') {
              clearTimeout(timer);
              resolve();
            }
          });
        });
      }
    }
  } catch {
    /* Service Worker が使えない・更新に失敗しても、読み込み直しはする */
  }
  location.reload();
}
