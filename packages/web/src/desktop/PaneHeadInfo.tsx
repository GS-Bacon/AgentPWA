// ペインの見出しの「状態・名前・プロジェクト · マシン」。
// マウス（iPad のトラックパッド・マウスを含む）を載せると、概要と名前、プロジェクトを小さな枠（components/HoverCard.tsx）で出す。
import { sessionDetail, sessionHeading } from '../lib/sessionOverview.ts';
import type { SessionSummary } from '@agentpwa/hub/api';
import { AGENT_LABEL } from '@agentpwa/shared';
import { HoverCard, useHoverAnchor } from '../components/HoverCard.tsx';

export function PaneHeadInfo({ s }: { s: SessionSummary }) {
  const { ref, anchor, handlers } = useHoverAnchor<HTMLDivElement>();
  return (
    <div ref={ref} className="pane-head-info" {...handlers}>
      <h2 className="ellipsis" style={{ flex: '0 1 auto', fontSize: 13, fontWeight: 600 }}>{sessionHeading(s)}</h2>
      <span className="ellipsis muted" style={{ flex: '1 1 auto', fontSize: 11 }}>
        {s.folderName} · {s.machine}
      </span>
      {anchor && (
        <HoverCard anchor={anchor}>
          <div className="hover-card-text hover-card-title">{sessionDetail(s)}</div>
          <div>
            <span className="muted">プロジェクト </span>
            {s.folderName}（{s.machine}） · {AGENT_LABEL[s.agent]} {s.job && ' · 案件 ' + s.job}
          </div>
          <div className="muted mono">{s.cwd}</div>
          <div className="hover-card-foot">ドラッグしてペインを移動・分割</div>
        </HoverCard>
      )}
    </div>
  );
}
