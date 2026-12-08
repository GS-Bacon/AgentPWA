// Todo などの詳細の「セッション」の欄: そのレコードを入力欄の @ID で参照したセッション（docs/architecture.md の 5.2「セッションからの参照」）。
// 「ここから始めた」（最初の発言で参照した）と「参照」を分け、返答待ちを先頭、アーカイブは最後に出す。押すとそのセッションを開く。
import { useEffect, useState } from 'react';
import type { AidbRefSession, SessionSummary } from '@agentpwa/hub/api';
import { api } from '../../lib/api.ts';
import { onAidbRefs, openSession, useStore } from '../../lib/store.ts';
import { elapsed } from '../../lib/format.ts';
import { AgentIcon } from '../Icons.tsx';

/** 状態の短い言葉と色 */
function statusOf(s: SessionSummary): { label: string; color: string } {
  if (s.archived) return { label: 'アーカイブ', color: 'var(--fg-faint)' };
  if (s.rank === 1) return { label: '返答待ち', color: 'var(--attention)' };
  if (s.status === 'running' || s.status === 'starting') return { label: '作業中', color: 'var(--running)' };
  if (s.status === 'error') return { label: 'エラー', color: 'var(--danger)' };
  return { label: '終わった', color: 'var(--fg-faint)' };
}

export function RefSessions({ db, id }: { db: string; id: string }) {
  const [list, setList] = useState<AidbRefSession[] | null>(null);
  const [n, setN] = useState(0);
  // 一覧に出ているセッションは、今の状態（名前・返答待ちなど）を使う
  const live = useStore((s) => s.sessions);
  useEffect(() => onAidbRefs((d, ids) => d === db && ids.includes(id) && setN((x) => x + 1)), [db, id]);
  useEffect(() => {
    let alive = true;
    api
      .aidbRefs(db, id)
      .then((r) => alive && setList(r.sessions))
      .catch(() => alive && setList([]));
    return () => {
      alive = false;
    };
  }, [db, id, n]);
  if (!list || list.length === 0) return null;
  const rows = list
    .map((r) => ({ ...r, session: live[r.session.id] ?? r.session }))
    .sort((a, b) => Number(a.session.archived) - Number(b.session.archived) || a.session.rank - b.session.rank || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return (
    <section className="todo-long">
      <h3>
        セッション<span style={{ fontWeight: 400 }}> {rows.length}</span>
      </h3>
      <div className="todo-childlist">
        {rows.map((r) => {
          const st = statusOf(r.session);
          return (
            <button
              key={r.session.id}
              className={`todo-childitem${r.session.archived ? ' done' : ''}`}
              onClick={() => openSession(r.session.id)}
              data-hover={`${r.session.title}\n${r.first ? 'この ID から始めたセッション' : 'この ID を参照したセッション'}`}
            >
              <span className="todo-child-dot" style={{ background: st.color }} />
              <AgentIcon agent={r.session.agent} size={12} />
              <span className="ellipsis">{r.session.title}</span>
              <small className="muted" style={{ marginLeft: 'auto', flex: 'none' }}>
                {r.first ? 'ここから始めた' : '参照'} · {st.label} · {elapsed(r.at)}前
              </small>
            </button>
          );
        })}
      </div>
    </section>
  );
}
