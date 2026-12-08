// 権限モード・モデル・エフォートの切り替え。
// スマホはセッションの見出しの1つのボタン（例:「編集自動 · 高」）で、押すと全部を1つのメニューで切り替える。
// iPad / Web のペインは見出しに置かず、「⋯」メニューの先頭に入れる（MenuControls）。
import { useCallback, useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { MODE_LABEL } from '../lib/format.ts';
import { EFFORTS, modelSummary } from '../lib/models.ts';
import { useDismiss } from './common.tsx';
import { ContextDetail } from './ContextMeter.tsx';
import { EffortSegment, ModelItems, effortShort, useModelSwitch, type ModelSwitch } from './ModelSettings.tsx';
import { MODE_SHORT, PermissionSegment, usePermissionSwitch, type PermissionSwitch } from './PermissionMode.tsx';

export function SessionControls({ session }: { session: SessionSummary }) {
  const sw = usePermissionSwitch(session);
  return <CombinedButton session={session} perm={sw} disabled={session.archived} />;
}

function CombinedButton({ session: s, perm, disabled }: { session: SessionSummary; perm: PermissionSwitch; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const model = useModelSwitch(s);
  const hasEffort = EFFORTS[s.agent].length > 0;
  const label = hasEffort ? `${MODE_SHORT[perm.shown]} · ${effortShort(model)}` : MODE_SHORT[perm.shown];
  const pending = perm.pending || model.pending;
  const full = `権限モード: ${MODE_LABEL[perm.shown]}、${modelSummary(s.agent, model.shown.model, model.shown.effort, model.resolved)}`;
  return (
    // メニューは見出し（.session-head）の右端に揃えて出す（ボタンの位置に合わせると、狭い画面で左にはみ出すため）
    <div className="menu-wrap menu-wrap-static" ref={ref} style={{ flex: 'none', minWidth: 0 }}>
      <button
        className="btn head-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${full}${pending ? '（切り替え中）' : ''}`}
        data-hover={pending ? '切り替え中…' : full}
        disabled={disabled}
        data-full-auto={perm.shown === 'full_auto' || undefined}
        onClick={() => setOpen(!open)}
        style={{ opacity: pending ? 0.6 : undefined }}
      >
        <span className="ellipsis">{label}</span>
        <span className="head-caret" aria-hidden="true">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="menu menu-controls" role="menu" aria-label="権限モード・モデル・エフォート">
          <ControlsSection session={s} perm={perm} model={model} onPick={close} />
          <div className="menu-foot">実行中でも切り替えられます</div>
        </div>
      )}
    </div>
  );
}

/** ペインの「⋯」メニューの先頭に置く、権限モード・モデル・エフォートの切り替え（切り替えの状態はここで持つ） */
export function MenuControls({ session, onPick }: { session: SessionSummary; onPick: () => void }) {
  const perm = usePermissionSwitch(session);
  const model = useModelSwitch(session);
  if (session.archived) return null;
  return (
    <>
      <ControlsSection session={session} perm={perm} model={model} onPick={onPick} />
      <div className="menu-sep" />
    </>
  );
}

/** メニューの中に置く、権限モード・モデル・エフォートの切り替えとコンテキストの使用量 */
function ControlsSection({ session: s, perm, model, onPick }: { session: SessionSummary; perm: PermissionSwitch; model: ModelSwitch; onPick: () => void }) {
  const hasEffort = EFFORTS[s.agent].length > 0;
  return (
    <>
      <div className="menu-head">権限モード</div>
      <PermissionSegment sw={perm} onPick={onPick} />
      <div className="menu-head menu-sep">モデル</div>
      <ModelItems s={s} sw={model} onPick={onPick} />
      {hasEffort && (
        <>
          <div className="menu-head menu-sep">エフォート</div>
          <EffortSegment s={s} sw={model} onPick={onPick} />
        </>
      )}
      <ContextDetail session={s} />
    </>
  );
}
