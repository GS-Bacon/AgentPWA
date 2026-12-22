import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_KINDS, formatAidbRefs, formatHandoffs, formatPeerMessage, type SessionEvent } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import { peerSummary } from '../src/components/PeerMessage.tsx';
import { SentMessage, UserMessage } from '../src/components/UserMessage.tsx';
import { buildItems } from '../src/lib/transcript.ts';
import { historyOf } from '../src/lib/inputHistory.ts';

vi.mock('../src/lib/store.ts', async (importOriginal) => {
  const store = await importOriginal<typeof import('../src/lib/store.ts')>();
  return { ...store, useStore: (select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});
vi.mock('../src/lib/aidbRefs.ts', () => ({ useRefPrefixes: () => new Set(), refIdRanges: () => [] }));

const session = { id: 'me', agent: 'codex', status: 'idle' } as SessionSummary;
const at = '2026-12-20T00:00:00Z';
const text = '動作を確認しました。\n補足の内容です。';
const props = { session, at, messageId: 'm', last: true, rewindable: false };

describe('セッション間のメッセージ', () => {
  it.each(AGENT_KINDS)('%s の申し送りは発言とは別の行に表示し、入力履歴には戻さない', (agent) => {
    const from = { sessionId: 'other', title: '確認係', agent };
    const raw = formatHandoffs('元の依頼', [{ from, topic: '仕様', text }]);
    const html = renderToStaticMarkup(<UserMessage {...props} text={raw} />);
    expect(html).toContain('元の依頼');
    expect(html).toContain('申し送り（仕様）');
    expect(html).toContain('確認係');
    expect(html).not.toMatch(/補足|AgentPWA|sessionId/);
    expect(historyOf([{ type: 'message', sessionId: 'me', messageId: 'm', seq: 1, at, role: 'user', text: raw }])).toEqual(['元の依頼']);
  });

  it.each(AGENT_KINDS)('%s との送受信を区別し、最初は要約だけ出す', (agent) => {
    const peer = { sessionId: 'other', title: '確認係', agent };
    const raw = formatAidbRefs(formatPeerMessage(peer, text), 'test');
    const received = renderToStaticMarkup(<UserMessage {...props} text={raw} />);
    const sent = renderToStaticMarkup(<SentMessage session={session} to={peer} at={at} text={text} />);
    expect(received).toContain('↙ 受信');
    expect(sent).toContain('↗ 送信');
    for (const html of [received, sent]) {
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain('確認係');
      expect(html).toContain('動作を確認しました。');
      expect(html).not.toMatch(/補足|AgentPWA|agentpwa-refs/);
    }
  });

  it('人の発言は全文を表示する', () => {
    const html = renderToStaticMarkup(<UserMessage {...props} text={text} />);
    expect(html).toContain(text);
    expect(html).not.toContain('peer-toggle');
  });

  it('改行、疑問符、英語、長い文でも短い1文に収める', () => {
    expect(peerSummary('  \n確認依頼\n補足')).toBe('確認依頼');
    expect(peerSummary('完了ですか？次の依頼です。')).toBe('完了ですか？');
    expect(peerSummary('v1.2 passed. More details.')).toBe('v1.2 passed.');
    expect(peerSummary('😀'.repeat(50))).toBe('😀'.repeat(39) + '…');
  });

  it('送信は会話の独立した行になり、入力履歴に入らない', () => {
    const to = { sessionId: 'other', title: '確認係', agent: 'claude' } as const;
    const events: SessionEvent[] = [{ sessionId: session.id, seq: 1, at, type: 'peer_sent', to, text }];
    expect(buildItems(events)).toMatchObject([{ kind: 'peer_sent', to, text, at }]);
    expect(historyOf(events)).toEqual([]);
  });
});
