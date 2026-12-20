import { useState, type ReactNode } from 'react';
import { IconChevron } from './Icons.tsx';

/** 本文を開くまで Markdown やツール出力を描画しない。追記されても開閉状態は維持する。 */
export function WorkDetails({ failed, children }: { failed: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="work-details">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconChevron size={13} />
        作業詳細
        {failed > 0 && <span className="note-error">ツール失敗 {failed}件</span>}
      </button>
      {open && <div className="work-entries">{children}</div>}
    </div>
  );
}
