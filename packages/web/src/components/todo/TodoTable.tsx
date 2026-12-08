// aidb の Todo の表（表計算のように、人が書ける項目はマスを押してその場で直す）。
import { useEffect, useRef, useState } from 'react';
import type { AidbCollection, AidbField, AidbRecord } from '@agentpwa/hub/api';
import { fieldLabel, humanWritable, isDone, titleField, toInput } from '../../lib/aidb.ts';
import { countBy, isQuestion, summaryField, valueColor, type DisplayItem } from '../../lib/aidbView.ts';
import { FieldValue, LineInput, SelectOptions } from './fields.tsx';
import { activateOnKey } from '../common.tsx';

/** 列の幅の下限と上限（px。ドラッグで変えるとき） */
const MIN_COL = 48;
const MAX_COL = 900;

/**
 * 項目の型ごとの既定の列の幅（px）。狭い幅では、見出しの列をペインの幅に合わせ（6 割ほど）、
 * 次の列（状態など）が見えるようにする
 */
function colWidth(c: AidbCollection, k: string, f: AidbField | undefined, compact: boolean, paneWidth = 0): number {
  if (k === titleField(c)) return compact ? Math.round(Math.max(180, Math.min(320, paneWidth * 0.62))) : 320;
  if (k === 'id') return compact ? 64 : 76;
  if (k === 'rev') return 48;
  if (k === 'created_at' || k === 'updated_at') return 96;
  if (k === 'created_by' || k === 'updated_by') return 120;
  switch (f?.type) {
    case 'checkbox':
      return 52;
    case 'number':
      return 80;
    case 'date':
      return 104;
    case 'select':
      return 104;
    case 'longtext':
      return 240;
    default:
      return 140;
  }
}

/** マスの中で文字を打って直す型（select・date・checkbox・longtext 以外） */
function lineEditable(f: AidbField | undefined): boolean {
  return !!f && humanWritable(f) && !['select', 'date', 'checkbox', 'longtext'].includes(f.type);
}

export function TodoTable({
  c,
  items,
  columns,
  titles,
  selectedId,
  flash,
  rowHeight,
  compact,
  summaryKey,
  onSelect,
  onSave,
  onToggle,
  onToggleGroup,
  onSelectChild,
  selectedChild,
  widths,
  onResizeColumn,
  paneWidth,
}: {
  c: AidbCollection;
  /** まとまりの見出しとレコードの行（buildDisplay で組み立てたもの） */
  items: DisplayItem[];
  columns: string[];
  titles: Map<string, string>;
  selectedId: string | null;
  flash: Set<string>;
  rowHeight: number;
  /** 狭い幅（スマホの形） */
  compact: boolean;
  /** open: 詳細も開く（見出しや ID のマス、AI だけが書く項目のマスを押したとき） */
  onSelect: (id: string, open: boolean) => void;
  onSave: (r: AidbRecord, key: string, value: unknown) => void;
  /** まとまりの見出しの色の帯に使う項目（集計の帯と同じ） */
  summaryKey?: string;
  /** ツリーの行を開く・畳む */
  onToggle: (id: string) => void;
  /** まとまりを開く・畳む */
  onToggleGroup: (key: string) => void;
  /** 混ぜて出したほかのコレクションのレコードを開く */
  onSelectChild?: (collection: string, id: string) => void;
  /** 開いている、混ぜて出したレコード */
  selectedChild?: { collection: string; id: string } | null;
  /** 列の幅（見出しの右端のドラッグで変えたもの。端末ごとに覚える） */
  widths?: Record<string, number>;
  /** 列の幅を変えた（null は既定に戻す） */
  onResizeColumn?: (key: string, width: number | null) => void;
  /** ペインの幅（狭い幅の既定の列の幅に使う） */
  paneWidth?: number;
}) {
  // ドラッグ中の列の幅（離したら onResizeColumn で覚える）
  const [drag, setDrag] = useState<{ key: string; width: number } | null>(null);
  const lastTap = useRef<{ key: string; at: number } | null>(null);
  const widthOf = (k: string) => (drag?.key === k ? drag.width : widths?.[k] ?? colWidth(c, k, c.fields[k], compact, paneWidth));
  /** 見出しの右端をドラッグして幅を変える（指でも動く）。ダブルクリック・ダブルタップで既定に戻す */
  const startResize = (k: string) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const now = Date.now();
    if (lastTap.current?.key === k && now - lastTap.current.at < 350) {
      lastTap.current = null;
      onResizeColumn?.(k, null);
      return;
    }
    lastTap.current = { key: k, at: now };
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const startW = widthOf(k);
    let w = startW;
    const move = (ev: PointerEvent) => {
      w = Math.round(Math.min(MAX_COL, Math.max(MIN_COL, startW + ev.clientX - startX)));
      setDrag({ key: k, width: w });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setDrag(null);
      if (w !== startW) {
        lastTap.current = null;
        onResizeColumn?.(k, w);
      }
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const [editing, setEditing] = useState<{ id: string; key: string } | null>(null);
  const tKey = titleField(c);
  // 編集中のレコードが消えたら（ほかで消された・絞り込みから外れた）編集をやめる
  useEffect(() => {
    if (editing && !items.some((x) => x.kind === 'row' && x.rec.id === editing.id)) setEditing(null);
  }, [items, editing]);

  const nextEditable = (key: string, back: boolean): string | undefined => {
    const editable = columns.filter((k) => k !== tKey && lineEditable(c.fields[k]));
    const i = editable.indexOf(key);
    return editable[back ? i - 1 : i + 1];
  };

  // ツリーの行が1つでもあれば、見出しの列に開く・畳むの印の場所を取る
  const anyKids = items.some((x) => (x.kind === 'row' && (x.hasKids || x.depth > 0)) || x.kind === 'child');
  const width = columns.reduce((n, k) => n + widthOf(k), 0);
  return (
    <table className="todo-table" style={{ width, ['--todo-row' as string]: `${rowHeight}px` }}>
      <colgroup>
        {columns.map((k) => (
          <col key={k} style={{ width: widthOf(k) }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {columns.map((k) => (
            <th key={k} data-hover={c.fields[k]?.description ?? fieldLabel(c, k)}>
              {fieldLabel(c, k)}
              {onResizeColumn && (
                <span
                  className={`todo-colresize${drag?.key === k ? ' on' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`${fieldLabel(c, k)} の列の幅（ドラッグで変える。ダブルクリックで元に戻す）`}
                  data-hover="ドラッグで幅を変える（ダブルクリックで元に戻す）"
                  onPointerDown={startResize(k)}
                  onClick={(e) => e.stopPropagation()}
                />
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {items.map((item) => {
          if (item.kind === 'group') return <GroupRow key={`g:${item.key}`} c={c} item={item} span={columns.length} summaryKey={summaryKey} onToggle={onToggleGroup} />;
          if (item.kind === 'child') {
            const sel = selectedChild?.collection === item.coll.name && selectedChild.id === item.rec.id;
            return (
              <ChildRow
                key={`c:${item.coll.name}:${item.rec.id}`}
                parent={c}
                item={item}
                columns={columns}
                titleKey={tKey}
                selected={sel}
                flash={flash.has(item.rec.id)}
                titles={titles}
                onOpen={() => onSelectChild?.(item.coll.name, item.rec.id)}
              />
            );
          }
          const r = item.rec;
          return (
          <tr key={r.id} data-row={r.id} className={[r.id === selectedId ? 'sel' : '', isDone(c, r) ? 'done' : '', item.dim ? 'dim' : '', flash.has(r.id) ? 'flash' : ''].filter(Boolean).join(' ')}>
            {columns.map((k) => {
              const f = c.fields[k];
              const v = r[k];
              // 見出しは人が書ける項目でも表では直さない（押すと詳細を開く）
              const rw = humanWritable(f) && k !== tKey;
              const isEditing = editing?.id === r.id && editing.key === k;
              const label = `${fieldLabel(c, k)}（${r.id}）`;
              const cls = [k === 'id' ? 'id' : '', k === tKey ? 'title' : '', rw ? 'rw' : '', isEditing ? 'editing' : ''].filter(Boolean).join(' ');
              const value = <FieldValue c={c} k={k} f={f} v={v} titles={titles} />;
              // select と date は本物の部品をマスに重ねる（1回押せば開く）
              if (rw && f.type === 'select') {
                return (
                  <td key={k} className={cls} data-hover={toInput(v)} onClick={() => onSelect(r.id, false)}>
                    {value}
                    <select className="todo-native" aria-label={label} value={typeof v === 'string' ? v : ''} onChange={(e) => onSave(r, k, e.target.value || null)}>
                      <SelectOptions f={f} value={v} />
                    </select>
                  </td>
                );
              }
              if (rw && f.type === 'date') {
                return (
                  <td key={k} className={cls} onClick={() => onSelect(r.id, false)}>
                    {value}
                    <input className="todo-native" type="date" aria-label={label} value={typeof v === 'string' ? v : ''} onChange={(e) => onSave(r, k, e.target.value || null)} />
                  </td>
                );
              }
              if (rw && f.type === 'checkbox') {
                return (
                  <td
                    key={k}
                    className={cls}
                    role="checkbox"
                    aria-checked={v === true}
                    aria-label={label}
                    tabIndex={0}
                    onClick={() => {
                      onSelect(r.id, false);
                      onSave(r, k, v !== true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        onSave(r, k, v !== true);
                      }
                    }}
                    style={{ textAlign: 'center' }}
                  >
                    {v === true ? '✓' : ''}
                  </td>
                );
              }
              if (isEditing && f.type === 'longtext') {
                return (
                  <td key={k} className={cls}>
                    {value}
                    <LongPop value={v} label={label} onSave={(nv) => onSave(r, k, nv)} onClose={() => setEditing(null)} />
                  </td>
                );
              }
              if (isEditing) {
                return (
                  <td key={k} className={cls}>
                    <LineInput
                      f={f}
                      value={v}
                      autoFocus
                      className="todo-cell-input"
                      ariaLabel={label}
                      onSave={(nv) => {
                        onSave(r, k, nv);
                        setEditing((e) => (e?.id === r.id && e.key === k ? null : e));
                      }}
                      onCancel={() => setEditing(null)}
                      onTab={(back) => {
                        const n = nextEditable(k, back);
                        setEditing(n ? { id: r.id, key: n } : null);
                      }}
                    />
                  </td>
                );
              }
              return (
                <td
                  key={k}
                  className={cls}
                  data-hover={typeof v === 'string' && v.length > 20 ? v.slice(0, 500) : undefined}
                  onClick={() => {
                    if (rw) {
                      onSelect(r.id, false);
                      setEditing({ id: r.id, key: k });
                    } else onSelect(r.id, true);
                  }}
                  style={k === tKey && (item.depth > 0 || item.hasKids || anyKids) ? { paddingLeft: 4 + item.depth * 16 } : undefined}
                >
                  {k === tKey && (item.hasKids || anyKids) && (
                    <button
                      className="todo-tw"
                      aria-label={item.open ? '畳む' : '開く'}
                      aria-expanded={item.hasKids ? item.open : undefined}
                      tabIndex={item.hasKids ? 0 : -1}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (item.hasKids) onToggle(r.id);
                      }}
                    >
                      {item.hasKids ? (item.open ? '▼' : '▶') : ''}
                    </button>
                  )}
                  {k === tKey && isQuestion(c, r) && <span className="todo-q" data-hover="人に聞くもの">?</span>}
                  {value}
                </td>
              );
            })}
          </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** 長い文をマスの上の小窓で直す（Ctrl+Enter か「保存」で保存、Esc でやめる） */
function LongPop({ value, label, onSave, onClose }: { value: unknown; label: string; onSave: (v: unknown) => void; onClose: () => void }) {
  const [text, setText] = useState(() => toInput(value));
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const save = () => {
    onSave(text === '' ? null : text);
    onClose();
  };
  return (
    <div className="todo-pop" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        className="textarea"
        aria-label={label}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save();
          }
        }}
      />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
        <button className="btn btn-sm" onClick={onClose}>
          やめる
        </button>
        <button className="btn btn-sm btn-primary" onClick={save}>
          保存
        </button>
      </div>
    </div>
  );
}

/** まとまりの見出しの行（押すと開く・畳む。残りの件数と、状態の色の帯） */
function GroupRow({ c, item, span, summaryKey, onToggle }: { c: AidbCollection; item: Extract<DisplayItem, { kind: 'group' }>; span: number; summaryKey?: string; onToggle: (key: string) => void }) {
  const list = item.records;
  const open = c.workflow ? list.filter((r) => !isDone(c, r)).length : list.length;
  const segs = summaryKey ? countBy(c, summaryKey, list) : [];
  const q = list.filter((r) => isQuestion(c, r)).length;
  return (
    <tr className="grp" onClick={() => onToggle(item.key)} tabIndex={0} aria-expanded={!item.closed} onKeyDown={activateOnKey(() => onToggle(item.key))}>
      <td colSpan={span}>
        <div className="todo-grp">
          <span className="todo-tw" aria-hidden="true">{item.closed ? '▶' : '▼'}</span>
          <span className="ellipsis" style={{ fontWeight: 600, flex: '0 1 auto' }} data-hover={item.label}>{item.label}</span>
          {segs.length > 0 && (
            <span className="todo-roll" aria-hidden="true">
              {segs.map((x) => (
                <i key={x.value} style={{ width: `${(x.n / list.length) * 100}%`, background: x.color }} data-hover={`${x.value} ${x.n}`} />
              ))}
            </span>
          )}
          <small className="muted" style={{ flex: 'none' }}>
            {c.workflow ? `残り ${open} / ${list.length}` : `${list.length} 件`}
          </small>
          {q > 0 && <small style={{ color: 'var(--question)', fontWeight: 600, flex: 'none' }}>? {q}</small>}
          <button className="sr-only" aria-expanded={!item.closed} onClick={(e) => { e.stopPropagation(); onToggle(item.key); }}>
            {item.label} を{item.closed ? '開く' : '畳む'}
          </button>
        </div>
      </td>
    </tr>
  );
}

/** ほかのコレクションのレコードを、親の行の下に混ぜて出す行（部品ツリーの下の Todo など）。押すと詳細で開く */
function ChildRow({
  parent,
  item,
  columns,
  titleKey,
  selected,
  flash,
  titles,
  onOpen,
}: {
  parent: AidbCollection;
  item: Extract<DisplayItem, { kind: 'child' }>;
  columns: string[];
  titleKey: string | undefined;
  selected: boolean;
  flash: boolean;
  titles: Map<string, string>;
  onOpen: () => void;
}) {
  const cc = item.coll;
  const r = item.rec;
  const ct = titleField(cc);
  const sk = summaryField(cc);
  return (
    <tr className={['child', selected ? 'sel' : '', isDone(cc, r) ? 'done' : '', flash ? 'flash' : ''].filter(Boolean).join(' ')} data-row={`${cc.name}:${r.id}`} onClick={onOpen} tabIndex={0} onKeyDown={activateOnKey(onOpen)}>
      {columns.map((k) => {
        if (k === titleKey) {
          return (
            <td key={k} className="title" style={{ paddingLeft: 4 + item.depth * 16 + 16 }} data-hover={`${cc.label || cc.name} ${r.id}`}>
              <span className="todo-child-dot" style={{ background: sk ? valueColor(cc, sk, r[sk]) : 'var(--fg-faint)' }} />
              {isQuestion(cc, r) && <span className="todo-q">?</span>}
              {ct ? String(r[ct] ?? '') : r.id}
            </td>
          );
        }
        if (k === 'id') return <td key={k} className="id">{r.id}</td>;
        // 親と同じ名前の項目だけ、その値を出す（状態・担当・メモなど）
        const f = cc.fields[k];
        return <td key={k}>{f && k !== ct ? <FieldValue c={cc} k={k} f={f} v={r[k]} titles={titles} /> : null}</td>;
      })}
    </tr>
  );
}
