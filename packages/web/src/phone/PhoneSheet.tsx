import { useRef, type ReactNode } from 'react';
import { IconClose } from '../components/Icons.tsx';
import { useDialog } from '../components/useDialog.ts';
import { t } from '../lib/lang.ts';

interface Props {
  label: string;
  icon?: ReactNode;
  close: () => void;
  children: ReactNode;
}

/** スマホの下から開くパネル。見出しを下へ引いて閉じられる。 */
export function PhoneSheet({ label, icon, close, children }: Props) {
  const dialog = useDialog(close);
  const drag = useRef<number | null>(null);
  return (
    <div className="overlay phone-sheet-overlay" onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="dialog phone-sheet" ref={dialog} role="dialog" aria-modal="true" aria-label={label}>
        <div className="dialog-head"
          onPointerDown={e => {
            if ((e.target as HTMLElement).closest('button')) return;
            drag.current = e.clientY;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            if (drag.current !== null && dialog.current) dialog.current.style.transform = `translateY(${Math.max(0, e.clientY - drag.current)}px)`;
          }}
          onLostPointerCapture={() => {
            drag.current = null;
            if (dialog.current) dialog.current.style.transform = '';
          }}
          onPointerUp={e => { if (drag.current !== null && e.clientY - drag.current > 60) close(); }}>
          <h2>{icon}{label}</h2>
          <button className="btn btn-ghost btn-icon-sm" aria-label={t('閉じる', 'Close')} onClick={close}><IconClose size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}
