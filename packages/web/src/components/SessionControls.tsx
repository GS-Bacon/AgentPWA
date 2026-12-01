// セッションの見出しに置く、権限モード・モデル・エフォートの切り替え。
// 広いペイン（iPad / Web）は「権限モード」と「モデル · エフォート」の2つのボタン、
// スマホと狭いペインは1つのボタン（例:「編集自動 · 高」）にまとめ、押すと全部を1つのメニューで切り替える。
import { useCallback, useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { MODE_LABEL } from '../lib/format.ts';
import { EFFORTS, modelSummary } from '../lib/models.ts';
import { useDismiss } from './common.tsx';
import { ContextDetail } from './ContextMeter.tsx';
import { EffortSegment, ModelButton, ModelItems, effortShort, useModelSwitch } from './ModelSettings.tsx';
import { MODE_SHORT, PermissionButton, PermissionSegment, usePermissionSwitch, type PermissionSwitch } from './PermissionMode.tsx';

const isTouch = () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

export function SessionControls({ session, wide = false }: { session: SessionSummary; wide?: boolean }) {
  const sw = usePermissionSwitch(session);
  const disabled = session.archived;
  if (wide) {
    return (
      <>
        <PermissionButton sw={sw} disabled={disabled} showShortcut={!isTouch()} />
        <ModelButton session={session} disabled={disabled} />
      </>
    );
  }
  return <CombinedButton session={session} perm={sw} disabled={disabled} />;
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
        title={pending ? '切り替え中…' : full}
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
          <div className="menu-head">権限モード</div>
          <PermissionSegment sw={perm} onPick={close} />
          <div className="menu-head menu-sep">モデル</div>
          <ModelItems s={s} sw={model} onPick={close} />
          {hasEffort && (
            <>
              <div className="menu-head menu-sep">エフォート</div>
              <EffortSegment s={s} sw={model} onPick={close} />
            </>
          )}
          <ContextDetail session={s} />
          <div className="menu-foot">実行中でも切り替えられます</div>
        </div>
      )}
    </div>
  );
}
