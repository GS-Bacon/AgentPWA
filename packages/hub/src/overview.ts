import { parsePeerMessage, splitAidbRefs, splitHandoffs, type SessionEventData, type SessionEvent } from '@agentpwa/shared';
import type { SessionOverview } from './api.ts';

/** 見出しとホバー用の短い抜粋。コードブロックやリンク先は出さない。 */
function excerpt(text: string, limit: number): string {
  const plain = text.slice(0, 4000).split('```').filter((_, i) => i % 2 === 0).join(' ')
    .replace(/!?\[([^\]\n]+)\]\([^\n)]*\)/g, '$1')
    .replace(/^\s*(?:#+ |[-*>] |\d+\. )/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ').trim();
  const chars = Array.from(plain.slice(0, limit * 2 + 2));
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : plain;
}

/** 目次や引き継ぎの定型文を除き、要約のうち依頼の部分を使う。 */
function compactTopic(summary: string): string {
  const body = summary.split(/^\s*Summary:\s*$/im).pop()!.trim();
  if (/^This session is being continued/i.test(body)) return '';
  const request = body.replace(/^(?:#+\s*)?(?:1\.\s*)?(?:Primary Request and Intent|User Request|依頼内容|主な依頼)[:：]\s*/i, '');
  return excerpt(request.split(/\n\s*(?:\d+\.\s+|##+\s+)/)[0], 120);
}

export function updateOverview(prev: SessionOverview, ev: SessionEventData): SessionOverview {
  if (ev.type === 'compact' && ev.state === 'done' && ev.summary) {
    const topic = compactTopic(ev.summary);
    return topic ? { ...prev, topic, summarized: true } : prev;
  }
  if (ev.type !== 'message' || ev.parentToolId || ev.phase === 'progress') return prev;
  if (ev.role === 'assistant') {
    const reply = excerpt(ev.text, 140);
    return reply ? { ...prev, reply } : prev;
  }
  const main = splitHandoffs(ev.text).text;
  const text = splitAidbRefs(main)?.text ?? main;
  const body = parsePeerMessage(text)?.text ?? text.replace(/^\[AgentPWA\] このPCのプログラム[^\n]*\n\n/, '');
  if (/^\[AgentPWA\] Hub の再起動|^\/compact\b/.test(body)) return prev;
  const topic = excerpt(body, 120);
  // 続行の指示だけでは話題が分からなくなるので、元の話題を残す。
  if (!topic || /^(?:はい|お願い(?:します)?|続けて|続き|了解|OK)[。！!]*$/i.test(topic)) return prev;
  return { topic };
}

/** 旧記録と巻き戻し用。新しい順に、直近の話題が確定するところまでだけ読む。 */
export function restoreOverview(events: Iterable<SessionEvent>, rewindTo?: string): SessionOverview {
  let overview: SessionOverview = {};
  for (const ev of events) {
    if (rewindTo) {
      if (ev.type === 'message' && ev.role === 'user' && ev.messageId === rewindTo) rewindTo = undefined;
      continue;
    }
    if (ev.type === 'rewound') {
      rewindTo = ev.messageId;
      continue;
    }
    const part = updateOverview({}, ev);
    overview = { ...part, ...overview };
    if (ev.type === 'message' && part.topic) break;
  }
  return overview;
}
