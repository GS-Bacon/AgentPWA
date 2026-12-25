// 会話の送信キーと iPad のフローティングキーボードの判定
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTouchTracker, isHardwareOnlyKey, isSendEnter } from '../src/lib/keyboard.ts';

describe('物理キーボードにしか無いキー', () => {
  it('矢印・Tab・Esc・修飾キー・F キーは物理キーボード', () => {
    for (const key of ['ArrowUp', 'ArrowLeft', 'Tab', 'Escape', 'Meta', 'Control', 'Alt', 'F5', 'F12']) {
      expect(isHardwareOnlyKey({ key })).toBe(true);
    }
    expect(isHardwareOnlyKey({ key: 'Enter', metaKey: true })).toBe(true);
    expect(isHardwareOnlyKey({ key: 'a', ctrlKey: true })).toBe(true);
  });

  it('文字・Enter・Backspace・Shift はソフトキーボードでも出るので数えない', () => {
    for (const key of ['a', 'あ', 'Unidentified', 'Process', 'Enter', 'Backspace', 'Shift', ' ', 'F']) {
      expect(isHardwareOnlyKey({ key })).toBe(false);
    }
  });
});

describe('タッチの後のキー', () => {
  it('最初はタッチしていない', () => {
    expect(createTouchTracker().touchedLast()).toBe(false);
  });

  it('タッチした後は、文字と Enter を打ってもソフトキーボードのまま', () => {
    const t = createTouchTracker();
    t.pointerDown({ pointerType: 'touch' });
    t.keyDown({ key: 'a' });
    t.keyDown({ key: 'Enter' });
    expect(t.touchedLast()).toBe(true);
  });

  it('物理キーボードにしか無いキーを押せば、物理キーボードに戻る', () => {
    const t = createTouchTracker();
    t.pointerDown({ pointerType: 'touch' });
    t.keyDown({ key: 'Enter', metaKey: true });
    expect(t.touchedLast()).toBe(false);
    t.pointerDown({ pointerType: 'pen' });
    expect(t.touchedLast()).toBe(true);
    t.keyDown({ key: 'ArrowDown' });
    expect(t.touchedLast()).toBe(false);
  });

  it('トラックパッド・マウスのクリックはタッチに数えない', () => {
    const t = createTouchTracker();
    t.pointerDown({ pointerType: 'mouse' });
    expect(t.touchedLast()).toBe(false);
  });
});

describe('会話と発言の編集での Enter 送信', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function enter(value: string, start = value.length, end = start) {
    return {
      key: 'Enter', shiftKey: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      currentTarget: { value, selectionStart: start, selectionEnd: end },
    } as Parameters<typeof isSendEnter>[0];
  }

  it('物理キーボードでは Enter で送り、Shift+Enter や日本語の変換確定では送らない', () => {
    const e = enter('指示');
    expect(isSendEnter(e)).toBe(true);
    expect(isSendEnter({ ...e, shiftKey: true })).toBe(false);
    expect(isSendEnter({ ...e, nativeEvent: { ...e.nativeEvent, isComposing: true } })).toBe(false);
    expect(isSendEnter({ ...e, nativeEvent: { ...e.nativeEvent, keyCode: 229 } })).toBe(false);
  });

  it('画面キーボードでは末尾の空行でだけ送り、文中や範囲選択中は改行する', () => {
    vi.stubGlobal('navigator', { maxTouchPoints: 5 });
    vi.stubGlobal('screen', { width: 390, height: 844 });
    vi.stubGlobal('window', {});
    expect(isSendEnter(enter('指示'))).toBe(false);
    expect(isSendEnter(enter('指示\n'))).toBe(true);
    expect(isSendEnter(enter('指示\n続き', 3))).toBe(false);
    expect(isSendEnter(enter('指示\n', 2, 3))).toBe(false);
  });
});
