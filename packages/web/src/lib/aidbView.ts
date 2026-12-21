// aidb の Todo の表示の組み立て（段階2）: 絞り込みの判定、ツリーとまとまり、集計、色。
import type { AidbCollection, AidbField, AidbRecord } from '@agentpwa/hub/api';
import { isDone, sortRecords, titleField } from './aidb.ts';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isArrayField(f: AidbField | undefined): boolean {
  return !!f && (f.type === 'list' || f.type === 'multiselect' || (f.type === 'relation' && !!f.multiple));
}

/**
 * aidb の filter の JSON（ui.questions など）を、手元のレコードで判定する。
 * aidb と同じ演算子（eq, ne, gt, gte, lt, lte, in, nin, contains, exists, and / or / not）を扱う。
 */
export function matchFilter(r: AidbRecord, filter: Record<string, unknown>, c: AidbCollection): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === 'and' || key === 'or') {
      const parts = Array.isArray(cond) ? cond.filter(isPlainObject) : [];
      const ok = key === 'and' ? parts.every((p) => matchFilter(r, p, c)) : parts.some((p) => matchFilter(r, p, c));
      if (!ok) return false;
      continue;
    }
    if (key === 'not') {
      if (isPlainObject(cond) && matchFilter(r, cond, c)) return false;
      continue;
    }
    const v = r[key];
    const arr = Array.isArray(v) || isArrayField(c.fields[key]);
    const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
    const empty = v === undefined || v === null;
    const ops: Record<string, unknown> = isPlainObject(cond) ? cond : { [arr ? 'contains' : 'eq']: cond };
    for (const [op, val] of Object.entries(ops)) {
      let ok = true;
      switch (op) {
        case 'eq':
          ok = val === null ? empty : arr ? JSON.stringify(v ?? null) === JSON.stringify(val) : v === val;
          break;
        case 'ne':
          ok = val === null ? !empty : empty || v !== val;
          break;
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte': {
          if (empty) {
            ok = false;
            break;
          }
          const a = v as number | string;
          const b = val as number | string;
          ok = op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
          break;
        }
        case 'in':
        case 'nin': {
          const xs = Array.isArray(val) ? val : [];
          const hit = arr ? list.some((x) => xs.includes(x)) : xs.includes(v);
          ok = op === 'in' ? hit : !hit;
          break;
        }
        case 'contains':
          ok = arr ? list.includes(val) : !empty && String(v).toLowerCase().includes(String(val).toLowerCase());
          break;
        case 'exists':
          ok = val ? !empty : empty;
          break;
        default:
          ok = true; // 知らない演算子は aidb が検査で断るので、ここでは通す
      }
      if (!ok) return false;
    }
  }
  return true;
}

/** 人に聞くもの（ui.questions に合い、完了していない）か */
export function isQuestion(c: AidbCollection, r: AidbRecord): boolean {
  const q = c.ui?.questions;
  return !!q && !isDone(c, r) && matchFilter(r, q, c);
}

/** 親子に使う項目: ui.tree、無ければ自分のコレクションへの単数の relation が1つだけのとき、それ */
export function treeField(c: AidbCollection): string | undefined {
  if (c.ui?.tree && c.fields[c.ui.tree]) return c.ui.tree;
  const self = Object.entries(c.fields).filter(([, f]) => f.type === 'relation' && f.target === c.name && !f.multiple);
  return self.length === 1 ? self[0][0] : undefined;
}

/** まとめ方に選べる項目（select・見出し以外の text・ほかのコレクションへの単数の relation） */
export function groupableFields(c: AidbCollection): string[] {
  const t = titleField(c);
  return Object.entries(c.fields)
    .filter(([k, f]) => f.type === 'select' || (f.type === 'text' && k !== t) || (f.type === 'relation' && !f.multiple && f.target !== c.name))
    .map(([k]) => k);
}

/**
 * 集計の帯に使う項目: ui の x-agentpwa.summary（select の項目）、無ければ workflow の状態、
 * 無ければ ui.group_by が select ならそれ、それも無ければ最初の select
 */
export function summaryField(c: AidbCollection): string | undefined {
  const own = c.ui?.['x-agentpwa']?.summary;
  if (typeof own === 'string' && c.fields[own]?.type === 'select') return own;
  if (c.workflow && c.fields[c.workflow.status]) return c.workflow.status;
  const g = c.ui?.group_by;
  if (g && c.fields[g]?.type === 'select') return g;
  return Object.entries(c.fields).find(([, f]) => f.type === 'select')?.[0];
}

/** 色の並び（styles.css の :root のパレット。select の選択肢の順に使う） */
const PALETTE = ['var(--blue)', 'var(--green)', 'var(--yellow)', 'var(--purple)', 'var(--red)', 'var(--orange)', 'var(--teal)', 'var(--gray)'];

/** select の値の色。workflow の状態は段階で決める（未着手は灰、作業中は緑、完了は青、ほかの完了は薄い灰、残りは黄・紫・赤・橙） */
export function valueColor(c: AidbCollection, key: string, value: unknown): string {
  if (typeof value !== 'string' || !value) return 'var(--fg-faint)';
  const f = c.fields[key];
  const w = c.workflow;
  if (w && key === w.status) {
    if (w.active === value) return 'var(--running)';
    const di = w.done.indexOf(value);
    if (di >= 0) return di === 0 ? 'var(--link)' : 'var(--fg-faint)';
    if (w.open.includes(value)) return 'var(--fg-muted)';
    const others = (f?.options ?? []).filter((o) => o !== w.active && !w.done.includes(o) && !w.open.includes(o));
    const rest = ['var(--attention)', 'var(--question)', 'var(--danger)', 'var(--claude)'];
    return rest[Math.max(0, others.indexOf(value)) % rest.length];
  }
  const i = (f?.options ?? []).indexOf(value);
  return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
}

/** 集計: 項目の値ごとの数（選択肢の順。0 件は除く） */
export function countBy(c: AidbCollection, key: string, records: AidbRecord[]): { value: string; n: number; color: string }[] {
  const counts = new Map<string, number>();
  for (const r of records) {
    const v = r[key];
    const k = typeof v === 'string' ? v : '';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const order = [...(c.fields[key]?.options ?? []), ...[...counts.keys()].filter((k) => !(c.fields[key]?.options ?? []).includes(k))];
  return order.filter((v) => counts.get(v)).map((v) => ({ value: v, n: counts.get(v)!, color: valueColor(c, key, v) }));
}

/** 表に出す1行（まとまりの見出しか、レコードか、混ぜて出すほかのコレクションのレコード） */
export type DisplayItem =
  | { kind: 'group'; key: string; label: string; records: AidbRecord[]; closed: boolean }
  | { kind: 'row'; rec: AidbRecord; depth: number; hasKids: boolean; open: boolean; dim: boolean }
  | { kind: 'child'; rec: AidbRecord; coll: AidbCollection; depth: number };

/** 各行の下に混ぜるほかのコレクションのレコード（ui.children。親の ID → レコード） */
export interface ChildSet {
  coll: AidbCollection;
  via: string;
  byParent: Map<string, AidbRecord[]>;
}

/** ui.children の1つ分を、親の ID ごとにまとめる（via が複数を指せる relation なら、それぞれの親の下に出す） */
export function childSet(coll: AidbCollection, via: string, records: AidbRecord[], sort?: string): ChildSet {
  const byParent = new Map<string, AidbRecord[]>();
  for (const r of sortRecords(records, coll, sort ?? coll.workflow?.sort)) {
    const v = r[via];
    for (const p of Array.isArray(v) ? v : v ? [v] : []) {
      if (typeof p !== 'string') continue;
      const list = byParent.get(p) ?? [];
      list.push(r);
      byParent.set(p, list);
    }
  }
  return { coll, via, byParent };
}

/**
 * 人が答えを書く項目: ui の x-agentpwa.answer、無ければ人が書ける answer、それも無ければ人が書ける最初の longtext
 */
export function answerField(c: AidbCollection): string | undefined {
  const own = c.ui?.['x-agentpwa']?.answer;
  if (typeof own === 'string' && c.fields[own]?.human === 'rw') return own;
  if (c.fields.answer?.human === 'rw') return 'answer';
  return Object.entries(c.fields).find(([, f]) => f.human === 'rw' && f.type === 'longtext')?.[0];
}

/** 質問の文: ui の x-agentpwa.question、無ければ AI が書く最初の longtext（detail など） */
export function questionTextField(c: AidbCollection): string | undefined {
  const own = c.ui?.['x-agentpwa']?.question;
  if (typeof own === 'string' && c.fields[own]) return own;
  return Object.entries(c.fields).find(([, f]) => f.type === 'longtext' && f.human !== 'rw')?.[0];
}

/**
 * 列の並びと見せる列。好み（Hub に残したもの）の並びを先にし、残りは既定の並び。
 * 既定で見せるのは ui.columns（無ければ全部）、好みの hidden は隠す
 */
export function columnLayout(c: AidbCollection, defaults: string[], all: string[], prefs?: { columns?: string[]; hidden?: string[] } | null): { order: string[]; shown: string[] } {
  const known = new Set(all);
  const order = [...new Set([...(prefs?.columns ?? []).filter((k) => known.has(k)), ...defaults, ...all])];
  const listed = new Set(prefs?.columns ?? []);
  const hidden = new Set(prefs?.hidden ?? []);
  // 好みで隠したものと、好みに無い（あとから増えた）列のうち既定に入っていないものを隠す
  const isHidden = (k: string) => hidden.has(k) || (!listed.has(k) && !defaults.includes(k));
  return { order, shown: order.filter((k) => !isHidden(k)) };
}

/** まとまりの見出しの文字（relation は相手の見出し） */
function groupLabel(c: AidbCollection, key: string, v: string, titles: Map<string, string>): string {
  if (!v) return '（なし）';
  return c.fields[key]?.type === 'relation' ? titles.get(v) ?? v : v;
}

/**
 * 表に出す行を組み立てる。group があれば、まずその項目でまとめる。tree があれば、まとまりの中で親子の字下げにする
 * （親がまとまりの外にあるものは、そのまとまりの一番上に出す）。
 * visible に合わないレコードも、合う子孫があれば薄く出す（どこにあるかが分かるように）。
 * expandAll なら畳んでいても開く（検索や絞り込みの最中）。
 */
export function buildDisplay(opts: {
  c: AidbCollection;
  records: AidbRecord[];
  visible: (r: AidbRecord) => boolean;
  sort?: string;
  tree?: string;
  group?: string;
  titles: Map<string, string>;
  collapsed: Set<string>;
  groupsClosed: Set<string>;
  expandAll: boolean;
  /** 各行の下に混ぜるほかのコレクションのレコード（ui.children） */
  children?: ChildSet[];
  /** 混ぜるレコードのうち出すもの（完了を隠す・検索など） */
  childVisible?: (coll: AidbCollection, r: AidbRecord) => boolean;
  /** 検索の最中なら、混ぜるレコードが合う行も合うとみなす */
  childSearch?: (coll: AidbCollection, r: AidbRecord, parent: AidbRecord) => boolean;
}): DisplayItem[] {
  const { c, tree, group, titles, collapsed, groupsClosed, expandAll } = opts;
  const sorted = sortRecords(opts.records, c, opts.sort, titles);
  const children = opts.children ?? [];
  const kidsOf = (r: AidbRecord) => children.flatMap((cs) => (cs.byParent.get(r.id) ?? []).filter((x) => !opts.childVisible || opts.childVisible(cs.coll, x)).map((x) => ({ coll: cs.coll, rec: x })));
  const visible = opts.childSearch ? (r: AidbRecord) => opts.visible(r) || kidsOf(r).some((k) => opts.childSearch!(k.coll, k.rec, r)) : opts.visible;
  const withChildren = (row: DisplayItem & { kind: 'row' }): DisplayItem[] => [row, ...kidsOf(row.rec).map((k) => ({ kind: 'child' as const, rec: k.rec, coll: k.coll, depth: row.depth + 1 }))];

  const rowsOf = (list: AidbRecord[]): DisplayItem[] => {
    if (!tree) return list.filter(visible).flatMap((rec) => withChildren({ kind: 'row', rec, depth: 0, hasKids: false, open: false, dim: false }));
    const ids = new Set(list.map((r) => r.id));
    const kids = new Map<string, AidbRecord[]>();
    const roots: AidbRecord[] = [];
    for (const r of list) {
      const p = r[tree];
      if (typeof p === 'string' && p !== r.id && ids.has(p)) {
        const k = kids.get(p) ?? [];
        k.push(r);
        kids.set(p, k);
      } else roots.push(r);
    }
    // 自分か子孫に visible なものがあるか（循環しても止まるように、たどり中のものは覚える）
    const memo = new Map<string, boolean>();
    const visiting = new Set<string>();
    const shown = (r: AidbRecord): boolean => {
      const m = memo.get(r.id);
      if (m !== undefined) return m;
      if (visiting.has(r.id)) return false;
      visiting.add(r.id);
      const v = visible(r) || (kids.get(r.id) ?? []).some(shown);
      visiting.delete(r.id);
      memo.set(r.id, v);
      return v;
    };
    const res: DisplayItem[] = [];
    const placed = new Set<string>();
    const walk = (r: AidbRecord, depth: number) => {
      if (placed.has(r.id) || !shown(r)) return;
      placed.add(r.id);
      const ks = kids.get(r.id) ?? [];
      const open = expandAll || !collapsed.has(r.id);
      res.push(...withChildren({ kind: 'row', rec: r, depth, hasKids: ks.length > 0, open, dim: !visible(r) }));
      if (open) for (const k of ks) walk(k, depth + 1);
      else for (const k of ks) markPlaced(k);
    };
    // 畳んだ親の子孫は「出した」ことにする（下の循環の拾い出しで出さないため）
    const markPlaced = (r: AidbRecord) => {
      if (placed.has(r.id)) return;
      placed.add(r.id);
      for (const k of kids.get(r.id) ?? []) markPlaced(k);
    };
    for (const r of roots) walk(r, 0);
    // 親子が循環していて根に届かないものも、最後に出す
    for (const r of list) if (!placed.has(r.id) && visible(r)) walk(r, 0);
    return res;
  };

  if (!group) return rowsOf(sorted);
  const f = c.fields[group];
  const buckets = new Map<string, AidbRecord[]>();
  for (const r of sorted) {
    const v = r[group];
    const k = Array.isArray(v) ? v.map(x => groupLabel(c, group, String(x), titles)).join('、')
      : typeof v === 'boolean' ? v ? 'オン' : 'オフ' : String(v ?? '');
    const b = buckets.get(k) ?? [];
    b.push(r);
    buckets.set(k, b);
  }
  const keys = [...buckets.keys()];
  if (f?.type === 'select') {
    const order = f.options ?? [];
    keys.sort((a, b) => (a === '' ? 1 : b === '' ? -1 : order.indexOf(a) - order.indexOf(b)));
  } else {
    // text・relation は、並び順で最初に出てくる順（作業の順を崩さない）。空は最後
    keys.sort((a, b) => (a === '' ? 1 : b === '' ? -1 : 0));
  }
  const out: DisplayItem[] = [];
  for (const k of keys) {
    const list = buckets.get(k)!;
    const rows = rowsOf(list);
    if (rows.length === 0) continue;
    const key = `${group}|${k}`;
    const closed = !expandAll && groupsClosed.has(key);
    out.push({ kind: 'group', key, label: groupLabel(c, group, k, titles), records: list, closed });
    if (!closed) out.push(...rows);
  }
  return out;
}

/** 可視行を末尾からたどる。次の兄弟が残る深さの幹だけを子孫の行にも通す。 */
export function treeBranches(items: DisplayItem[]): boolean[][] {
  const result: boolean[][] = [];
  const next: boolean[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const depth = item.kind === 'group' ? 0 : item.depth;
    while (next.length < depth) next.push(false);
    next.length = depth;
    result[i] = [...next];
    if (depth > 0) next[depth - 1] = true;
  }
  return result;
}
