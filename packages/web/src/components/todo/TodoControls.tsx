import { useState, type ReactNode } from 'react';
import type { AidbCollection, AidbRecord } from '@agentpwa/hub/api';
import { fieldLabel } from '../../lib/aidb.ts';
import { cycleOrder, fieldOperators, operators, type Condition, type Operator, type Query } from '../../lib/todoQuery.ts';
import { useDialog } from '../useDialog.ts';
import { IconClose } from '../Icons.tsx';

const paths = {
  sort: 'M12 21V3M7 8l5-5 5 5M7 16l5 5 5-5',
  up: 'M12 20V4M5 11l7-7 7 7',
  down: 'M12 4v16M5 13l7 7 7-7',
  filter: 'M3 5h18l-7 8v5l-4 2v-7z',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M6 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M13 17a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
  db: 'M4 5a8 3 0 1 0 16 0 8 3 0 1 0-16 0v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0',
  tree: 'M3 3h6v6H3zM13 14h8v6h-8zM6 9v8h7',
  list: 'M3 5h18M3 12h18M3 19h18',
  number: 'M5 9h16M3 15h16M10 3 6 21M18 3l-4 18',
  board: 'M3 4h7v16H3zM14 4h7v11h-7z',
};

export function ViewIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export interface Controls {
  c: AidbCollection;
  query: Query;
  change: (query: Query) => void;
  open: (key: string, anchor: HTMLElement) => void;
}

export function FieldActions({ controls, field }: { controls: Controls; field: string }) {
  const { c, query, change, open } = controls;
  const label = fieldLabel(c, field);
  const i = query.order.findIndex(o => o.key === field);
  const desc = query.order[i]?.desc;
  const sort = label + (i < 0 ? 'を昇順にする' : desc ? 'の並べ替えを解除' : 'を降順にする');
  const filter = label + 'のフィルター設定';
  return <>
    <button className="tv-action" aria-label={sort} data-hover={sort} aria-pressed={i >= 0}
      onClick={() => change({ ...query, order: cycleOrder(query.order, field) })}>
      <ViewIcon name={i < 0 ? 'sort' : desc ? 'down' : 'up'} />
      {i >= 0 && query.order.length > 1 && <sup>{i + 1}</sup>}
    </button>
    <button className="tv-action tv-filter" aria-label={filter} data-hover={filter} aria-haspopup="dialog"
      aria-pressed={query.filters.some(f => f.key === field)} onClick={e => open(field, e.currentTarget)}>
      <ViewIcon name="filter" />
    </button>
  </>;
}

export function CompactActions({ controls, fields }: { controls: Controls; fields: string[] }) {
  const [selected, select] = useState('');
  const field = fields.includes(selected) ? selected : controls.query.order[0]?.key ?? fields[0];
  return <div className="tv-compact">
    <select className="select" aria-label="並べ替え・絞り込みの項目" value={field} onChange={e => select(e.target.value)}>
      {fields.map(k => <option key={k} value={k}>{fieldLabel(controls.c, k)}</option>)}
    </select>
    <FieldActions controls={controls} field={field} />
  </div>;
}

export type Panel = { kind: 'settings' | 'filters' | 'advanced' | 'db' | 'more' }
  | { kind: 'field'; field: string; left?: number; top?: number };

export function ViewPanel({ title, panel, close, children }: {
  title: string; panel: Panel; close: () => void; children: ReactNode;
}) {
  const ref = useDialog(close);
  const anchor = panel.kind === 'field' && panel.top != null ? { top: panel.top, left: panel.left } : undefined;
  return <div className="tv-shade" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className={'tv-panel ' + panel.kind} role="dialog" aria-label={title} tabIndex={-1} ref={ref} style={anchor}>
      <div className="tv-caption"><strong>{title}</strong>
        <button className="tv-action" aria-label="閉じる" onClick={close}><IconClose size={16} /></button>
      </div>
      <div className="tv-options" key={title}>{children}</div>
    </div>
  </div>;
}

function choiceLabel(c: AidbCollection, key: string, v: string, titles: Map<string, string>) {
  if (c.fields[key]?.type === 'checkbox') return v === 'true' ? 'オン' : 'オフ';
  if (c.fields[key]?.type === 'relation') return titles.has(v) ? titles.get(v) + '（' + v + '）' : v;
  return v;
}

export function conditionLabel(c: AidbCollection, f: Condition, titles: Map<string, string>) {
  return [fieldLabel(c, f.key), f.values.map(v => choiceLabel(c, f.key, v, titles)).join(' / '), operators[f.op]].join(' ');
}

export function FilterEditor({ c, field, current, records, titles, apply }: {
  c: AidbCollection; field: string; current?: Condition; records: AidbRecord[]; titles: Map<string, string>;
  apply: (condition?: Condition) => void;
}) {
  const ops = fieldOperators(c, field);
  const [op, setOp] = useState(current?.op ?? ops[0]);
  const [input, setInput] = useState(current?.op !== 'in' ? current?.values[0] ?? '' : '');
  const [selection, setSelection] = useState(current?.op === 'in' ? current.values : []);
  const none = op === 'empty' || op === 'has';
  const inputType = ops.includes('min') ? 'number' : ops.includes('before') ? 'date' : 'text';
  const values = none ? [] : op === 'in' ? selection : [input.trim()].filter(Boolean);
  const counts = new Map<string, number>();
  if (op === 'in') {
    const choices = c.fields[field]?.type === 'checkbox' ? ['true', 'false'] : c.fields[field]?.options ?? [];
    for (const v of [...choices, ...(current?.op === 'in' ? current.values : [])]) counts.set(v, 0);
    for (const r of records) {
      const raw = r[field];
      for (const v of new Set(Array.isArray(raw) ? raw : [raw])) {
        if (v != null && v !== '') counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
      }
    }
  }
  return <form className="tv-editor" onSubmit={e => {
    e.preventDefault();
    if (none || values.length) apply({ key: field, op, values });
  }}>
    <select className="select" aria-label="条件" value={op} onChange={e => setOp(e.target.value as Operator)}>
      {ops.map(o => <option key={o} value={o}>{operators[o]}</option>)}
    </select>
    {op === 'in' ? <div className="tv-choices">
      {!counts.size && <span className="muted">入力済みの値がありません</span>}
      {[...counts].map(([v, n]) => <label key={v}>
        <input type="checkbox" checked={selection.includes(v)}
          onChange={e => setSelection(e.target.checked ? [...selection, v] : selection.filter(x => x !== v))} />
        <span>{choiceLabel(c, field, v, titles)}</span><small>{n}</small>
      </label>)}
    </div> : !none && <input className="input" aria-label="値" type={inputType} step="any" value={input} placeholder="値を入力" onChange={e => setInput(e.target.value)} />}
    <div className="tv-line">
      {current && <button className="btn btn-ghost" type="button" onClick={() => apply()}>条件を外す</button>}
      <button type="submit" className="btn btn-primary" disabled={!none && !values.length}>絞り込む</button>
    </div>
  </form>;
}

export function Advanced({ controls, fields }: { controls: Controls; fields: string[] }) {
  const { query, c, change, open } = controls;
  const { order, filters } = query;
  const extra = fields.filter(k => !order.some(o => o.key === k));
  return <>
    <h4>絞り込む項目</h4>
    <div className="tv-fields">{fields.map(k =>
      <button key={k} aria-pressed={filters.some(f => f.key === k)} onClick={e => open(k, e.currentTarget)}>{fieldLabel(c, k)}</button>)}</div>
    <h4>複数項目の並べ替え</h4>
    {order.map((o, i) => <div className="tv-line" key={o.key}>
      <button onClick={() => change({ ...query, order: order.map(x => x === o ? { ...x, desc: !x.desc } : x) })}>
        {i + 1}　{fieldLabel(c, o.key)} {o.desc ? '↓ 降順' : '↑ 昇順'}
      </button>
      <button aria-label={fieldLabel(c, o.key) + 'の並べ替えを解除'} onClick={() => change({ ...query, order: order.filter(x => x !== o) })}><IconClose size={15} /></button>
    </div>)}
    {!!extra.length && <select className="select" value="" aria-label="並べ替えに追加" onChange={e => change({ ...query, order: [...order, { key: e.target.value, desc: false }] })}>
      <option value="" disabled>＋ 項目を追加</option>
      {extra.map(k => <option key={k} value={k}>{fieldLabel(c, k)}</option>)}
    </select>}
  </>;
}
