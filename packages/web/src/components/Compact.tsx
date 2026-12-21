// 会話の圧縮（自動の圧縮・/compact）の表示: 会話の中の区切り線と、一覧の行の印
import type { SessionSummary } from '@agentpwa/hub/api';
import { compactAmount, compactDetail, shortDateTime } from '../lib/compact.ts';
import type { Item } from '../lib/transcript.ts';
import { IconCompact } from './Icons.tsx';

type CompactItem = Extract<Item, { kind: 'compact' }>;

/** 圧縮した位置を示す。線を開くと、タッチ端末でも詳細と要約を読める。 */
export function CompactDivider({ item }: { item: CompactItem }) {
  const failed = item.state === 'failed';
  const label = failed ? '圧縮失敗' : item.state === 'running' ? '会話を圧縮中' : '会話を圧縮しました';
  const info = [label, compactDetail(item), shortDateTime(item.at)].filter(Boolean).join(' · ');
  const amount = item.state === 'done' ? compactAmount(item) : '';
  const accessible = [label, amount, item.summary ? '詳細と要約' : '詳細'].filter(Boolean).join('。');
  return (
    <details className={`compact-sep compact-${item.state}`}>
      <summary className="compact-line" data-hover={info} aria-label={accessible}>
        <IconCompact size={16} />
        {failed ? label : amount}
      </summary>
      <div className="compact-info">{info}</div>
      {failed && item.error && <div className="compact-error">{item.error}</div>}
      {item.summary && <div className="compact-summary-body">{item.summary}</div>}
    </details>
  );
}

/** 一覧の圧縮の印。左の一覧では成功した時点で消す。 */
export function CompactMark({ s, hideDone = false }: { s: Pick<SessionSummary, 'compact'>; hideDone?: boolean }) {
  const c = s.compact;
  if (!c || (hideDone && c.state === 'done')) return null;
  const detail = compactDetail(c);
  const when = shortDateTime(c.at);
  const hover =
    c.state === 'running'
      ? `会話を圧縮しています${detail ? `（${detail}）` : ''}`
      : c.state === 'failed'
        ? '会話を圧縮できませんでした'
        : `${when ? `${when} に` : ''}会話を圧縮しました${detail ? `（${detail}）` : ''}`;
  return (
    <span className={`compact-mark compact-mark-${c.state}`} role="img" data-hover={hover} aria-label={hover}>
      <IconCompact size={12} />
      {c.state === 'failed' && '圧縮失敗'}
    </span>
  );
}
