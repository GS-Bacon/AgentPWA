// aidb のレコードの参照（入力欄の @ID。docs/architecture.md の 5.2「セッションからの参照」）。
// - 送る文に、セッションのプロジェクトの DB の @ID があれば、末尾に読み方の段落（formatAidbRefs）を足す（AI は aidb の CLI で読みに行く）
// - 送ったセッションを、レコードごとに Hub のデータに覚える（Todo の詳細の「セッション」の欄）
// - 入力欄の @ の候補に、その DB のレコード（どのコレクションでも）を出す
// どれもコレクションの種類（Todo・部品など）には依らない。接頭辞と見出しの項目は describe から決める。
import { EventEmitter } from 'node:events';
import { findAidbRefIds, formatAidbRefs } from '@agentpwa/shared';
import type { AidbHub } from './aidb.ts';
import type { AidbCollection, AidbDescribe, MentionItem } from './api.ts';
import type { Store } from './db.ts';

/** describe を覚えておく時間（スキーマの変更の通知でも捨てる） */
const DESCRIBE_TTL_MS = 5 * 60_000;
/** @ の候補に使うレコードの一覧を覚えておく時間（変更の通知でも捨てる） */
const RECORDS_TTL_MS = 60_000;
/** 1つのコレクションから候補に読む件数の上限 */
const MAX_PER_COLLECTION = 5000;
const PAGE = 1000;
/** 送る文に段落を足すとき、aidb の describe を待つ上限 */
const EXPAND_WAIT_MS = 3000;

/** @ の候補の1件の元 */
export interface RefRecord {
  id: string;
  title: string;
  collection: string;
  /** コレクションの表示名 */
  label: string;
  done: boolean;
  updated: string;
}

/** 行の見出しにする項目（Web の titleField と同じ決め方） */
export function titleFieldOf(c: AidbCollection): string | undefined {
  if (c.ui?.title && c.fields[c.ui.title]) return c.ui.title;
  const entries = Object.entries(c.fields);
  return entries.find(([, f]) => f.type === 'text' && f.required)?.[0] ?? entries.find(([, f]) => f.type === 'text')?.[0];
}

function isDoneValue(c: AidbCollection, r: Record<string, unknown>): boolean {
  const w = c.workflow;
  const v = w ? r[w.status] : undefined;
  return !!w && typeof v === 'string' && w.done.includes(v);
}

/** 候補を絞り込む: ID の前方一致を先に、次に見出しの部分一致。どちらも終わっていないものを先に、新しい順 */
export function filterRefRecords(list: readonly RefRecord[], query: string, limit: number): RefRecord[] {
  const q = query.normalize('NFKC').trim().toLowerCase();
  const rank = (r: RefRecord): number => {
    if (!q) return 1;
    if (r.id.toLowerCase().startsWith(q)) return 0;
    if (r.id.toLowerCase().includes(q) || r.title.toLowerCase().includes(q)) return 1;
    return -1;
  };
  return list
    .map((r) => ({ r, k: rank(r) }))
    .filter((x) => x.k >= 0)
    .sort((a, b) => a.k - b.k || Number(a.r.done) - Number(b.r.done) || (a.r.updated < b.r.updated ? 1 : a.r.updated > b.r.updated ? -1 : 0))
    .slice(0, limit)
    .map((x) => x.r);
}

export class AidbRefs extends EventEmitter<{ refs: [db: string, ids: string[]] }> {
  private describes = new Map<string, { at: number; value: Promise<AidbDescribe | null> }>();
  private records = new Map<string, { at: number; value: Promise<RefRecord[]> }>();

  constructor(
    private readonly aidb: AidbHub,
    private readonly store: Store,
  ) {
    super();
    // WebSocket の接続ごとにリスナーを足す（server.ts の /ws）。画面と端末が増えると 10 本を超えるので上限を外す
    this.setMaxListeners(0);
    aidb.on('change', (db: string, change: { type: string }) => {
      this.records.delete(db);
      if (change.type === 'schema' || change.type === 'external') this.describes.delete(db);
    });
    aidb.on('reset', (db: string) => {
      this.records.delete(db);
      this.describes.delete(db);
    });
  }

  /** プロジェクトのフォルダに結び付いた DB */
  dbOf(cwd: string): string | undefined {
    return this.aidb.dbForPath(cwd);
  }

  private describe(db: string): Promise<AidbDescribe | null> {
    const c = this.describes.get(db);
    if (c && Date.now() - c.at < DESCRIBE_TTL_MS) return c.value;
    const value = this.aidb.call(db, 'GET', 'describe').then((r) => (r.status === 200 ? (r.body as AidbDescribe) : null));
    // 失敗は覚えない（次にまた聞く）
    value.then((d) => d === null && this.describes.delete(db)).catch(() => this.describes.delete(db));
    this.describes.set(db, { at: Date.now(), value });
    return value;
  }

  /** その DB のコレクションの接頭辞 */
  async prefixes(db: string): Promise<Set<string>> {
    const d = await this.describe(db).catch(() => null);
    return new Set((d?.collections ?? []).map((c) => c.prefix).filter(Boolean));
  }

  /**
   * 送る文に @ID があれば、末尾に読み方の段落を足す。
   * DB が無い・aidb につながらないときは、そのまま返す（送るのは止めない）
   */
  async expand(cwd: string, text: string): Promise<{ text: string; db?: string; ids: string[] }> {
    const db = this.dbOf(cwd);
    // @ID らしいものが無ければ aidb に聞かない（送るたびに待たない）
    if (!db || findAidbRefIds(text).length === 0) return { text, ids: [] };
    // aidb が止まっているときに送るのを長く待たせない（間に合わなければ段落を足さずに送る）
    let timer: NodeJS.Timeout | undefined;
    const prefixes = await Promise.race([
      this.prefixes(db),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), EXPAND_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!prefixes) return { text, ids: [] };
    const ids = findAidbRefIds(text, prefixes);
    if (ids.length === 0) return { text, ids: [] };
    return { text: formatAidbRefs(text, db, ids), db, ids };
  }

  /** 送ったセッションを覚えて、画面に知らせる */
  record(db: string, ids: string[], sessionId: string, first: boolean, at: string): void {
    if (ids.length === 0) return;
    this.store.addAidbRefs(db, ids, sessionId, first, at);
    this.emit('refs', db, ids);
  }

  /** そのレコードを参照したセッション（新しい順） */
  sessionsOf(db: string, id: string): { sessionId: string; first: boolean; at: string }[] {
    return this.store.aidbRefs(db, id);
  }

  private loadRecords(db: string): Promise<RefRecord[]> {
    const c = this.records.get(db);
    if (c && Date.now() - c.at < RECORDS_TTL_MS) return c.value;
    const value = (async () => {
      const d = await this.describe(db);
      if (!d) throw new Error('aidb の describe を読めません');
      const out: RefRecord[] = [];
      for (const coll of d.collections ?? []) {
        const tf = titleFieldOf(coll);
        const fields = ['id', ...(tf ? [tf] : []), ...(coll.workflow ? [coll.workflow.status] : []), ...((d.meta_fields ?? []).includes('updated_at') ? ['updated_at'] : [])];
        for (let offset = 0; offset < MAX_PER_COLLECTION; offset += PAGE) {
          const q = new URLSearchParams({ fields: [...new Set(fields)].join(','), limit: String(PAGE), offset: String(offset) });
          const r = await this.aidb.call(db, 'GET', `c/${encodeURIComponent(coll.name)}?${q}`);
          if (r.status !== 200) break;
          const items = ((r.body as { items?: Record<string, unknown>[] } | null)?.items ?? []).filter((x) => typeof x.id === 'string');
          for (const x of items) {
            out.push({
              id: x.id as string,
              title: tf && x[tf] !== undefined && x[tf] !== null ? String(x[tf]) : '',
              collection: coll.name,
              label: coll.label || coll.name,
              done: isDoneValue(coll, x),
              updated: typeof x.updated_at === 'string' ? x.updated_at : '',
            });
          }
          if (items.length < PAGE) break;
        }
      }
      return out;
    })();
    value.catch(() => this.records.delete(db));
    this.records.set(db, { at: Date.now(), value });
    return value;
  }

  /** 入力欄の @ の候補（セッションのプロジェクトの DB のレコード）。DB が無ければ空 */
  async mentions(cwd: string, query: string, limit = 8): Promise<MentionItem[]> {
    const db = this.dbOf(cwd);
    if (!db) return [];
    const list = await this.loadRecords(db).catch(() => [] as RefRecord[]);
    return filterRefRecords(list, query, limit).map((r) => ({ path: r.id, kind: 'record', title: r.title, collection: r.label }));
  }
}
