// キーボードショートカット（lib/shortcuts.ts）と、ショートカットで使うペインの操作（lib/layout.ts）
import { beforeEach, describe, expect, it } from 'vitest';
import { actionOf, comboLabel, comboOf, getShortcuts, rejectReason, resetShortcuts, setShortcut, SHORTCUTS } from '../src/lib/shortcuts.ts';
import { focusPaneStep, movePaneStep, type LayoutState } from '../src/lib/layout.ts';

const key = (code: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}, k = 'x') =>
  ({ key: k, code, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, metaKey: !!mods.meta }) as KeyboardEvent;

describe('shortcuts', () => {
  beforeEach(() => resetShortcuts());

  it('押したキーを位置と修飾キーの組み合わせにする', () => {
    expect(comboOf(key('KeyJ', { alt: true }))).toBe('Alt+KeyJ');
    expect(comboOf(key('KeyH', { alt: true, shift: true, ctrl: true }))).toBe('Ctrl+Alt+Shift+KeyH');
    expect(comboOf(key('AltLeft', { alt: true }, 'Alt'))).toBeNull();
    expect(comboLabel('Alt+Shift+KeyH')).toBe('Alt+Shift+H');
    expect(comboLabel('Ctrl+ArrowLeft')).toBe('Ctrl+←');
  });

  it('一覧に足したショートカットの既定は、重複せず、割り当てられる組み合わせになっている', () => {
    const defaults = SHORTCUTS.map((d) => d.default).filter((c): c is string => !!c);
    expect(new Set(defaults).size).toBe(defaults.length);
    expect(new Set(SHORTCUTS.map((d) => d.id)).size).toBe(SHORTCUTS.length);
    for (const c of defaults) expect(rejectReason(c), c).toBeNull();
  });

  it('Alt+/ でショートカット一覧', () => {
    expect(actionOf(key('Slash', { alt: true }))).toBe('showShortcuts');
    expect(comboLabel('Alt+Slash')).toBe('Alt+/');
  });

  it('既定の割り当てで操作が決まる', () => {
    expect(actionOf(key('KeyJ', { alt: true }))).toBe('nextUnread');
    expect(actionOf(key('KeyK', { alt: true }))).toBe('nextAsking');
    expect(actionOf(key('KeyU', { alt: true }))).toBe('closeKeepUnread');
    expect(actionOf(key('KeyJ', { alt: true, shift: true }))).toBeNull();
  });

  it('割り当てを変えると、同じ組み合わせのほかの操作は外れる', () => {
    const moved = setShortcut('closeKeepUnread', 'Alt+KeyJ');
    expect(moved).toEqual(['対応待ちへ']);
    expect(getShortcuts().closeKeepUnread).toBe('Alt+KeyJ');
    expect(getShortcuts().nextUnread).toBeNull();
    expect(actionOf(key('KeyJ', { alt: true }))).toBe('closeKeepUnread');
    expect(actionOf(key('KeyU', { alt: true }))).toBeNull();
  });

  it('外す・既定に戻す', () => {
    setShortcut('nextPane', null);
    expect(getShortcuts().nextPane).toBeNull();
    setShortcut('nextPane', 'Alt+KeyL');
    expect(getShortcuts().nextPane).toBe('Alt+KeyL');
  });

  it('修飾キーの無いもの・固定のもの・文字の編集に使うものは断る', () => {
    expect(rejectReason('KeyA')).not.toBeNull();
    expect(rejectReason('Shift+KeyA')).not.toBeNull();
    expect(rejectReason('Alt+Digit3')).not.toBeNull();
    expect(rejectReason('Ctrl+KeyV')).not.toBeNull();
    expect(rejectReason('Ctrl+Shift+KeyV')).toBeNull();
    expect(rejectReason('Alt+Shift+Digit3')).toBeNull();
    expect(rejectReason('F2')).toBeNull();
  });
});

function three(focused: string): LayoutState {
  return {
    panes: [
      { id: 'a', sessionId: 's1' },
      { id: 'b', sessionId: 's2' },
      { id: 'c', sessionId: 's3' },
    ],
    focused,
    custom: [
      { id: 'c1', weight: 1, rows: [{ paneId: 'a', weight: 1 }] },
      { id: 'c2', weight: 2, rows: [{ paneId: 'b', weight: 1 }, { paneId: 'c', weight: 1 }] },
    ],
    sidebarOpen: true,
    collapsed: [],
  };
}

describe('focusPaneStep', () => {
  it('番号順に前後へ移り、端からは反対の端へ回る', () => {
    expect(focusPaneStep(three('a'), 1).focused).toBe('b');
    expect(focusPaneStep(three('c'), 1).focused).toBe('a');
    expect(focusPaneStep(three('a'), -1).focused).toBe('c');
  });
});

describe('movePaneStep', () => {
  it('フォーカス中のペインを隣と入れ替え、フォーカスはそのまま', () => {
    const s = movePaneStep(three('a'), 1);
    expect(s.custom.map((c) => c.rows.map((r) => r.paneId))).toEqual([['b'], ['a', 'c']]);
    expect(s.focused).toBe('a');
  });

  it('端では動かさない', () => {
    const s = three('a');
    expect(movePaneStep(s, -1)).toBe(s);
  });
});
