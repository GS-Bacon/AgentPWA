// aidb の Todo の項目の表示と入力部品（表のマスと詳細で使う）。
import { useEffect, useRef, useState } from 'react';
import { Textarea } from '../Textarea.tsx';
import type { AidbCollection, AidbField } from '@agentpwa/hub/api';
import { cellText, parseInput, shortTime, toInput } from '../../lib/aidb.ts';
import { summaryField, valueColor } from '../../lib/aidbView.ts';

/** 項目の値の表示（状態は workflow の段階の色の点を付ける） */
export function FieldValue({ c, k, f, v, titles }: { c: AidbCollection; k: string; f: AidbField | undefined; v: unknown; titles: Map<string, string> }) {
  if (k === 'created_at' || k === 'updated_at') return <>{shortTime(v)}</>;
  const text = cellText(f, v, titles);
  // 状態（集計の帯の項目）は、帯と同じ色の点を付ける
  if (text && k === summaryField(c)) {
    return (
      <span className="tone" style={{ ['--tone' as string]: valueColor(c, k, v) }}>
        {text}
      </span>
    );
  }
  if (f?.type === 'url' && typeof v === 'string' && /^(https?:|mailto:)/i.test(v)) {
    return (
      <a href={v} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()}>
        {v}
      </a>
    );
  }
  return <>{text}</>;
}

/** select の選択肢（今の値が選択肢に無ければ、それも残す） */
export function SelectOptions({ f, value }: { f: AidbField; value: unknown }) {
  const opts = f.options ?? [];
  const cur = typeof value === 'string' ? value : '';
  return (
    <>
      {!f.required && <option value="">（なし）</option>}
      {cur && !opts.includes(cur) && <option value={cur}>{cur}</option>}
      {opts.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </>
  );
}

/** 1行の入力（Enter で保存、Esc でやめる、外に出たら保存、Tab で隣へ） */
export function LineInput({
  f,
  value,
  onSave,
  onCancel,
  onTab,
  className,
  autoFocus,
  ariaLabel,
  live,
}: {
  f: AidbField;
  value: unknown;
  onSave: (v: unknown) => void;
  onCancel?: () => void;
  onTab?: (back: boolean) => void;
  className: string;
  autoFocus?: boolean;
  ariaLabel: string;
  /** 打つたびに値を渡す（新しく作る形。保存は「作成」でまとめて行う） */
  live?: boolean;
}) {
  const [text, setText] = useState(() => toInput(value));
  const done = useRef(false);
  // ほかの端末や AI が書き換えたら、入力していないときだけ追う
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(toInput(value));
  }, [value]);
  const commit = () => {
    if (done.current) return;
    done.current = true;
    onSave(parseInput(f, text));
    setTimeout(() => (done.current = false), 0);
  };
  return (
    <input
      className={className}
      aria-label={ariaLabel}
      autoFocus={autoFocus}
      type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : f.type === 'url' ? 'url' : 'text'}
      inputMode={f.type === 'number' ? 'decimal' : undefined}
      value={text}
      placeholder={f.type === 'list' || f.type === 'multiselect' || (f.type === 'relation' && f.multiple) ? 'カンマで区切る' : undefined}
      onFocus={() => (focused.current = true)}
      onChange={(e) => {
        setText(e.target.value);
        if (live) onSave(parseInput(f, e.target.value));
      }}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          commit();
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          done.current = true;
          setText(toInput(value));
          onCancel?.();
          (e.target as HTMLInputElement).blur();
          setTimeout(() => (done.current = false), 0);
        } else if (e.key === 'Tab' && onTab) {
          e.preventDefault();
          commit();
          onTab(e.shiftKey);
        }
      }}
    />
  );
}

/** 詳細の項目の入力（いつも入力欄の形。変えたらすぐ1項目ずつ保存する） */
export function PropInput({ f, value, onSave, label, live }: { f: AidbField; value: unknown; onSave: (v: unknown) => void; label: string; live?: boolean }) {
  if (f.type === 'select') {
    return (
      <select className="todo-prop-input" aria-label={label} value={typeof value === 'string' ? value : ''} onChange={(e) => onSave(e.target.value || null)}>
        <SelectOptions f={f} value={value} />
      </select>
    );
  }
  if (f.type === 'checkbox') {
    return (
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 6px', cursor: 'pointer' }}>
        <input type="checkbox" checked={value === true} onChange={(e) => onSave(e.target.checked)} aria-label={label} />
      </label>
    );
  }
  if (f.type === 'date') {
    return <input className={`todo-prop-input${value ? '' : ' empty'}`} type="date" aria-label={label} value={typeof value === 'string' ? value : ''} onChange={(e) => onSave(e.target.value || null)} />;
  }
  return <LineInput f={f} value={value} onSave={onSave} className="todo-prop-input" ariaLabel={label} live={live} />;
}

/** 既存の長文は表・詳細・質問で共通。作成フォームでは親がまとめて保存する。 */
export function LongInput({ value, onSave, label, live, onClose }: {
  value: unknown;
  onSave: (v: unknown) => void;
  label: string;
  live?: boolean;
  onClose?: () => void;
}) {
  const [text, setText] = useState(() => toInput(value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(toInput(value));
  }, [value]);
  const original = useRef(text);
  const finish = (cancel: boolean) => {
    if (!focused.current) return;
    focused.current = false;
    if (cancel) setText(toInput(value));
    else if (!live && text !== original.current) onSave(text || null);
    else if (!live) setText(toInput(value));
    onClose?.();
  };
  return (
    <Textarea
      aria-label={label}
      autoFocus={!!onClose}
      value={text}
      onFocus={() => {
        focused.current = true;
        original.current = text;
      }}
      onChange={(e) => {
        setText(e.target.value);
        if (live) onSave(e.target.value || null);
      }}
      onBlur={() => finish(false)}
      onKeyDown={(e) => {
        if (live || e.nativeEvent.isComposing) return;
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
          e.preventDefault();
          finish(e.key === 'Escape');
          e.currentTarget.blur();
        }
      }}
    />
  );
}
