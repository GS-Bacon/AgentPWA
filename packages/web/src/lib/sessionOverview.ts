import type { SessionSummary } from '@agentpwa/hub/api';

type Session = Pick<SessionSummary, 'title' | 'overview' | 'job'>;

/** 見出しは先頭の一文ずつに絞り、狭いペインでも話題を先に見せる。 */
function brief(text: string): string {
  const sentence = text.split(/[。！？]|[.!?]\s/)[0].trim() || text;
  const chars = Array.from(sentence);
  return chars.length > 30 ? chars.slice(0, 29).join('') + '…' : sentence;
}

export function sessionHeading(s: Session): string {
  return (s.job ? s.job.toUpperCase() + ' ' : '') + heading(s);
}

function heading({ title, overview }: Session): string {
  const { topic, reply } = overview ?? {};
  if (!topic && !reply) return title;
  const subject = brief(topic || title);
  const result = reply && brief(reply);
  return result && result !== subject ? `${subject} · ${result}` : subject;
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
