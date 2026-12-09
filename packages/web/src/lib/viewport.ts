// 画面のキーボードが出ているときも、アプリの枠を「見えている範囲」に合わせる。
//
// iOS（Safari もホーム画面のアプリも）は、キーボードを出しても position: fixed の箱（inset: 0）を縮めない。
// 見えている範囲（visualViewport）だけが狭くなり、下にある入力欄を見せるために見えている範囲を下へずらす。
// そのままだと、
// - 枠の上にある見出しが画面の外へ押し出される
// - ホームバーの分の下の余白（--safe-bottom）がキーボードの上に残り、入力欄の下に空白ができる
// そこで、見えている範囲の位置と高さを CSS の変数に入れ、枠（.vv-frame・.overlay など）をそれに合わせる。
// - --vv-top: 見えている範囲の上端（レイアウトの上端から。fixed の箱の top にそのまま使える）
// - --vv-height: 見えている範囲の高さ
// - --vv-bottom: 見えている範囲の下にあって隠れている高さ（キーボードの分）
// キーボードが出ている間は html に .kb-open を付け、styles.css で --safe-bottom を 0 にする。

/** 見えている範囲がレイアウトの高さよりこれ以上低ければ、画面のキーボードが出ているとみなす（px） */
const KEYBOARD_MIN = 100;

export interface ViewportFrame {
  top: number;
  height: number;
  bottom: number;
  keyboard: boolean;
}

/**
 * 見えている範囲から枠の位置を決める。拡大しているとき（ピンチで拡大）は、枠を見えている範囲に
 * 合わせると拡大した分だけ小さくなってしまうので、null（いつもどおり画面全体）にする。
 */
export function viewportFrame(
  vv: { offsetTop: number; height: number; scale: number },
  layoutHeight: number,
): ViewportFrame | null {
  if (Math.abs(vv.scale - 1) > 0.01) return null;
  const top = Math.max(0, vv.offsetTop);
  const height = Math.min(vv.height, layoutHeight);
  const bottom = Math.max(0, layoutHeight - top - height);
  // iOS は見えている範囲を下へずらすことが多く、そのとき下は隠れない（bottom が 0）。上と下で隠れている分の合計で見る
  return { top, height, bottom, keyboard: layoutHeight - height > KEYBOARD_MIN };
}

let last = '';

function apply(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  // html は height: 100% なので、clientHeight は fixed の箱の基準になるレイアウトの高さ（キーボードでは変わらない）
  const frame = viewportFrame(vv, root.clientHeight);
  const key = frame ? `${frame.top}|${frame.height}|${frame.keyboard}` : '';
  if (key === last) return;
  last = key;
  if (!frame) {
    root.style.removeProperty('--vv-top');
    root.style.removeProperty('--vv-height');
    root.style.removeProperty('--vv-bottom');
    root.classList.remove('kb-open');
    return;
  }
  root.style.setProperty('--vv-top', `${frame.top}px`);
  root.style.setProperty('--vv-height', `${frame.height}px`);
  root.style.setProperty('--vv-bottom', `${frame.bottom}px`);
  root.classList.toggle('kb-open', frame.keyboard);
}

export function installViewport(): void {
  if (typeof window === 'undefined' || !window.visualViewport) return;
  apply();
  window.visualViewport.addEventListener('resize', apply);
  window.visualViewport.addEventListener('scroll', apply);
  window.addEventListener('resize', apply);
}
