import type { SessionSummary } from '@agentpwa/hub/api';
import type { SessionJob } from '../lib/sessionOverview.ts';

/** 案件のある会話だけ、セッション名の下に案件記号と案件名を並べる。 */
export function SessionHeading({ s, job, pane = false }: {
  s: Pick<SessionSummary, 'title' | 'folderName' | 'machine'>;
  job: SessionJob;
  pane?: boolean;
}) {
  const Title = pane ? 'h2' : 'h1';
  const project = pane && <span className="session-project ellipsis muted">{s.folderName} · {s.machine}</span>;
  return (
    <div className={job ? 'session-heading has-job' : 'session-heading'}>
      <Title className="ellipsis">{s.title}</Title>
      {job ? (
        <div className="session-job">
          <b className="ellipsis">{job.name}</b>
          {job.description && <span className="ellipsis">{job.description}</span>}
          {project}
        </div>
      ) : project}
    </div>
  );
}
