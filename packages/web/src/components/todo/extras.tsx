// aidb の Todo のペインの部品（段階3）: 質問の箱、列の選び方、部品の詳細の中の Todo の一覧。
import { useEffect, useRef, useState } from 'react';
import type { AidbCollection, AidbRecord } from '@agentpwa/hub/api';
import { fieldLabel, isDone, titleField } from '../../lib/aidb.ts';
import { answerField, isQuestion, questionTextField, summaryField, valueColor } from '../../lib/aidbView.ts';
import { LongInput } from './fields.tsx';
import { IconPlus } from '../Icons.tsx';

/**
 * 質問の箱: 人に聞くもの（ui.questions に合い、完了していない）を、答えの欄つきのカードで並べる。
 * 答えは外に出たら1項目ずつ保存する（表と同じ保存）。見出しを押すと詳細で開く。
 */
export function QuestionBox({
  c,
  records,
  titles,
  onSave,
  onOpen,
  selectedId,
}: {
  c: AidbCollection;
  records: AidbRecord[];
  titles: Map<string, string>;
  onSave: (r: AidbRecord, key: string, value: unknown) => void;
  onOpen: (id: string) => void;
  selectedId: string | null;
}) {
  const tk = titleField(c);
  const ak = answerField(c);
  const qk = questionTextField(c);
  const list = records.filter((r) => isQuestion(c, r));
  // 質問に結び付いたもの（部品など、ほかのコレクションへの単数の relation）を添える
  const relKeys = Object.entries(c.fields)
    .filter(([, f]) => f.type === 'relation' && !f.multiple && f.target !== c.name)
    .map(([k]) => k);
  if (list.length === 0) return <div className="empty">人に聞くものはありません</div>;
  return (
    <div className="todo-qbox">
      {list.map((r) => (
        <article key={r.id} className={`todo-qcard${r.id === selectedId ? ' sel' : ''}`} data-row={r.id}>
          <header>
            <span className="todo-q">?</span>
            <button className="todo-rel" style={{ color: 'var(--fg)', fontWeight: 600, overflowWrap: 'anywhere' }} onClick={() => onOpen(r.id)}>
              {tk ? String(r[tk] ?? r.id) : r.id}
            </button>
            <span className="mono" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--fg-faint)', flex: 'none' }}>
              {r.id}
            </span>
          </header>
          {relKeys.some((k) => r[k]) && (
            <div className="muted" style={{ fontSize: 12 }}>
              {relKeys
                .filter((k) => r[k])
                .map((k) => `${fieldLabel(c, k)}: ${titles.get(String(r[k])) ?? String(r[k])}`)
                .join(' · ')}
            </div>
          )}
          {qk && r[qk] ? <div className="todo-qtext">{String(r[qk])}</div> : null}
          {ak ? (
            <label className="todo-long">
              <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{fieldLabel(c, ak)}</span>
              <LongInput key={`${r.id}-${ak}`} value={r[ak]} label={`${fieldLabel(c, ak)}（${r.id}）`} onSave={(v) => onSave(r, ak, v)} />
            </label>
          ) : (
            <span className="muted" style={{ fontSize: 12 }}>
              人が答えを書く項目がスキーマにありません（詳細から直してください）
            </span>
          )}
        </article>
      ))}
    </div>
  );
}

/** 列の選び方（見せる・隠す、上下の並べ替え）。Hub に残すので全端末で同じになる */
export function ColumnMenu({
  c,
  order,
  shown,
  onChange,
  onReset,
}: {
  c: AidbCollection;
  order: string[];
  shown: string[];
  onChange: (order: string[], shown: string[]) => void;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  const move = (k: string, d: -1 | 1) => {
    const i = order.indexOf(k);
    const j = i + d;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next, next.filter((x) => shown.includes(x)));
  };
  return (
    <span className="menu-wrap" ref={ref}>
      <button className="btn btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        列 ▾
      </button>
      {open && (
        <div className="menu todo-colmenu" role="dialog" aria-label="列">
          {order.map((k, i) => (
            <div key={k} className="todo-colrow">
              <label>
                <input
                  type="checkbox"
                  checked={shown.includes(k)}
                  onChange={(e) => onChange(order, e.target.checked ? order.filter((x) => x === k || shown.includes(x)) : shown.filter((x) => x !== k))}
                />
                <span className="ellipsis">{fieldLabel(c, k)}</span>
                {c.fields[k]?.human === 'rw' && <span data-hover="人が直せる" style={{ color: 'var(--fg-faint)' }}>✎</span>}
              </label>
              <button className="btn-x" aria-label={`${fieldLabel(c, k)} を上へ`} disabled={i === 0} onClick={() => move(k, -1)}>
                ↑
              </button>
              <button className="btn-x" aria-label={`${fieldLabel(c, k)} を下へ`} disabled={i === order.length - 1} onClick={() => move(k, 1)}>
                ↓
              </button>
            </div>
          ))}
          <div className="menu-foot" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>全端末で共通</span>
            <button className="btn btn-sm" onClick={onReset}>
              既定に戻す
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

/** 部品などの詳細の中に出す、結び付いたほかのコレクションのレコードの一覧（ui.children）と「足す」のボタン */
export function ChildList({
  coll,
  records,
  onOpen,
  onAdd,
  parentLabel,
}: {
  coll: AidbCollection;
  records: AidbRecord[];
  onOpen: (id: string) => void;
  onAdd?: () => void;
  parentLabel: string;
}) {
  const tk = titleField(coll);
  const sk = summaryField(coll);
  const open = records.filter((r) => !isDone(coll, r));
  const done = records.length - open.length;
  return (
    <section className="todo-long">
      <h3>
        {coll.label || coll.name}
        <span style={{ fontWeight: 400 }}>
          {' '}
          残り {open.length}
          {done > 0 ? ` · 完了 ${done}` : ''}
        </span>
      </h3>
      <div className="todo-childlist">
        {records.length === 0 && <span className="muted" style={{ fontSize: 12, padding: '4px 0' }}>まだありません</span>}
        {[...open, ...records.filter((r) => isDone(coll, r))].map((r) => (
          <button key={r.id} className={`todo-childitem${isDone(coll, r) ? ' done' : ''}`} onClick={() => onOpen(r.id)}>
            <span className="todo-child-dot" style={{ background: sk ? valueColor(coll, sk, r[sk]) : 'var(--fg-faint)' }} />
            {isQuestion(coll, r) && <span className="todo-q">?</span>}
            <span className="ellipsis">{tk ? String(r[tk] ?? r.id) : r.id}</span>
            {sk && r[sk] ? <small className="muted" style={{ marginLeft: 'auto', flex: 'none' }}>{String(r[sk])}</small> : null}
          </button>
        ))}
      </div>
      {onAdd && (
        <button className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={onAdd} data-hover={`「${parentLabel}」に結び付けて作る`}>
          <IconPlus size={14} />
          {coll.label || coll.name}を足す
        </button>
      )}
    </section>
  );
}
