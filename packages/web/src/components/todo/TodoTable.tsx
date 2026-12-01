// aidb の Todo の表（表計算のように、人が書ける項目はマスを押してその場で直す）。
import { useEffect, useRef, useState } from 'react';
import type { AidbCollection, AidbField, AidbRecord } from '@agentpwa/hub/api';
import { fieldLabel, humanWritable, isDone, titleField, toInput } from '../../lib/aidb.ts';
import { FieldValue, LineInput, SelectOptions } from './fields.tsx';

/** 項目の型ごとの列の幅（px） */
function colWidth(c: AidbCollection, k: string, f: AidbField | undefined, compact: boolean): number {
  // 狭い幅では、見出しの次の列（状態など）まで1画面に入るよう見出しを細くする
  if (k === titleField(c)) return compact ? 180 : 320;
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
  rows,
  columns,
  titles,
  selectedId,
  flash,
  rowHeight,
  compact,
  onSelect,
  onSave,
}: {
  c: AidbCollection;
  rows: AidbRecord[];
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
}) {
  const [editing, setEditing] = useState<{ id: string; key: string } | null>(null);
  const tKey = titleField(c);
  // 編集中のレコードが消えたら（ほかで消された・絞り込みから外れた）編集をやめる
  useEffect(() => {
    if (editing && !rows.some((r) => r.id === editing.id)) setEditing(null);
  }, [rows, editing]);

  const nextEditable = (key: string, back: boolean): string | undefined => {
    const editable = columns.filter((k) => lineEditable(c.fields[k]));
    const i = editable.indexOf(key);
    return editable[back ? i - 1 : i + 1];
  };

  const width = columns.reduce((n, k) => n + colWidth(c, k, c.fields[k], compact), 0);
  return (
    <table className="todo-table" style={{ width, ['--todo-row' as string]: `${rowHeight}px` }}>
      <colgroup>
        {columns.map((k) => (
          <col key={k} style={{ width: colWidth(c, k, c.fields[k], compact) }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {columns.map((k) => (
            <th key={k} title={c.fields[k]?.description ?? fieldLabel(c, k)}>
              {fieldLabel(c, k)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} data-row={r.id} className={[r.id === selectedId ? 'sel' : '', isDone(c, r) ? 'done' : '', flash.has(r.id) ? 'flash' : ''].filter(Boolean).join(' ')}>
            {columns.map((k) => {
              const f = c.fields[k];
              const v = r[k];
              const rw = humanWritable(f);
              const isEditing = editing?.id === r.id && editing.key === k;
              const label = `${fieldLabel(c, k)}（${r.id}）`;
              const cls = [k === 'id' ? 'id' : '', k === tKey ? 'title' : '', rw ? 'rw' : '', isEditing ? 'editing' : ''].filter(Boolean).join(' ');
              const value = <FieldValue c={c} k={k} f={f} v={v} titles={titles} />;
              // select と date は本物の部品をマスに重ねる（1回押せば開く）
              if (rw && f.type === 'select') {
                return (
                  <td key={k} className={cls} title={toInput(v)} onClick={() => onSelect(r.id, false)}>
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
                  title={typeof v === 'string' && v.length > 20 ? v.slice(0, 500) : undefined}
                  onClick={() => {
                    if (rw && k !== tKey) {
                      onSelect(r.id, false);
                      setEditing({ id: r.id, key: k });
                    } else onSelect(r.id, true);
                  }}
                  onDoubleClick={() => {
                    // 見出しが人も書ける項目なら、ダブルクリックで直す（1回の押しは詳細を開く）
                    if (rw && k === tKey) setEditing({ id: r.id, key: k });
                  }}
                >
                  {value}
                </td>
              );
            })}
          </tr>
        ))}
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
