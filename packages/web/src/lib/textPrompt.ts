// 文字を1行入れてもらうダイアログ（window.prompt の代わり。iPhone のホーム画面のアプリでも同じ見た目で出す）。
// 画面は components/common.tsx の ConfirmHost が出す。
import { useSyncExternalStore } from 'react';

export interface TextPromptOptions {
  title: string;
  /** 入力欄の見出し（読み上げにも使う） */
  label: string;
  initial?: string;
  /** 指定した場合は自由入力せず、候補から1件を選ぶ。 */
  choices?: { value: string; label: string }[];
  body?: string[];
  requiredValue?: string;
  confirmLabel?: string;
}

export interface TextPromptRequest extends TextPromptOptions {
  /** 確定した文字（照合する場合以外は前後の空白を除く）。キャンセル・空なら null */
  resolve: (value: string | null) => void;
}

let current: TextPromptRequest | null = null;
const listeners = new Set<() => void>();

function set(next: TextPromptRequest | null): void {
  current = next;
  for (const l of listeners) l();
}

/** ダイアログを出し、確定した文字（キャンセル・空なら null）を返す。前のダイアログが出ていればキャンセル扱いで閉じる */
export function askText(opts: TextPromptOptions): Promise<string | null> {
  current?.resolve(null);
  return new Promise((resolve) => {
    set({
      ...opts,
      resolve: (value) => {
        set(null);
        const v = opts.requiredValue ? value : value?.trim();
        resolve(v ? v : null);
      },
    });
  });
}

export function useTextPrompt(): TextPromptRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
