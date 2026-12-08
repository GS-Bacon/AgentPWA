// 入力中の欄を守る。AI がペインを開いたときなど、ユーザーの操作でない画面の変化で、打っている途中のフォーカスを奪わないために使う。

const TEXT_INPUT = new Set(['text', 'search', 'url', 'email', 'tel', 'password', 'number', '']);

/** いま文字を打っている欄（textarea・文字の input・contenteditable）。無ければ null */
export function typingElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return null;
  if (el.isContentEditable) return el;
  if (el instanceof HTMLTextAreaElement) return el.disabled || el.readOnly ? null : el;
  if (el instanceof HTMLInputElement) return !el.disabled && !el.readOnly && TEXT_INPUT.has(el.type) ? el : null;
  return null;
}

/**
 * 入力中なら、この後の画面の変化（ペインの作り直しなど）でフォーカスが外れたときに、同じ欄（同じ id）へ戻す。
 * 戻すのは、フォーカスがどこにも無くなった（body に落ちた）ときだけ。ユーザーが別の場所を選んだら戻さない。
 * 返り値は入力中の欄が入っているペインの id（ペインの外か、入力中でなければ null）。
 */
export function keepTypingFocus(frames = 20): string | null {
  const el = typingElement();
  if (!el) return null;
  const paneId = el.closest('section[data-pane]')?.getAttribute('data-pane') ?? null;
  const id = el.id;
  if (!id) return paneId;
  const field = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el : null;
  const start = field?.selectionStart ?? null;
  const end = field?.selectionEnd ?? null;
  let left = frames;
  const check = () => {
    const ae = document.activeElement;
    if (ae && ae !== document.body) {
      // まだ同じ欄にいる（作り直しが後から来ることもあるので見続ける）か、ユーザーが別の場所を選んだ
      if (ae.id !== id) return;
    } else {
      const next = document.getElementById(id);
      if (next && next.isConnected) {
        next.focus({ preventScroll: true });
        if (start !== null && end !== null && (next instanceof HTMLTextAreaElement || next instanceof HTMLInputElement)) {
          try {
            next.setSelectionRange(start, end);
          } catch {
            /* 選択できない種類の input */
          }
        }
        return;
      }
    }
    if (--left > 0) requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
  return paneId;
}
