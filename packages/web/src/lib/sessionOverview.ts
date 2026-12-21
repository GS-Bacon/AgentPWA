import type { ProjectTag, SessionSummary } from '@agentpwa/hub/api';

type Session = Pick<SessionSummary, 'title' | 'overview' | 'job'>;

/** 案件別の一覧と同じく大文字小文字を区別せず、登録から外れた記号も残す。 */
export function sessionJob(code?: string, tags?: ProjectTag[]) {
  if (!code) return undefined;
  const key = code.toLowerCase();
  const tag = tags?.find(t => t.name.toLowerCase() === key);
  const name = tag?.name ?? code;
  const description = tag?.description;
  return { name, description, label: [name, description].filter(Boolean).join(' ') };
}

export type SessionJob = ReturnType<typeof sessionJob>;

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
