// aidb の Todo（docs/architecture.md の 5.2）。Hub の中継（/api/aidb/<db>/...）を呼ぶ関数と、表示のための小さな関数。
// トークンは Hub が付けるので、ここでは扱わない。書けるかどうかは aidb が判定する（画面の表示は便利のためだけ）。
import type { AidbCollection, AidbDescribe, AidbField, AidbRecord, AidbViewPrefs, HubInfo } from '@agentpwa/hub/api';

/** aidb の誤り（Hub の中継の誤りも同じ形） */
export class AidbError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, db: string, sub: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/aidb/${encodeURIComponent(db)}/${sub}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch (e) {
    throw new AidbError(0, 'network', `Hub につながりません: ${(e as Error).message}`);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* JSON でなければ下で誤りにする */
  }
  if (!res.ok) {
    const e = (parsed as { error?: { code?: string; message?: string } | string } | null)?.error;
    const code = typeof e === 'object' && e?.code ? e.code : String(res.status);
    const msg = typeof e === 'string' ? e : e?.message || text.slice(0, 200) || `${res.status}`;
    throw new AidbError(res.status, code, msg);
  }
  return parsed as T;
}

export interface ListResult {
  items: AidbRecord[];
  total: number;
}

/** aidb が1回に返す最大の件数 */
export const AIDB_MAX_LIMIT = 1000;

export const aidbApi = {
  describe: (db: string) => call<AidbDescribe>('GET', db, 'describe'),
  list: (db: string, collection: string, opts: { filter?: Record<string, unknown>; sort?: string; limit?: number; offset?: number; fields?: string[] } = {}) => {
    const q = new URLSearchParams();
    if (opts.filter) q.set('filter', JSON.stringify(opts.filter));
    if (opts.fields?.length) q.set('fields', opts.fields.join(','));
    if (opts.sort) q.set('sort', opts.sort);
    q.set('limit', String(opts.limit ?? AIDB_MAX_LIMIT));
    if (opts.offset) q.set('offset', String(opts.offset));
    return call<ListResult>('GET', db, `c/${encodeURIComponent(collection)}?${q}`);
  },
  get: (db: string, id: string) => call<AidbRecord>('GET', db, `r/${encodeURIComponent(id)}`),
  /** 1項目ずつ直す。rev が今の版と違えば 409（conflict） */
  patch: (db: string, id: string, rev: number, values: Record<string, unknown>) =>
    call<AidbRecord>('PATCH', db, `r/${encodeURIComponent(id)}?if_rev=${rev}`, values),
  create: (db: string, collection: string, values: Record<string, unknown>) => call<AidbRecord>('POST', db, `c/${encodeURIComponent(collection)}`, values),
};

/** 見た目の好み（Hub に残し、全端末で共有する） */
export async function loadViewPrefs(db: string, collection: string): Promise<AidbViewPrefs | null> {
  const res = await fetch(`/api/aidb-prefs/${encodeURIComponent(db)}/${encodeURIComponent(collection)}`, { credentials: 'same-origin' });
  if (!res.ok) return null;
  return ((await res.json()) as { prefs: AidbViewPrefs | null }).prefs;
}

export async function saveViewPrefs(db: string, collection: string, prefs: AidbViewPrefs | null): Promise<void> {
  const res = await fetch(`/api/aidb-prefs/${encodeURIComponent(db)}/${encodeURIComponent(collection)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prefs }),
    credentials: 'same-origin',
  });
  if (!res.ok) throw new AidbError(res.status, 'prefs', `表示の設定を残せませんでした（${res.status}）`);
}

/** コレクションの全件を読む（aidb の上限を超えるときは分けて読む） */
export async function listAll(db: string, collection: string, sort?: string, fields?: string[]): Promise<AidbRecord[]> {
  const out: AidbRecord[] = [];
  for (let offset = 0; ; offset += AIDB_MAX_LIMIT) {
    const r = await aidbApi.list(db, collection, { sort, offset, limit: AIDB_MAX_LIMIT, fields });
    out.push(...r.items);
    if (r.items.length < AIDB_MAX_LIMIT || out.length >= r.total) return out;
  }
}

// ---- プロジェクトと DB ----

function normPath(p: string): string {
  return p.replace(/[\\/]+$/, '').toLowerCase();
}

/** プロジェクトのフォルダに結び付いた DB（無ければ undefined） */
export function aidbDbFor(info: HubInfo | null, path: string): string | undefined {
  const key = normPath(path);
  return info?.aidb?.links.find((l) => normPath(l.path) === key)?.db;
}

// ---- コレクションと項目 ----

export const META_LABEL: Record<string, string> = {
  id: 'ID',
  rev: '版',
  created_at: '作成',
  created_by: '作成者',
  updated_at: '更新',
  updated_by: '更新者',
};

/** 表で既定に選ぶコレクション: ui.order が最も小さいもの、無ければ workflow のある最初のもの */
export function defaultCollection(d: AidbDescribe): AidbCollection | undefined {
  const cs = d.collections ?? [];
  const ordered = cs.filter((c) => typeof c.ui?.order === 'number').sort((a, b) => (a.ui!.order as number) - (b.ui!.order as number));
  return ordered[0] ?? cs.find((c) => c.workflow) ?? cs[0];
}

/** コレクションを切り替える一覧の並び: ui.order、workflow のあるもの、残りは describe の順 */
export function sortedCollections(d: AidbDescribe): AidbCollection[] {
  const rank = (c: AidbCollection) => (typeof c.ui?.order === 'number' ? c.ui.order : c.workflow ? 1e6 : 2e6);
  return [...(d.collections ?? [])].map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);
}

/** 行の見出しにする項目: ui.title、無ければ最初の required の text、それも無ければ最初の text */
export function titleField(c: AidbCollection): string | undefined {
  if (c.ui?.title && c.fields[c.ui.title]) return c.ui.title;
  const entries = Object.entries(c.fields);
  return entries.find(([, f]) => f.type === 'text' && f.required)?.[0] ?? entries.find(([, f]) => f.type === 'text')?.[0];
}

/** 既定で見せる列: ui.columns、無ければ ID と全部の項目（見出しを先頭に） */
export function defaultColumns(c: AidbCollection): string[] {
  const ok = (k: string) => k in c.fields || k in META_LABEL;
  if (c.ui?.columns?.length) return c.ui.columns.filter(ok);
  const t = titleField(c);
  const rest = Object.keys(c.fields).filter((k) => k !== t);
  return ['id', ...(t ? [t] : []), ...rest];
}

export function fieldLabel(c: AidbCollection, key: string): string {
  return c.fields[key]?.label || META_LABEL[key] || key;
}

/** 人が直せる項目か（画面の表示用。最終的には aidb が判定する） */
export function humanWritable(f: AidbField | undefined): boolean {
  return f?.human === 'rw';
}

/** 状態の色（workflow の段階で決める） */
export function statusTone(c: AidbCollection, value: unknown): 'open' | 'active' | 'done' | 'other' {
  const w = c.workflow;
  if (!w || typeof value !== 'string') return 'other';
  if (w.done.includes(value)) return 'done';
  if (w.active === value) return 'active';
  if (w.open.includes(value)) return 'open';
  return 'other';
}

export function isDone(c: AidbCollection, r: AidbRecord): boolean {
  return statusTone(c, c.workflow ? r[c.workflow.status] : undefined) === 'done';
}

/** 表のマスに出す1行の文字 */
export function cellText(f: AidbField | undefined, v: unknown, titles?: Map<string, string>): string {
  if (v === undefined || v === null || v === '') return '';
  if (Array.isArray(v)) return v.map((x) => cellText(f && { ...f, type: f.type === 'relation' ? 'relation' : 'text' }, x, titles)).join(', ');
  if (f?.type === 'checkbox') return v ? '✓' : '';
  if (f?.type === 'relation' && typeof v === 'string') {
    const t = titles?.get(v);
    return t ? `${t}` : v;
  }
  if (f?.type === 'longtext' && typeof v === 'string') return v.replace(/\s+/g, ' ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** 日時（ISO）を短く出す */
export function shortTime(v: unknown): string {
  if (typeof v !== 'string') return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 入力欄の文字から、項目の型に合う値を作る（空なら null = 消す） */
export function parseInput(f: AidbField, text: string): unknown {
  const t = text.trim();
  if (f.type === 'number') return t === '' ? null : Number(t);
  if (f.type === 'list' || f.type === 'multiselect' || (f.type === 'relation' && f.multiple)) {
    const xs = t.split(/[,、\n]/).map((x) => x.trim()).filter(Boolean);
    return xs.length ? xs : null;
  }
  if (f.type === 'longtext') return text === '' ? null : text;
  return t === '' ? null : t;
}

/** 値を入力欄の文字にする */
export function toInput(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

/** 値が同じか（保存しなくてよいかの判断） */
export function sameValue(a: unknown, b: unknown): boolean {
  const n = (x: unknown) => (x === undefined || x === '' ? null : x);
  return JSON.stringify(n(a)) === JSON.stringify(n(b));
}

const textOrder = new Intl.Collator('ja', { numeric: true });

/** 並べ替え（workflow.sort のような "a,-b" の形。aidb と同じく、無い値は後ろ） */
export function sortRecords(rs: AidbRecord[], c: AidbCollection, sort: string | undefined, titles?: Map<string, string>): AidbRecord[] {
  const keys = (sort || 'created_at')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('-') ? { k: s.slice(1), dir: -1 } : { k: s, dir: 1 }));
  const rankOf = (k: string, v: unknown): number | string | null => {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return null;
    if (titles && c.fields[k]?.type === 'relation') return cellText(c.fields[k], v, titles);
    // select は選択肢の順で並べる（priority の high, mid, low など）
    const opts = c.fields[k]?.type === 'select' ? c.fields[k].options : undefined;
    if (opts && typeof v === 'string') return opts.indexOf(v);
    return typeof v === 'number' ? v : String(v);
  };
  return [...rs].sort((a, b) => {
    for (const { k, dir } of keys) {
      const x = rankOf(k, a[k]);
      const y = rankOf(k, b[k]);
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const diff = typeof x === 'string' && typeof y === 'string' ? textOrder.compare(x, y) : x < y ? -1 : 1;
      if (diff) return diff * dir;
    }
    return 0;
  });
}
