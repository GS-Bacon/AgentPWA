// 権限モード・モデル・エフォートの切り替え。
// スマホはセッションの見出しの1つのボタン（例:「編集自動 · 高」）で、押すと全部を1つのメニューで切り替える。
// iPad / Web のペインは見出しに置かず、「⋯」メニューの先頭に入れる（MenuControls）。
import { useCallback, useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { MODE_LABEL } from '../lib/format.ts';
import { isAcpKind, PERMISSION_MODES, type PermissionMode, type EffortLevel } from '@agentpwa/shared';
import { EFFORTS, EFFORT_LABEL, defaultModelOptionLabel, aliasModelLabel, defaultEffortLabel, modelSummary } from '../lib/models.ts';
import { useDismiss } from './common.tsx';
import { ContextDetail } from './ContextMeter.tsx';
import { effortShort, useModelSwitch, type ModelSwitch } from './ModelSettings.tsx';
import { MODE_SHORT, usePermissionSwitch, type PermissionSwitch } from './PermissionMode.tsx';

export function SessionControls({ session }: { session: SessionSummary }) {
  const sw = usePermissionSwitch(session);
  if (isAcpKind(session.agent)) return null;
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
          <div className="menu-foot">作業中でも切り替えられます</div>
        </div>
      )}
    </div>
  );
}

/** ペインの「⋯」メニューの先頭に置く、権限モード・モデル・エフォートの切り替え（切り替えの状態はここで持つ） */
export function MenuControls({ session, onPick }: { session: SessionSummary; onPick: () => void }) {
  const perm = usePermissionSwitch(session);
  const model = useModelSwitch(session);
  if (session.archived || isAcpKind(session.agent)) return null;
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
      <label className="session-choice">権限モード
        <select value={perm.shown} disabled={perm.pending} onChange={e => { onPick(); void perm.pick(e.target.value as PermissionMode); }}>
          {PERMISSION_MODES.map(m => <option key={m} value={m} disabled={m === 'full_auto' && !perm.fullAutoAllowed}>{MODE_LABEL[m]}</option>)}
        </select>
      </label>
      <label className="session-choice">モデル
        <select value={model.shown.model ?? ''} disabled={model.pending} onChange={e => { onPick(); void model.apply({ model: e.target.value || null }); }}>
          {model.modelItems.map(m => <option key={m.value} value={m.value}>{!m.value ? defaultModelOptionLabel(s.agent, model.configured.model, model.defModel) :
            m.value === model.shown.model ? aliasModelLabel(s.agent, m.value, model.resolved?.model) : m.label}</option>)}
        </select>
      </label>
      {hasEffort && <label className="session-choice">エフォート
        <select value={model.shown.effort ?? ''} disabled={model.pending} onChange={e => { onPick(); void model.apply({ effort: (e.target.value || null) as EffortLevel | null }); }}>
          <option value="">{defaultEffortLabel(model.configured.effort ?? model.resolved?.effort)}</option>
          {model.effortItems.map(v => <option key={v} value={v}>{EFFORT_LABEL[v]}</option>)}
        </select>
      </label>}
      <ContextDetail session={s} />
    </>
  );
}
