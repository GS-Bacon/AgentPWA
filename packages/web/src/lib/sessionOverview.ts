import type { SessionSummary } from '@agentpwa/hub/api';

type Session = Pick<SessionSummary, 'title' | 'overview' | 'job'>;

/** 一覧と同じ名前を使い、直近のやり取りは詳細だけに出す。 */
export function sessionHeading(s: Session): string {
  return (s.job ? s.job.toUpperCase() + ' ' : '') + s.title;
}

/** セッション名は変更せず、ホバーとスマホのメニューで確認できるようにする。 */
export function sessionDetail({ title, overview }: Session): string {
  const { topic, summarized, reply } = overview ?? {};
  if (!topic && !reply) return title;
  const lines = [topic || title];
  if (reply && reply !== lines[0]) lines.push(`直近の返答　${reply}`);
  const duplicate = topic === title || (title.endsWith('…') && topic?.startsWith(title.slice(0, -1)));
  if (topic && !duplicate) lines.push(`名前　${title}`);
  if (summarized) lines[0] = '要約　' + lines[0];
  return lines.join('\n');
}
