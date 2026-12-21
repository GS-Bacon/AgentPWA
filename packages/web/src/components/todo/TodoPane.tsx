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
import { buildDisplay, childSet, columnLayout, countBy, groupableFields, isQuestion, summaryField, treeField, type ChildSet } from '../../lib/aidbView.ts';
import { clearTodoFocus, getState, onAidbChange, onAidbPrefs, showInfo, showToast, showUndo, useStore } from '../../lib/store.ts';
import { setTodoHover, useModHeld, useRefTarget } from '../../lib/aidbRefs.ts';
import { ContextMenu, useDismiss, useLongPress, type MenuItem } from '../common.tsx';
import { refInto as refIntoDb, refMenuItems } from './refMenu.ts';
import { RefSessions } from './RefSessions.tsx';
import { ChildList, ColumnMenu, QuestionBox } from './extras.tsx';
import { HtmlView } from './HtmlView.tsx';
import { createReloadScheduler } from '../../lib/reloadScheduler.ts';
import { IconMore, IconPlus, IconRefresh, IconSearch, IconTodo } from '../Icons.tsx';
import { folderByPath } from '../../lib/projects.ts';
import { projectHeadStyle } from '../../lib/format.ts';
import { TodoCreate, TodoDetail } from './TodoDetail.tsx';
import { TodoTable } from './TodoTable.tsx';
import { catalogSuppliers, hasPartList, matchesCatalog, numberLedger, partListRows } from '../../lib/partList.ts';
import { TodoPopout } from './TodoPopout.tsx';
import { todoHost } from './todoHost.ts';
import type { TodoLocation } from '../../lib/todoWindow.ts';

/** 端末ごとに覚える見た目の好み（DB ごと） */
interface Prefs {
  collection?: string;
  partList?: boolean;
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
  /** 集計の帯で選んだ値（状態など） */
  value: string | null;
  /** 人に聞くものだけ */
  questions: boolean;
  /** 畳んだツリーの行 */
  collapsed: string[];
  /** 畳んだまとまり */
  groupsClosed: string[];
}

const EMPTY_VIEW: ViewState = { value: null, questions: false, collapsed: [], groupsClosed: [] };

/** 「← 戻る」で戻る先 */
interface BackEntry {
  collection: string;
  selected: string | null;
  detail: 'view' | 'new' | null;
  view: ViewState;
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
  const [q, setQ] = useState(standalone?.query ?? '');
  const [searchOpen, setSearchOpen] = useState(!!standalone?.query);
  const [catalogFilter, setCatalogFilter] = useState(standalone?.catalogFilter ?? '');
  const [ledgerError, setLedgerError] = useState(false);
  const [sheet, setSheet] = useState(() => prefs.sheet ?? 55);
  const [sheetDrag, setSheetDrag] = useState<number | null>(null);
  const [views, setViews] = useState<Record<string, ViewState>>(() => standalone?.coll ? {
    [standalone.coll]: { ...EMPTY_VIEW, value: standalone.value ?? null, questions: !!standalone.questions },
  } : {});
  /** Hub に残した見た目の好み（コレクションごと。全端末で共有） */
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
  const [panelOpen, setPanelOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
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
        .then((p) => setHubPrefs((h) => ({ ...h, [col.name]: p })))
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
        if (d === db) setHubPrefs((h) => ({ ...h, [coll]: p }));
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
  const colLayout = useMemo(() => (c ? columnLayout(c, defaultColumns(c), allColumns, hubPrefs[c.name]) : { order: [], shown: [] }), [c, allColumns, hubPrefs]);
  const partList = hasPartList(c) && !!prefs.partList;
  const columns = useMemo(() => {
    if (partList && c) return ['number', 'catalog', 'title', 'procure', 'maker', 'job'].filter(k => c.fields[k]);
    const tk = c && titleField(c);
    const shown = colLayout.shown.length ? colLayout.shown : c ? defaultColumns(c) : [];
    return tk && !shown.includes(tk) ? [tk, ...shown] : shown;
  }, [c, colLayout, partList]);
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
  const showDone = prefs.showDone ?? false;
  const view = (c && views[c.name]) || EMPTY_VIEW;
  const setView = (patch: Partial<ViewState>) => {
    if (!c) return;
    setViews((v) => ({ ...v, [c.name]: { ...(v[c.name] ?? EMPTY_VIEW), ...patch } }));
  };
  // まとめ方・ツリー・混ぜるか（Hub に残し、全端末で共有する。既定は ui.group_by と ui.tree）
  const tKey = c ? treeField(c) : undefined;
  const vp: AidbViewPrefs = (c && hubPrefs[c.name]) || {};
  const groupKey = c ? (vp.group === null ? undefined : vp.group && c.fields[vp.group] ? vp.group : c.ui?.group_by && c.fields[c.ui.group_by] ? c.ui.group_by : undefined) : undefined;
  const treeOn = !partList && !!tKey && vp.tree !== false;
  const setViewPref = (patch: Partial<AidbViewPrefs>) => {
    if (!c) return;
    const next = { ...vp, ...patch };
    setHubPrefs((h) => ({ ...h, [c.name]: next }));
    const name = c.name;
    void saveViewPrefs(db, name, next).catch((e: Error) => showToast(e.message));
  };
  // ui.children（部品ツリーの各行の下に Todo を混ぜる）
  const childDefs = useMemo(
    () =>
      (c?.ui?.children ?? [])
        .map((ch) => ({ ...ch, coll: describe?.collections.find((x) => x.name === ch.collection) }))
        .filter((ch): ch is { collection: string; via: string; coll: AidbCollection } => !!ch.coll && !!ch.coll.fields[ch.via]),
    [c, describe],
  );
  const mixedOn = !partList && vp.mixed !== false;
  const childSets = useMemo<ChildSet[]>(() => (mixedOn ? childDefs.map((ch) => childSet(ch.coll, ch.via, (childRecords[ch.collection] ?? []).filter((r) => inTab(ch.coll, r)))) : []), [mixedOn, childDefs, childRecords, inTab]);
  const sumKey = c ? summaryField(c) : undefined;
  const questionCount = c?.ui?.questions ? scoped.filter((r) => isQuestion(c, r)).length : 0;
  const filtering = !!(q.trim() || view.value || view.questions);
  const items = useMemo(() => {
    if (!c) return [];
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const visible = (r: AidbRecord) => {
      if (view.questions && !isQuestion(c, r)) return false;
      if (view.value !== null && sumKey && r[sumKey] !== view.value) return false;
      // 完了したものは隠す（選んでいるものと、状態で絞り込んだときは出す）
      if (c.workflow && !showDone && !view.value && isDone(c, r) && r.id !== selected) return false;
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
      sort: partList ? 'number,catalog,title' : c.workflow?.sort,
      tree: treeOn ? tKey : undefined,
      group: partList ? undefined : groupKey,
      titles,
      collapsed: new Set(view.collapsed),
      groupsClosed: new Set(view.groupsClosed),
      expandAll: filtering,
      children: childSets,
      childVisible: (cc, r) => showDone || !isDone(cc, r) || childSel?.id === r.id,
      childSearch: terms.length
        ? (cc, r) => {
            const text = [r.id, ...Object.entries(cc.fields).map(([k, f]) => cellText(f, r[k], titles))].join(' ').toLowerCase();
            return terms.every((t) => text.includes(t));
          }
        : undefined,
    });
  }, [scoped, c, showDone, q, titles, selected, view, sumKey, treeOn, tKey, groupKey, filtering, childSets, childSel, partList]);
  const rowCount = items.filter((x) => x.kind === 'row').length;

  const remaining = c ? scoped.length - doneCount : 0;
  const selRecord = selected ? records.find((r) => r.id === selected) : undefined;
  const childColl = (name: string) => describe?.collections.find((x) => x.name === name);
  const childRec = childSel ? childRecords[childSel.collection]?.find((r) => r.id === childSel.id) : undefined;
  const detailShown = detail === 'new' || !!childNew || (detail === 'view' && (!!selRecord || !!childRec));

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
    setBack((b) => [...b.slice(-19), { collection: c.name, selected, detail, view, scrollTop: scrollRef.current?.scrollTop ?? 0, label }]);
    setRecords([]);
    setChildRecords({});
    setChildSel(null);
    setChildNew(null);
    setLoading(true);
    setSelected(select);
    setDetail(select ? 'view' : null);
    setPanelOpen(false);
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
    setViews((v) => ({ ...v, [b.collection]: b.view }));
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
    if (!coarse || mode === 'wide' || panelOpen || menuOpen) return;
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
      setQ(t.query ?? '');
      setSearchOpen(!!t.query);
      setCatalogFilter(t.catalogFilter ?? '');
      setViews(v => ({ ...v, [t.coll ?? c.name]: { ...EMPTY_VIEW, questions: !!t.questions, value: t.value ?? null } }));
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
      setView({ questions: false, value: null });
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
    const tr = el instanceof Element ? el.closest('tr[data-row]') : null;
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
  const compactTop = mode !== 'wide';
  const activeFilters = partList ? Number(view.value !== null) : [view.value !== null, view.questions, showDone, groupKey !== (c?.ui?.group_by && c.fields[c.ui.group_by] ? c.ui.group_by : undefined), !!tKey && !treeOn, childDefs.length > 0 && !mixedOn].filter(Boolean).length;
  // 種類（コレクション）の切り替え。セッションの見出しのモデル・権限モードと同じ小さなボタンで、押すとメニュー
  const collectionSelect =
    collections.length > 1 && c ? (
      <CollectionMenu collections={collections} current={c.name} onChoose={(name) => navigate(name)} />
    ) : (
      <span className="todo-coll-name">{c?.label || c?.name || 'Todo'}</span>
    );
  const searchEl =
    !compactTop || searchOpen ? (
      <input
        className="input"
        type="search"
        aria-label="Todo を検索"
        placeholder="検索…"
        value={q}
        autoFocus={compactTop && searchOpen}
        onChange={(e) => setQ(e.target.value)}
        onBlur={() => !q && setSearchOpen(false)}
        style={{ width: narrow ? 120 : 160, flex: '0 1 auto' }}
      />
    ) : (
      <button className={`btn btn-ghost btn-icon-sm${q ? ' todo-toggle on' : ''}`} aria-label="検索" data-hover="検索" onClick={() => setSearchOpen(true)}>
        <IconSearch size={14} />
      </button>
    );
  const questionBtn = c?.ui?.questions ? (
    <button
      className={`btn btn-ghost todo-toggle${view.questions ? ' on' : ''}`}
      aria-pressed={view.questions}
      data-hover={view.questions ? '人に聞くものの絞り込みをやめる' : '人に聞くものだけ出す'}
      onClick={() => setView({ questions: !view.questions })}
      style={{ color: questionCount > 0 ? 'var(--question)' : undefined, fontWeight: 600 }}
    >
      ? {questionCount}
    </button>
  ) : null;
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
  const expandButtons = treeOn && tKey ? (
    <>
      <button className="btn btn-sm" onClick={() => setView({ collapsed: [] })}>
        全部開く
      </button>
      <button className="btn btn-sm" onClick={() => setView({ collapsed: parentsWithKids() })}>
        全部閉じる
      </button>
    </>
  ) : null;

  // 集計の帯（状態ごとの数。押すと絞り込む）と、まとめ方・完了の出し方
  const sumSegs = c && sumKey ? countBy(c, sumKey, scoped) : [];
  const active = c?.workflow;
  const claimers = c && active?.assignee
    ? [...scoped.filter((r) => r[active.status] === active.active && typeof r[active.assignee!] === 'string' && r[active.assignee!]).reduce((m, r) => m.set(String(r[active.assignee!]), (m.get(String(r[active.assignee!])) ?? 0) + 1), new Map<string, number>())]
    : [];
  const toolsInner = c ? (
    <>
      {sumSegs.length > 0 && (
        <div className="todo-sumbar" role="group" aria-label={`${fieldLabel(c, sumKey!)}ごとの数`}>
          {sumSegs.map((x) => (
            <button
              key={x.value}
              className={view.value !== null && view.value !== x.value ? 'off' : ''}
              style={{ flex: x.n, background: x.color }}
              data-hover={`${x.value || '（なし）'} ${x.n}（押すと絞り込む）`}
              aria-pressed={view.value === x.value}
              onClick={() => setView({ value: view.value === x.value ? null : x.value })}
            >
              {x.n}
            </button>
          ))}
        </div>
      )}
      <div className="todo-legend">
        {sumSegs.map((x) => (
          <button key={x.value} className={view.value === x.value ? 'on' : ''} onClick={() => setView({ value: view.value === x.value ? null : x.value })}>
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
      <span style={{ flex: '1 1 auto' }} />
      {hintTabs.length === 0 && (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg-muted)' }}>
          タブ
          <select className="select" value={tabField ?? ''} onChange={(e) => setPrefs({ tab: e.target.value ? { field: e.target.value, value: null } : undefined })}>
            <option value="">なし</option>
            {Object.entries(c.fields)
              .filter(([, f]) => f.type === 'select')
              .map(([k]) => (
                <option key={k} value={k}>
                  {fieldLabel(c, k)}
                </option>
              ))}
          </select>
        </label>
      )}
      {!partList && <>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg-muted)' }}>
        まとめ方
        <select className="select" value={groupKey ?? ''} onChange={(e) => setViewPref({ group: e.target.value || null })}>
          <option value="">まとめない</option>
          {groupableFields(c).map((k) => (
            <option key={k} value={k}>
              {fieldLabel(c, k)}
            </option>
          ))}
        </select>
      </label>
      {tKey && (
        <button className={`btn btn-ghost todo-toggle${treeOn ? ' on' : ''}`} aria-pressed={treeOn} data-hover="親子の字下げで出す" onClick={() => setViewPref({ tree: !treeOn })}>
          ツリー
        </button>
      )}
      {c.workflow && (
        <button className={`btn btn-ghost todo-toggle${showDone ? ' on' : ''}`} aria-pressed={showDone} data-hover={showDone ? '完了したものを隠す' : '完了したものも出す'} onClick={() => setPrefs({ showDone: !showDone })}>
          完了 {doneCount}
        </button>
      )}
      <ColumnMenu
        c={c}
        order={colLayout.order}
        shown={columns}
        onChange={(order, shown) => setViewPref({ columns: order, hidden: order.filter((k) => !shown.includes(k)) })}
        onReset={() => setViewPref({ columns: undefined, hidden: undefined })}
      />
      {childDefs.length > 0 && (
        <button
          className={`btn btn-ghost todo-toggle${mixedOn ? ' on' : ''}`}
          aria-pressed={mixedOn}
          data-hover={`各行の下に、結び付いた${childDefs.map((ch) => ch.coll.label || ch.coll.name).join('・')}を出す`}
          onClick={() => setViewPref({ mixed: !mixedOn })}
        >
          {childDefs.map((ch) => ch.coll.label || ch.coll.name).join('・')}も出す
        </button>
      )}
      {!compactTop && expandButtons}
      </>}
    </>
  ) : null;

  const head = (
    <header
      className="todo-head pane-head"
      draggable={!!onHeadDragStart}
      onDragStart={onHeadDragStart}
      data-hover={onHeadDragStart ? 'ドラッグしてペインを移動・分割' : undefined}
      // セッションのペインと同じく、プロジェクトの色で左端の帯と背景を塗る
      style={projectHeadStyle(folder?.color)}
    >
      {lead}
      <span style={{ color: 'var(--fg-muted)', display: 'inline-flex', flex: 'none' }}>
        <IconTodo size={12} />
      </span>
      {collectionSelect}
      {!compactTop && (
        <span className="ellipsis muted" style={{ fontSize: 11, flex: '0 1 auto' }} data-hover={path}>
          {projectName}
        </span>
      )}
      {c && !compactTop && (
        <span className="todo-stat" data-hover={c.workflow ? '残り（完了以外）の件数' : '件数'}>
          <b>{c.workflow ? remaining : rows.length}</b>
          {c.workflow ? ' 残り' : ' 件'}
        </span>
      )}
      <span style={{ flex: '1 1 auto' }} />
      {htmlBtn}
      {!showHtml && searchEl}
      {!showHtml && questionBtn}
      {compactTop && c && (
        <button
          className={`btn btn-ghost todo-toggle${panelOpen || activeFilters > 0 ? ' on' : ''}`}
          aria-expanded={panelOpen}
          aria-label="集計と絞り込み"
          data-hover="集計と絞り込み"
          onClick={() => {
            setPanelOpen(!panelOpen);
            setMenuOpen(false);
          }}
        >
          ≡{activeFilters > 0 && <span style={{ color: 'var(--link)', marginLeft: 3 }}>{activeFilters}</span>}
        </button>
      )}
      {plusBtn}
      {compactTop ? (
        <span className="menu-wrap">
          <button
            className="btn btn-ghost btn-icon-sm"
            aria-label="そのほかの操作"
            aria-expanded={menuOpen}
            data-hover="そのほかの操作"
            onClick={() => {
              setMenuOpen(!menuOpen);
              setPanelOpen(false);
            }}
          >
            <IconMore size={14} />
          </button>
          {menuOpen && (
            <div className="menu" role="menu" style={{ right: 0, top: 'calc(100% + 4px)', minWidth: 180 }} onClick={() => setMenuOpen(false)}>
              {treeOn && tKey && (
                <>
                  <button role="menuitem" onClick={() => setView({ collapsed: [] })}>ツリーを全部開く</button>
                  <button role="menuitem" onClick={() => setView({ collapsed: parentsWithKids() })}>ツリーを全部閉じる</button>
                </>
              )}
              <button role="menuitem" onClick={() => void reload()}>読み直す</button>
            </div>
          )}
        </span>
      ) : (
        <button className="btn btn-ghost btn-icon-sm" aria-label="読み直す" data-hover="読み直す" onClick={() => void reload()}>
          <IconRefresh size={14} />
        </button>
      )}
      {c && !childNew && detail !== 'new' && (
        <TodoPopout standalone={!!standalone} onPopOut={onPopOut} target={{
          db, path, agent, coll: c.name, id: detail === 'view' ? selected ?? undefined : undefined,
          child: childSel, query: q, value: view.value, questions: view.questions, catalogFilter,
        }} />
      )}
      {trail}
    </header>
  );
  const topH = topRef.current?.offsetHeight ?? 40;
  // タブの並び: 「すべて」と、選択肢の順（残りの件数があるものと、選んでいるもの）
  const tabBar =
    c && tabField && !showHtml
      ? (() => {
          const open = (r: AidbRecord) => !c.workflow || !isDone(c, r);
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
  const top = (
    <div ref={topRef} className="todo-top" style={{ marginTop: topHidden ? -topH : 0 }}>
      {head}
      {tabBar}
      {hasPartList(c) && !showHtml && (
        <div className="todo-parts">
          <button className={`btn btn-sm todo-toggle${partList ? ' on' : ''}`} aria-pressed={partList}
            onClick={() => {
              setPrefs({ partList: !partList });
              setPanelOpen(false);
              scrollRef.current?.scrollTo(0, 0);
            }}>
            {partList ? '通常表示に戻す' : '部品番号・型番一覧'}
          </button>
          {partList && <>
            <select className="select" aria-label="型番の絞り込み" value={catalogFilter} onChange={e => setCatalogFilter(e.target.value)}>
              <option value="">すべての部品</option>
              <option value="*">型番あり</option>
              {catalogSuppliers(c?.fields.procure?.options).map(s => <option key={s} value={s}>{s}型番</option>)}
            </select>
            <span className="muted">{rowCount} 件</span>
            {ledgerError && <span role="alert">採番台帳を読めないため、ツリーの値だけを表示しています</span>}
          </>}
        </div>
      )}
      {!compactTop && toolsInner && <div className="todo-tools">{toolsInner}</div>}
      {compactTop && panelOpen && toolsInner && (
        <div className="todo-panel">
          <div className="todo-panel-row">{toolsInner}</div>
          {expandButtons && <div className="todo-panel-row">{expandButtons}</div>}
        </div>
      )}
    </div>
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
            <QuestionBox c={c} records={scoped} titles={titles} onSave={save} onOpen={(id) => onSelect(id, true)} selectedId={selected} />
          ) : rowCount === 0 ? (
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
            </div>
          ) : (
            <TodoTable
              key={partList ? 'parts' : 'normal'}
              partList={partList}
              c={c}
              items={items}
              columns={columns}
              titles={titles}
              selectedId={selected}
              flash={flash}
              rowHeight={mode === 'wide' ? 32 : 28}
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
      className={`todo-root${refMode ? ' ref-mode' : ''}`}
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
      {back.length > 0 && (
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
      {rowMenu && <ContextMenu x={rowMenu.x} y={rowMenu.y} items={rowMenuItems(rowMenu)} onClose={closeRowMenu} />}
    </div>
  );
}

/** 見出しの種類（コレクション）の切り替え。小さなボタンを押すとメニューが開く */
function CollectionMenu({ collections, current, onChoose }: { collections: AidbCollection[]; current: string; onChoose: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useDismiss(open, ref, () => setOpen(false));
  const cur = collections.find((x) => x.name === current);
  return (
    <span ref={ref} className="menu-wrap" style={{ flex: 'none', minWidth: 0 }}>
      <button
        className="btn head-btn todo-coll"
        aria-label="種類を切り替える"
        aria-haspopup="menu"
        aria-expanded={open}
        data-hover="種類を切り替える"
        onClick={() => setOpen(!open)}
      >
        <span className="ellipsis">{cur?.label || current}</span>
        <span className="head-caret">▼</span>
      </button>
      {open && (
        <div className="menu" role="menu" style={{ left: 0, right: 'auto', minWidth: 160 }}>
          {collections.map((x) => (
            <button
              key={x.name}
              role="menuitemradio"
              aria-checked={x.name === current}
              className="menu-mode"
              onClick={() => {
                setOpen(false);
                if (x.name !== current) onChoose(x.name);
              }}
            >
              <span className="menu-check">{x.name === current ? '✓' : ''}</span>
              <span>{x.label || x.name}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
