import { type AgentKind } from '@agentpwa/shared';
// aidb の Todo のペイン（docs/architecture.md の 5.2）。表示は aidb の describe のスキーマから作る。
// - 表で直す（人が書ける項目だけ。保存は1項目ずつ、版 if_rev 付き。409 なら最新に戻して知らせる）
// - 詳細は、ペインの幅で形を変える: 1100 以上は右に並べる、760〜1100 は右に重ねる、760 未満は下から出す
// - Hub が中継する変更の通知で、開いている全端末の行がすぐ変わる（変わった行は光る）
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AidbChange, AidbCollection, AidbDescribe, AidbRecord, AidbViewPrefs } from '@agentpwa/hub/api';
import {
  AidbError,
  aidbApi,
  defaultCollection,
  defaultColumns,
  fieldLabel,
  isDone,
  listAll,
  loadViewPrefs,
  sameValue,
  saveViewPrefs,
  sortedCollections,
  titleField,
  cellText,
} from '../../lib/aidb.ts';
import { buildDisplay, childSet, columnLayout, countBy, isQuestion, summaryField, treeField, type ChildSet } from '../../lib/aidbView.ts';
import { clearTodoFocus, getState, onAidbChange, onAidbPrefs, showInfo, showToast, showUndo, useStore } from '../../lib/store.ts';
import { setTodoHover, useModHeld, useRefTarget } from '../../lib/aidbRefs.ts';
import { ContextMenu, useLongPress, type MenuItem } from '../common.tsx';
import { refInto as refIntoDb, refMenuItems } from './refMenu.ts';
import { RefSessions } from './RefSessions.tsx';
import { Advanced, CompactActions, FilterEditor, ViewIcon, ViewPanel, conditionLabel, type Controls, type Panel } from './TodoControls.tsx';
import { TodoCards } from './TodoCards.tsx';
import { emptyQuery, matchCondition, type Condition, type Query } from '../../lib/todoQuery.ts';
import { openNoticeUrl } from '../../lib/push.ts';
import { ChildList, ColumnSettings, QuestionBox } from './extras.tsx';
import { HtmlView } from './HtmlView.tsx';
import { createReloadScheduler } from '../../lib/reloadScheduler.ts';
import { IconMore, IconPlus, IconRefresh, IconSearch, IconTodo } from '../Icons.tsx';
import { folderByPath } from '../../lib/projects.ts';
import { projectHeadStyle, projectListStyle } from '../../lib/format.ts';
import { TodoCreate, TodoDetail } from './TodoDetail.tsx';
import './todoViews.css';
import { TodoTable } from './TodoTable.tsx';
import { catalogSuppliers, hasPartList, matchesCatalog, numberLedger, partListRows } from '../../lib/partList.ts';
import { TodoPopout } from './TodoPopout.tsx';
import { todoHost } from './todoHost.ts';
import { todoHash, type TodoLocation } from '../../lib/todoWindow.ts';

/** 端末ごとに覚える見た目の好み（DB ごと） */
interface Prefs {
  collection?: string;
  partList?: boolean;
  numbers?: AidbViewPrefs;
  boards?: Record<string, boolean>;
  showDone?: boolean;
  detailWidth?: number;
  sheet?: number;
  /** コレクションごとの列の幅（見出しの右端のドラッグで変えたもの。端末ごとに覚える） */
  widths?: Record<string, Record<string, number>>;
  /** タブ（select の項目の値で絞り込む）。field は項目名、value は選んだ値（null は「すべて」） */
  tab?: { field: string; value: string | null };
}

/** 画面の移動で戻れるようにする、コレクションごとの見え方（開き具合・絞り込み） */
interface ViewState {
  query: Query;
  search: string;
  supplier: string;
  /** 集計の帯で選んだ値（状態など） */
  value: string | null;
  /** 人に聞くものだけ */
  questions: boolean;
  /** 畳んだツリーの行 */
  collapsed: string[];
  /** 畳んだまとまり */
  groupsClosed: string[];
}

const EMPTY_VIEW: ViewState = { query: emptyQuery, search: '', supplier: '', value: null, questions: false, collapsed: [], groupsClosed: [] };

function viewId(name: string, prefs: Prefs) {
  return name + (name === 'part' && prefs.partList ? ':numbers' : prefs.boards?.[name] ? ':board' : '');
}

function restoredView(t: TodoLocation): ViewState {
  return { ...EMPTY_VIEW, query: t.conditions ?? emptyQuery, search: t.query ?? '', supplier: t.catalogFilter ?? '',
    value: t.value ?? null, questions: !!t.questions };
}

/** 「← 戻る」で戻る先 */
interface BackEntry {
  collection: string;
  selected: string | null;
  detail: 'view' | 'new' | null;
  view: ViewState;
  key: string;
  scrollTop: number;
  label: string;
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
  standalone,
  onPopOut,
  onSwitchDb,
  lead,
  trail,
  onHeadDragStart,
}: {
  db: string;
  /** 開いたプロジェクトのフォルダ（見出しの名前に使う） */
  path: string;
  /** 開いたプロジェクトの AI（同じフォルダの Claude と Codex のプロジェクトを見分けて、見出しの名前を選ぶ） */
  agent?: AgentKind;
  standalone?: TodoLocation;
  onPopOut?: () => void;
  onSwitchDb?: (target: { db: string; path: string; agent?: AgentKind }) => void;
  lead?: React.ReactNode;
  trail?: React.ReactNode;
  /** 見出しをドラッグしてペインを動かす（iPad / Web） */
  onHeadDragStart?: (e: React.DragEvent) => void;
}) {
  const info = useStore((s) => s.info);
  const status = useStore((s) => s.aidb[db]);
  const linked = !!info?.aidb?.links.some((l) => l.db === db);
  const folder = folderByPath(info, path, agent);
  const projectName = folder?.name ?? db;

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [mode, rootWidth] = useWidthMode(rootRef);

  const [prefs, setPrefsState] = useState<Prefs>(() => ({
    ...loadPrefs(db), ...(standalone?.coll ? { collection: standalone.coll } : {}),
  }));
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
  const [selected, setSelected] = useState<string | null>(standalone?.id ?? null);
  const [detail, setDetail] = useState<'view' | 'new' | null>(standalone?.id || standalone?.child ? 'view' : null);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [treeVisit, setTreeVisit] = useState<{ id: string; scroll: number } | null>(null);
  const [ledgerError, setLedgerError] = useState(false);
  const [sheet, setSheet] = useState(() => prefs.sheet ?? 55);
  const [sheetDrag, setSheetDrag] = useState<number | null>(null);
  const [views, setViews] = useState<Record<string, ViewState>>(() => standalone?.coll ? {
    [viewId(standalone.coll, prefs)]: restoredView(standalone),
  } : {});
  /** Hub に残した見た目の好み（コレクションごと。全端末で共有） */
  const prefWrites = useRef(new Map<string, Promise<void>>());
  const [hubPrefs, setHubPrefs] = useState<Record<string, AidbViewPrefs | null>>({});
  /** ui.children で混ぜるほかのコレクションのレコード */
  const [childRecords, setChildRecords] = useState<Record<string, AidbRecord[]>>({});
  /** 開いている、混ぜて出したレコード（部品の詳細の中の Todo など） */
  const [childSel, setChildSel] = useState<{ collection: string; id: string } | null>(standalone?.child ?? null);
  /** 混ぜて出すコレクションに新しく作る形（「＋ Todo を足す」） */
  const [childNew, setChildNew] = useState<{ collection: string; initial: Record<string, unknown> } | null>(null);
  /** プロジェクトの HTML を開いているコレクション（ui の x-agentpwa.html） */
  const [htmlOn, setHtmlOn] = useState<Record<string, boolean>>({});
  const childRef = useRef(childRecords);
  childRef.current = childRecords;
  const [back, setBack] = useState<BackEntry[]>([]);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [topHidden, setTopHidden] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);
  const lastScroll = useRef(0);
  /** 戻ったあと、行を読み終えたら戻すスクロールの位置 */
  const pendingScroll = useRef<number | null>(null);

  const collections = useMemo(() => (describe ? sortedCollections(describe) : []), [describe]);
  const c: AidbCollection | undefined = useMemo(() => {
    if (!describe) return undefined;
    return describe.collections.find((x) => x.name === prefs.collection) ?? defaultCollection(describe);
  }, [describe, prefs.collection]);
  useEffect(() => {
    if (standalone) document.title = `${c?.label || c?.name || 'Todo'} · ${projectName}`;
  }, [standalone, c, projectName]);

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
      void loadViewPrefs(db, col.name)
        .then(p => {
          if (seq === loadSeq.current && !prefWrites.current.has(col.name)) setHubPrefs(h => ({ ...h, [col.name]: p }));
        })
        .catch(() => {});
      const rs = await listAll(db, col.name);
      if (seq !== loadSeq.current) return;
      // ui.children のレコード（部品ツリーの下に混ぜる Todo など）
      const kids: Record<string, AidbRecord[]> = {};
      const ledger = numberLedger(d, col);
      let failed = false;
      if (ledger) {
        const fields = ['part', 'job', 'no', 'model', 'status'].filter(k => ledger.fields[k]);
        kids[ledger.name] = await listAll(db, ledger.name, undefined, fields).catch(() => {
          failed = true;
          return [];
        });
      }
      for (const ch of col.ui?.children ?? []) {
        if (kids[ch.collection] || !d.collections.some((x) => x.name === ch.collection)) continue;
        kids[ch.collection] = await listAll(db, ch.collection).catch(() => [] as AidbRecord[]);
      }
      if (seq !== loadSeq.current) return;
      setRecords(rs);
      setLedgerError(failed);
      setChildRecords(kids);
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

  // 全部の読み直しは、通知が続けて届いてもまとめて 1 回にし、画面が隠れているあいだは見えたときに読む
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const scheduler = useMemo(() => createReloadScheduler(() => void reloadRef.current()), []);
  useEffect(() => () => scheduler.dispose(), [scheduler]);

  // 変更の通知: 変わったレコードだけ読み直して光らせる。スキーマの変更・送り直せなかったとき・どのレコードか分からないときは全部読み直す。
  // external（同期フォルダの取り込みなど、aidb の外での変更）も、ID が分かればそのレコードだけ読む（消えていれば外す）
  useEffect(
    () =>
      onAidbChange((d, ch: AidbChange | null) => {
        if (d !== db) return;
        const col = cRef.current;
        if (!ch || ch.type === 'schema' || !col || (ch.type === 'external' && (!ch.id || !ch.collection))) {
          scheduler.request();
          return;
        }
        if (ch.type === 'external' && ch.collection !== col.name && !childRef.current[ch.collection]) {
          // 出していないコレクション。relation の先の見出しだけ読み直す（下と同じ）
          if (describe && Object.values(col.fields).some((f) => f.target === ch.collection)) scheduler.request();
          return;
        }
        if (ch.collection !== col.name && childRef.current[ch.collection] && ch.id) {
          // 混ぜて出しているコレクションの変更
          const coll = ch.collection;
          const id = ch.id;
          if (ch.type === 'deleted') {
            setChildRecords((m) => ({ ...m, [coll]: (m[coll] ?? []).filter((r) => r.id !== id) }));
            return;
          }
          const local = childRef.current[coll]?.find((r) => r.id === id);
          if (local && ch.rev !== undefined && ch.rev <= local.rev) return;
          aidbApi
            .get(db, id)
            .then((r) => {
              if (local && r.rev === local.rev) return; // 中身が変わっていない（同期の取り込みなど）
              setChildRecords((m) => ({ ...m, [coll]: (m[coll] ?? []).some((x) => x.id === id) ? (m[coll] ?? []).map((x) => (x.id === id ? r : x)) : [...(m[coll] ?? []), r] }));
              if (!pending.current.has(id)) flashRow(id);
            })
            .catch((e) => {
              if (e instanceof AidbError && e.status === 404) setChildRecords((m) => ({ ...m, [coll]: (m[coll] ?? []).filter((r) => r.id !== id) }));
            });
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
            if (local && r.rev === local.rev) return; // 中身が変わっていない（同期の取り込みなど）
            upsert(r);
            if (!pending.current.has(id)) flashRow(id);
          })
          .catch((e) => {
            if (e instanceof AidbError && e.status === 404) remove(id);
          });
      }),
    [db, describe, scheduler, loadTitles, upsert, remove, flashRow],
  );

  // ほかの端末で見た目の好みを変えたら、こちらも合わせる
  useEffect(
    () =>
      onAidbPrefs((d, coll, p) => {
        if (d === db && !prefWrites.current.has(coll)) setHubPrefs((h) => ({ ...h, [coll]: p }));
      }),
    [db],
  );

  /** 混ぜて出したレコード（ほかのコレクション）の1項目を保存する。表の保存と同じく、版付きで順番に送る */
  const saveChild = useCallback(
    (coll: AidbCollection) =>
      (r: AidbRecord, key: string, value: unknown): void => {
        const put = (x: AidbRecord) =>
          setChildRecords((m) => ({ ...m, [coll.name]: (m[coll.name] ?? []).map((y) => (y.id === x.id ? x : y)) }));
        const run = async () => {
          const cur = childRef.current[coll.name]?.find((x) => x.id === r.id) ?? r;
          if (sameValue(cur[key], value)) return;
          const before = cur[key] ?? null;
          put({ ...cur, [key]: value ?? undefined });
          try {
            const next = await aidbApi.patch(db, cur.id, cur.rev, { [key]: value });
            put(next);
            showUndo(`保存しました: ${fieldLabel(coll, key)}`, () => saveChild(coll)(next, key, before));
          } catch (e) {
            if (e instanceof AidbError && e.status === 409) {
              const latest = await aidbApi.get(db, cur.id).catch(() => null);
              if (latest) put(latest);
              showToast('ほかで先に変わっていたので、最新の内容に戻しました。もう一度直してください');
            } else {
              put(cur);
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
    [db],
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
  // 列の並びと見せる列（Hub に残した好み。見出しの列はいつも出す）
  const allColumns = useMemo(() => (c ? [...new Set([...defaultColumns(c), 'id', ...Object.keys(c.fields), 'updated_at', 'updated_by', 'created_at'])] : []), [c]);
  const partList = hasPartList(c) && !!prefs.partList && !treeVisit;
  const board = !!(c?.workflow && !hasPartList(c) && prefs.boards?.[c.name]);
  const vp = (partList ? prefs.numbers : c && hubPrefs[c.name]) ?? {};
  const tk = c && titleField(c);
  const fixed = [...new Set([...(partList ? ['number', 'catalog'] : []), tk ?? 'id'])];
  const defaults = c ? (partList ? ['number', 'catalog', tk, 'procure', 'maker', 'job'].filter((k): k is string => !!k && !!c.fields[k]) : defaultColumns(c)) : [];
  const colLayout = c ? columnLayout(c, defaults, allColumns, vp) : { order: [], shown: [] };
  const columns = [...fixed.filter(k => !colLayout.shown.includes(k)), ...colLayout.shown];
  const key = c ? treeVisit ? c.name + ':locate' : viewId(c.name, prefs) : '';
  const view = views[key] ?? EMPTY_VIEW;
  const setView = (patch: Partial<ViewState>) => {
    if (c) setViews(v => ({ ...v, [key]: { ...(v[key] ?? EMPTY_VIEW), ...patch } }));
  };
  const { search: q, supplier: catalogFilter, query } = view;
  // ---- タブ（select の項目の値ごとに分ける。例: 分類ごとにタブを表示） ----
  // 項目は ui の x-agentpwa.tabs（このコレクション、無ければほかのコレクションの指定で、同じ名前の select の項目があるもの）、
  // 無ければ画面で選んだ項目。選んだ値は端末ごとに覚え、同じ項目を持つコレクション（部品ツリーなど）と、混ぜる Todo にも効かせる
  const hintTabs = useMemo(() => {
    const out: string[] = [];
    for (const x of describe?.collections ?? []) {
      const t = x.ui?.['x-agentpwa']?.tabs;
      if (typeof t === 'string' && !out.includes(t)) out.push(t);
    }
    return out;
  }, [describe]);
  const isSelect = (k: string | undefined): k is string => !!k && c?.fields[k]?.type === 'select';
  const ownTab = c?.ui?.['x-agentpwa']?.tabs;
  const tabField = isSelect(typeof ownTab === 'string' ? ownTab : undefined)
    ? (ownTab as string)
    : hintTabs.find((k) => isSelect(k)) ?? (isSelect(prefs.tab?.field) ? prefs.tab!.field : undefined);
  const tabValue = tabField && prefs.tab?.field === tabField ? prefs.tab.value : null;
  const tabLabels = useMemo(() => {
    const m: Record<string, string> = {};
    for (const x of describe?.collections ?? []) {
      const l = x.ui?.['x-agentpwa']?.tab_labels;
      if (l && typeof l === 'object') for (const [k, v] of Object.entries(l as Record<string, unknown>)) if (typeof v === 'string') m[k] = v;
    }
    return m;
  }, [describe]);
  const tabLabel = (v: string) => tabLabels[v] ?? (v || '（なし）');
  /** タブに合うか（タブの項目を持たないコレクションは絞り込まない） */
  const inTab = useCallback(
    (cc: AidbCollection, r: AidbRecord) => !tabField || tabValue === null || !cc.fields[tabField] || (r[tabField] ?? '') === tabValue,
    [tabField, tabValue],
  );
  const rows = useMemo(() => partList ? partListRows(records, childRecords.number ?? []) : records, [partList, records, childRecords.number]);
  const scoped = useMemo(() => (c ? rows.filter(r => inTab(c, r) && (!partList || matchesCatalog(r, catalogFilter))) : rows), [rows, c, inTab, partList, catalogFilter]);
  const doneCount = c?.workflow ? scoped.filter((r) => isDone(c, r)).length : 0;
  const statusFilter = query.filters.some(f => f.key === c?.workflow?.status);
  const showDone = prefs.showDone ?? board;
  const tKey = c ? treeField(c) : undefined;
  const treeOn = !!treeVisit || (!partList && !board && !!tKey && vp.tree !== false);
  const group = vp.group === undefined && !partList ? c?.ui?.group_by : vp.group;
  const groupKey = !treeOn && !board && group && c?.fields[group] ? group : undefined;
  const saveShared = (name: string, next: AidbViewPrefs) => {
    setHubPrefs(h => ({ ...h, [name]: next }));
    // 連続して列を切り替えても前の保存通知で表示が戻らないよう、順番に送る。
    const writes = prefWrites.current;
    const task = (writes.get(name) ?? Promise.resolve())
      .then(() => saveViewPrefs(db, name, next))
      .catch((e: Error) => { showToast(e.message); });
    writes.set(name, task);
    void task.then(() => { if (writes.get(name) === task) writes.delete(name); });
  };
  const setViewPref = (patch: Partial<AidbViewPrefs>) => {
    if (!c) return;
    const next = { ...vp, ...patch };
    if (partList) { setPrefs({ numbers: next }); return; }
    saveShared(c.name, next);
  };
  // ui.children（部品ツリーの各行の下に Todo を混ぜる）
  const childDefs = useMemo(
    () =>
      (c?.ui?.children ?? [])
        .map((ch) => ({ ...ch, coll: describe?.collections.find((x) => x.name === ch.collection) }))
        .filter((ch): ch is { collection: string; via: string; coll: AidbCollection } => !!ch.coll && !!ch.coll.fields[ch.via]),
    [c, describe],
  );
  const mixedOn = !partList && !board && vp.mixed !== false;
  const childSets = useMemo<ChildSet[]>(() => (mixedOn ? childDefs.map((ch) => childSet(ch.coll, ch.via, (childRecords[ch.collection] ?? []).filter((r) => inTab(ch.coll, r)))) : []), [mixedOn, childDefs, childRecords, inTab]);
  const sumKey = c ? summaryField(c) : undefined;
  const questionCount = c?.ui?.questions ? scoped.filter((r) => isQuestion(c, r)).length : 0;
  const filtering = !!(q.trim() || view.value !== null || view.questions || query.filters.length || catalogFilter);
  const sort = query.order.map(o => (o.desc ? '-' : '') + o.key).join(',') || (partList ? 'number,catalog,title' : c?.workflow?.sort);
  const items = useMemo(() => {
    if (!c) return [];
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const passes = (r: AidbRecord) => {
      if (!query.filters.every(f => matchCondition(r, c, f, titles))) return false;
      if (view.questions && !isQuestion(c, r)) return false;
      if (view.value !== null && sumKey && (r[sumKey] ?? '') !== view.value) return false;
      // 完了したものは隠す（選んでいるものと、状態で絞り込んだときは出す）
      if (c.workflow && !showDone && view.value === null && !statusFilter && isDone(c, r) && r.id !== selected) return false;
      return true;
    };
    const visible = (r: AidbRecord) => {
      if (!passes(r)) return false;
      if (terms.length) {
        const text = [r.id, ...Object.entries(c.fields).map(([k, f]) => cellText(f, r[k], titles))].join(' ').toLowerCase();
        if (!terms.every((t) => text.includes(t))) return false;
      }
      return true;
    };
    return buildDisplay({
      c,
      records: scoped,
      visible,
      sort,
      tree: treeOn && !view.questions ? tKey : undefined,
      group: view.questions ? undefined : groupKey,
      titles,
      collapsed: new Set(view.collapsed),
      groupsClosed: new Set(view.groupsClosed),
      expandAll: filtering,
      children: view.questions ? [] : childSets,
      childVisible: (cc, r) => showDone || !isDone(cc, r) || childSel?.id === r.id,
      childSearch: terms.length
        ? (cc, r, parent) => {
            if (!passes(parent)) return false;
            const text = [r.id, ...Object.entries(cc.fields).map(([k, f]) => cellText(f, r[k], titles))].join(' ').toLowerCase();
            return terms.every((t) => text.includes(t));
          }
        : undefined,
    });
  }, [scoped, c, showDone, q, titles, selected, view, sumKey, treeOn, tKey, groupKey, filtering, childSets, childSel, sort, query, statusFilter]);
  const visibleRows = items.flatMap(x => x.kind === 'row' && !x.dim ? [x.rec] : []);
  const rowCount = visibleRows.length + items.reduce((n, x) => n + (x.kind === 'group' && x.closed ? x.records.length : 0), 0);

  const remaining = c ? scoped.length - doneCount : 0;
  const selRecord = selected ? records.find((r) => r.id === selected) : undefined;
  const childColl = (name: string) => describe?.collections.find((x) => x.name === name);
  const childRec = childSel ? childRecords[childSel.collection]?.find((r) => r.id === childSel.id) : undefined;
  const detailShown = detail === 'new' || !!childNew || (detail === 'view' && (!!selRecord || !!childRec));

  useLayoutEffect(() => {
    if (!treeVisit) return;
    const sc = scrollRef.current;
    const row = sc?.querySelector<HTMLElement>(`[data-row="${CSS.escape(treeVisit.id)}"]`);
    if (row && sc) sc.scrollTop = Math.max(0, row.offsetTop - sc.clientHeight / 3);
  }, [treeVisit]);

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

  /** 別のコレクションへ移る（「← 戻る」の帯で、開き具合・選んだ行・スクロールごと戻れる） */
  const navigate = (collection: string, select: string | null = null) => {
    if (!c || collection === c.name) {
      if (select) {
        setSelected(select);
        setDetail('view');
      }
      return;
    }
    const sel = selected ? records.find((r) => r.id === selected) : undefined;
    const tk = titleField(c);
    const label = `${c.label || c.name}${sel && tk && sel[tk] ? `（${String(sel[tk]).slice(0, 16)}）` : ''}`;
    setBack((b) => [...b.slice(-19), { collection: c.name, selected, detail, view, key, scrollTop: scrollRef.current?.scrollTop ?? 0, label }]);
    setRecords([]);
    setChildRecords({});
    setChildSel(null);
    setChildNew(null);
    setLoading(true);
    setSelected(select);
    setDetail(select ? 'view' : null);
    setPanel(null);
    setTreeVisit(null);
    setPrefs({ collection });
  };
  const goBack = () => {
    const b = back[back.length - 1];
    if (!b) return;
    setBack((x) => x.slice(0, -1));
    if (b.collection !== c?.name) {
      setRecords([]);
      setLoading(true);
    }
    setViews((v) => ({ ...v, [b.key]: b.view }));
    setTreeVisit(null);
    setChildSel(null);
    setChildNew(null);
    setSelected(b.selected);
    setDetail(b.detail);
    pendingScroll.current = b.scrollTop;
    setPrefs({ collection: b.collection });
  };
  // 戻ったら、行を読み終えてからスクロールを戻す
  useLayoutEffect(() => {
    if (pendingScroll.current === null || loading || records.length === 0) return;
    if (scrollRef.current) scrollRef.current.scrollTop = pendingScroll.current;
    pendingScroll.current = null;
  }, [loading, records, items]);

  /**
   * 縮めた上の帯（1100 未満）: 下へ送ると隠し、上へ戻すと出す。表を広く見せるためのもので、指で操作する端末（スマホ・タブレット）だけ。
   * マウスの PC では隠さない（帯の出し入れでスクロールできる範囲が変わり、スクロールバーが伸び縮みするため）。
   * 帯を出し入れした直後（動いている間）のスクロールは見ない。一番下の近くでは隠さない
   * （隠すと範囲が縮んでブラウザが位置を戻し、それを「上へ戻した」と見て出す、をくり返すため）
   */
  const coarse = useMemo(() => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches, []);
  const topLock = useRef(0);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const sc = e.currentTarget;
    const top = sc.scrollTop;
    const d = top - lastScroll.current;
    lastScroll.current = top;
    if (!coarse || mode === 'wide' || panel) return;
    if (Date.now() < topLock.current) return;
    const toggle = (hidden: boolean) => {
      if (hidden === topHidden) return;
      topLock.current = Date.now() + 350;
      setTopHidden(hidden);
    };
    const room = sc.scrollHeight - sc.clientHeight - top;
    if (top <= 0) toggle(false);
    else if (d > 4 && top > 40 && room > (topRef.current?.offsetHeight ?? 40) + 16) toggle(true);
    else if (d < -4 && room > 16) toggle(false);
  };
  useEffect(() => {
    if (mode === 'wide' || !coarse) setTopHidden(false);
  }, [mode, coarse]);

  /** ツリーをすべて開く・畳む */
  const parentsWithKids = () => {
    if (!tKey) return [];
    const ids = new Set(records.map((r) => r.id));
    return [...new Set(records.map((r) => r[tKey]).filter((p): p is string => typeof p === 'string' && ids.has(p)))];
  };
  const toggleRow = (id: string) => setView({ collapsed: view.collapsed.includes(id) ? view.collapsed.filter((x) => x !== id) : [...view.collapsed, id] });
  const toggleGroup = (key: string) => setView({ groupsClosed: view.groupsClosed.includes(key) ? view.groupsClosed.filter((x) => x !== key) : [...view.groupsClosed, key] });

  // 通知を押したとき: そのレコードのコレクションに移って開く
  const focus = useStore((s) => (s.todoFocus?.db === db ? s.todoFocus : null));
  useEffect(() => {
    if (!focus || !describe || !c) return;
    clearTodoFocus(focus.n);
    setChildNew(null);
    setChildSel(null);
    if (focus.restore) {
      const t = focus.restore;
      if (t.coll && t.coll !== c.name) navigate(t.coll);
      setTreeVisit(null);
      setViews(v => ({ ...v, [viewId(t.coll ?? c.name, prefs)]: restoredView(t) }));
      setSelected(t.id ?? null);
      setChildSel(t.child ?? null);
      setDetail(t.id || t.child ? 'view' : null);
      return;
    }
    if (focus.coll && focus.coll !== c.name && describe.collections.some((x) => x.name === focus.coll)) {
      navigate(focus.coll, focus.id ?? null);
      return;
    }
    if (focus.id) {
      setView({ questions: false, value: null, search: '', query: emptyQuery, supplier: '' });
      setSelected(focus.id);
      setDetail('view');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, describe, c]);

  /** 混ぜて出したレコードを開く（親の行も選ぶ。詳細に「← 親」が出る） */
  const onSelectChild = (collection: string, id: string) => {
    const def = childDefs.find((ch) => ch.collection === collection);
    const r = childRecords[collection]?.find((x) => x.id === id);
    const parent = def && r ? r[def.via] : undefined;
    const pid = Array.isArray(parent) ? parent.find((x) => records.some((y) => y.id === x)) : parent;
    if (typeof pid === 'string' && records.some((y) => y.id === pid)) setSelected(pid);
    setChildNew(null);
    setChildSel({ collection, id });
    setDetail('view');
  };
  const createChild = async (collection: string, values: Record<string, unknown>): Promise<boolean> => {
    try {
      const r = await aidbApi.create(db, collection, values);
      setChildRecords((m) => ({ ...m, [collection]: [...(m[collection] ?? []), r] }));
      setChildNew(null);
      setChildSel({ collection, id: r.id });
      setDetail('view');
      showInfo(`作りました: ${r.id}`);
      return true;
    } catch (e) {
      showToast(`作れませんでした: ${(e as Error).message}`);
      return false;
    }
  };

  const onSelect = (id: string, open: boolean) => {
    setChildSel(null);
    setChildNew(null);
    setSelected(id);
    if (open) setDetail('view');
    else if (detail === 'new') setDetail(null);
  };

  // ---- セッションの入力欄への @ID（Ctrl / ⌘ + クリック、右クリック・長押しのメニュー。lib/aidbRefs.ts） ----
  // どのコレクションの行でも同じ。入る先は、この DB を使うプロジェクトのセッションのうち最後に入力欄を触ったもの
  const localTarget = useRefTarget(db);
  const refTarget = standalone ? todoHost()?.target(db) ?? null : localTarget;
  const modHeld = useModHeld();
  const [hovering, setHovering] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; id: string; coll: string } | null>(null);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);
  useEffect(() => () => setTodoHover(null), []);
  /** 行（tr[data-row]）の ID とコレクション。data-row は、このコレクションの行なら ID、混ぜて出した行なら「コレクション:ID」 */
  const rowAt = (el: EventTarget | null): { id: string; coll: string } | null => {
    const tr = el instanceof Element ? el.closest('[data-row]') : null;
    const v = tr?.getAttribute('data-row');
    if (!v || !c) return null;
    const i = v.indexOf(':');
    return i < 0 ? { id: v, coll: c.name } : { coll: v.slice(0, i), id: v.slice(i + 1) };
  };
  const refInto = (ids: string[]) => refIntoDb(db, ids);
  /** 下の行（ツリーの子孫と、混ぜて出したレコード。終わったものは除く） */
  const belowOf = (id: string): string[] => {
    if (!c) return [];
    const out: string[] = [];
    const parents = [id];
    if (tKey && treeOn) {
      for (let i = 0; i < parents.length && parents.length < 500; i++) {
        for (const r of records) {
          if (r[tKey] !== parents[i] || parents.includes(r.id)) continue;
          parents.push(r.id);
          if (!isDone(c, r)) out.push(r.id);
        }
      }
    }
    if (mixedOn) {
      for (const ch of childDefs) {
        for (const r of childRecords[ch.collection] ?? []) {
          const v = r[ch.via];
          const hit = Array.isArray(v) ? v.some((x) => parents.includes(x as string)) : parents.includes(v as string);
          if (hit && !isDone(ch.coll, r)) out.push(r.id);
        }
      }
    }
    return [...new Set(out)].slice(0, 50);
  };
  /** 行の右クリック・長押しのメニュー。detail が false なら「詳細を開く」を出さない（詳細の見出しのメニュー） */
  const rowMenuItems = (m: { id: string; coll: string }, detail = true): MenuItem[] => {
    const items = refMenuItems({ db, folder, id: m.id, refTarget, below: m.coll === c?.name ? belowOf(m.id) : [] });
    if (detail) items.push({ label: '詳細を開く', onClick: () => (m.coll === c?.name ? onSelect(m.id, true) : onSelectChild(m.coll, m.id)) });
    return items;
  };
  const longPress = useLongPress((x, y) => {
    const r = rowAt(document.elementFromPoint(x, y));
    if (r) setRowMenu({ x, y, ...r });
  });
  const refMode = modHeld && hovering;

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
  const cards = rootWidth <= 720;
  const closePanel = () => setPanel(null);
  const change = (next: Query) => {
    setView({ query: next, groupsClosed: [] });
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const controls: Controls | null = c ? {
    c, query, change,
    open: (field, anchor) => {
      const rect = rootRef.current!.getBoundingClientRect();
      const pos = anchor.getBoundingClientRect();
      setPanel({ kind: 'field', field, ...(!cards && !panel ? {
        left: Math.max(4, Math.min(pos.right - rect.left - 304, rect.width - 316)),
        top: Math.max(0, Math.min(pos.bottom - rect.top + 3, rect.height - 290)),
      } : {}) });
    },
  } : null;
  const applyFilter = (field: string, filter?: Condition) => {
    const filters = query.filters.filter(f => f.key !== field);
    if (filter) filters.push(filter);
    change({ ...query, filters });
    if (field === sumKey) setView({ value: null });
    if (field === 'catalog') setView({ supplier: '' });
  };
  const summary = query.filters.find(f => f.key === sumKey);
  const summaryValue = summary?.op === 'empty' ? '' : summary?.op === 'in' && summary.values.length === 1 ? summary.values[0] : view.value;
  const toggleSummary = (value: string) => {
    if (sumKey) applyFilter(sumKey, summaryValue === value ? undefined : {
      key: sumKey, op: value ? 'in' : 'empty', values: value ? [value] : [],
    });
  };
  const resetFilters = () => setView({ value: null, questions: false, search: '', supplier: '', query: { ...query, filters: [] } });
  const quick = (field: string, op: 'has' | 'empty', label: string) => {
    const on = query.filters.some(f => f.key === field && f.op === op);
    return <button aria-pressed={on} onClick={() => applyFilter(field, on ? undefined : { key: field, op, values: [] })}>{label}</button>;
  };
  const switchMode = (mode: 'number' | 'tree' | 'board' | 'list', group?: string) => {
    if (!c) return;
    setTreeVisit(null);
    setSelected(null);
    setDetail(null);
    setChildSel(null);
    setChildNew(null);
    const patch: Partial<Prefs> = {};
    if (hasPartList(c)) patch.partList = mode === 'number';
    else if (c.workflow) patch.boards = { ...prefs.boards, [c.name]: mode === 'board' };
    setPrefs(patch);
    const id = viewId(c.name, { ...prefs, ...patch });
    if (group && id !== key) setViews(v => ({ ...v, [id]: { ...view, groupsClosed: [] } }));
    if (mode === 'tree' || mode === 'list') {
      const next = { ...(hubPrefs[c.name] ?? {}), ...(tKey ? { tree: mode === 'tree' } : {}),
        ...(group !== undefined || mode === 'tree' ? { group: group || null } : {}) };
      if (tKey || group !== undefined) saveShared(c.name, next);
    }
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  // プロジェクトの HTML（ui の x-agentpwa.html。表で表せない独自の画面）
  const own = c?.ui?.['x-agentpwa'];
  const htmlFile = typeof own?.html === 'string' && own.html ? own.html : undefined;
  const htmlLabel = typeof own?.html_label === 'string' && own.html_label ? own.html_label : '画面';
  const showHtml = !!(c && htmlFile && htmlOn[c.name]);
  const htmlBtn = c && htmlFile ? (
    <button
      className={`btn btn-ghost todo-toggle${showHtml ? ' on' : ''}`}
      aria-pressed={showHtml}
      data-hover={showHtml ? '表に戻す' : `プロジェクトの HTML（${htmlFile}）を開く`}
      onClick={() => setHtmlOn((h) => ({ ...h, [c.name]: !showHtml }))}
    >
      {showHtml ? '表' : htmlLabel}
    </button>
  ) : null;
  const plusBtn = c?.human_create ? (
    <button
      className="btn btn-ghost btn-icon-sm"
      aria-label={`新しい${c.label || c.name}`}
      data-hover={`新しい${c.label || c.name}`}
      onClick={() => {
        setSelected(null);
        setDetail('new');
      }}
    >
      <IconPlus size={14} />
    </button>
  ) : null;

  const sumSegs = c && sumKey ? countBy(c, sumKey, scoped) : [];
  const active = c?.workflow;
  const claimers = c && active?.assignee
    ? [...scoped.filter((r) => r[active.status] === active.active && typeof r[active.assignee!] === 'string' && r[active.assignee!]).reduce((m, r) => m.set(String(r[active.assignee!]), (m.get(String(r[active.assignee!])) ?? 0) + 1), new Map<string, number>())]
    : [];

  const dbs = [...new Map(info?.aidb?.links.map(link => [link.db, link])).values()];
  const popout = c && !childNew && detail !== 'new' && (
        <TodoPopout standalone={!!standalone} onPopOut={onPopOut} target={{
          db, path, agent, coll: c.name, id: detail === 'view' ? selected ?? undefined : undefined,
          child: childSel, query: q, conditions: query, value: view.value, questions: view.questions, catalogFilter,
        }} />
      );
  const head = (
    <header className="todo-head pane-head" draggable={!!onHeadDragStart}
      onDragStart={onHeadDragStart} style={projectHeadStyle(folder?.color)}>
      {lead}
      <button className="tv-db" aria-label={'DBを切り替え　' + db} data-hover={projectName + '（' + db + '）'}
        onClick={() => setPanel({ kind: 'db' })}><ViewIcon name="db" /><span className="ellipsis">{projectName}</span>⌄</button>
      <nav className="tv-tabs" aria-label="データの種類">
        {collections.map(x => <button key={x.name} aria-pressed={x.name === c?.name}
          ref={el => {
            if (!el || x.name !== c?.name || !el.parentElement) return;
            const bar = el.parentElement;
            if (el.offsetLeft < bar.scrollLeft || el.offsetLeft + el.offsetWidth > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = el.offsetLeft;
          }}
          onClick={() => { if (x.name !== c?.name) navigate(x.name); }}>
          {x.workflow && <IconTodo size={14} />}{hasPartList(x) && x.label === '部品ツリー' ? '部品' : x.label || x.name}
          <small>{x === c ? c.workflow ? '残 ' + remaining : records.length : x.count}</small>
        </button>)}
      </nav>
      {plusBtn}
      {!cards && htmlBtn}
      {!cards && <button className="tv-action" aria-label="読み直す" data-hover="読み直す" onClick={() => void reload()}><IconRefresh size={14} /></button>}
      {!cards && popout}
      {cards && <button className="tv-action" aria-label="そのほかの操作" onClick={() => setPanel({ kind: 'more' })}><IconMore size={16} /></button>}
      {trail}
    </header>
  );
  const topH = topRef.current?.offsetHeight ?? 40;
  // タブの並び: 「すべて」と、選択肢の順（残りの件数があるものと、選んでいるもの）
  const tabBar =
    c && tabField && !showHtml
      ? (() => {
          const open = (r: AidbRecord) => !c.workflow || showDone || !isDone(c, r);
          const counts = new Map<string, number>();
          for (const r of rows) if (open(r)) counts.set(String(r[tabField] ?? ''), (counts.get(String(r[tabField] ?? '')) ?? 0) + 1);
          const opts = [...(c.fields[tabField].options ?? []), ...[...counts.keys()].filter((k) => !(c.fields[tabField].options ?? []).includes(k))];
          const choose = (value: string | null) => {
            setSelected(null);
            setDetail(null);
            setChildSel(null);
            setPrefs({ tab: { field: tabField, value } });
          };
          return (
            <div className="todo-tabs" role="tablist" aria-label={fieldLabel(c, tabField)}>
              <button role="tab" aria-selected={tabValue === null} className={tabValue === null ? 'on' : ''} onClick={() => choose(null)}>
                すべて <small>{rows.filter(open).length}</small>
              </button>
              {opts
                .filter((v) => counts.get(v) || v === tabValue)
                .map((v) => (
                  <button key={v || '-'} role="tab" aria-selected={tabValue === v} className={tabValue === v ? 'on' : ''} onClick={() => choose(v)} data-hover={v}>
                    {tabLabel(v)} <small>{counts.get(v) ?? 0}</small>
                  </button>
                ))}
            </div>
          );
        })()
      : null;

  const presentation = partList ? 'number' : board ? 'board' : treeOn ? 'tree' : 'list';
  const modes = [
    ...(tKey ? ['tree' as const] : []), 'list' as const,
    ...(hasPartList(c) ? ['number' as const] : c?.workflow ? ['board' as const] : []),
  ];
  const top = <div ref={topRef} className="todo-top" style={{ marginTop: topHidden ? -topH : 0 }}>
    {head}
    {tabBar}
    {c && controls && !showHtml && <div className="tv-tools">
      <div className="tv-views" aria-label="表示形式">
        {modes.map(m => <button key={m} aria-pressed={presentation === m} onClick={() => {
          if (presentation !== m) switchMode(m);
        }}><ViewIcon name={m} />{{ tree: 'ツリー', number: '部品番号・型番', list: '一覧', board: 'ボード' }[m]}</button>)}
      </div>
      <small className="tv-count">{rowCount}{filtering && ' / ' + rows.filter(r => inTab(c, r)).length}{partList ? ' 行' : ' 件'}</small>
      <label className="tv-search"><IconSearch size={14} />
        <input type="search" aria-label="検索" placeholder="検索" value={q} onChange={e => setView({ search: e.target.value })} />
      </label>
      <button className="tv-action tv-filter" aria-label="絞り込み" data-hover="絞り込み" aria-pressed={filtering}
        onClick={() => setPanel({ kind: 'filters' })}><ViewIcon name="filter" /></button>
      <button className="tv-action" aria-label="表示設定" data-hover="表示設定" aria-pressed={!!groupKey || !!vp.columns || vp.mixed === false}
        onClick={() => setPanel({ kind: 'settings' })}><ViewIcon name="settings" /></button>
      {(cards || board || view.questions) && <CompactActions key={key} controls={controls} fields={allColumns} />}
    </div>}
    {partList && ledgerError && <div role="alert">採番台帳を読めないため、ツリーの値だけを表示しています</div>}
  </div>;
  const panels = panel && c && controls && <ViewPanel panel={panel} close={closePanel}
    title={panel.kind === 'field' ? fieldLabel(c, panel.field) + 'で絞り込み' : {
      db: 'DBを切り替え', settings: '表示設定', advanced: '詳細フィルター', filters: '絞り込み', more: 'そのほかの操作',
    }[panel.kind]}>
    {panel.kind === 'db' && dbs.map(link => {
      const target = folderByPath(info, link.path);
      const next = { ...link, agent: target?.agent };
      return <button key={link.db} aria-pressed={link.db === db} onClick={() => {
        closePanel();
        if (link.db === db) return;
        if (standalone) location.assign('/?todo=1' + todoHash(next));
        else if (onSwitchDb) onSwitchDb(next);
        else openNoticeUrl(todoHash(next));
      }}>{target?.name ?? link.db}<small>{link.db}</small></button>;
    })}
    {panel.kind === 'more' && <>
      <button onClick={() => { closePanel(); void reload(); }}>読み直す</button>
      <div className="tv-line" onClick={closePanel}>{htmlBtn}{popout}</div>
    </>}
    {panel.kind === 'field' && <FilterEditor key={panel.field} c={c} field={panel.field}
      current={query.filters.find(f => f.key === panel.field)} records={rows} titles={titles}
      apply={f => { applyFilter(panel.field, f); closePanel(); }} />}
    {panel.kind === 'advanced' && <>
      <button onClick={() => setPanel({ kind: 'filters' })}>← 絞り込み</button>
      <Advanced controls={controls} fields={allColumns} />
    </>}
    {panel.kind === 'filters' && <>
      {c.workflow && <button aria-pressed={!showDone && !statusFilter && view.value === null} onClick={() => {
        if (c.workflow && statusFilter) applyFilter(c.workflow.status);
        if (view.value !== null) setView({ value: null });
        setPrefs({ showDone: !(showDone || statusFilter || view.value !== null) });
      }}>
        未完了のみ <small>完了 {doneCount}</small>
      </button>}
      {c.ui?.questions && <button aria-pressed={view.questions} onClick={() => setView({ questions: !view.questions })}>要確認 <small>{questionCount}</small></button>}
      {hasPartList(c) && <>
        {quick('catalog', 'has', '型番あり')}
        {quick('number', 'empty', '未採番')}
        {partList && !!catalogSuppliers(c.fields.procure?.options).length && <select className="select" value={catalogFilter}
          aria-label="手配先の型番" onChange={e => { applyFilter('catalog'); setView({ supplier: e.target.value }); }}>
          <option value="">手配先を指定しない</option>
          {catalogSuppliers(c.fields.procure?.options).map(v => <option key={v} value={v}>{v}型番</option>)}
        </select>}
      </>}
      {sumSegs.length > 0 && (
        <div className="todo-sumbar" role="group" aria-label={`${fieldLabel(c, sumKey!)}ごとの数`}>
          {sumSegs.map((x) => (
            <button
              key={x.value}
              className={summaryValue !== null && summaryValue !== x.value ? 'off' : ''}
              style={{ flex: x.n, background: x.color }}
              data-hover={`${x.value || '（なし）'} ${x.n}（押すと絞り込む）`}
              aria-pressed={summaryValue === x.value}
              onClick={() => toggleSummary(x.value)}
            >
              {x.n}
            </button>
          ))}
        </div>
      )}
      <div className="todo-legend">
        {sumSegs.map((x) => (
          <button key={x.value} className={summaryValue === x.value ? 'on' : ''} onClick={() => toggleSummary(x.value)}>
            <i style={{ background: x.color }} />
            {x.value || '（なし）'} {x.n}
          </button>
        ))}
        {claimers.length > 0 && (
          <span data-hover="作業中の担当">
            作業中: {claimers.map(([name, n]) => `${name} ${n}`).join(' · ')}
          </span>
        )}
      </div>

      {query.filters.filter(f => !(hasPartList(c) && ((f.key === 'catalog' && f.op === 'has') || (f.key === 'number' && f.op === 'empty')))).map(f =>
        <div className="tv-line" key={f.key}>
          <button onClick={() => setPanel({ kind: 'field', field: f.key })}>{conditionLabel(c, f, titles)}</button>
          <button aria-label={fieldLabel(c, f.key) + 'の条件を外す'} onClick={() => applyFilter(f.key)}>×</button>
        </div>)}
      <button className="tv-link" onClick={() => setPanel({ kind: 'advanced' })}>＋ 詳細フィルター</button>
      <div className="tv-line">
        <button onClick={() => { resetFilters(); if (c.workflow) setPrefs({ showDone: true }); }}>全解除</button>
        <button className="btn btn-primary" onClick={closePanel}>{rowCount} 件を表示</button>
      </div>
    </>}
    {panel.kind === 'settings' && <>
      <h4>グループ</h4>
      <select className="select" aria-label="グループ" value={groupKey ?? ''} onChange={e => {
        const group = e.target.value;
        setView({ groupsClosed: [] });
        if (treeOn || board) switchMode('list', group);
        else setViewPref({ group: group || null });
      }}>
        <option value="">{treeOn ? '親子関係（ツリー）' : board ? '状態（ボード）' : 'グループなし'}</option>
        {Object.keys(c.fields).map(k => <option key={k} value={k}>{fieldLabel(c, k)}</option>)}
      </select>
      {(treeOn || board) && <small>項目を選ぶと一覧に切り替わります</small>}
      {treeOn && <div className="tv-line">
        <button onClick={() => setView({ collapsed: [] })}>すべて展開</button>
        <button onClick={() => setView({ collapsed: parentsWithKids() })}>すべて折りたたむ</button>
      </div>}
      {!partList && !board && childDefs.length > 0 && <label><input type="checkbox" checked={mixedOn}
        onChange={e => setViewPref({ mixed: e.target.checked })} />関連{childDefs.map(ch => ch.coll.label || ch.coll.name).join('・')}を表示</label>}
      {!hintTabs.length && Object.values(c.fields).some(f => f.type === 'select') && <>
        <h4>タブ</h4>
        <select className="select" aria-label="タブ" value={tabField ?? ''} onChange={e => setPrefs({ tab: e.target.value ? { field: e.target.value, value: null } : undefined })}>
          <option value="">なし</option>
          {Object.entries(c.fields).filter(([, f]) => f.type === 'select').map(([k]) => <option key={k} value={k}>{fieldLabel(c, k)}</option>)}
        </select>
      </>}
      <h4>表示項目</h4>
      <ColumnSettings c={c} fixed={fixed} local={partList} order={colLayout.order} shown={columns}
        onChange={(order, shown) => setViewPref({ columns: order, hidden: order.filter(k => !shown.includes(k)) })}
        onReset={() => setViewPref({ columns: undefined, hidden: undefined, group: undefined, mixed: undefined })} />
    </>}
  </ViewPanel>;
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
  else if (showHtml && htmlFile) body = <div className="todo-body"><HtmlView key={`${c.name}:${htmlFile}`} db={db} collection={c.name} file={htmlFile} label={htmlLabel} /></div>;
  else {
    const tk = titleField(c);
    const parentTitle = selRecord && tk ? String(selRecord[tk] ?? selRecord.id) : selRecord?.id ?? '';
    const nc = childNew ? childColl(childNew.collection) : undefined;
    const cc = childSel ? childColl(childSel.collection) : undefined;
    // 混ぜて出したレコードの詳細では、親のコレクションと自分のコレクションの見出しを使う
    const childTitles = new Map(titles);
    if (cc) {
      const ctk = titleField(cc);
      if (ctk) for (const r of childRecords[cc.name] ?? []) if (r[ctk]) childTitles.set(r.id, String(r[ctk]));
    }
    const detailEl =
      childNew && nc ? (
        <TodoCreate key={`new-${nc.name}-${JSON.stringify(childNew.initial)}`} c={nc} initial={childNew.initial} onCreate={(v) => createChild(nc.name, v)} onClose={() => setChildNew(null)} />
      ) : detail === 'new' ? (
        <TodoCreate key={`new-${c.name}`} c={c} onCreate={create} onClose={() => setDetail(null)} />
      ) : childRec && cc ? (
        <TodoDetail
          c={cc}
          record={childRec}
          titles={childTitles}
          onSave={saveChild(cc)}
          onClose={() => {
            setChildSel(null);
            setDetail(null);
          }}
          onBack={selRecord ? () => setChildSel(null) : undefined}
          backLabel={parentTitle}
          onOpenRecord={(id) => setChildSel({ collection: cc.name, id })}
          titleMenu={() => rowMenuItems({ id: childRec.id, coll: cc.name }, false)}
          onJump={(col, id) => (col === c.name ? onSelect(id, true) : navigate(col, id))}
          extra={<RefSessions db={db} id={childRec.id} />}
        />
      ) : selRecord ? (
        <TodoDetail
          c={c}
          record={selRecord}
          titles={titles}
          onSave={save}
          onClose={() => setDetail(null)}
          onOpenRecord={(id) => onSelect(id, true)}
          onJump={(col, id) => navigate(col, id)}
          titleMenu={() => rowMenuItems({ id: selRecord.id, coll: c.name }, false)}
          extra={[
            hasPartList(c) && !treeOn && <button className="btn btn-ghost tv-link" key="tree" onClick={() => {
              setViews(v => ({ ...v, [c.name + ':locate']: EMPTY_VIEW }));
              setTreeVisit({ id: selRecord.id, scroll: scrollRef.current?.scrollTop ?? 0 });
              setDetail(null);
            }}>ツリーで表示</button>,
            ...childDefs.map((ch) => (
            <ChildList
              key={ch.collection}
              coll={ch.coll}
              records={(childRecords[ch.collection] ?? []).filter((r) => (Array.isArray(r[ch.via]) ? (r[ch.via] as unknown[]).includes(selRecord.id) : r[ch.via] === selRecord.id))}
              onOpen={(id) => setChildSel({ collection: ch.collection, id })}
              onAdd={ch.coll.human_create ? () => setChildNew({ collection: ch.collection, initial: { [ch.via]: ch.coll.fields[ch.via].multiple ? [selRecord.id] : selRecord.id } }) : undefined}
              parentLabel={parentTitle}
            />
            )),
            <RefSessions key="refs" db={db} id={selRecord.id} />,
          ]}
        />
      ) : null;
    const sheetPct = sheetDrag ?? sheet;
    body = (
      <div className="todo-body">
        <div
          ref={scrollRef}
          className="todo-scroll"
          onScroll={onScroll}
          style={narrow && detailShown ? { paddingBottom: `${sheetPct}%` } : undefined}
          onMouseDownCapture={(e) => {
            // Ctrl / ⌘ + クリックでは、マスの編集・選択肢を開かない
            if ((e.ctrlKey || e.metaKey) && e.button === 0 && rowAt(e.target)) e.preventDefault();
          }}
          onClickCapture={(e) => {
            longPress.onClickCapture(e);
            if (e.isPropagationStopped() || !(e.ctrlKey || e.metaKey)) return;
            const r = rowAt(e.target);
            if (!r) return;
            e.preventDefault();
            e.stopPropagation();
            refInto([r.id]);
          }}
          onContextMenu={(e) => {
            const r = rowAt(e.target);
            if (!r) return;
            e.preventDefault();
            setRowMenu({ x: e.clientX, y: e.clientY, ...r });
          }}
          onPointerDown={longPress.onPointerDown}
          onPointerMove={longPress.onPointerMove}
          onPointerUp={longPress.onPointerUp}
          onPointerCancel={longPress.onPointerCancel}
        >
          {loading && records.length === 0 ? (
            <div className="empty">読み込み中…</div>
          ) : view.questions && c.ui?.questions ? (
            <QuestionBox c={c} records={visibleRows} titles={titles} onSave={save} onOpen={(id) => onSelect(id, true)} selectedId={selected} />
          ) : !items.length && !board ? (
            <div className="empty">
              {partList && catalogFilter && !scoped.length
                ? '該当する型番はありません'
                : tabValue !== null && scoped.length === 0
                ? `「${tabLabel(tabValue)}」の${c.label || c.name}はありません`
                : filtering
                  ? '見つかりません'
                  : scoped.length > 0
                    ? 'すべて完了しています'
                    : 'まだありません'}
              {filtering && <button className="btn" onClick={resetFilters}>絞り込みを解除</button>}
            </div>
          ) : cards || board ? (
            <TodoCards c={c} items={items} columns={columns} titles={titles} flash={flash} board={board}
              partList={partList} selected={selected} childId={childSel?.id} onToggle={toggleRow} onGroup={toggleGroup}
              onOpen={item => item.kind === 'child' ? onSelectChild(item.coll.name, item.rec.id) : onSelect(item.rec.id, true)} />
          ) : (
            <TodoTable
              controls={controls!}
              key={partList ? 'parts' : 'normal'}
              partList={partList}
              c={c}
              items={items}
              columns={columns}
              titles={titles}
              selectedId={selected}
              flash={flash}
              rowHeight={28}
              compact={narrow}
              summaryKey={sumKey}
              onSelect={onSelect}
              onSave={save}
              onToggle={toggleRow}
              onToggleGroup={toggleGroup}
              onSelectChild={onSelectChild}
              selectedChild={childSel}
              widths={prefs.widths?.[c.name]}
              paneWidth={rootWidth}
              onResizeColumn={(k, w) => {
                const cur = { ...(prefs.widths?.[c.name] ?? {}) };
                if (w === null) delete cur[k];
                else cur[k] = w;
                setPrefs({ widths: { ...(prefs.widths ?? {}), [c.name]: cur } });
              }}
            />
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
    <div
      ref={rootRef}
      style={projectListStyle(folder?.color)}
      className={`todo-root tv-flat${cards ? ' tv-small' : ''}${refMode ? ' ref-mode' : ''}`}
      onPointerEnter={() => {
        setHovering(true);
        setTodoHover(db);
      }}
      onPointerLeave={() => {
        setHovering(false);
        setTodoHover(null);
      }}
    >
      {top}
      {treeVisit ? (
        <div className="todo-backbar">
          <button className="btn btn-sm" onClick={() => {
            pendingScroll.current = treeVisit.scroll;
            setTreeVisit(null);
          }}>← {prefs.partList ? '部品番号・型番' : '一覧'}に戻る</button>
        </div>
      ) : back.length > 0 && (
        <div className="todo-backbar">
          <button className="btn btn-sm ellipsis" onClick={goBack} data-hover="開き具合・選んだ行・スクロールも戻ります">
            ← {back[back.length - 1].label} に戻る
          </button>
        </div>
      )}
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
      {refMode && c && (
        <div className={`todo-refbar${refTarget ? '' : ' none'}`} role="status">
          {refTarget ? `クリックした行の ID を「${refTarget.title}」の入力欄に入れます` : 'この DB を使うプロジェクトのセッションの入力欄が開いていないので、入れられません'}
        </div>
      )}
      {panels}
      {rowMenu && <ContextMenu x={rowMenu.x} y={rowMenu.y} items={rowMenuItems(rowMenu)} onClose={closeRowMenu} />}
    </div>
  );
}
