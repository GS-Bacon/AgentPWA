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

/** 色の並び（Primer dark の色。select の選択肢の順に使う） */
const PALETTE = ['#4493f8', '#3fb950', '#d29922', '#ab7df8', '#f85149', '#db6d28', '#39c5cf', '#9198a1'];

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

/** 表に出す1行（まとまりの見出しか、レコード） */
export type DisplayItem =
  | { kind: 'group'; key: string; label: string; records: AidbRecord[]; closed: boolean }
  | { kind: 'row'; rec: AidbRecord; depth: number; hasKids: boolean; open: boolean; dim: boolean };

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
}): DisplayItem[] {
  const { c, visible, tree, group, titles, collapsed, groupsClosed, expandAll } = opts;
  const sorted = sortRecords(opts.records, c, opts.sort);

  const rowsOf = (list: AidbRecord[]): DisplayItem[] => {
    if (!tree) return list.filter(visible).map((rec) => ({ kind: 'row' as const, rec, depth: 0, hasKids: false, open: false, dim: false }));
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
      res.push({ kind: 'row', rec: r, depth, hasKids: ks.length > 0, open, dim: !visible(r) });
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
    const k = v === undefined || v === null || v === '' ? '' : String(Array.isArray(v) ? v[0] : v);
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
