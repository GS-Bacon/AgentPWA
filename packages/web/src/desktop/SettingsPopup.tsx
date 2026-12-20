// 一覧や会話の表示を保ったまま、押した位置に設定を重ねる。
import { useLayoutEffect, type MouseEvent, type ReactNode } from 'react';
import { useDialog } from '../components/useDialog.ts';
import { t } from '../lib/lang.ts';
import { IconClose } from '../components/Icons.tsx';

export type SettingsPoint = { x: number; y: number };

/** キーボードから開いたときは、操作したボタンを基準にする。 */
export function settingsPoint(e: MouseEvent<HTMLElement>): SettingsPoint {
  if (e.detail) return { x: e.clientX, y: e.clientY };
  const rect = e.currentTarget.getBoundingClientRect();
  return { x: rect.right, y: rect.bottom };
}

interface Props {
  point?: SettingsPoint;
  title: string;
  kind: 'project' | 'order' | 'settings';
  onClose: () => void;
  children: ReactNode;
}

export function SettingsPopup({ point, title, kind, onClose, children }: Props) {
  const dialog = useDialog(onClose);
  const general = kind === 'settings';
  useLayoutEffect(() => {
    const el = dialog.current!;
    const frame = el.parentElement!;
    // 編集欄を広げたりソフトキーボードが出たりした場合も、全体が見える位置に収める。
    function place() {
      if (!point) return;
      const bounds = frame.getBoundingClientRect();
      const left = Math.min(point.x - bounds.left + 4, bounds.width - el.offsetWidth);
      const top = Math.min(point.y - bounds.top + 4, bounds.height - el.offsetHeight);
      el.style.left = Math.max(0, left) + 'px';
      el.style.top = Math.max(0, top) + 'px';
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [point]);

  return (
    <div
      className={point ? 'overlay settings-popup' : 'overlay'}
      data-settings-overlay={general || undefined}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={`dialog settings-popup-${kind}`}
        data-settings-dialog={general || undefined}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={dialog}
      >
        <div className="dialog-head">
          <h2 className="ellipsis">{title}</h2>
          <button className="btn btn-ghost btn-icon" aria-label={t("閉じる", "Close")} onClick={onClose}>
            <IconClose size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
