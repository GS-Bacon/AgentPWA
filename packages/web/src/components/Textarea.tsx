import { useLayoutEffect, useRef, type ComponentProps, type RefObject } from 'react';
import { autoScrollbar } from '../lib/autoScrollbar.ts';

type Props = Omit<ComponentProps<'textarea'>, 'ref'> & {
  ref?: RefObject<HTMLTextAreaElement | null>;
  autoGrow?: boolean;
};

// field-sizing 非対応のブラウザでは、計測時だけ縦バーを外す。
// 1行に縮めた瞬間にバーが出ると、その幅で折り返した余分な行まで高さに含まれる。
export function fitTextarea(el: HTMLTextAreaElement) {
  const top = el.scrollTop;
  el.style.overflowY = 'hidden';
  el.style.height = 'auto';
  const border = el.offsetHeight - el.clientHeight;
  el.style.height = `${el.scrollHeight + border}px`;
  el.style.overflowY = '';
  el.scrollTop = top;
}

/** 複数行の入力欄。会話では CSS の上下限の間で内容に合わせて伸縮する。 */
export function Textarea({ ref, autoGrow, className = 'textarea', ...props }: Props) {
  const local = useRef<HTMLTextAreaElement>(null);
  const field = ref ?? local;
  const fallback = autoGrow && typeof CSS !== 'undefined' && !CSS.supports('field-sizing', 'content');
  useLayoutEffect(() => {
    if (fallback && field.current) fitTextarea(field.current);
  }, [fallback, field, props.value]);
  useLayoutEffect(() => {
    const el = field.current;
    if (!fallback || !el) return;
    let width = el.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.offsetWidth) return;
      width = el.offsetWidth;
      fitTextarea(el);
    });
    observer.observe(el, { box: 'border-box' });
    return () => observer.disconnect();
  }, [fallback, field]);
  return <textarea ref={field} className={className} data-grow={autoGrow || undefined} {...autoScrollbar} {...props} />;
}
