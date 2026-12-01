// モデルとエフォートの切り替え（セッションの見出しのボタンとメニュー）。
// 実行中・許可待ちのどの状態でも切り替えられる。Driver が model イベントで反映を知らせると表示が確定する。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EffortLevel } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { run, useStore } from '../lib/store.ts';
import { EFFORTS, EFFORT_LABEL, MODELS, aliasModelLabel, defaultEffortLabel, defaultModelOptionLabel, knownDefault, modelSummary, rememberDefault } from '../lib/models.ts';
import { useDismiss } from './common.tsx';
import { ContextDetail } from './ContextMeter.tsx';

/** 反映を待つ時間。これを過ぎても model が来なければ（失敗）、表示を元に戻す */
const PENDING_MS = 8000;

interface Shown {
  model: string | undefined;
  effort: EffortLevel | undefined;
}

export interface ModelSwitch {
  /** ボタンに出す値（切り替え中は頼んだ値） */
  shown: Shown;
  /** Driver が解決した実際の値（切り替え中は古いので undefined） */
  resolved: { model?: string; effort?: EffortLevel } | undefined;
  pending: boolean;
  /** 「既定」のモデルが実際に何か */
  defModel: string | undefined;
  /** 設定の既定（agentDefaults）。「既定」を選ぶと、Hub がこれに切り替える（無ければ CLI の既定） */
  configured: { model?: string; effort?: EffortLevel };
  modelItems: readonly { value: string; label: string }[];
  apply: (patch: { model?: string | null; effort?: EffortLevel | null }) => Promise<void>;
}

export function useModelSwitch(s: SessionSummary): ModelSwitch {
  const [pending, setPendingState] = useState<Shown | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setPending = useCallback((p: Shown | null) => {
    setPendingState(p);
    if (timer.current) clearTimeout(timer.current);
    timer.current = p ? setTimeout(() => setPending(null), PENDING_MS) : null;
  }, []);
  // Driver が現在の設定を知らせてきたら、待ちを解く
  useEffect(() => setPending(null), [s.model, s.effort, setPending]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  // 既定で動いているセッションから、既定のモデルが何かを覚えておく
  useEffect(() => rememberDefault(s.agent, s), [s.agent, s.model, s.effort, s.resolvedModel, s.resolvedEffort]);

  const shown: Shown = pending ?? { model: s.model, effort: s.effort };
  const resolved = pending ? undefined : { model: s.resolvedModel, effort: s.resolvedEffort };
  const defModel = !shown.model && resolved?.model ? resolved.model : knownDefault(s.agent).model;
  const configured = useStore((st) => st.info?.agentDefaults?.[s.agent]) ?? {};
  const models = MODELS[s.agent];
  // 一覧にないモデル（正式名で始めたセッションなど）も選択中として出す
  const modelItems = shown.model && !models.some((m) => m.value === shown.model) ? [...models, { value: shown.model, label: shown.model }] : models;

  const apply = async (patch: { model?: string | null; effort?: EffortLevel | null }) => {
    // 「既定」（null）は、Hub が設定の既定に置き換える
    const next: Shown = {
      model: patch.model === undefined ? shown.model : patch.model ?? configured.model,
      effort: patch.effort === undefined ? shown.effort : patch.effort ?? configured.effort,
    };
    if (next.model === shown.model && next.effort === shown.effort) return;
    setPending(next);
    const ok = await run(() => api.action(s.id, { type: 'set_model', ...patch }));
    if (!ok) setPending(null);
  };

  return { shown, resolved, pending: pending !== null, defModel, configured, modelItems, apply };
}

/** エフォートの短い表示（見出しのボタン用。既定なら解決した値、分からなければ「既定」） */
export function effortShort(sw: ModelSwitch): string {
  const e = sw.shown.effort ?? sw.resolved?.effort;
  return e ? EFFORT_LABEL[e] : '既定';
}

/** メニューの中のモデルの一覧 */
export function ModelItems({ s, sw, onPick }: { s: SessionSummary; sw: ModelSwitch; onPick: () => void }) {
  return (
    <>
      {sw.modelItems.map((m) => {
        const on = (sw.shown.model ?? '') === m.value;
        return (
          <button
            key={`m-${m.value}`}
            role="menuitemradio"
            aria-checked={on}
            className="menu-mode"
            onClick={() => {
              onPick();
              void sw.apply({ model: m.value || null });
            }}
          >
            <span className="menu-check" aria-hidden="true">{on ? '✓' : ''}</span>
            <span>{m.value === '' ? defaultModelOptionLabel(s.agent, sw.configured.model, sw.defModel) : on ? aliasModelLabel(s.agent, m.value, sw.resolved?.model) : m.label}</span>
          </button>
        );
      })}
    </>
  );
}

/** メニューの中のエフォート（横並びのボタン） */
export function EffortSegment({ s, sw, onPick }: { s: SessionSummary; sw: ModelSwitch; onPick: () => void }) {
  const defLabel = defaultEffortLabel(sw.configured.effort ?? (sw.shown.effort ? undefined : sw.resolved?.effort));
  return (
    <div className="menu-seg" role="group" aria-label="エフォート">
      {[undefined, ...EFFORTS[s.agent]].map((e) => {
        const on = sw.shown.effort === e;
        return (
          <button
            key={`e-${e ?? ''}`}
            role="menuitemradio"
            aria-checked={on}
            className={on ? 'on' : undefined}
            title={e ? undefined : defLabel}
            onClick={() => {
              onPick();
              void sw.apply({ effort: e ?? null });
            }}
          >
            {e ? EFFORT_LABEL[e] : '既定'}
          </button>
        );
      })}
    </div>
  );
}

/** 見出しの「モデル · エフォート」のボタン（iPad / Web の広いペイン）。押すとモデル・エフォート・コンテキストのメニュー */
export function ModelButton({ session: s, disabled }: { session: SessionSummary; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const sw = useModelSwitch(s);
  const full = modelSummary(s.agent, sw.shown.model, sw.shown.effort, sw.resolved);
  // 「Opus 5.5 · エフォート 高」→「Opus 5.5 · 高」（既定の印は外して短くする）
  const label = full.replace(' · エフォート ', ' · ').replace(/（既定）/g, '');
  return (
    <div className="menu-wrap" ref={ref} style={{ flex: '0 1 auto', minWidth: 0 }}>
      <button
        className="btn head-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`モデルとエフォート: ${full}${sw.pending ? '（切り替え中）' : ''}`}
        title={sw.pending ? '切り替え中…' : `モデルとエフォート: ${full}`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        style={{ opacity: sw.pending ? 0.6 : undefined }}
      >
        <span className="ellipsis">{label}</span>
        <span className="head-caret" aria-hidden="true">▼</span>
      </button>
      {open && (
        <div className="menu" role="menu" aria-label="モデルとエフォート" style={{ width: 280 }}>
          <div className="menu-head">モデル</div>
          <ModelItems s={s} sw={sw} onPick={close} />
          <div className="menu-head menu-sep">エフォート</div>
          <EffortSegment s={s} sw={sw} onPick={close} />
          <ContextDetail session={s} />
          <div className="menu-foot">実行中でも切り替えられます</div>
        </div>
      )}
    </div>
  );
}
