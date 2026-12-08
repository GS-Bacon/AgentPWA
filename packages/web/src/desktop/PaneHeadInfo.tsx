// ペインの見出しの「AI のアイコン・題名・プロジェクト · マシン」。
// マウス（iPad のトラックパッド・マウスを含む）を載せると、題名の全文とプロジェクトを小さな枠（components/HoverCard.tsx）で出す。
import type { SessionSummary } from '@agentpwa/hub/api';
import { AgentIcon } from '../components/Icons.tsx';
import { HoverCard, useHoverAnchor } from '../components/HoverCard.tsx';

export function PaneHeadInfo({ s }: { s: SessionSummary }) {
  const { ref, anchor, handlers } = useHoverAnchor<HTMLDivElement>();
  return (
    <div ref={ref} className="pane-head-info" {...handlers}>
      <AgentIcon agent={s.agent} size={12} />
      <h2 className="ellipsis" style={{ flex: '0 1 auto', fontSize: 13, fontWeight: 600 }}>{s.title}</h2>
      <span className="ellipsis muted" style={{ flex: '1 1 auto', fontSize: 11 }}>
        {s.folderName} · {s.machine}
      </span>
      {anchor && (
        <HoverCard anchor={anchor}>
          <div className="hover-card-title">{s.title}</div>
          <div>
            <span className="muted">プロジェクト </span>
            {s.folderName}（{s.machine}）
          </div>
          <div className="muted mono">{s.cwd}</div>
          <div className="hover-card-foot">ドラッグしてペインを移動・分割</div>
        </HoverCard>
      )}
    </div>
  );
}
