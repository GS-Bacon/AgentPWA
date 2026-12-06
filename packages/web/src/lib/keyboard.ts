import type { KeyboardEvent } from 'react';

/** 画面のソフトキーボードが出ているか。visualViewport が画面より大きく縮んでいれば出ているとみなす */
function softKeyboardShown(): boolean {
  const vv = window.visualViewport;
  if (!vv) return true;
  // 物理キーボードをつないだ iPad でも、画面の下にショートカットバー（60px ほど）が出るので、それより大きく縮んだときだけ
  return window.innerHeight - vv.height * vv.scale > 150;
}

/**
 * 入力欄の Enter で送信するか。Shift+Enter は改行。
 * マウスの端末と、物理キーボードをつないだタッチ端末（iPad など）は Enter で送信する。
 * ソフトキーボードには Shift+Enter がないので、ソフトキーボードが出ているときは Enter で改行する。
 */
export function isSendEnter(e: KeyboardEvent): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false;
  // 日本語入力の変換の確定。Safari は確定の Enter で isComposing が false になるので keyCode 229 も見る
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return false;
  const touch = window.matchMedia('(pointer: coarse)').matches;
  return !touch || !softKeyboardShown();
}
