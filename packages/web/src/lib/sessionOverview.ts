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

/** 一覧と同じ名前を先頭に置き、直近の話題や返答と区別する。 */
export function sessionDetail({ title, overview }: Session): string {
  const { topic, summarized, reply } = overview ?? {};
  const lines = [title];
  if (topic && topic !== title) {
    if (title.endsWith('…') && topic.startsWith(title.slice(0, -1))) lines[0] = topic;
    else lines.push(`${summarized ? '要約' : '依頼'}　${topic}`);
  }
  if (reply && reply !== topic && reply !== title) lines.push(`直近の返答　${reply}`);
  return lines.join('\n');
}
