// 入力欄の Enter の扱い。
// - 物理キーボード（デスクトップ、キーボードをつないだ iPad）: Enter で送信、Shift+Enter で改行
// - ソフトキーボード（スマホ、画面のキーボードで打つ iPad）: Enter で改行。末尾の空の行でもう一度 Enter（改行2回）で送信
//   （ソフトキーボードには Shift+Enter が無いため。送信ボタンでも送れる）
// 以前は (pointer: coarse) と「window.innerHeight より見えている範囲が縮んでいるか」で決めていたが、
// iPhone はキーボードを出すと innerHeight も縮むので物理キーボードと見誤り、Enter で送信されていた。
// iPad は、見えている範囲の高さ（下の「タブレットのソフトキーボードの検出」）と、タッチの後のキー（フローティングキーボード）で決める。
import type { KeyboardEvent } from 'react';

/** タッチできる端末か */
function hasTouch(): boolean {
  return typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;
}

/** スマホ（タッチできて画面の短い辺が 600px 未満）。物理キーボードはまず使わないので、いつもソフトキーボードとして扱う */
function isPhone(): boolean {
  return hasTouch() && Math.min(screen.width, screen.height) < 600;
}

/** タッチで操作する端末か（スマホ、iPad などのタブレット。タッチ画面付きのノート PC は含まない） */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return isPhone() || (hasTouch() && window.matchMedia('(pointer: coarse)').matches);
}

// ---- タブレットのソフトキーボードの検出 ----
// ソフトキーボードが出ると、見えている範囲（visualViewport）の高さが大きく縮む。
// 物理キーボードをつないだ iPad は、画面の下にショートカットバー（60px ほど）が出るだけなので縮み方が小さい。
// 比べる元の高さは、画面の幅（向き・Split View で変わる）ごとに、見えている範囲がいちばん高かったときを覚えておく
// （キーボードで innerHeight も縮む端末でも、出す前の高さと比べられるように）。
const KEYBOARD_MIN_HEIGHT = 150;
const tallest = new Map<number, number>();

/** いまの画面の幅（拡大やキーボードでは変わらないレイアウトの幅） */
function widthKey(): number {
  return document.documentElement.clientWidth;
}

/** 見えている範囲の高さ（拡大しているときは、拡大していない高さに直す） */
function visibleHeight(): number {
  const vv = window.visualViewport;
  return vv ? vv.height * vv.scale : window.innerHeight;
}

function noteHeight() {
  const key = widthKey();
  const h = Math.max(visibleHeight(), window.innerHeight);
  if (h > (tallest.get(key) ?? 0)) tallest.set(key, h);
}

if (typeof window !== 'undefined' && isTouchDevice()) {
  noteHeight();
  window.visualViewport?.addEventListener('resize', noteHeight);
  window.addEventListener('resize', noteHeight);
}

// ---- タッチの後のキー（iPad のフローティングキーボード） ----
// フローティングキーボード（小さく浮かせたソフトキーボード）は画面の下をふさがないので、見えている範囲が縮まない。
// Enter の keydown も物理キーボードと同じ（code "Enter"、keyCode 13）で、上の高さでは見分けられない。
// そこで、画面をタッチしてから物理キーボードにしか無いキー（矢印・Tab・Esc・Cmd などの修飾キー・F キー）を
// 1 度も押していない間は、ソフトキーボードで打っているとみなす（見分けられないときは、改行2回で送る安全な側に倒す）。
// 物理キーボードの人も、矢印や Cmd を 1 度押すか Cmd+Enter で送れば、それ以降は Enter で送信に戻る。
// トラックパッド・マウスのクリック（pointerType が mouse）はタッチに数えない。

/** 物理キーボードにしか無いキーか（iPad のソフトキーボードはこれらの keydown を出さない） */
export function isHardwareOnlyKey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey) return true;
  return /^(Arrow(Up|Down|Left|Right)|Tab|Escape|Meta|Control|Alt|Home|End|PageUp|PageDown|F\d{1,2})$/.test(e.key);
}

/** タッチと物理キーボードのキーの、どちらが後だったかを覚える */
export function createTouchTracker() {
  let touchedLast = false;
  return {
    pointerDown(e: { pointerType: string }) {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') touchedLast = true;
    },
    keyDown(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }) {
      if (isHardwareOnlyKey(e)) touchedLast = false;
    },
    /** タッチの後に、物理キーボードにしか無いキーをまだ押していない */
    touchedLast: () => touchedLast,
  };
}

const touchTracker = createTouchTracker();

if (typeof window !== 'undefined' && isTouchDevice() && !isPhone()) {
  // 入力欄の keydown（React）より先に見るため、window の capture で受ける（Cmd+Enter はその場で物理キーボードとして扱う）
  window.addEventListener('pointerdown', (e) => touchTracker.pointerDown(e), { capture: true, passive: true });
  window.addEventListener('keydown', (e) => touchTracker.keyDown(e), { capture: true, passive: true });
}

/** いまソフトキーボードで打っているか（Enter を押したときに調べる） */
export function typingOnSoftKeyboard(): boolean {
  if (!isTouchDevice()) return false;
  if (isPhone()) return true;
  if (!window.visualViewport) return true;
  if (touchTracker.touchedLast()) return true;
  noteHeight();
  const base = Math.max(tallest.get(widthKey()) ?? 0, window.innerHeight);
  return base - visibleHeight() > KEYBOARD_MIN_HEIGHT;
}

/**
 * 入力欄の Enter で送信するか。送るときは呼び出し側で preventDefault する。
 * 物理キーボードは Enter（Shift+Enter は改行）。ソフトキーボードは、カーソルが末尾にあって
 * 直前が改行のとき（改行2回）だけ送る（文の途中の空行は普通に入れられる）。末尾の改行は送る側で取り除く。
 */
export function isSendEnter(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false;
  // 日本語入力の変換の確定。Safari は確定の Enter で isComposing が false になるので keyCode 229 も見る
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return false;
  if (!typingOnSoftKeyboard()) return true;
  const el = e.currentTarget;
  return el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length && el.value.endsWith('\n');
}
