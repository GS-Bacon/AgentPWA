// iPhone・iPad のホーム画面のアプリ（PWA）で、画面上端のステータスバーに見出しが潜らないようにする。
//
// iOS / iPadOS 26.1 以降の WebKit には、ホーム画面のアプリで env(safe-area-inset-top) が 0 になる不具合がある
// （WebKit bug 301994。27.2 でも直っていない）。ステータスバーはページの上に描かれ、その下（約 38pt）は
// ぼかし・暗いフェードで覆われる。viewport-fit=cover と black-translucent は正しく付いていても起きるので、
// ユーザーの設定では直らない。そこで次の 2 つを行う。
// 1. --top-floor（styles.css の --safe-top の下限）を決める。env が 0 のときだけ効く
//    - ページが画面の上端まである（ステータスバーがページに重なる）: ステータスバーの高さ分
//    - ページがステータスバーの下から始まる: フェードを避ける分だけ
// 2. 上端に、ほぼ透明な帯（.ios-status-band）を置く。WebKit は上端に「画面幅の 90% 以上・高さ 10px 超」の
//    固定の要素があると、ステータスバーの下をぼかさず、その要素の背景色で塗る（LocalFrameView::fixedContainerEdges）。
//    帯は background-clip: text で何も描かないので、見た目は変わらない。
import { logClientPerf } from './clientLog.ts';

/** iPad のステータスバーの高さ（iPadOS 26 で、時刻と窓のボタンが並ぶ高さ） */
const TABLET_STATUS_BAR = 32;
/** iPhone のステータスバーの高さ（ノッチ・Dynamic Island のある機種のおよその値） */
const PHONE_STATUS_BAR = 50;
/** ページがステータスバーの下から始まるときに、フェードを避ける分 */
const FADE_GAP = 12;

/** iOS / iPadOS のホーム画面のアプリとして開いているか（iPadOS の UA は Mac と同じなので、タッチの点の数も見る） */
export function isIosStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches ?? false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return standalone && ios;
}

/** env(safe-area-inset-top) の値（px）を測る */
function envTop(): number {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;height:env(safe-area-inset-top, 0px)';
  document.body.appendChild(probe);
  const h = probe.getBoundingClientRect().height;
  probe.remove();
  return h;
}

/** 画面の高さ（iOS の screen.width / height は縦向きの値のままなので、いまの向きに直す） */
function screenHeight(): number {
  const { width, height } = window.screen;
  return window.innerWidth > window.innerHeight ? Math.min(width, height) : Math.max(width, height);
}

/** --top-floor の値を決める（env が取れているときは 0） */
export function topFloor(env: number, innerHeight: number, screenH: number, shortSide: number): number {
  if (env > 0) return 0;
  // 窓の表示（Stage Manager など）でページが画面より十分に小さいときは、ステータスバーと重ならないので何もしない
  if (innerHeight < screenH - 80) return 0;
  const coversTop = innerHeight >= screenH - 2;
  if (!coversTop) return FADE_GAP;
  return shortSide < 600 ? PHONE_STATUS_BAR : TABLET_STATUS_BAR;
}

let logged = false;

function apply(): void {
  const env = envTop();
  const screenH = screenHeight();
  const { width, height } = window.screen;
  const floor = topFloor(env, window.innerHeight, screenH, Math.min(width, height));
  document.documentElement.style.setProperty('--top-floor', `${floor}px`);
  if (!logged) {
    // 機種・OS ごとの実際の値を Hub のログ（client-*.jsonl）に残し、直り具合を確かめられるようにする
    logged = true;
    const vv = window.visualViewport;
    logClientPerf(
      'safe_area',
      floor,
      `env=${env} inner=${window.innerWidth}x${window.innerHeight} screen=${width}x${height} vvTop=${vv?.offsetTop ?? '-'} scrollY=${window.scrollY}`,
    );
  }
}

export function installSafeArea(): void {
  if (typeof window === 'undefined' || !isIosStandalone()) return;
  document.documentElement.classList.add('ios-standalone');
  const band = document.createElement('div');
  band.className = 'ios-status-band';
  band.setAttribute('aria-hidden', 'true');
  document.body.appendChild(band);
  apply();
  // 向きを変えたとき・窓の大きさを変えたときに測り直す
  window.addEventListener('resize', apply);
}
