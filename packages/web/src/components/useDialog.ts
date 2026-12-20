import { useLayoutEffect, useRef } from 'react';

// 確認や新規作成が重なったときは最前面だけでキーを受け取る。
const stack: HTMLElement[] = [];
const selector = 'button, a[href], input, textarea, select, summary, [tabindex], [contenteditable="true"]';

export function useDialog(close: (() => void) | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  const open = !!close;
  useLayoutEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    const previous = document.activeElement;
    const top = () => stack.at(-1) === root;
    const controls = () => [...root.querySelectorAll<HTMLElement>(selector)].filter(
      (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden',
    );
    root.tabIndex = -1;
    stack.push(root);
    const focus = () => (controls()[0] ?? root).focus({ preventScroll: true });
    const contain = (e: FocusEvent) => {
      if (top() && !root.contains(e.target as Node)) focus();
    };
    const key = (e: KeyboardEvent) => {
      if (!top() || e.defaultPrevented || e.isComposing) return;
      if (e.key === 'Escape' && !root.querySelector('[role="menu"]')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismiss.current?.();
      } else if (e.key === 'Tab') {
        const items = controls();
        const first = items[0] ?? root;
        const last = items.at(-1) ?? root;
        if (document.activeElement === (e.shiftKey ? first : last) || document.activeElement === root) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener('focusin', contain);
    document.addEventListener('keydown', key);
    if (!root.contains(previous)) focus();
    return () => {
      document.removeEventListener('focusin', contain);
      document.removeEventListener('keydown', key);
      const restore = top();
      stack.splice(stack.indexOf(root), 1);
      if (restore && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  return ref;
}
