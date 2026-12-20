// iPad / Web のキーボードショートカット。割り当ては端末ごとに localStorage へ保存し、設定画面で変えられる。
// キーは押したキーの位置（KeyboardEvent.code）で持つ。日本語配列でも英語配列でも同じ位置のキーになり、
// macOS の Option+文字のように、修飾キーで入る文字が変わっても同じ組み合わせとして扱える。
//
// ショートカットの一覧はこのファイルだけで持つ（設定画面と、Alt+/ で開く「キーボードショートカット」の画面に、ここから並べる）。
// 足すときは:
// - 割り当てを変えられるもの（ふつうはこちら）: ShortcutAction と SHORTCUTS に足し、desktop/DesktopApp.tsx の runShortcut に動きを書く
// - キーが決まっているもの（入力欄の Enter など、その場所の部品で受け取るもの）: 受け取る部品に書き、FIXED_SHORTCUTS にも足す
import { useSyncExternalStore } from 'react';

export type ShortcutAction =
  | 'nextUnread'
  | 'nextAsking'
  | 'prevPane'
  | 'nextPane'
  | 'movePanePrev'
  | 'movePaneNext'
  | 'closeKeepUnread'
  | 'closePane'
  | 'focusInput'
  | 'showShortcuts';

export interface ShortcutDef {
  id: ShortcutAction;
  label: string;
  desc: string;
  /** 既定の組み合わせ（"Alt+KeyJ" の形）。null は既定では割り当てない */
  default: string | null;
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: 'nextUnread', label: '対応待ちへ', desc: '許可待ち・質問・未読のセッションへ順に移る', default: 'Alt+KeyJ' },
  { id: 'nextAsking', label: '許可・質問へ', desc: '許可・質問が出ているセッションへ順に移る', default: 'Alt+KeyK' },
  { id: 'prevPane', label: '前のペインへ', desc: 'フォーカスを番号が1つ前のペインへ移す（先頭からは最後へ）', default: 'Alt+KeyH' },
  { id: 'nextPane', label: '次のペインへ', desc: 'フォーカスを番号が1つ後のペインへ移す（最後からは先頭へ）', default: 'Alt+KeyL' },
  { id: 'movePanePrev', label: 'ペインを前へ動かす', desc: 'フォーカス中のペインを、番号が1つ前のペインと入れ替える', default: 'Alt+Shift+KeyH' },
  { id: 'movePaneNext', label: 'ペインを後ろへ動かす', desc: 'フォーカス中のペインを、番号が1つ後のペインと入れ替える', default: 'Alt+Shift+KeyL' },
  { id: 'closeKeepUnread', label: '未読のまま閉じる', desc: 'フォーカス中のペインを閉じ、そのセッションを未読にする', default: 'Alt+KeyU' },
  { id: 'closePane', label: 'ペインを閉じる', desc: 'フォーカス中のペインを閉じる', default: 'Alt+KeyW' },
  { id: 'focusInput', label: '入力欄へ', desc: 'フォーカス中のペインの入力欄にカーソルを移す', default: 'Alt+KeyI' },
  { id: 'showShortcuts', label: 'ショートカット一覧', desc: 'この一覧を開く・閉じる（ここで割り当ても変えられる）', default: 'Alt+Slash' },
];

export interface FixedShortcut {
  keys: string;
  label: string;
  /** 効く場所（一覧ではこの単位でまとめて出す） */
  scope: string;
}

/** 変えられないショートカット（一覧に出す。割り当てようとすると断るものは rejectReason にも書く） */
export const FIXED_SHORTCUTS: readonly FixedShortcut[] = [
  { scope: 'ペイン', keys: 'Alt+1〜9', label: 'その番号のペインへ' },
  { scope: 'ペイン', keys: 'Enter', label: 'フォーカス中のペインの許可（入力欄の外で）' },
  { scope: 'ペイン', keys: 'Esc', label: 'フォーカス中のペインのセッションを中断' },
  { scope: '入力欄', keys: 'Enter', label: '送信（画面のキーボードでは改行。末尾でもう一度 Enter で送信）' },
  { scope: '入力欄', keys: 'Shift+Enter', label: '改行' },
  { scope: '入力欄', keys: 'Ctrl/⌘+Enter', label: '送信（候補の一覧が出ていても補完せずに送る）' },
  { scope: '入力欄', keys: '↑ / ↓', label: '前に送った発言を呼び出す（空のときか、カーソルが先頭のときに ↑ で始める）' },
  { scope: '入力欄', keys: 'Tab', label: '/ のコマンド・# の候補などを補完する' },
  { scope: '入力欄', keys: 'Shift+Tab', label: '権限モードを順に切り替える（「すべて自動」は除く）' },
  { scope: '入力欄', keys: 'Esc', label: '候補の一覧を閉じる' },
  { scope: '発言の編集', keys: 'Ctrl/⌘+Enter', label: '書き直した発言を送る' },
  { scope: '発言の編集', keys: 'Esc', label: '書き直しをキャンセル' },
  { scope: '新しいセッション', keys: 'Ctrl/⌘+Enter', label: '始める' },
  { scope: 'Todo', keys: 'Ctrl/⌘+クリック', label: '行を入力欄に入れる' },
  { scope: 'Todo', keys: 'Ctrl/⌘+Enter', label: '編集中のマスを保存する（Esc で取りやめ）' },
  { scope: 'メニュー・ダイアログ', keys: 'Esc', label: '閉じる' },
];

const KEY = 'agentpwa:shortcuts';
type Overrides = Partial<Record<ShortcutAction, string | null>>;

function load(): Overrides {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    if (!v || typeof v !== 'object') return {};
    const out: Overrides = {};
    for (const d of SHORTCUTS) {
      const x = (v as Record<string, unknown>)[d.id];
      if (x === null || typeof x === 'string') out[d.id] = x;
    }
    return out;
  } catch {
    return {};
  }
}

let overrides: Overrides = typeof localStorage !== 'undefined' ? load() : {};
let bindings = resolve(overrides);
const listeners = new Set<() => void>();

function resolve(o: Overrides): Record<ShortcutAction, string | null> {
  return Object.fromEntries(SHORTCUTS.map((d) => [d.id, d.id in o ? (o[d.id] ?? null) : d.default])) as Record<ShortcutAction, string | null>;
}

function save(next: Overrides): void {
  overrides = next;
  bindings = resolve(next);
  try {
    if (Object.keys(next).length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 保存できなくても、開いている間は使う */
  }
  for (const l of listeners) l();
}

export function getShortcuts(): Record<ShortcutAction, string | null> {
  return bindings;
}

export function useShortcuts(): Record<ShortcutAction, string | null> {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => bindings,
  );
}

/**
 * 割り当てを変える（null で外す）。同じ組み合わせがほかの操作に割り当たっていたら、そちらは外す。
 * 外した操作の名前を返す（画面で知らせるため）
 */
export function setShortcut(id: ShortcutAction, combo: string | null): string[] {
  const next: Overrides = { ...overrides };
  const moved: string[] = [];
  if (combo) {
    for (const d of SHORTCUTS) {
      if (d.id !== id && bindings[d.id] === combo) {
        next[d.id] = null;
        moved.push(d.label);
      }
    }
  }
  const def = SHORTCUTS.find((d) => d.id === id)?.default ?? null;
  if (combo === def) delete next[id];
  else next[id] = combo;
  // 既定と同じになったものは、上書きとして持たない（既定が変わったときに追従させるため）
  for (const d of SHORTCUTS) if (d.id in next && next[d.id] === d.default) delete next[d.id];
  save(next);
  return moved;
}

/** すべて既定に戻す */
export function resetShortcuts(): void {
  save({});
}

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'OS']);

/** 押したキーを "Ctrl+Alt+Shift+Meta+KeyX" の形にする。修飾キーだけ・位置の分からないキーは null */
export function comboOf(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): string | null {
  if (MODIFIER_KEYS.has(e.key) || !e.code) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  parts.push(e.code);
  return parts.join('+');
}

/** 押したキーに割り当たっている操作 */
export function actionOf(e: KeyboardEvent): ShortcutAction | null {
  const c = comboOf(e);
  if (!c) return null;
  return SHORTCUTS.find((d) => bindings[d.id] === c)?.id ?? null;
}

const CODE_LABEL: Record<string, string> = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'",
  Backquote: '`', Minus: '-', Equal: '=', Backslash: '\\', IntlYen: '¥', IntlRo: '_', Space: 'Space',
  Escape: 'Esc', Backspace: 'Backspace', Delete: 'Delete',
};

/** 表示用の文字（"Alt+KeyJ" → "Alt+J"） */
export function comboLabel(combo: string | null | undefined): string {
  if (!combo) return '';
  return combo
    .split('+')
    .map((p) => (p.startsWith('Key') && p.length === 4 ? p.slice(3) : p.startsWith('Digit') ? p.slice(5) : p.startsWith('Numpad') ? `Num${p.slice(6)}` : CODE_LABEL[p] ?? p))
    .join('+');
}

/**
 * 割り当てられるか。入力欄で文字を打っているときにも効くので、Ctrl・Alt・⌘ のどれかを含むもの（F キーは単独でも可）に限る。
 * 変えられないショートカットと、文字の編集に使う組み合わせ（コピー・貼り付けなど）は断る。断る理由を返す（問題なければ null）
 */
export function rejectReason(combo: string): string | null {
  const parts = combo.split('+');
  const code = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  if (/^F\d{1,2}$/.test(code)) return null;
  if (!mods.has('Ctrl') && !mods.has('Alt') && !mods.has('Meta')) return 'Ctrl・Alt・⌘ のどれかと組み合わせてください（F キーは単独でも使えます）';
  if (mods.size === 1 && mods.has('Alt') && /^Digit[1-9]$/.test(code)) return 'Alt+1〜9 はペインの番号に使っています';
  if (mods.size === 1 && (mods.has('Ctrl') || mods.has('Meta')) && ['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyZ', 'KeyY'].includes(code)) return '文字の編集（コピー・貼り付けなど）に使う組み合わせです';
  return null;
}
