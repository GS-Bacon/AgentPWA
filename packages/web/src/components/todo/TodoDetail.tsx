// aidb の Todo の詳細（Notion のページの形）。人が書ける項目は押してその場で直し、AI だけが書く項目は「AI」の印で読むだけにする。
// 新しく作るときも同じ形で、人が書ける項目だけを出す。
import { useRef, useState } from 'react';
import type { AidbCollection, AidbRecord } from '@agentpwa/hub/api';
import { fieldLabel, humanWritable, shortTime, titleField } from '../../lib/aidb.ts';
import { IconBack, IconClose } from '../Icons.tsx';
import { FieldValue, LongInput, PropInput } from './fields.tsx';

function AiMark() {
  return (
    <span className="ai-mark" title="AI が書く項目（ここでは直せません）">
      AI
    </span>
  );
}

export function TodoDetail({
  c,
  record,
  titles,
  onSave,
  onClose,
  onOpenRecord,
  onJump,
  extra,
  onBack,
  backLabel,
}: {
  c: AidbCollection;
  record: AidbRecord;
  titles: Map<string, string>;
  onSave: (r: AidbRecord, key: string, value: unknown) => void;
  /** 詳細を閉じる（無ければ閉じるボタンを出さない。ペインの閉じるボタンで閉じるとき） */
  onClose?: () => void;
  /** relation の先のレコードを開く（同じコレクションのものだけ） */
  onOpenRecord: (id: string) => void;
  /** ほかのコレクションのレコードへ移る（「← 戻る」で戻れる） */
  onJump: (collection: string, id: string) => void;
  /** 項目の一覧の下に足すもの（部品の詳細の中の Todo の一覧など） */
  extra?: React.ReactNode;
  /** 親の詳細へ戻る（部品の詳細の中で Todo を開いたとき） */
  onBack?: () => void;
  backLabel?: string;
}) {
  /** relation の値を、相手の見出しのリンクにする（同じコレクションはその場で開き、ほかのコレクションへは移る） */
  const relLinks = (f: AidbCollection['fields'][string], v: unknown) =>
    (Array.isArray(v) ? v : [v]).map((id, i) => (
      <span key={String(id)}>
        {i > 0 && ', '}
        {f.target ? (
          <button
            className="todo-rel"
            onClick={() => (f.target === c.name ? onOpenRecord(String(id)) : onJump(f.target as string, String(id)))}
            title={f.target === c.name ? String(id) : `${String(id)}（${f.target} へ移る）`}
          >
            {titles.get(String(id)) ?? String(id)}
          </button>
        ) : (
          <span title={String(id)}>{titles.get(String(id)) ?? String(id)}</span>
        )}
      </span>
    ));
  const tKey = titleField(c);
  const entries = Object.entries(c.fields);
  const props = entries.filter(([k, f]) => k !== tKey && f.type !== 'longtext');
  const longs = entries.filter(([k, f]) => k !== tKey && f.type === 'longtext');
  const tf = tKey ? c.fields[tKey] : undefined;
  return (
    <>
      <div className="todo-detail-head">
        {onBack && (
          <button className="btn btn-ghost btn-sm ellipsis" style={{ maxWidth: '50%', paddingLeft: 4 }} onClick={onBack} title={`${backLabel ?? ''} に戻る`}>
            <IconBack size={14} />
            {backLabel}
          </button>
        )}
        <span className="mono muted" style={{ fontSize: 12, flex: '1 1 auto' }}>
          {record.id}
          <span style={{ color: 'var(--fg-faint)' }}> · 版 {record.rev}</span>
        </span>
        {onClose && (
          <button className="btn btn-ghost btn-icon-sm" aria-label="詳細を閉じる" title="閉じる" onClick={onClose}>
            <IconClose size={14} />
          </button>
        )}
      </div>
      <div className="todo-detail-body">
        {tKey && tf && (humanWritable(tf) ? (
          <PropTitle key={`${record.id}-${tKey}`} value={record[tKey]} onSave={(v) => onSave(record, tKey, v)} />
        ) : (
          <h2 style={{ fontSize: 18, fontWeight: 600, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{String(record[tKey] ?? '')}</h2>
        ))}
        <dl className="todo-props">
          {props.map(([k, f]) => {
            const label = fieldLabel(c, k);
            const rw = humanWritable(f);
            const v = record[k];
            return (
              <div key={k} style={{ display: 'contents' }}>
                <dt title={f.description}>
                  <span className="ellipsis">{label}</span>
                  {!rw && <AiMark />}
                </dt>
                <dd>
                  {rw && f.type === 'relation' && v ? (
                    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0 }}>
                      <span className="todo-prop-ro">{relLinks(f, v)}</span>
                      <PropInput key={`${record.id}-${k}`} f={f} value={v} label={label} onSave={(nv) => onSave(record, k, nv)} />
                    </div>
                  ) : rw ? (
                    <PropInput key={`${record.id}-${k}`} f={f} value={v} label={label} onSave={(nv) => onSave(record, k, nv)} />
                  ) : f.type === 'relation' && v ? (
                    <span className="todo-prop-ro">{relLinks(f, v)}</span>
                  ) : (
                    <span className="todo-prop-ro">
                      <FieldValue c={c} k={k} f={f} v={v} titles={titles} />
                      {(v === undefined || v === null || v === '') && <span style={{ color: 'var(--fg-faint)' }}>—</span>}
                    </span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        {extra}
        {longs.map(([k, f]) => {
          const label = fieldLabel(c, k);
          const rw = humanWritable(f);
          const v = record[k];
          return (
            <section key={k} className="todo-long">
              <h3 title={f.description}>
                {label}
                {!rw && <AiMark />}
              </h3>
              {rw ? (
                <LongInput key={`${record.id}-${k}`} value={v} label={label} onSave={(nv) => onSave(record, k, nv)} />
              ) : v ? (
                <div className="ro">{String(v)}</div>
              ) : (
                <span style={{ color: 'var(--fg-faint)', fontSize: 13 }}>—</span>
              )}
            </section>
          );
        })}
        <div className="todo-meta">
          {record.created_at && (
            <span>
              作成 {shortTime(record.created_at)}
              {record.created_by ? ` · ${record.created_by}` : ''}
            </span>
          )}
          {record.updated_at && (
            <span>
              更新 {shortTime(record.updated_at)}
              {record.updated_by ? ` · ${record.updated_by}` : ''}
            </span>
          )}
        </div>
      </div>
    </>
  );
}

/** 見出しの入力（大きな文字。Enter か外に出たら保存） */
function PropTitle({ value, onSave }: { value: unknown; onSave: (v: unknown) => void }) {
  const [text, setText] = useState(String(value ?? ''));
  const [focused, setFocused] = useState(false);
  const shown = focused ? text : String(value ?? '');
  return (
    <input
      className="todo-title-input"
      aria-label="見出し"
      value={shown}
      onFocus={() => {
        setText(String(value ?? ''));
        setFocused(true);
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocused(false);
        if (text.trim()) onSave(text.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') {
          setText(String(value ?? ''));
          setFocused(false);
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

/** 新しいレコードを作る形（人が書ける項目だけ。required の見出しを先に） */
export function TodoCreate({
  c,
  initial,
  onCreate,
  onClose,
}: {
  c: AidbCollection;
  initial?: Record<string, unknown>;
  onCreate: (values: Record<string, unknown>) => Promise<boolean>;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const v: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(c.fields)) if (humanWritable(f) && f.default !== undefined) v[k] = f.default;
    return { ...v, ...initial };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 入力欄は外に出たときに値を渡すので、「作成」を押したときは入力中の欄を先に閉じてから最新の値を読む
  const latest = useRef(values);
  latest.current = values;
  const tKey = titleField(c);
  const writable = Object.entries(c.fields)
    .filter(([, f]) => humanWritable(f))
    .sort(([a], [b]) => (a === tKey ? -1 : b === tKey ? 1 : 0));
  const missingOf = (v: Record<string, unknown>) =>
    Object.entries(c.fields).filter(([k, f]) => f.required && humanWritable(f) && (v[k] === undefined || v[k] === null || v[k] === ''));
  const blocked = Object.entries(c.fields).filter(([, f]) => f.required && !humanWritable(f) && f.default === undefined);
  const set = (k: string, v: unknown) => setValues((s) => ({ ...s, [k]: v }));
  return (
    <>
      <div className="todo-detail-head">
        <span style={{ fontSize: 13, fontWeight: 600, flex: '1 1 auto' }}>新しい{c.label || c.name}</span>
        <button className="btn btn-ghost btn-icon-sm" aria-label="やめる" title="やめる" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="todo-detail-body">
        {blocked.length > 0 && (
          <p className="muted" style={{ fontSize: 12 }}>
            {blocked.map(([k]) => fieldLabel(c, k)).join('、')} は AI だけが書く必須の項目なので、この画面からは作れません。
          </p>
        )}
        <dl className="todo-props">
          {writable.map(([k, f]) => {
            const label = fieldLabel(c, k);
            return (
              <div key={k} style={{ display: 'contents' }}>
                <dt>
                  <span className="ellipsis">{label}</span>
                  {f.required && <span style={{ color: 'var(--danger)' }}>*</span>}
                </dt>
                <dd>{f.type === 'longtext' ? <LongInput live value={values[k]} label={label} onSave={(v) => set(k, v)} /> : <PropInput live f={f} value={values[k]} label={label} onSave={(v) => set(k, v)} />}</dd>
              </div>
            );
          })}
        </dl>
        {error && <p style={{ color: 'var(--danger)', fontSize: 12 }}>{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn" onClick={onClose}>
            やめる
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || blocked.length > 0}
            onClick={async () => {
              (document.activeElement as HTMLElement | null)?.blur?.();
              await new Promise((r) => setTimeout(r, 0));
              const v = latest.current;
              const missing = missingOf(v);
              if (missing.length > 0) {
                setError(`${missing.map(([k]) => fieldLabel(c, k)).join('、')} を入れてください`);
                return;
              }
              setError('');
              setBusy(true);
              const clean = Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== null && x !== ''));
              const ok = await onCreate(clean);
              if (!ok) setBusy(false);
            }}
          >
            作成
          </button>
        </div>
      </div>
    </>
  );
}
