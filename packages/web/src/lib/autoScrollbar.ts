import type { PointerEvent, UIEvent } from 'react';

const timers = new WeakMap<HTMLElement, number>();

/** 縦に送る領域用。スクロールとドラッグはブラウザに任せ、つまみの表示だけを切り替える。 */
export const autoScrollbar = {
  'data-auto-scroll': '',
  onScrollCapture({ currentTarget: el, target }: UIEvent<HTMLElement>) {
    // 内側のコードやサブペインを送っても外側のバーは出さない。
    if (target !== el) return;
    window.clearTimeout(timers.get(el));
    el.toggleAttribute('data-scrolling', true);
    timers.set(el, window.setTimeout(() => {
      el.removeAttribute('data-scrolling');
      timers.delete(el);
    }, 1000));
  },
  onPointerMove({ currentTarget: el, target, nativeEvent }: PointerEvent<HTMLElement>) {
    // つまみが隠れていても、右端のレールに触れたら位置が分かるようにする。
    const over = target === el && nativeEvent.offsetX >= el.clientWidth;
    el.toggleAttribute('data-over-scrollbar', over);
  },
  onPointerLeave({ currentTarget }: PointerEvent<HTMLElement>) {
    currentTarget.removeAttribute('data-over-scrollbar');
  },
};
