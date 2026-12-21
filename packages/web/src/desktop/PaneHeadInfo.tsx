// ペインの見出しの「名前・案件・プロジェクト · マシン」。
// マウス（iPad のトラックパッド・マウスを含む）を載せると、概要と名前、プロジェクトを小さな枠（components/HoverCard.tsx）で出す。
import { needsAnswer } from '../lib/store.ts';
import { elapsed, paneStatus } from '../lib/format.ts';
import { sessionDetail, type SessionJob } from '../lib/sessionOverview.ts';
import type { SessionSummary } from '@agentpwa/hub/api';
import { AGENT_LABEL } from '@agentpwa/shared';
import { SessionHeading } from '../components/SessionHeading.tsx';
import { HoverCard, useHoverAnchor } from '../components/HoverCard.tsx';

export function PaneHeadInfo({ s, job, paneNo, now }: {
  s: SessionSummary; job: SessionJob; paneNo: number; now: number;
}) {
  const status = paneStatus(s);
  const time = !s.archived && s.rank <= 4 && s.status !== 'stopped' ? elapsed(s.statusSince, now) : '';
  const label = [s.archived ? 'アーカイブ済み' : status.label, s.laterSince && '後で読む', time].filter(Boolean).join(' · ');
  const { ref, anchor, handlers } = useHoverAnchor<HTMLDivElement>();
  return (
    <>
      <span className={`srow-status ${status.cls}`} role="img" aria-label={`ペイン${paneNo} · ${label}`} data-hover={label}>
        <span>{paneNo}</span>
      </span>
      <div ref={ref} className="pane-head-info" {...handlers}>
        <SessionHeading s={s} job={job} pane />
        {anchor && (
          <HoverCard anchor={anchor}>
            <div className="hover-card-text hover-card-title">{sessionDetail(s)}</div>
            <div>
              <span className="muted">プロジェクト </span>
              {s.folderName}（{s.machine}） · {AGENT_LABEL[s.agent]} {job && ' · 案件 ' + job.label}
            </div>
            <div className="muted mono">{s.cwd}</div>
            <div className="hover-card-foot">ドラッグしてペインを移動・分割</div>
          </HoverCard>
        )}
      </div>
      {needsAnswer(s) && <span className={s.pendingApprovals.length ? 'st-approval' : 'st-question'}>
        {s.pendingApprovals.length ? '許可待ち' : '質問'}
      </span>}
      {time && <time className="muted" aria-hidden="true">{time}</time>}
    </>
  );
}
