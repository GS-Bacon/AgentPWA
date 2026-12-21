// キーボードショートカットの一覧（iPad / Web。端末ごと）。設定画面の「キー設定」に表示する。
// 並べるものは lib/shortcuts.ts の SHORTCUTS（変えられるもの）と FIXED_SHORTCUTS（キーが決まっているもの）。
import { useEffect, useState } from 'react';
import { comboLabel, comboOf, FIXED_SHORTCUTS, rejectReason, resetShortcuts, setShortcut, SHORTCUTS, useShortcuts, type FixedShortcut, type ShortcutAction } from '../lib/shortcuts.ts';
import { showInfo } from '../lib/store.ts';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 12, padding: '10px 16px', borderBottom: '1px solid var(--border-muted)', alignItems: 'baseline' }}>
      <span className="muted" style={{ width: 110, flex: 'none', fontSize: 13 }}>{label}</span>
      <span style={{ flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' }}>{children}</span>
    </div>
  );
}

/** 効く場所ごとにまとめる（並びは FIXED_SHORTCUTS に最初に出てきた順） */
function byScope(list: readonly FixedShortcut[]): [string, FixedShortcut[]][] {
  const m = new Map<string, FixedShortcut[]>();
  for (const f of list) m.set(f.scope, [...(m.get(f.scope) ?? []), f]);
  return [...m];
}

/** 「変更」を押してから、割り当てたいキーの組み合わせを押す */
export function ShortcutList() {
  const keys = useShortcuts();
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!recording) return;
    // 押したキーを、ほかの操作（ペインのショートカット・ダイアログの Esc）に渡さずに受け取る
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        setRecording(null);
        setError(null);
        return;
      }
      const combo = comboOf(e);
      if (!combo) return;
      const why = rejectReason(combo);
      if (why) {
        setError(`${comboLabel(combo)}: ${why}`);
        return;
      }
      const moved = setShortcut(recording, combo);
      setRecording(null);
      setError(null);
      if (moved.length) showInfo(`${comboLabel(combo)} を「${moved.join('」「')}」から外しました`);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording]);
  const changed = SHORTCUTS.some((d) => keys[d.id] !== d.default);
  return (
    <>
      {SHORTCUTS.map((d) => (
        <Row key={d.id} label={d.label}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {recording === d.id ? (
              <span className="st-running" style={{ fontSize: 13 }}>キーを押してください（Esc で取りやめ）</span>
            ) : keys[d.id] ? (
              <kbd>{comboLabel(keys[d.id])}</kbd>
            ) : (
              <span className="muted" style={{ fontSize: 13 }}>なし</span>
            )}
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
              <button
                className="btn btn-sm"
                aria-pressed={recording === d.id}
                onClick={() => {
                  setError(null);
                  setRecording(recording === d.id ? null : d.id);
                }}
              >
                {recording === d.id ? '取りやめ' : '変更'}
              </button>
              <button className="btn btn-sm" disabled={!keys[d.id]} onClick={() => setShortcut(d.id, null)}>
                外す
              </button>
              <button className="btn btn-sm" disabled={keys[d.id] === d.default} data-hover={d.default ? `既定: ${comboLabel(d.default)}` : '既定: なし'} onClick={() => {
                const moved = setShortcut(d.id, d.default);
                if (moved.length && d.default) showInfo(`${comboLabel(d.default)} を「${moved.join('」「')}」から外しました`);
              }}>
                既定に戻す
              </button>
            </span>
          </span>
          <span className="muted" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>{d.desc}</span>
          {recording === d.id && error && <span className="st-error" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>{error}</span>}
        </Row>
      ))}
      <div style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', borderBottom: '1px solid var(--border-muted)' }}>
        <button className="btn" disabled={!changed} onClick={() => resetShortcuts()}>
          すべて既定に戻す
        </button>
        <span className="muted" style={{ fontSize: 12, flex: '1 1 240px' }}>
          割り当てはこの端末だけに保存します。入力欄で文字を打っている間も効くので、Ctrl・Alt・⌘ のどれかとの組み合わせ（F キーは単独でも可）にしてください。ほかの操作と同じ組み合わせにすると、そちらは外れます。
        </span>
      </div>
      <div className="form-legend" style={{ borderBottom: '1px solid var(--border-muted)' }}>キーが決まっているもの</div>
      {byScope(FIXED_SHORTCUTS).map(([scope, list]) => (
        <Row key={scope} label={scope}>
          {list.map((f) => (
            <span key={`${f.keys}:${f.label}`} style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 13, marginBottom: 4 }}>
              <kbd style={{ flex: 'none' }}>{f.keys}</kbd>
              <span className="muted">{f.label}</span>
            </span>
          ))}
        </Row>
      ))}
    </>
  );
}
