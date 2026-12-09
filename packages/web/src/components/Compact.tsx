// 会話の圧縮（自動の圧縮・/compact）の表示: 会話の中の区切り線と、一覧の行の印
import type { SessionSummary } from '@agentpwa/hub/api';
import { compactDetail, shortDateTime } from '../lib/compact.ts';
import type { Item } from '../lib/transcript.ts';
import { IconCompact } from './Icons.tsx';

type CompactItem = Extract<Item, { kind: 'compact' }>;

/** 会話の中で、圧縮が起きた場所に出す区切り線。要約は畳んでおき、開けば読める */
export function CompactDivider({ item }: { item: CompactItem }) {
  const detail = compactDetail(item);
  const when = shortDateTime(item.at);
  const label =
    item.state === 'running'
      ? '会話を圧縮しています…'
      : item.state === 'failed'
        ? `会話を圧縮できませんでした${item.error ? `（${item.error}）` : ''}`
        : `ここで会話を圧縮しました${detail ? `（${detail}）` : ''}`;
  return (
    <div className={`compact-sep compact-${item.state}`} role="separator" aria-label={label}>
      <div className="compact-line">
        <span className="compact-text">
          <IconCompact size={12} /> {label}
          {when && <span className="compact-when"> · {when}</span>}
        </span>
      </div>
      {item.state === 'running' && detail && <div className="compact-sub">{detail}</div>}
      {item.summary && (
        <details className="compact-summary">
          <summary>要約を見る</summary>
          <div className="compact-summary-body">{item.summary}</div>
        </details>
      )}
    </div>
  );
}

/** 一覧の行に出す圧縮の印。圧縮中と、圧縮したあと次に送るまで出す */
export function CompactMark({ s }: { s: Pick<SessionSummary, 'compact'> }) {
  const c = s.compact;
  if (!c) return null;
  const detail = compactDetail(c);
  const when = shortDateTime(c.at);
  const hover =
    c.state === 'running'
      ? `会話を圧縮しています${detail ? `（${detail}）` : ''}`
      : c.state === 'failed'
        ? '会話を圧縮できませんでした'
        : `${when ? `${when} に` : ''}会話を圧縮しました${detail ? `（${detail}）` : ''}`;
  const text = c.state === 'running' ? '圧縮中' : c.state === 'failed' ? '圧縮失敗' : '圧縮済';
  return (
    <span className={`compact-mark compact-mark-${c.state}`} role="img" data-hover={hover} aria-label={hover}>
      <IconCompact size={12} />
      {text}
    </span>
  );
}
