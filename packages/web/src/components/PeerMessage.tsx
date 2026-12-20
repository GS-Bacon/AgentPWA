import { useState, type ReactNode } from 'react';
import type { PeerSession } from '@agentpwa/shared';
import { openSession, useStore } from '../lib/store.ts';
import { AgentIcon, IconChevron } from './Icons.tsx';

const sentences = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ja', { granularity: 'sentence' }) : null;

/** Hub が両 AI に案内した冒頭の1文。以前の長い発言や句読点のない文も短く収める。 */
export function peerSummary(text: string): string {
  const start = text.trimStart().slice(0, 100);
  const sentence = sentences?.segment(start).containing(0)?.segment ?? start.match(/^[^。！？!?\r\n]*[。！？!?]?/)?.[0];
  const first = sentence?.trim() || 'メッセージ';
  const chars = Array.from(first);
  return chars.length > 40 ? chars.slice(0, 39).join('') + '…' : first;
}

interface PeerMessageProps {
  direction: 'sent' | 'received';
  peer: PeerSession;
  text: string;
  children: ReactNode;
}

/** 要約の開閉と、相手のセッションに移る操作を分ける。 */
export function PeerMessage({ direction, peer, text, children }: PeerMessageProps) {
  const [open, setOpen] = useState(false);
  const current = useStore((s) => s.sessions[peer.sessionId]);
  const title = current?.title ?? peer.title;
  const sent = direction === 'sent';
  const label = `${sent ? '送信先' : '送信元'}「${title}」${current ? 'を開く' : '（削除済み）'}`;
  return (
    <div className={`peer-message peer-${direction}`}>
      <div className="peer-head">
        <button type="button" className="peer-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <IconChevron size={14} />
          <span className="peer-direction">{sent ? '↗ 送信' : '↙ 受信'}</span>
          {!open && <span className="ellipsis">{peerSummary(text)}</span>}
        </button>
        <button type="button" className="peer-session" disabled={!current} aria-label={label} data-hover={label} onClick={() => openSession(peer.sessionId)}>
          <AgentIcon agent={peer.agent} size={13} />
          <span className="ellipsis">{title}</span>
        </button>
      </div>
      {open && children}
    </div>
  );
}
