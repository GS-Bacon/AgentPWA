import { type AgentKind } from '@agentpwa/shared';
// 入力欄の @ID（aidb のレコードの参照。docs/architecture.md の 5.2「セッションからの参照」）。
// - Todo・部品ツリーなど、aidb のどの表の行からでも、セッションの入力欄に @ID を入れる（Ctrl / ⌘ + クリック、右クリック・長押しのメニュー）
// - 入る先は、その DB を使うプロジェクトのセッションのうち、最後に入力欄を触ったもの（関係のないプロジェクトのセッションには入れない）
// - 入力欄のチップと発言のリンクに使う、レコードの見出しとコレクション（describe の接頭辞から決める）
// AI に渡すのは文の中の @ID と、Hub が足す読み方の1行だけ（見出しは人が確かめるためだけに画面に出す）。
import { useSyncExternalStore } from 'react';
import type { AidbCollection, AidbDescribe, AidbRecord, HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { aidbApi, aidbDbFor, isDone, titleField } from './aidb.ts';
import { getDraftText, setDraftText } from './drafts.ts';
import { getState, onAidbChange, sortedSessions, useStore } from './store.ts';

// ---- 小さな購読の仕組み ----

function createSignal() {
  const subs = new Set<() => void>();
  let version = 0;
  return {
    subscribe: (cb: () => void) => {
      subs.add(cb);
      return () => void subs.delete(cb);
    },
    get: () => version,
    bump: () => {
      version++;
      for (const s of subs) s();
    },
  };
}

// ---- 読みに行く間合い（描き直しを引き金に読みに行き続けないため） ----
// - 画面が隠れている（document.hidden）あいだは読みに行かない。見えるようになったら描き直して、要るものだけ読む
// - 失敗したら、すぐには読み直さず間を空ける（続けて失敗するほど長く。最長 5 分）

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

function retryDelay(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}

// ---- describe（接頭辞 → コレクション）を覚える ----

const DESCRIBE_TTL_MS = 5 * 60_000;
interface DescribeEntry {
  /** 読み終えた時刻（成功したとき） */
  at: number;
  value?: AidbDescribe;
  loading: boolean;
  /** 続けて失敗した回数と、次に読んでよい時刻 */
  failures: number;
  retryAt: number;
}
const describes = new Map<string, DescribeEntry>();
const describeSignal = createSignal();

function describeStale(c: DescribeEntry | undefined, now: number): boolean {
  if (!c) return true;
  if (c.loading) return false;
  if (c.failures > 0) return now >= c.retryAt;
  return now - c.at > DESCRIBE_TTL_MS;
}

/** 覚えている describe（無ければ読みに行き、届いたら useDescribe が描き直す） */
export function describeOf(db: string): AidbDescribe | undefined {
  const c = describes.get(db);
  const now = Date.now();
  if (describeStale(c, now) && !pageHidden()) {
    const entry: DescribeEntry = { at: c?.at ?? 0, value: c?.value, loading: true, failures: c?.failures ?? 0, retryAt: 0 };
    describes.set(db, entry);
    aidbApi
      .describe(db)
      .then((d) => {
        entry.value = d;
        entry.at = Date.now();
        entry.failures = 0;
      })
      .catch(() => {
        // 失敗したら間を空けてから読み直す
        entry.failures++;
        entry.retryAt = Date.now() + retryDelay(entry.failures);
      })
      .finally(() => {
        entry.loading = false;
        describeSignal.bump();
        // 見出しのコレクションは describe から決めるので、見出しも描き直す
        recordSignal.bump();
      });
  }
  return c?.value;
}

export function useDescribe(db: string | undefined): AidbDescribe | undefined {
  useSyncExternalStore(describeSignal.subscribe, describeSignal.get);
  return db ? describeOf(db) : undefined;
}

/** ID の接頭辞から、そのレコードのコレクション */
export function collectionOfId(d: AidbDescribe | undefined, id: string): AidbCollection | undefined {
  const prefix = id.slice(0, id.indexOf('-'));
  return d?.collections.find((c) => c.prefix === prefix);
}

export function prefixesOf(d: AidbDescribe | undefined): Set<string> {
  return new Set((d?.collections ?? []).map((c) => c.prefix).filter(Boolean));
}

// ---- レコードの見出し（入力欄のチップ・発言のリンクの title） ----
// 読んだレコード（無いレコードの 404 も）は、aidb の変更の通知（forgetRefInfo）が来るまで覚えておく。
// 時間では切らない（表示されている ID の数だけ読み直しが続かないように）。describe はキャッシュ（describeOf）を使う

export interface RefInfo {
  id: string;
  title: string;
  /** コレクションの表示名 */
  label: string;
  collection: string;
  done: boolean;
}

interface RecordEntry {
  /** 読んだレコード。null は無いレコード（404）、undefined はまだ分からない */
  record?: AidbRecord | null;
  loading: boolean;
  failures: number;
  retryAt: number;
  /** 見出しを作ったときの describe と結果（同じものを返すため） */
  infoFor?: AidbDescribe;
  info?: RefInfo;
}
const records = new Map<string, RecordEntry>();
const recordSignal = createSignal();

function infoOf(entry: RecordEntry, d: AidbDescribe | undefined, id: string): RefInfo {
  if (entry.info && entry.infoFor === d) return entry.info;
  const r: AidbRecord = entry.record ?? ({} as AidbRecord);
  const coll = collectionOfId(d, id);
  const tf = coll ? titleField(coll) : undefined;
  entry.infoFor = d;
  entry.info = {
    id,
    title: tf && r[tf] !== undefined && r[tf] !== null ? String(r[tf]) : '',
    label: coll?.label || coll?.name || '',
    collection: coll?.name ?? '',
    done: coll ? isDone(coll, r) : false,
  };
  return entry.info;
}

/** レコードの見出し（描き直しのたびに呼ばれる。要るときだけ読みに行く） */
export function refInfoOf(db: string, id: string): RefInfo | null | undefined {
  const key = `${db}\n${id}`;
  const c = records.get(key);
  const now = Date.now();
  const need = !c || (!c.loading && c.record === undefined && now >= c.retryAt);
  if (need && !pageHidden()) {
    const entry: RecordEntry = { record: undefined, loading: true, failures: c?.failures ?? 0, retryAt: 0 };
    records.set(key, entry);
    aidbApi
      .get(db, id)
      .then((r) => {
        entry.record = r;
        entry.failures = 0;
      })
      .catch((e: { status?: number }) => {
        // 無いレコード（404）は「見つからない」と覚える。それ以外は間を空けてから読み直す
        if (e?.status === 404) entry.record = null;
        else {
          entry.failures++;
          entry.retryAt = Date.now() + retryDelay(entry.failures);
        }
      })
      .finally(() => {
        entry.loading = false;
        // 消されて（forgetRefInfo）入れ替わったものは知らせない
        if (records.get(key) === entry) recordSignal.bump();
      });
  }
  const e = records.get(key);
  if (!e || e.record === undefined) return undefined;
  if (e.record === null) return null;
  return infoOf(e, describeOf(db), id);
}

/** レコードの見出し。undefined は読み込み中か分からない、null は無いレコード */
export function useRefInfo(db: string | undefined, id: string): RefInfo | null | undefined {
  useSyncExternalStore(recordSignal.subscribe, recordSignal.get);
  useSyncExternalStore(describeSignal.subscribe, describeSignal.get);
  return db ? refInfoOf(db, id) : undefined;
}

/** 変わったレコードの見出しを読み直す（aidb の変更の通知） */
export function forgetRefInfo(db: string, id?: string): void {
  for (const k of [...records.keys()]) if (k.startsWith(`${db}\n`) && (!id || k === `${db}\n${id}`)) records.delete(k);
  recordSignal.bump();
}

/** describe を読み直す（aidb のスキーマが変わったとき） */
function forgetDescribe(db: string): void {
  const c = describes.get(db);
  if (c && !c.loading) {
    c.at = 0;
    c.failures = 0;
    c.retryAt = 0;
  }
  describeSignal.bump();
}

// aidb の変更の通知で、覚えている見出しを消す（スキーマの変更・id の無い変更・送り直せなかったときは、その DB の全部）。
// external（同期フォルダの取り込みなど）も id があればそのレコードだけ（表示中の @ID を全部読み直し続けないため）
onAidbChange((db, change) => {
  if (!change || change.type === 'schema' || (change.type === 'external' && !change.id)) forgetDescribe(db);
  forgetRefInfo(db, change?.type === 'schema' ? undefined : change?.id);
});

// 画面が見えるようになったら描き直す（隠れている間に読まなかったものを読む）
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    describeSignal.bump();
    recordSignal.bump();
  });
}

/** 試験用: 覚えているものを全部消す */
export function resetRefCachesForTest(): void {
  records.clear();
  describes.clear();
}

// ---- 入力欄への差し込み ----

/** 文の pos の位置に @ID を入れる（もう入っている ID は入れない）。前後に空白を足す */
export function insertRefText(text: string, pos: number, ids: readonly string[]): { text: string; caret: number; added: string[] } {
  const p = Math.max(0, Math.min(pos, text.length));
  const has = (id: string) => new RegExp(`(^|[^A-Za-z0-9_])[@＠]${id.replace(/[-]/g, '\\-')}(?![A-Za-z0-9_\\-])`).test(text);
  const added = [...new Set(ids)].filter((id) => !has(id));
  if (added.length === 0) return { text, caret: p, added };
  const before = text.slice(0, p);
  const after = text.slice(p);
  const head = before && !/\s$/.test(before) ? ' ' : '';
  const body = added.map((id) => `@${id}`).join(' ');
  const tail = /^\s/.test(after) ? '' : ' ';
  const next = before + head + body + tail + after;
  return { text: next, caret: (before + head + body + tail).length, added };
}

interface ComposerEntry {
  sessionId: string;
  /** 入力欄のカーソルの位置に入れる */
  insert: (ids: string[]) => string[];
  /** 最後に触った順（登録した順も含む） */
  touched: number;
}

const composers = new Map<symbol, ComposerEntry>();
const composerSignal = createSignal();
let touchSeq = 0;

/** 入力欄を登録する（Composer が出ている間）。touch は入力欄を触ったとき */
export function registerComposer(sessionId: string, insert: (ids: string[]) => string[]): { touch: () => void; unregister: () => void } {
  const key = Symbol(sessionId);
  composers.set(key, { sessionId, insert, touched: ++touchSeq });
  composerSignal.bump();
  return {
    touch: () => {
      const e = composers.get(key);
      if (!e) return;
      e.touched = ++touchSeq;
      composerSignal.bump();
    },
    unregister: () => {
      composers.delete(key);
      composerSignal.bump();
    },
  };
}

/** そのセッションのプロジェクトが使う DB */
export function sessionDb(info: HubInfo | null, s: Pick<SessionSummary, 'cwd'> | undefined): string | undefined {
  return s ? aidbDbFor(info, s.cwd) : undefined;
}

/** Ctrl+クリックで入る先: その DB を使うプロジェクトのセッションの、出ている入力欄のうち最後に触ったもの */
export function refTargetFor(db: string, info: HubInfo | null, sessions: Record<string, SessionSummary>): string | null {
  let best: ComposerEntry | null = null;
  for (const e of composers.values()) {
    const s = sessions[e.sessionId];
    if (!s || s.archived || sessionDb(info, s) !== db) continue;
    if (!best || e.touched > best.touched) best = e;
  }
  return best?.sessionId ?? null;
}

export function useRefTarget(db: string): SessionSummary | null {
  useSyncExternalStore(composerSignal.subscribe, composerSignal.get);
  const info = useStore((s) => s.info);
  const sessions = useStore((s) => s.sessions);
  const id = refTargetFor(db, info, sessions);
  return id ? sessions[id] ?? null : null;
}

/** 入力欄が出ているセッションか（入る先の枠を出すため） */
export function useComposerVersion(): number {
  return useSyncExternalStore(composerSignal.subscribe, composerSignal.get);
}

/**
 * セッションの入力欄に @ID を入れる。入力欄が出ていればカーソルの位置に、出ていなければ下書きの末尾に。
 * 入れた ID（もう入っていたものは除く）を返す
 */
export function insertRefs(sessionId: string, ids: string[]): string[] {
  let best: ComposerEntry | null = null;
  for (const e of composers.values()) if (e.sessionId === sessionId && (!best || e.touched > best.touched)) best = e;
  if (best) return best.insert(ids);
  const cur = getDraftText(sessionId);
  const r = insertRefText(cur, cur.length, ids);
  if (r.added.length) setDraftText(sessionId, r.text);
  return r.added;
}

/** その DB を使うプロジェクトのセッション（アーカイブを除く。返答待ちが先頭の、一覧と同じ並び） */
export function sessionsForDb(db: string): SessionSummary[] {
  const { info, sessions } = getState();
  return sortedSessions(sessions).filter((s) => sessionDb(info, s) === db);
}

// ---- Ctrl / ⌘ を押しているか（入る先の枠と、行の「@ 入れる」の印） ----

let modHeld = false;
const modSignal = createSignal();

function setMod(v: boolean): void {
  if (modHeld === v) return;
  modHeld = v;
  modSignal.bump();
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') setMod(true);
    else if (!e.ctrlKey && !e.metaKey) setMod(false);
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') setMod(false);
  });
  window.addEventListener('blur', () => setMod(false));
  // キーを離したのを取りこぼしたとき（別のウィンドウで離した）は、マウスの動きで直す
  window.addEventListener('pointermove', (e) => {
    if (modHeld && !e.ctrlKey && !e.metaKey) setMod(false);
  });
}

export function useModHeld(): boolean {
  return useSyncExternalStore(modSignal.subscribe, () => modHeld);
}

// ---- マウスを乗せている Todo のペイン（Ctrl を押している間、その DB の入る先の入力欄に枠を出す） ----

let hoverDb: string | null = null;
const hoverSignal = createSignal();

export function setTodoHover(db: string | null): void {
  if (hoverDb === db) return;
  hoverDb = db;
  hoverSignal.bump();
}

export function useTodoHover(): string | null {
  return useSyncExternalStore(hoverSignal.subscribe, () => hoverDb);
}

// ---- レコードを Todo のペインで開く（発言のリンク・入力欄のチップ） ----

/** そのレコードを Todo のペインで開く URL（通知と同じ形。project は DB を結び付けたプロジェクト） */
export function refUrl(db: string, id: string, project: { cwd: string; agent: AgentKind }): string {
  const coll = collectionOfId(describes.get(db)?.value, id)?.name;
  const q = new URLSearchParams({ path: project.cwd, agent: project.agent, ...(coll ? { coll } : {}), id });
  return `#/t/${encodeURIComponent(db)}?${q}`;
}

// ---- 会話の中の Todo の番号（T-1S7Q など）を、そのセッションの Todo の詳細のペインで開く ----
// docs/architecture.md の 5.2「会話の中の番号」。
// - 番号は、プロジェクトに結び付いた DB のどれかのコレクションの接頭辞 + `-` + aidb の ID の文字（大文字の英数字）
// - 開くのは、セッションごとに 1 枚の「Todo の詳細」のペイン（ファイルビュワーのペインと同じ考え方）。
//   同じセッションで別の番号を押すと、そのペインの中身を替える。Todo の一覧のペインは乗っ取らない

/** aidb の ID の後ろ半分（Crockford base32。aidb の util.ts と同じ文字。aidb は 4 文字から作る） */
const REF_CODE = '[0-9A-HJKMNP-TV-Z]{4,12}';

/** 本文の中の Todo の番号（`@T-1S7Q` と `T-1S7Q` のどちらも）の位置。prefixes の接頭辞のものだけ。start は @ を含む */
export function refIdRanges(text: string, prefixes: ReadonlySet<string>): { id: string; start: number; end: number }[] {
  if (prefixes.size === 0) return [];
  const alt = [...prefixes]
    .filter((p) => /^[A-Za-z][A-Za-z0-9]*$/.test(p))
    .sort((a, b) => b.length - a.length)
    .join('|');
  if (!alt) return [];
  // 前: 英数字・_・-・/・\・.・@ の続きでない（メールの @ などを除く）。後ろ: パスの続き（/ \ - _、英数字の前の .）でない
  const re = new RegExp(
    String.raw`(^|[^A-Za-z0-9_\-/\\.@＠])([@＠]?)((?:${alt})-${REF_CODE})(?![A-Za-z0-9_/\\\-]|\.[A-Za-z0-9_])`,
    'g',
  );
  const out: { id: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(re)) {
    const start = (m.index ?? 0) + m[1].length;
    out.push({ id: m[3], start, end: start + m[2].length + m[3].length });
  }
  return out;
}

/** 文字だけで書かれた番号か（インラインコードの `T-1S7Q` など） */
export function isRefId(text: string, prefixes: ReadonlySet<string>): string | null {
  const t = text.trim();
  const r = refIdRanges(t, prefixes);
  return r.length === 1 && r[0].start === 0 && r[0].end === t.length ? r[0].id : null;
}

/** プロジェクトに結び付いた DB（重複なし。設定の folders の順） */
export function linkedDbs(info: HubInfo | null): string[] {
  return [...new Set((info?.aidb?.links ?? []).map((l) => l.db))];
}

/** 番号として見分ける接頭辞（結び付いた DB のすべてのコレクションの接頭辞） */
export function useRefPrefixes(): ReadonlySet<string> {
  useSyncExternalStore(describeSignal.subscribe, describeSignal.get);
  const info = useStore((s) => s.info);
  const out = new Set<string>();
  for (const db of linkedDbs(info)) for (const p of prefixesOf(describeOf(db))) out.add(p);
  return out;
}

/**
 * 番号のレコードがどの DB にあるかの候補の順: 渡された DB（発言の @ID の DB）→ セッションのプロジェクトの DB →
 * ほかの結び付いた DB。接頭辞が分かっている DB では、その接頭辞を持つものだけ
 */
export function refDbCandidates(id: string, info: HubInfo | null, sessionDb: string | undefined, hint: string | undefined, describeFor: (db: string) => AidbDescribe | undefined): string[] {
  const prefix = id.slice(0, id.indexOf('-'));
  const order = [hint, sessionDb, ...linkedDbs(info)].filter((x): x is string => !!x);
  const linked = new Set(linkedDbs(info));
  return [...new Set(order)].filter((db) => {
    if (!linked.has(db)) return false;
    const d = describeFor(db);
    return !d || prefixesOf(d).has(prefix);
  });
}

/** 番号のレコードを探す。見つからなければ null */
export async function resolveRef(sessionId: string, id: string, hint?: string): Promise<{ db: string; record: AidbRecord; describe: AidbDescribe } | null> {
  const { info, sessions } = getState();
  const own = sessionDb(info, sessions[sessionId]);
  // describe がまだ無い DB は先に読む（接頭辞で候補を絞るため）
  const dbs = linkedDbs(info);
  const ds = new Map<string, AidbDescribe>();
  await Promise.all(dbs.map((db) => aidbApi.describe(db).then((d) => void ds.set(db, d)).catch(() => {})));
  let lastError: unknown = null;
  for (const db of refDbCandidates(id, info, own, hint, (x) => ds.get(x))) {
    try {
      const record = await aidbApi.get(db, id);
      const d = ds.get(db) ?? (await aidbApi.describe(db));
      return { db, record, describe: d };
    } catch (e) {
      if ((e as { status?: number })?.status !== 404) lastError = e;
    }
  }
  if (lastError) throw lastError;
  return null;
}

type RefOpenListener = (sessionId: string, id: string, db?: string) => void;
const refOpenListeners = new Set<RefOpenListener>();

/** 会話の中の番号を、そのセッションの Todo の詳細のペインで開く（開き方は DesktopApp / PhoneApp が決める） */
export function openRef(sessionId: string, id: string, db?: string): void {
  for (const l of refOpenListeners) l(sessionId, id, db);
}

export function onOpenRef(cb: RefOpenListener): () => void {
  refOpenListeners.add(cb);
  return () => void refOpenListeners.delete(cb);
}
