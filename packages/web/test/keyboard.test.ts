// iPad のフローティングキーボードの見分け方（lib/keyboard.ts のタッチの後のキー）
import { describe, expect, it } from 'vitest';
import { createTouchTracker, isHardwareOnlyKey } from '../src/lib/keyboard.ts';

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
