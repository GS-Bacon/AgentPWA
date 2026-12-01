// aidb の Todo のペイン（docs/architecture.md の 5.2）。表示は aidb の describe のスキーマから作る。
// - 表で直す（人が書ける項目だけ。保存は1項目ずつ、版 if_rev 付き。409 なら最新に戻して知らせる）
// - 詳細は、ペインの幅で形を変える: 1100 以上は右に並べる、760〜1100 は右に重ねる、760 未満は下から出す
// - Hub が中継する変更の通知で、開いている全端末の行がすぐ変わる（変わった行は光る）
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AidbChange, AidbCollection, AidbDescribe, AidbRecord } from '@agentpwa/hub/api';
import {
  AidbError,
  aidbApi,
  defaultCollection,
  defaultColumns,
  fieldLabel,
  isDone,
  listAll,
  sameValue,
  sortRecords,
  sortedCollections,
  titleField,
  cellText,
} from '../../lib/aidb.ts';
import { onAidbChange, showInfo, showToast, showUndo, useStore } from '../../lib/store.ts';
import { IconPlus, IconRefresh, IconSearch, IconTodo } from '../Icons.tsx';
import { TodoCreate, TodoDetail } from './TodoDetail.tsx';
import { TodoTable } from './TodoTable.tsx';

/** 端末ごとに覚える見た目の好み（DB ごと） */
interface Prefs {
  collection?: string;
  showDone?: boolean;
  detailWidth?: number;
  sheet?: number;
}

const PREFS_KEY = 'agentpwa.todo.v1';

function loadPrefs(db: string): Prefs {
  try {
    return (JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Record<string, Prefs>)[db] ?? {};
  } catch {
    return {};
  }
}

function savePrefs(db: string, p: Prefs): void {
  try {
    const all = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Record<string, Prefs>;
    all[db] = p;
    localStorage.setItem(PREFS_KEY, JSON.stringify(all));
  } catch {
    /* 覚えられなくても動作は続ける */
  }
}

type WidthMode = 'wide' | 'mid' | 'narrow';
const SHEET_STOPS = [35, 55, 90];

function useWidthMode(ref: React.RefObject<HTMLElement | null>): [WidthMode, number] {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setW(el.clientWidth);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return [w >= 1100 ? 'wide' : w >= 760 ? 'mid' : 'narrow', w];
}

export function TodoPane({
  db,
  path,
  agent,
  lead,
  trail,
  onHeadDragStart,
}: {
  db: string;
  /** 開いたプロジェクトのフォルダ（見出しの名前に使う） */
  path: string;
  /** 開いたプロジェクトの AI（同じフォルダの Claude と Codex のプロジェクトを見分けて、見出しの名前を選ぶ） */
  agent?: 'claude' | 'codex';
  lead?: React.ReactNode;
  trail?: React.ReactNode;
  /** 見出しをドラッグしてペインを動かす（iPad / Web） */
  onHeadDragStart?: (e: React.DragEvent) => void;
}) {
  const info = useStore((s) => s.info);
  const status = useStore((s) => s.aidb[db]);
  const linked = !!info?.aidb?.links.some((l) => l.db === db);
  const sameFolder = info?.folders.filter((f) => f.path.toLowerCase() === path.toLowerCase()) ?? [];
  const projectName = (sameFolder.find((f) => f.agent === agent) ?? sameFolder[0])?.name ?? db;

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [mode, rootWidth] = useWidthMode(rootRef);

  const [prefs, setPrefsState] = useState<Prefs>(() => loadPrefs(db));
  const setPrefs = (patch: Partial<Prefs>) =>
    setPrefsState((p) => {
      const next = { ...p, ...patch };
      savePrefs(db, next);
      return next;
    });

  const [describe, setDescribe] = useState<AidbDescribe | null>(null);
  const [records, setRecords] = useState<AidbRecord[]>([]);
  const [otherTitles, setOtherTitles] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<'view' | 'new' | null>(null);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [sheet, setSheet] = useState(() => prefs.sheet ?? 55);
  const [sheetDrag, setSheetDrag] = useState<number | null>(null);

  const collections = useMemo(() => (describe ? sortedCollections(describe) : []), [describe]);
  const c: AidbCollection | undefined = useMemo(() => {
    if (!describe) return undefined;
    return describe.collections.find((x) => x.name === prefs.collection) ?? defaultCollection(describe);
  }, [describe, prefs.collection]);

  // 通知の受け取りと保存は、いまの値を ref で読む（購読をやり直さないため）
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const cRef = useRef(c);
  cRef.current = c;
  const loadSeq = useRef(0);
  const pending = useRef(new Map<string, Promise<void>>());

  const upsert = useCallback((r: AidbRecord) => {
    setRecords((rs) => (rs.some((x) => x.id === r.id) ? rs.map((x) => (x.id === r.id ? r : x)) : [...rs, r]));
  }, []);
  const remove = useCallback((id: string) => setRecords((rs) => rs.filter((x) => x.id !== id)), []);
  const flashRow = useCallback((id: string) => {
    setFlash((s) => new Set(s).add(id));
    setTimeout(
      () =>
        setFlash((s) => {
          const n = new Set(s);
          n.delete(id);
          return n;
        }),
      1600,
    );
  }, []);

  /** relation の先（ほかのコレクション）の見出しを読む */
  const loadTitles = useCallback(
    async (d: AidbDescribe, col: AidbCollection, seq: number) => {
      const targets = new Set(Object.values(col.fields).filter((f) => f.type === 'relation' && f.target && f.target !== col.name).map((f) => f.target as string));
      const map = new Map<string, string>();
      for (const t of targets) {
        const tc = d.collections.find((x) => x.name === t);
        const tk = tc && titleField(tc);
        if (!tc || !tk) continue;
        const rs = await listAll(db, t, undefined, [tk]).catch(() => [] as AidbRecord[]);
        for (const r of rs) if (r[tk]) map.set(r.id, String(r[tk]));
      }
      if (seq === loadSeq.current) setOtherTitles(map);
    },
    [db],
  );

  /** 全部読み直す（スキーマも） */
  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError('');
    try {
      const d = await aidbApi.describe(db);
      if (seq !== loadSeq.current) return;
      setDescribe(d);
      const col = d.collections.find((x) => x.name === prefs.collection) ?? defaultCollection(d);
      if (!col) {
        setRecords([]);
        return;
      }
      const rs = await listAll(db, col.name);
      if (seq !== loadSeq.current) return;
      setRecords(rs);
      void loadTitles(d, col, seq);
    } catch (e) {
      if (seq === loadSeq.current) setError((e as Error).message);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [db, prefs.collection, loadTitles]);

  useEffect(() => {
    if (linked) void reload();
  }, [linked, reload]);

  // aidb サーバーにつながり直したら読み直す（止まっているあいだに開いたときなど）
  const prevState = useRef(status?.state);
  useEffect(() => {
    if (status?.state === 'ok' && prevState.current && prevState.current !== 'ok') void reload();
    prevState.current = status?.state;
  }, [status?.state, reload]);

  // 変更の通知: 変わったレコードだけ読み直して光らせる。スキーマの変更・送り直せなかったときは全部読み直す
  useEffect(
    () =>
      onAidbChange((d, ch: AidbChange | null) => {
        if (d !== db) return;
        const col = cRef.current;
        if (!ch || ch.type === 'schema' || ch.type === 'external' || !col) {
          void reload();
          return;
        }
        if (ch.collection !== col.name) {
          // relation の先の見出しが変わったかもしれない
          if (describe && Object.values(col.fields).some((f) => f.target === ch.collection)) void loadTitles(describe, col, loadSeq.current);
          return;
        }
        if (!ch.id) return;
        if (ch.type === 'deleted') {
          remove(ch.id);
          return;
        }
        const local = recordsRef.current.find((r) => r.id === ch.id);
        if (local && ch.rev !== undefined && ch.rev <= local.rev) return; // 自分の保存の通知など、もう持っている版
        const id = ch.id;
        aidbApi
          .get(db, id)
          .then((r) => {
            upsert(r);
            if (!pending.current.has(id)) flashRow(id);
          })
          .catch(() => {});
      }),
    [db, describe, reload, loadTitles, upsert, remove, flashRow],
  );

  /** 1項目を保存する。同じレコードの保存は順番に行う（前の保存の版を使うため） */
  const save = useCallback(
    (r: AidbRecord, key: string, value: unknown): void => {
      const col = cRef.current;
      if (!col) return;
      const run = async () => {
        const cur = recordsRef.current.find((x) => x.id === r.id) ?? r;
        if (sameValue(cur[key], value)) return;
        const before = cur[key] ?? null;
        upsert({ ...cur, [key]: value ?? undefined });
        try {
          const next = await aidbApi.patch(db, cur.id, cur.rev, { [key]: value });
          upsert(next);
          showUndo(`保存しました: ${fieldLabel(col, key)}`, () => save(next, key, before));
        } catch (e) {
          if (e instanceof AidbError && e.status === 409) {
            const latest = await aidbApi.get(db, cur.id).catch(() => null);
            if (latest) upsert(latest);
            else remove(cur.id);
            showToast('ほかで先に変わっていたので、最新の内容に戻しました。もう一度直してください');
          } else {
            upsert(cur);
            showToast(`保存できませんでした: ${(e as Error).message}`);
          }
        }
      };
      const prev = pending.current.get(r.id) ?? Promise.resolve();
      const p = prev.then(run);
      pending.current.set(r.id, p);
      void p.finally(() => {
        if (pending.current.get(r.id) === p) pending.current.delete(r.id);
      });
    },
    [db, upsert, remove],
  );

  const create = async (values: Record<string, unknown>): Promise<boolean> => {
    if (!c) return false;
    try {
      const r = await aidbApi.create(db, c.name, values);
      upsert(r);
      setSelected(r.id);
      setDetail('view');
      showInfo(`作りました: ${r.id}`);
      return true;
    } catch (e) {
      showToast(`作れませんでした: ${(e as Error).message}`);
      return false;
    }
  };

  // ---- 表に出す行 ----
  const titles = useMemo(() => {
    const m = new Map(otherTitles);
    const tk = c && titleField(c);
    if (tk) for (const r of records) if (r[tk]) m.set(r.id, String(r[tk]));
    return m;
  }, [records, otherTitles, c]);
  const columns = useMemo(() => (c ? defaultColumns(c) : []), [c]);
  const doneCount = c?.workflow ? records.filter((r) => isDone(c, r)).length : 0;
  const showDone = prefs.showDone ?? false;
  const rows = useMemo(() => {
    if (!c) return [];
    let rs = c.workflow && !showDone ? records.filter((r) => !isDone(c, r) || r.id === selected) : records;
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length) {
      rs = rs.filter((r) => {
        const text = [r.id, ...Object.entries(c.fields).map(([k, f]) => cellText(f, r[k], titles))].join(' ').toLowerCase();
        return terms.every((t) => text.includes(t));
      });
    }
    return sortRecords(rs, c, c.workflow?.sort);
  }, [records, c, showDone, q, titles, selected]);

  const remaining = c ? records.length - doneCount : 0;
  const questions = status?.collection === c?.name ? status?.questions : undefined;
  const selRecord = selected ? records.find((r) => r.id === selected) : undefined;
  const detailShown = detail === 'new' || (detail === 'view' && !!selRecord);

  // 狭い幅: 選んだ行が下からの詳細に隠れないよう送る
  useEffect(() => {
    if (mode !== 'narrow' || !detailShown || !selected) return;
    const sc = scrollRef.current;
    const row = sc?.querySelector<HTMLElement>(`[data-row="${CSS.escape(selected)}"]`);
    if (!sc || !row) return;
    const visible = sc.clientHeight * (1 - sheet / 100);
    const top = row.offsetTop - 28;
    if (top < sc.scrollTop || row.offsetTop + row.offsetHeight > sc.scrollTop + visible) sc.scrollTo({ top: Math.max(0, top - 8), behavior: 'smooth' });
  }, [mode, detailShown, selected, sheet]);

  const onSelect = (id: string, open: boolean) => {
    setSelected(id);
    if (open) setDetail('view');
    else if (detail === 'new') setDetail(null);
  };

  // ---- 詳細の幅（PC）と高さ（狭い幅）のドラッグ ----
  const detailWidth = Math.min(Math.max(prefs.detailWidth ?? 400, 300), Math.max(300, rootWidth - 360));
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = detailWidth;
    const move = (ev: PointerEvent) => setPrefsState((p) => ({ ...p, detailWidth: startW - (ev.clientX - startX) }));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setPrefsState((p) => {
        savePrefs(db, p);
        return p;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const startSheet = (e: React.PointerEvent) => {
    const body = rootRef.current?.querySelector<HTMLElement>('.todo-body');
    if (!body) return;
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    const startY = e.clientY;
    const startPct = sheet;
    const h = body.clientHeight;
    let cur = startPct;
    const move = (ev: PointerEvent) => {
      cur = Math.min(95, Math.max(5, startPct - ((ev.clientY - startY) / h) * 100));
      setSheetDrag(cur);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setSheetDrag(null);
      // 下まで下げたら閉じる。それ以外は近い段（35%・55%・90%）に止める
      if (cur < 22) {
        setDetail(null);
        return;
      }
      const stop = SHEET_STOPS.reduce((a, b) => (Math.abs(b - cur) < Math.abs(a - cur) ? b : a));
      setSheet(stop);
      setPrefs({ sheet: stop });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- 表示 ----
  const narrow = mode === 'narrow';
  const head = (
    <header className="todo-head" draggable={!!onHeadDragStart} onDragStart={onHeadDragStart} title={onHeadDragStart ? 'ドラッグしてペインを移動・分割' : undefined}>
      {lead}
      <span style={{ color: 'var(--fg-muted)', display: 'inline-flex', flex: 'none' }}>
        <IconTodo size={14} />
      </span>
      {collections.length > 1 && c ? (
        <select className="select" aria-label="コレクション" value={c.name} onChange={(e) => {
            setSelected(null);
            setDetail(null);
            setPrefs({ collection: e.target.value });
          }}>
          {collections.map((x) => (
            <option key={x.name} value={x.name}>
              {x.label || x.name}
            </option>
          ))}
        </select>
      ) : (
        <span style={{ fontSize: 13, fontWeight: 600, flex: 'none' }}>{c?.label || c?.name || 'Todo'}</span>
      )}
      {!narrow && (
        <span className="ellipsis muted" style={{ fontSize: 12, flex: '0 1 auto' }} title={path}>
          {projectName}
        </span>
      )}
      {c && (
        <span className="todo-stat" title={c.workflow ? '残り（完了以外）の件数' : '件数'}>
          <b>{c.workflow ? remaining : records.length}</b>
          {c.workflow ? ' 残り' : ' 件'}
          {questions !== undefined && questions > 0 && (
            <span className="q" title="人に聞くもの">
              {' '}
              · ? {questions}
            </span>
          )}
        </span>
      )}
      <span style={{ flex: '1 1 auto' }} />
      {!narrow || searchOpen ? (
        <input
          className="input"
          type="search"
          aria-label="Todo を検索"
          placeholder="検索…"
          value={q}
          autoFocus={narrow && searchOpen}
          onChange={(e) => setQ(e.target.value)}
          onBlur={() => !q && setSearchOpen(false)}
          style={{ width: narrow ? 120 : 160, flex: '0 1 auto' }}
        />
      ) : (
        <button className="btn btn-ghost btn-icon-sm" aria-label="検索" title="検索" onClick={() => setSearchOpen(true)}>
          <IconSearch size={14} />
        </button>
      )}
      {c?.workflow && (
        <button
          className={`btn btn-ghost todo-toggle${showDone ? ' on' : ''}`}
          aria-pressed={showDone}
          title={showDone ? '完了したものを隠す' : '完了したものも出す'}
          onClick={() => setPrefs({ showDone: !showDone })}
        >
          完了 {doneCount}
        </button>
      )}
      {c?.human_create && (
        <button
          className="btn btn-ghost btn-icon-sm"
          aria-label={`新しい${c.label || c.name}`}
          title={`新しい${c.label || c.name}`}
          onClick={() => {
            setSelected(null);
            setDetail('new');
          }}
        >
          <IconPlus size={14} />
        </button>
      )}
      <button className="btn btn-ghost btn-icon-sm" aria-label="読み直す" title="読み直す" onClick={() => void reload()}>
        <IconRefresh size={14} />
      </button>
      {trail}
    </header>
  );

  let body: React.ReactNode;
  if (!info) body = null;
  else if (!linked) body = <div className="empty">このプロジェクトには aidb の DB が結び付いていません（DB: {db}）</div>;
  else if (error && !describe) {
    body = (
      <div className="empty">
        <span>Todo を読めませんでした: {status?.state === 'error' && status.error ? status.error : error}</span>
        <button className="btn" onClick={() => void reload()}>
          もう一度読む
        </button>
      </div>
    );
  } else if (loading && !describe) body = <div className="empty">読み込み中…</div>;
  else if (!c) body = <div className="empty">この DB にはコレクションがありません</div>;
  else {
    const detailEl =
      detail === 'new' ? (
        <TodoCreate key={`new-${c.name}`} c={c} onCreate={create} onClose={() => setDetail(null)} />
      ) : selRecord ? (
        <TodoDetail c={c} record={selRecord} titles={titles} onSave={save} onClose={() => setDetail(null)} onOpenRecord={(id) => onSelect(id, true)} />
      ) : null;
    const sheetPct = sheetDrag ?? sheet;
    body = (
      <div className="todo-body">
        <div ref={scrollRef} className="todo-scroll" style={narrow && detailShown ? { paddingBottom: `${sheetPct}%` } : undefined}>
          {rows.length === 0 ? (
            <div className="empty">{q ? '見つかりません' : records.length > 0 ? 'すべて完了しています' : 'まだありません'}</div>
          ) : (
            <TodoTable c={c} rows={rows} columns={columns} titles={titles} selectedId={selected} flash={flash} rowHeight={mode === 'wide' ? 32 : 28} compact={narrow} onSelect={onSelect} onSave={save} />
          )}
        </div>
        {detailShown && detailEl && mode === 'wide' && (
          <aside className="todo-detail todo-detail-side" style={{ width: detailWidth }} aria-label="詳細">
            <div className="todo-resizer" role="separator" aria-orientation="vertical" aria-label="詳細の幅" onPointerDown={startResize} />
            {detailEl}
          </aside>
        )}
        {detailShown && detailEl && mode === 'mid' && (
          <aside className="todo-detail todo-detail-over" aria-label="詳細">
            {detailEl}
          </aside>
        )}
        {detailShown && detailEl && narrow && (
          <aside className={`todo-detail todo-detail-sheet${sheetDrag !== null ? ' dragging' : ''}`} style={{ height: `${sheetPct}%` }} aria-label="詳細">
            <div className="todo-grip" role="separator" aria-label="詳細の高さ（下まで下げると閉じる）" onPointerDown={startSheet} />
            {detailEl}
          </aside>
        )}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="todo-root">
      {head}
      {status?.state === 'error' && describe && (
        <div style={{ flex: 'none', padding: '4px 10px', fontSize: 12, color: 'var(--attention)', background: 'var(--attention-bg)', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="ellipsis" style={{ flex: 1 }}>
            変更の通知が止まっています: {status.error}
          </span>
          <button className="btn-x" aria-label="読み直す" onClick={() => void reload()}>
            <IconRefresh size={12} />
          </button>
        </div>
      )}
      {body}
    </div>
  );
}

/** 一覧のプロジェクトの下に出す「Todo n・? m」の行の中身 */
export function TodoCounts({ db }: { db: string }) {
  const st = useStore((s) => s.aidb[db]);
  if (!st) return <span className="muted">Todo</span>;
  if (st.state === 'error') {
    return (
      <>
        <span>{st.label ?? 'Todo'}</span>
        <span className="err ellipsis" title={st.error}>
          つながりません
        </span>
      </>
    );
  }
  return (
    <>
      <span>{st.label ?? 'Todo'}</span>
      {st.remaining !== undefined && <span style={{ fontVariantNumeric: 'tabular-nums' }}>{st.remaining}</span>}
      {st.questions !== undefined && st.questions > 0 && <span className="q">· ? {st.questions}</span>}
    </>
  );
}
