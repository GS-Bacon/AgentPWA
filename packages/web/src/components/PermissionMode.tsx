// 権限モードの切り替え（セッションの見出しのボタンとメニュー、入力欄での Shift+Tab の巡回）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { PERMISSION_MODES, type PermissionMode } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import { useStore } from '../lib/store.ts';
import { MODE_LABEL, MODE_NOTE, nextCycleMode } from '../lib/format.ts';
import { fullAutoAllowed } from '../lib/projects.ts';
import { confirmFullAuto, requestPermissionMode } from '../lib/sessionActions.ts';
import { useDismiss } from './common.tsx';

/** 反映を待つ時間。これを過ぎても permission_mode が来なければ（失敗）、表示を元のモードに戻す */
const PENDING_MS = 8000;

export interface PermissionSwitch {
  /** ボタンに出すモード（切り替え中は頼んだモード） */
  shown: PermissionMode;
  pending: boolean;
  fullAutoAllowed: boolean;
  pick: (mode: PermissionMode) => Promise<void>;
  /** Shift+Tab: 次のモードへ（「すべて自動」は巡回に入れない） */
  cycle: () => void;
}

export function usePermissionSwitch(s: SessionSummary): PermissionSwitch {
  const info = useStore((st) => st.info);
  const allowed = fullAutoAllowed(info, s);
  const [pending, setPending] = useState<PermissionMode | null>(null);
  const pendingRef = useRef<PermissionMode | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setP = useCallback((m: PermissionMode | null) => {
    pendingRef.current = m;
    setPending(m);
    if (timer.current) clearTimeout(timer.current);
    timer.current = m ? setTimeout(() => setP(null), PENDING_MS) : null;
  }, []);

  // Driver が現在のモードを知らせてきたら、待ちを解く
  useEffect(() => setP(null), [s.permissionMode, setP]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const pick = useCallback(
    async (mode: PermissionMode) => {
      const current = pendingRef.current ?? s.permissionMode;
      if (mode === current) return;
      if (mode === 'full_auto') {
        if (!allowed) return;
        if (!(await confirmFullAuto())) return;
      }
      setP(mode);
      const ok = await requestPermissionMode(s.id, mode);
      if (!ok && pendingRef.current === mode) setP(null);
    },
    [s.id, s.permissionMode, allowed, setP],
  );

  const cycle = useCallback(() => {
    void pick(nextCycleMode(pendingRef.current ?? s.permissionMode));
  }, [pick, s.permissionMode]);

  return { shown: pending ?? s.permissionMode, pending: pending !== null, fullAutoAllowed: allowed, pick, cycle };
}

/** 見出しのボタンに出す短い名前（スマホと狭いペイン） */
export const MODE_SHORT: Record<PermissionMode, string> = {
  ask: '確認',
  auto_edit: '編集自動',
  auto: '自動',
  plan: '計画',
  full_auto: '全自動',
};

/** 1つにまとめたメニューの中の権限モード（横並びのボタン） */
export function PermissionSegment({ sw, onPick }: { sw: PermissionSwitch; onPick: () => void }) {
  return (
    <div className="menu-seg" role="group" aria-label="権限モード">
      {PERMISSION_MODES.map((m) => {
        const blocked = m === 'full_auto' && !sw.fullAutoAllowed;
        const on = m === sw.shown;
        const note = blocked ? 'このプロジェクトでは許可されていません' : MODE_NOTE[m];
        return (
          <button
            key={m}
            role="menuitemradio"
            aria-checked={on}
            aria-label={MODE_LABEL[m]}
            disabled={blocked}
            className={[on ? 'on' : '', m === 'full_auto' && !blocked ? 'seg-attention' : ''].filter(Boolean).join(' ') || undefined}
            data-hover={note ? `${MODE_LABEL[m]}（${note}）` : MODE_LABEL[m]}
            onClick={() => {
              onPick();
              void sw.pick(m);
            }}
          >
            {MODE_SHORT[m]}
          </button>
        );
      })}
    </div>
  );
}
