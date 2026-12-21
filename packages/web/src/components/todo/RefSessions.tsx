// Todo などの詳細の「セッション」の欄: そのレコードを入力欄の @ID で参照したセッション（docs/architecture.md の 5.2「セッションからの参照」）。
// 「ここから始めた」（最初の発言で参照した）と「参照」を分け、返答待ちを先頭、アーカイブは最後に出す。押すとそのセッションを開く。
import { useEffect, useState } from 'react';
import type { AidbRefSession } from '@agentpwa/hub/api';
import { openFile, openFileInWindow } from '../../lib/viewer.ts';
import { api } from '../../lib/api.ts';
import { onAidbRefs, openSession, useStore } from '../../lib/store.ts';
import { elapsed, statusView } from '../../lib/format.ts';
import { AgentIcon } from '../Icons.tsx';
import { isTodoWindow, todoHost } from './todoHost.ts';

export function RefSessions({ db, id }: { db: string; id: string }) {
  const [list, setList] = useState<AidbRefSession[] | null>(null);
  const [n, setN] = useState(0);
  // 一覧に出ているセッションは、今の状態（名前・返答待ちなど）を使う
  const live = useStore((s) => s.sessions);
  // 参照の登録時には回答前なので、作業終了でもう一度成果物を取得する。
  const statuses = list?.map(r => live[r.session.id]?.status).join(',');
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
  }, [db, id, n, statuses]);
  if (!list || list.length === 0) return null;
  const show = (sessionId: string, path?: string) => {
    const host = todoHost();
    if (!host && isTodoWindow()) {
      if (path) openFileInWindow(sessionId, path);
      else window.open('/#/s/' + encodeURIComponent(sessionId), '_blank', 'noopener');
      return;
    }
    if (path) (host?.openFile ?? openFile)(sessionId, path);
    else (host?.openSession ?? openSession)(sessionId);
    if (host) window.opener.focus();
  };
  const rows = list
    .map((r) => ({ ...r, session: live[r.session.id] ?? r.session }))
    .sort((a, b) => Number(a.session.archived) - Number(b.session.archived) || a.session.rank - b.session.rank || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return (
    <section className="todo-long">
      {rows.some(r => r.outputs?.length) && <>
        <h3>成果物</h3>
        {rows.filter(r => r.outputs?.length).map(r => <div className="todo-childlist" key={r.session.id}>
          <small className="muted">{r.session.title}</small>
          {r.outputs!.map(o => <button className="todo-childitem" key={o.path} onClick={() => show(r.session.id,o.path)} data-hover={o.path}>
            <span className="ellipsis">{o.path.split('/').pop()}</span><small className="muted">{elapsed(o.at)}前</small>
          </button>)}
        </div>)}
      </>}
      <h3>
        セッション<span style={{ fontWeight: 400 }}> {rows.length}</span>
      </h3>
      <div className="todo-childlist">
        {rows.map((r) => {
          const st = r.session.archived ? { label: 'アーカイブ済み', cls: 'st-idle' } : statusView(r.session);
          return (
            <button
              key={r.session.id}
              className={`todo-childitem${r.session.archived ? ' done' : ''}`}
              onClick={() => show(r.session.id)}
              data-hover={`${r.session.title}\n${r.first ? 'この ID から始めたセッション' : 'この ID を参照したセッション'}`}
            >
              <span className={`todo-child-dot ${st.cls}`} style={{ background: 'currentColor' }} />
              <AgentIcon agent={r.session.agent} size={12} />
              <span className="ellipsis">{r.session.title}</span>
              <small className="muted" style={{ marginLeft: 'auto', flex: 'none' }}>
                {r.first ? 'ここから始めた' : '参照'} · <span className={st.cls}>{st.label}</span> · {elapsed(r.at)}前
              </small>
            </button>
          );
        })}
      </div>
    </section>
  );
}
