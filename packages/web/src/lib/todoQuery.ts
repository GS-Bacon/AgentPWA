import type { AidbCollection, AidbRecord } from '@agentpwa/hub/api';
import { cellText } from './aidb.ts';

export const operators = {
  contains: '含む', not: '含まない', eq: '一致', in: 'いずれか', min: '以上', max: '以下',
  before: '以前', after: '以降', has: '入力あり', empty: '未入力',
};
export type Operator = keyof typeof operators;
export interface Condition { key: string; op: Operator; values: string[] }
export interface Order { key: string; desc: boolean }
export interface Query { filters: Condition[]; order: Order[] }
export const emptyQuery: Query = { filters: [], order: [] };

export function cycleOrder(order: Order[], key: string): Order[] {
  const current = order.find(o => o.key === key);
  if (!current) return [{ key, desc: false }];
  if (current.desc) return order.filter(o => o.key !== key);
  return order.map(o => o.key === key ? { key, desc: true } : o);
}

export function fieldOperators(c: AidbCollection, key: string): Operator[] {
  const type = c.fields[key]?.type;
  const ops: Operator[] = type === 'number' || key === 'rev' ? ['eq', 'min', 'max']
    : type === 'date' || key === 'created_at' || key === 'updated_at' ? ['eq', 'before', 'after']
    : type && ['select', 'multiselect', 'relation', 'checkbox', 'list'].includes(type) ? ['in', 'contains', 'not']
    : ['contains', 'eq', 'not'];
  return [...ops, 'has', 'empty'];
}

export function matchCondition(r: AidbRecord, c: AidbCollection, condition: Condition, titles: Map<string, string>): boolean {
  const { key, op, values } = condition;
  const v = r[key];
  const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
  if (op === 'empty') return empty;
  if (op === 'has') return !empty;
  if (empty) return false;
  const target = values[0];
  if (op === 'in') return (Array.isArray(v) ? v : [v]).some(x => values.includes(String(x)));
  if (op === 'min') return Number(v) >= Number(target);
  if (op === 'max') return Number(v) <= Number(target);
  if (op === 'before' || op === 'after' || (op === 'eq' && (key === 'created_at' || key === 'updated_at'))) {
    const date = String(v).slice(0, 10);
    return op === 'before' ? date <= target : op === 'after' ? date >= target : date === target;
  }
  if (op === 'eq') return typeof v === 'number' ? v === Number(target) : String(v) === target;
  const text = cellText(c.fields[key], v, titles);
  const hit = [text, String(v)].some(x => x.toLowerCase().includes(target.toLowerCase()));
  return op === 'not' ? !hit : hit;
}

/** 別タブからの復元では、壊れている条件だけを捨てる。 */
export function readQuery(input: string | null): Query {
  if (!input) return emptyQuery;
  try {
    const q = JSON.parse(input);
    const valid = (x: unknown) => typeof x === 'string' && /^[a-zA-Z_][\w]*$/.test(x);
    return {
      filters: Array.isArray(q?.filters) ? q.filters.filter((f: Condition) =>
        valid(f?.key) && Object.hasOwn(operators, f.op) && Array.isArray(f.values) &&
        f.values.every(v => typeof v === 'string') && (f.values.length || f.op === 'empty' || f.op === 'has')) : [],
      order: Array.isArray(q?.order) ? q.order.filter((o: Order) => valid(o?.key) && typeof o.desc === 'boolean') : [],
    };
  } catch { return emptyQuery; }
}
