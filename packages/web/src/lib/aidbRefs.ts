// 入力欄の @ID（aidb のレコードの参照。docs/architecture.md の 5.2「セッションからの参照」）。
// - Todo・部品ツリーなど、aidb のどの表の行からでも、セッションの入力欄に @ID を入れる（Ctrl / ⌘ + クリック、右クリック・長押しのメニュー）
// - 入る先は、その DB を使うプロジェクトのセッションのうち、最後に入力欄を触ったもの（関係のないプロジェクトのセッションには入れない）
// - 入力欄のチップと発言のリンクに使う、レコードの見出しとコレクション（describe の接頭辞から決める）
// AI に渡すのは文の中の @ID と、Hub が足す読み方の1行だけ（見出しは人が確かめるためだけに画面に出す）。
import { useSyncExternalStore } from 'react';
import type { AidbCollection, AidbDescribe, HubInfo, SessionSummary } from '@agentpwa/hub/api';
import { aidbApi, aidbDbFor, isDone, titleField } from './aidb.ts';
import { getDraftText, setDraftText } from './drafts.ts';
import { getState, sortedSessions, useStore } from './store.ts';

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

// ---- describe（接頭辞 → コレクション）を覚える ----

const DESCRIBE_TTL_MS = 5 * 60_000;
const describes = new Map<string, { at: number; value?: AidbDescribe; loading: boolean }>();
const describeSignal = createSignal();

/** 覚えている describe（無ければ読みに行き、届いたら useDescribe が描き直す） */
export function describeOf(db: string): AidbDescribe | undefined {
  const c = describes.get(db);
  if (!c || (!c.loading && Date.now() - c.at > DESCRIBE_TTL_MS)) {
    const entry: { at: number; value?: AidbDescribe; loading: boolean } = { at: Date.now(), value: c?.value, loading: true };
    describes.set(db, entry);
    aidbApi
      .describe(db)
      .then((d) => {
        entry.value = d;
        entry.at = Date.now();
      })
      .catch(() => {
        // 失敗したら次に聞いたときにまた読む
        entry.at = 0;
      })
      .finally(() => {
        entry.loading = false;
        describeSignal.bump();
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

export interface RefInfo {
  id: string;
  title: string;
  /** コレクションの表示名 */
  label: string;
  collection: string;
  done: boolean;
}

const RECORD_TTL_MS = 60_000;
const records = new Map<string, { at: number; value?: RefInfo | null; loading: boolean }>();
const recordSignal = createSignal();

function recordOf(db: string, id: string): RefInfo | null | undefined {
  const key = `${db}\n${id}`;
  const c = records.get(key);
  if (!c || (!c.loading && Date.now() - c.at > RECORD_TTL_MS)) {
    const entry: { at: number; value?: RefInfo | null; loading: boolean } = { at: Date.now(), value: c?.value, loading: true };
    records.set(key, entry);
    Promise.all([aidbApi.get(db, id), aidbApi.describe(db)])
      .then(([r, d]) => {
        const coll = collectionOfId(d, id);
        const tf = coll ? titleField(coll) : undefined;
        entry.value = {
          id,
          title: tf && r[tf] !== undefined && r[tf] !== null ? String(r[tf]) : '',
          label: coll?.label || coll?.name || '',
          collection: coll?.name ?? '',
          done: coll ? isDone(coll, r) : false,
        };
      })
      .catch((e: { status?: number }) => {
        // 無いレコード（404）は「見つからない」、それ以外は分からないまま
        if (e?.status === 404) entry.value = null;
      })
      .finally(() => {
        entry.at = Date.now();
        entry.loading = false;
        recordSignal.bump();
      });
  }
  return c?.value;
}

/** レコードの見出し。undefined は読み込み中か分からない、null は無いレコード */
export function useRefInfo(db: string | undefined, id: string): RefInfo | null | undefined {
  useSyncExternalStore(recordSignal.subscribe, recordSignal.get);
  return db ? recordOf(db, id) : undefined;
}

/** 変わったレコードの見出しを読み直す（aidb の変更の通知） */
export function forgetRefInfo(db: string, id?: string): void {
  for (const k of records.keys()) if (k.startsWith(`${db}\n`) && (!id || k === `${db}\n${id}`)) records.delete(k);
  recordSignal.bump();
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
export function refUrl(db: string, id: string, project: { cwd: string; agent: 'claude' | 'codex' }): string {
  const coll = collectionOfId(describes.get(db)?.value, id)?.name;
  const q = new URLSearchParams({ path: project.cwd, agent: project.agent, ...(coll ? { coll } : {}), id });
  return `#/t/${encodeURIComponent(db)}?${q}`;
}
