// ペインの見出しの「AI のアイコン・題名・プロジェクト · マシン」。
// マウス（iPad のトラックパッド・マウスを含む）を載せると、題名の全文とプロジェクトを小さな枠で出す。
// iPad の Safari は title のツールチップを出さないので、自前で出す。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from '@agentpwa/hub/api';
import { AgentIcon } from '../components/Icons.tsx';

/** 載せてから出すまでの時間 */
const SHOW_DELAY_MS = 350;

export function PaneHeadInfo({ s }: { s: SessionSummary }) {
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const hide = () => {
    cancel();
    setAnchor(null);
  };
  useEffect(() => cancel, []);
  // 出している間にスクロール・リサイズ・ほかのウィンドウへの切り替えがあれば消す
  useEffect(() => {
    if (!anchor) return;
    const off = () => setAnchor(null);
    window.addEventListener('resize', off);
    window.addEventListener('blur', off);
    document.addEventListener('scroll', off, true);
    return () => {
      window.removeEventListener('resize', off);
      window.removeEventListener('blur', off);
      document.removeEventListener('scroll', off, true);
    };
  }, [anchor]);

  return (
    <div
      ref={ref}
      className="pane-head-info"
      onPointerEnter={(e) => {
        if (e.pointerType === 'touch') return;
        cancel();
        timer.current = setTimeout(() => {
          timer.current = null;
          if (ref.current) setAnchor(ref.current.getBoundingClientRect());
        }, SHOW_DELAY_MS);
      }}
      onPointerLeave={hide}
      onPointerDown={hide}
      onDragStart={hide}
    >
      <AgentIcon agent={s.agent} size={12} />
      <h2 className="ellipsis" style={{ flex: '0 1 auto', fontSize: 13, fontWeight: 600 }}>{s.title}</h2>
      <span className="ellipsis muted" style={{ flex: '1 1 auto', fontSize: 11 }}>
        {s.folderName} · {s.machine}
      </span>
      {anchor && createPortal(<InfoCard s={s} anchor={anchor} />, document.body)}
    </div>
  );
}

function InfoCard({ s, anchor }: { s: SessionSummary; anchor: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  // 画面の右端からはみ出さないようにずらす
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - w - 8)), top: anchor.bottom + 4 });
  }, [anchor]);
  return (
    <div ref={ref} className="hover-card" role="tooltip" style={pos}>
      <div className="hover-card-title">{s.title}</div>
      <div>
        <span className="muted">プロジェクト </span>
        {s.folderName}（{s.machine}）
      </div>
      <div className="muted mono">{s.cwd}</div>
      <div className="hover-card-foot">ドラッグしてペインを移動・分割</div>
    </div>
  );
}
