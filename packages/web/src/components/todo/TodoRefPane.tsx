import { DEFAULT_AGENT, type AgentKind } from '@agentpwa/shared';
// 会話の中の Todo の番号（T-1S7Q など）から開く、Todo の詳細のペイン（docs/architecture.md の 5.2「会話の中の番号」）。
// iPad / Web のペインと、iPhone の全画面で共通に使う。セッションごとに 1 枚で、同じセッションで別の番号を押すと中身が替わる。
// - 番号の DB は、渡された DB（発言の @ID の DB）→ セッションのプロジェクトの DB → ほかの結び付いた DB の順に探す
// - 直し方は Todo の一覧のペインの詳細と同じ（人が書ける項目だけ。1項目ずつ、版 if_rev 付き。409 なら最新に戻して知らせる）
// - 詳細の中の関連（relation）を押すと、このペインの中で移る（「← 戻る」で戻れる）
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AidbCollection, AidbDescribe, AidbRecord } from '@agentpwa/hub/api';
import { AidbError, aidbApi, fieldLabel, sameValue, titleField } from '../../lib/aidb.ts';
import { collectionOfId, refUrl, resolveRef, sessionDb, useRefTarget } from '../../lib/aidbRefs.ts';
import { openNoticeUrl } from '../../lib/push.ts';
import { getState, onAidbChange, showToast, showUndo, useStore } from '../../lib/store.ts';
import { folderByPath } from '../../lib/projects.ts';
import { IconRefresh, IconTodo } from '../Icons.tsx';
import { RefSessions } from './RefSessions.tsx';
import { refMenuItems } from './refMenu.ts';
import { TodoDetail } from './TodoDetail.tsx';
import { TodoPopout } from './TodoPopout.tsx';

interface Loaded {
  db: string;
  describe: AidbDescribe;
  record: AidbRecord;
}

/** 関連の先のレコードの見出し（relation の値を名前で出すため）。多すぎるときは先頭だけ */
async function relationTitles(db: string, d: AidbDescribe, c: AidbCollection, r: AidbRecord): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const [k, f] of Object.entries(c.fields)) {
    if (f.type !== 'relation') continue;
    const v = r[k];
    for (const x of Array.isArray(v) ? v : v ? [v] : []) ids.add(String(x));
  }
  const out = new Map<string, string>();
  await Promise.all(
    [...ids].slice(0, 40).map((id) =>
      aidbApi
        .get(db, id)
        .then((x) => {
          const tc = collectionOfId(d, id);
          const tf = tc ? titleField(tc) : undefined;
          if (tf && x[tf] !== undefined && x[tf] !== null) out.set(id, String(x[tf]));
        })
        .catch(() => {}),
    ),
  );
  return out;
}

export function TodoRefPane({
  sessionId,
  id,
  db: hint,
  onPopOut,
  lead,
  trail,
  onHeadDragStart,
}: {
  sessionId: string;
  id: string;
  db?: string;
  onPopOut?: () => void;
  lead?: React.ReactNode;
  trail?: React.ReactNode;
  onHeadDragStart?: (e: React.DragEvent) => void;
}) {
  const session = useStore((s) => s.sessions[sessionId]);
  const info = useStore((s) => s.info);
  /** 今出しているレコード（関連を押して移ったもの）と、戻る先 */
  const [cur, setCur] = useState<string>(id);
  const [stack, setStack] = useState<string[]>([]);
  const [data, setData] = useState<Loaded | null>(null);
  const [titles, setTitles] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [nonce, setNonce] = useState(0);
  const dataRef = useRef<Loaded | null>(null);
  dataRef.current = data;
  /** 同じレコードの保存は順番に行う（前の保存の版を使うため） */
  const pending = useRef<Promise<void>>(Promise.resolve());

  // 押した番号が替わったら、その番号から出し直す
  useEffect(() => {
    setCur(id);
    setStack([]);
  }, [id, hint]);

  // 読む（DB は、前に見つけた DB を先に試す）
  useEffect(() => {
    let alive = true;
    setError(null);
    setMissing(false);
    const prevDb = dataRef.current?.db;
    if (dataRef.current?.record.id !== cur) setData(null);
    resolveRef(sessionId, cur, cur === id ? hint ?? prevDb : prevDb)
      .then((r) => {
        if (!alive) return;
        if (!r) {
          setMissing(true);
          setData(null);
          return;
        }
        setData(r);
        const c = collectionOfId(r.describe, r.record.id);
        if (c) void relationTitles(r.db, r.describe, c, r.record).then((t) => alive && setTitles(t));
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, cur, hint, nonce]);

  // 変更の通知: 出しているレコードが変わったら読み直す
  useEffect(
    () =>
      onAidbChange((d, ch) => {
        const cd = dataRef.current;
        if (!cd || d !== cd.db) return;
        // ほかのレコードの変更は読まない（external も ID が分かれば同じ）
        if (ch && ch.id && ch.id !== cd.record.id && ch.type !== 'schema') return;
        if (ch?.type === 'deleted' && ch.id === cd.record.id) {
          setMissing(true);
          setData(null);
          return;
        }
        if (ch?.rev !== undefined && ch.rev <= cd.record.rev) return;
        Promise.all([aidbApi.get(cd.db, cd.record.id), ch && ch.type !== 'schema' ? Promise.resolve(cd.describe) : aidbApi.describe(cd.db)])
          .then(([record, describe]) => {
            if (dataRef.current?.record.id === record.id) setData({ db: cd.db, describe, record });
          })
          .catch(() => {});
      }),
    [],
  );

  const save = useCallback((r: AidbRecord, key: string, value: unknown): void => {
    const run = async () => {
      const cd = dataRef.current;
      if (!cd || cd.record.id !== r.id) return;
      const c = collectionOfId(cd.describe, r.id);
      const now = cd.record;
      if (sameValue(now[key], value)) return;
      const before = now[key] ?? null;
      setData({ ...cd, record: { ...now, [key]: value ?? undefined } });
      try {
        const next = await aidbApi.patch(cd.db, now.id, now.rev, { [key]: value });
        if (dataRef.current?.record.id === next.id) setData({ ...cd, record: next });
        showUndo(`保存しました: ${c ? fieldLabel(c, key) : key}`, () => save(next, key, before));
      } catch (e) {
        if (e instanceof AidbError && e.status === 409) {
          const latest = await aidbApi.get(cd.db, now.id).catch(() => null);
          if (latest && dataRef.current?.record.id === latest.id) setData({ ...cd, record: latest });
          showToast('ほかで先に変わっていたので、最新の内容に戻しました。もう一度直してください');
        } else {
          if (dataRef.current?.record.id === now.id) setData({ ...cd, record: now });
          showToast(`保存できませんでした: ${(e as Error).message}`);
        }
      }
    };
    pending.current = pending.current.then(run, run);
  }, []);

  const go = (next: string) => {
    if (next === cur) return;
    setStack((s) => [...s, cur]);
    setCur(next);
  };
  const back = () => {
    const prev = stack[stack.length - 1];
    if (!prev) return;
    setStack((s) => s.slice(0, -1));
    setCur(prev);
  };

  /** その DB のプロジェクト（このセッションのプロジェクトがその DB を使うならそれ、ほかは DB を結んだプロジェクト） */
  const projectOf = (db: string): { cwd: string; agent: AgentKind } | null => {
    const { info: inf } = getState();
    if (session && sessionDb(inf, session) === db) return { cwd: session.cwd, agent: session.agent };
    const link = inf?.aidb?.links.find((l) => l.db === db);
    return link ? { cwd: link.path, agent: folderByPath(inf, link.path)?.agent ?? DEFAULT_AGENT } : null;
  };
  /** Todo の一覧のペインで開く（その DB のプロジェクトで） */
  const openInList = () => {
    if (!data) return;
    const project = projectOf(data.db);
    if (project) openNoticeUrl(refUrl(data.db, data.record.id, project));
  };
  /** 見出しの右クリック・長押しのメニュー（一覧の行と同じ。新しいセッションはその DB のプロジェクトで始める） */
  const refTarget = useRefTarget(data?.db ?? '');
  const titleMenu = () => {
    if (!data) return [];
    const project = projectOf(data.db);
    const folder = project ? folderByPath(getState().info, project.cwd, project.agent) : undefined;
    return refMenuItems({ db: data.db, folder, id: data.record.id, refTarget });
  };

  const c = data ? collectionOfId(data.describe, data.record.id) : undefined;
  const project = data && projectOf(data.db);
  const prevTitle = (() => {
    const p = stack[stack.length - 1];
    return p ? p : undefined;
  })();

  return (
    <div className="viewer" style={{ flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <header className="viewer-head" draggable={!!onHeadDragStart} onDragStart={onHeadDragStart}>
        {lead}
        <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <h2 className="ellipsis" style={{ fontSize: 12.5, fontWeight: 600 }} data-hover={cur}>
            <span className="mono">{cur}</span>
            {c && <span className="muted" style={{ fontWeight: 400 }}> · {c.label || c.name}</span>}
          </h2>
          <span className="ellipsis muted" style={{ fontSize: 11 }}>
            {data ? `DB ${data.db}` : ''}
            {session ? `${data ? ' · ' : ''}${session.title}` : ''}
          </span>
        </div>
        <button className="btn btn-ghost btn-icon-sm" aria-label="読み直す" data-hover="読み直す" onClick={() => setNonce((n) => n + 1)}>
          <IconRefresh size={14} />
        </button>
        {data && info?.aidb?.links.some((l) => l.db === data.db) && (
          <button className="btn btn-ghost btn-icon-sm" aria-label="Todo の一覧で開く" data-hover="Todo の一覧で開く" onClick={openInList}>
            <IconTodo size={14} />
          </button>
        )}
        {data && project && c && <TodoPopout target={{ db: data.db, path: project.cwd, agent: project.agent, coll: c.name, id: data.record.id }} onPopOut={onPopOut} />}
        {trail}
      </header>
      <div className="todo-detail" style={{ flex: '1 1 auto', minHeight: 0 }}>
        {error ? (
          <div className="empty">読み込めません: {error}</div>
        ) : missing ? (
          <div className="empty">{cur} は、結び付いた DB のどこにも見つかりません</div>
        ) : data && c ? (
          <TodoDetail
            c={c}
            record={data.record}
            titles={titles}
            onSave={save}
            onBack={prevTitle ? back : undefined}
            backLabel={prevTitle}
            onOpenRecord={go}
            onJump={(_col, next) => go(next)}
            titleMenu={titleMenu}
            extra={<RefSessions db={data.db} id={data.record.id} />}
          />
        ) : data ? (
          <div className="empty">{cur} のコレクションが分かりません</div>
        ) : (
          <div className="empty">読み込み中…</div>
        )}
      </div>
    </div>
  );
}
