import type { AidbCollection } from '@agentpwa/hub/api';
import { cellText, fieldLabel, isDone, titleField } from '../../lib/aidb.ts';
import { isQuestion, treeBranches, valueColor, type DisplayItem } from '../../lib/aidbView.ts';
import { IconChevron } from '../Icons.tsx';

export function Branches({ lines }: { lines: boolean[] }) {
  if (!lines.length) return null;
  return <span aria-hidden="true" className="tv-lines">{lines.map((more, i) =>
    <i key={i} className={(more ? 'continue ' : '') + (i === lines.length - 1 ? 'join' : '')} />
  )}</span>;
}

export function TreeToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  return <button className="todo-tw" aria-label={open ? '畳む' : '開く'} aria-expanded={open}
    onClick={e => { e.stopPropagation(); toggle(); }}><IconChevron size={13} /></button>;
}

type Row = Extract<DisplayItem, { kind: 'row' | 'child' }>;

export function TodoCards({ c, items, columns, titles, selected, childId, flash, board, partList, onOpen, onToggle, onGroup }: {
  c: AidbCollection; items: DisplayItem[]; columns: string[]; titles: Map<string, string>; selected: string | null;
  childId?: string; flash: Set<string>; board: boolean; partList: boolean;
  onOpen: (item: Row) => void; onToggle: (id: string) => void; onGroup: (key: string) => void;
}) {
  const branches = treeBranches(items);
  const hasBranches = items.some(x => x.kind === 'child' || (x.kind === 'row' && (x.depth || x.hasKids)));
  const status = c.workflow?.status;
  const card = (item: DisplayItem, i: number) => {
    if (item.kind === 'group') return <button className="tv-group" key={item.key}
      onClick={() => onGroup(item.key)} aria-expanded={!item.closed}>
      <IconChevron size={14} /> {item.label} <small>{item.records.length}</small>
    </button>;
    const child = item.kind === 'child';
    const coll = child ? item.coll : c;
    const r = item.rec;
    const title = titleField(coll) ?? 'id';
    const isPart = partList && !child;
    const primary = isPart ? ['number', 'catalog'] : [title];
    const label = primary.map(k => cellText(coll.fields[k], r[k], titles) || (k === 'number' ? '未採番' : '')).join('　').trim() || r.id;
    const fields = child ? [coll.workflow?.status, coll.workflow?.assignee] : columns;
    const active = (child ? childId : selected) === r.id;
    const expandable = item.kind === 'row' && item.hasKids;
    return <div key={JSON.stringify([coll.name, r.id, r.number, child ? i : null])}
      data-row={child ? coll.name + ':' + r.id : r.id}
      className={['tv-card', child && 'child', expandable && 'parent', active && 'sel', flash.has(r.id) && 'flash',
        !child && item.dim && 'dim', isDone(coll, r) && 'done'].filter(Boolean).join(' ')}
      style={{ paddingLeft: 6 + item.depth * 8 }}>
      <Branches lines={branches[i]} />
      {hasBranches && (expandable ? <TreeToggle open={item.open} toggle={() => onToggle(r.id)} /> : <span className="tv-leaf" aria-hidden="true" />)}
      <button className="tv-record" onClick={() => onOpen(item)}>
        <span className={isPart ? 'tv-code' : ''}>{isQuestion(coll, r) && <b className="todo-q">?</b>}{label}</span>
        <span className="tv-meta">{fields.map(k => {
          if (!k || primary.includes(k) || (board && k === status)) return null;
          const f = coll.fields[k];
          const text = cellText(f, r[k], titles);
          if (!text) return null;
          const name = fieldLabel(coll, k);
          return <span key={k} data-hover={name} aria-label={name + ' ' + text}>
            {f?.type === 'select' && <i style={{ background: valueColor(coll, k, r[k]) }} />}
            {f?.type === 'number' || f?.type === 'checkbox' ? name + ' ' : ''}{text}
          </span>;
        })}</span>
      </button>
    </div>;
  };
  if (!board || !status) return <div className="tv-cards">{items.map(card)}</div>;
  const groups = new Map<string, React.ReactNode[]>((c.fields[status]?.options ?? []).map(v => [v, []]));
  items.forEach((item, i) => {
    if (item.kind !== 'row') return;
    const value = String(item.rec[status] ?? '');
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value)!.push(card(item, i));
  });
  return <div className="tv-board">{[...groups].map(([v, rows]) =>
    <section key={v}>
      <div className="tv-lane"><i style={{ background: valueColor(c, status, v) }} />{v || '（なし）'} <small>{rows.length}</small></div>
      {rows}
    </section>)}</div>;
}
