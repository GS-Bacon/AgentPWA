// 入力欄の Enter の扱い。
// - 物理キーボード（デスクトップ、キーボードをつないだ iPad）: Enter で送信、Shift+Enter で改行
// - ソフトキーボード（スマホ、画面のキーボードで打つ iPad）: Enter で改行。末尾の空の行でもう一度 Enter（改行2回）で送信
//   （ソフトキーボードには Shift+Enter が無いため。送信ボタンでも送れる）
// 以前は (pointer: coarse) と「window.innerHeight より見えている範囲が縮んでいるか」で決めていたが、
// iPhone はキーボードを出すと innerHeight も縮むので物理キーボードと見誤り、Enter で送信されていた。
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

/** いまソフトキーボードで打っているか（Enter を押したときに調べる） */
export function typingOnSoftKeyboard(): boolean {
  if (!isTouchDevice()) return false;
  if (isPhone()) return true;
  if (!window.visualViewport) return true;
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
