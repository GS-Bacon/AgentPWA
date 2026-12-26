// 小さな共通部品
import { OutputMenu } from './Outputs.tsx';
import { copyText } from './PathMarkdown.tsx';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_LABEL, type AgentKind } from '@agentpwa/shared';
import { usageSnapshot } from '../lib/overview.ts';
import type { SessionSummary, UsageInfo } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { dismissToast, getState, run, showInfo, showToast, useStore } from '../lib/store.ts';
import { aidbDbFor } from '../lib/aidb.ts';
import { describeOf } from '../lib/aidbRefs.ts';
import { folderOf } from '../lib/projects.ts';
import { archiveSession, deleteSession, setLater, setPinned, setUnread, unarchiveSession } from '../lib/sessionActions.ts';
import { askText, useTextPrompt } from '../lib/textPrompt.ts';
import { elapsed, resetLabel, statusView } from '../lib/format.ts';
import { AgentIcon, IconBack, IconClock, IconMore, IconPin } from './Icons.tsx';
import { HoverCard, HoverCardHost } from './HoverCard.tsx';
import { useDialog } from './useDialog.ts';

export function StatusLabel({ s, withTime, now }: { s: SessionSummary; withTime?: boolean; now?: number }) {
  const v = statusView(s);
  return (
    <span className={`st ${v.cls}`}>
      ● {v.label}
      {withTime && s.rank <= 3 ? ` ${elapsed(s.statusSince, now)}` : ''}
    </span>
  );
}

/** 見出しの状態（色の点と経過時間だけ。状態の名前は title と読み上げで伝える） */
export function StatusDot({ s, now }: { s: SessionSummary; now?: number }) {
  const v = statusView(s);
  const time = s.rank <= 3 ? elapsed(s.statusSince, now) : '';
  const text = time ? `${v.label} ${time}` : v.label;
  return (
    <span className={`st st-dot ${v.cls}`} data-hover={text} aria-label={text} role="img">
      ●{time && <span className="st-time">{time}</span>}
    </span>
  );
}

/** 「すべて自動」のセッションの印（一覧の行とペインのヘッダー） */
export function AutoWarn({ s }: { s: Pick<SessionSummary, 'permissionMode'> }) {
  if (s.permissionMode !== 'full_auto') return null;
  return (
    <span className="auto-warn" data-hover="権限モード: すべて自動（確認せずに実行します）">
      ⚠ 自動
    </span>
  );
}

// ---- メニュー ----

export interface MenuItem {
  label: string;
  onClick: () => void;
  /** 文字をエラー色にする（削除・停止） */
  danger?: boolean;
}

/** ピン止め・未読・後で読むの切り替え（アーカイブ済みには出さない） */
function toggleItems(s: SessionSummary): MenuItem[] {
  return [
    s.pinned ? { label: 'ピン止めを外す', onClick: () => void setPinned(s.id, false) } : { label: 'ピン止め', onClick: () => void setPinned(s.id, true) },
    s.unread ? { label: '既読にする', onClick: () => void setUnread(s.id, false) } : { label: '未読にする', onClick: () => void setUnread(s.id, true) },
    s.laterSince ? { label: '後で読むから外す', onClick: () => void setLater(s.id, false) } : { label: '後で読むに追加', onClick: () => void setLater(s.id, true) },
  ];
}

/** アーカイブ（解除）と削除 */
function closeItems(s: SessionSummary): MenuItem[] {
  if (s.projectClosed) return [{ label: '削除', onClick: () => void deleteSession(s.id), danger: true }];
  return [
    s.archived ? { label: 'アーカイブを解除', onClick: () => void unarchiveSession(s.id) } : { label: 'アーカイブ', onClick: () => void archiveSession(s.id) },
    { label: '削除', onClick: () => void deleteSession(s.id), danger: true },
  ];
}

async function chooseJob(s: SessionSummary) {
  const jobs = await run(() => api.sessionJobs(s.id));
  if (!jobs) return;
  if (!jobs.length) return showInfo('このプロジェクトには選べる案件がありません');
  const job = await askText({
    title: '案件を設定', label: '案件', confirmLabel: '設定',
    body: [s.title, '一度設定すると別の案件には変更できません。'],
    choices: jobs.map(({ name, description }) => ({ value: name, label: [name, description].filter(Boolean).join(' ') })),
  });
  if (job) await run(() => api.assignJob(s.id, job));
}

/** セッションの操作（ペインのヘッダーの「⋯」と、一覧の行の右クリック・長押しで共通） */
export function sessionMenuItems(s: SessionSummary): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: '名前を変更',
      onClick: () => {
        void askText({ title: '名前を変更', label: 'セッションの名前', initial: s.title, confirmLabel: '変更' }).then((t) => {
          if (t && t !== s.title) void run(() => api.update(s.id, { title: t }));
        });
      },
    },
    {
      label: 'セッションIDをコピー',
      onClick: async () => {
        if (await copyText(s.id)) showInfo('セッションIDをコピーしました');
        else showToast('セッションIDをコピーできませんでした');
      },
    },
  ];
  if (!s.archived) {
    const info = getState().info;
    if (info && !s.job && !s.empty && !s.projectClosed) {
      const db = aidbDbFor(info, s.cwd);
      const schema = db ? describeOf(db) : undefined;
      if (folderOf(info, s.cwd, s.agent)?.tags?.length || (db && (!schema || schema.collections.some(c => c.fields.job?.options?.length)))) {
        items.push({ label: '案件を設定', onClick: () => void chooseJob(s) });
      }
    }
    items.push(
      ...toggleItems(s),
      s.live
        ? { label: '停止', onClick: () => void run(() => api.stop(s.id)), danger: true }
        : { label: s.resumable ? '再開' : '起動', onClick: () => void run(() => api.resume(s.id)) },
    );
  }
  items.push(...closeItems(s));
  return items;
}

/** iPhone の一覧の行を左にスワイプしたときのボタン。文言はメニューと同じにする */
export function sessionSwipeItems(s: SessionSummary): MenuItem[] {
  return s.archived ? closeItems(s) : [...toggleItems(s), ...closeItems(s)];
}

function MenuButtons({ items, close }: { items: MenuItem[]; close: () => void }) {
  return (
    <>
      {items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          className={it.danger ? 'danger' : undefined}
          onClick={() => {
            close();
            it.onClick();
          }}
        >
          {it.label}
        </button>
      ))}
    </>
  );
}

/** 外側を押す・Esc で閉じる */
export function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, ref, close]);
}

export interface SessionMenuHandle {
  openAt(x: number, y: number): void;
}

export function SessionMenu({
  ref,
  s,
  extra,
  size = 36,
  head,
  top,
}: {
  ref?: React.Ref<SessionMenuHandle>;
  s: SessionSummary;
  extra?: MenuItem[];
  size?: number;
  head?: React.ReactNode;
  /** 項目の上に置く切り替え（ペインでは権限モード・モデル・エフォート）。close で閉じる */
  top?: (close: () => void) => React.ReactNode;
}) {
  const [anchor, setAnchor] = useState<'button' | { x: number; y: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  useImperativeHandle(ref, () => ({ openAt: (x, y) => setAnchor({ x, y }) }), []);
  useDismiss(anchor === 'button', wrap, close);
  // 分割したペインの端でメニューが画面外に出る場合は、右クリックと同じ位置補正を使う。
  useLayoutEffect(() => {
    if (anchor !== 'button' || !wrap.current?.closest('.pane-session')) return;
    const menu = wrap.current.querySelector('[role="menu"]');
    if (!menu) return;
    const { left, top, bottom } = menu.getBoundingClientRect();
    if (left < 0 || bottom > window.innerHeight) setAnchor({ x: left, y: top });
  }, [anchor]);
  const items = anchor ? [...(extra ?? []), ...sessionMenuItems(s)] : [];
  const controls = anchor && (
    <>
      {head && <div className="menu-info">{head}</div>}
      <OutputMenu s={s} close={close} />
      {top?.(close)}
    </>
  );
  return (
    <div className="menu-wrap" ref={wrap} style={{ flex: 'none' }}>
      <button className="btn btn-ghost btn-icon" aria-label="メニュー" aria-haspopup="menu" aria-expanded={!!anchor} onClick={() => setAnchor(anchor ? null : 'button')} style={{ width: size, height: size }}>
        <IconMore size={size < 32 ? 16 : undefined} />
      </button>
      {anchor === 'button' ? (
        <div className="menu menu-wide" role="menu">
          {controls}
          <MenuButtons items={items} close={close} />
        </div>
      ) : anchor && createPortal(
        <ContextMenu {...anchor} top={controls} items={items} onClose={close} />,
        document.body,
      )}
    </div>
  );
}

/** 右クリック・長押しで出すメニュー（押した位置に出し、画面からはみ出さないようにずらす） */
export function ContextMenu({ x, y, top, items, onClose }: { x: number; y: number; top?: React.ReactNode; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useDismiss(true, ref, onClose);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      setPos({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
    };
    place();
    el.querySelector('button')?.focus({ preventScroll: true });
    // 開いたあとにモデル一覧が届いて高さが変わっても、画面内に収める。
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [x, y]);
  useEffect(() => {
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);
  return (
    <div ref={ref} className={top ? 'menu menu-fixed menu-wide' : 'menu menu-fixed'} role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {top}
      <MenuButtons items={items} close={onClose} />
    </div>
  );
}

/**
 * タッチの長押し（iPad）。押したまま動かさずに一定時間たったら onLongPress を呼び、そのあとの click は捨てる。
 * マウスは右クリック（onContextMenu）で扱う。
 */
export function useLongPress(onLongPress: (x: number, y: number) => void, ms = 450) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef({ x: 0, y: 0 });
  const fired = useRef(false);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      fired.current = false;
      if (e.pointerType !== 'touch') return;
      start.current = { x: e.clientX, y: e.clientY };
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        fired.current = true;
        onLongPress(start.current.x, start.current.y);
      }, ms);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (timer.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (e: React.MouseEvent) => {
      if (fired.current) {
        fired.current = false;
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}

// ---- 一覧の件数の制限（「さらに表示」） ----

/** 一覧の初期件数の既定値と、「さらに表示」で増やす件数 */
export const LIST_PAGE = 10;

/**
 * 長い一覧を LIST_PAGE 件ずつ出す。keep が true の行（ピン止め・あなたの番・実行中など）は、件数に関係なく出す。
 * initialHistoryLimit を指定した一覧では、keep の行を除いた履歴だけを数える。
 * 何件まで出すかは画面を開いている間だけ覚える。
 */
export function useShowMore<T>(list: T[], keep: (x: T) => boolean = () => false, initialHistoryLimit?: number) {
  const [limit, setLimit] = useState(initialHistoryLimit ?? LIST_PAGE);
  let historyCount = 0;
  const shown = initialHistoryLimit === undefined
    ? list.filter((x, i) => i < limit || keep(x))
    : list.filter(x => keep(x) || historyCount++ < limit);
  return { shown, rest: list.length - shown.length, more: () => setLimit((n) => n + LIST_PAGE) };
}

export function ShowMoreButton({ rest, onClick, className = 'show-more' }: { rest: number; onClick: () => void; className?: string }) {
  if (rest <= 0) return null;
  return (
    <button className={className} onClick={onClick}>
      さらに表示（残り {rest} 件）
    </button>
  );
}

/** ピン止めと「後で読む」の印（一覧の行） */
export function PinMark({ s }: { s: Pick<SessionSummary, 'pinned' | 'laterSince'> }) {
  return (
    <>
      {s.laterSince && (
        <span className="pin-mark" role="img" data-hover="後で読む" aria-label="後で読む">
          <IconClock size={12} />
        </span>
      )}
      {s.pinned && (
        <span className="pin-mark" role="img" data-hover="ピン止め" aria-label="ピン止め">
          <IconPin size={12} />
        </span>
      )}
    </>
  );
}

// ---- その他 ----

/** バーのメモリの数。5時間枠は1時間ごと（5）、週間枠は1日ごと（7）。分からなければ付けない。 */
function usageTicks(u: UsageInfo): number {
  const m = u.windowMinutes;
  if (m !== undefined) {
    if (m >= 2 * 24 * 60 && m % (24 * 60) === 0) return m / (24 * 60);
    if (m >= 120 && m % 60 === 0) return m / 60;
    return 0;
  }
  // windowMinutes を送らない Driver 向けに、ラベルから推し量る
  if (/週|week/i.test(u.label)) return 7;
  if (/5\s*時間|5h|five/i.test(u.label)) return 5;
  return 0;
}

/** 使用率に応じた色（Primer の段で変える）。50% 未満は青、75% 未満は黄、90% 未満は橙、それ以上は赤 */
export function usageColor(percent: number): string {
  if (percent < 50) return 'var(--link)';
  if (percent < 75) return 'var(--attention)';
  if (percent < 90) return 'var(--severe)';
  return 'var(--danger)';
}

/** 棒の中で使用率に添える期間。判別できない枠は元の名前を左に残す。 */
export function usageSuffix(u: UsageInfo): string {
  const m = u.windowMinutes;
  if (m === 300 || (m === undefined && /5\s*時間|5h|five/i.test(u.label))) return '/5h';
  if (m === 10080 || (m === undefined && /週|week|^1w$/i.test(u.label))) return '/w';
  return '';
}

/** 使用率は棒の内側、リセットの詳細はホバーまたはタップで確認できる。 */
export function UsageCompact({ agent, usage, now }: { agent: AgentKind; usage: UsageInfo[]; now?: number }) {
  const sessions = useStore(s => s.sessions);
  const [touch, setTouch] = useState<DOMRect | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!touch) return;
    const close = () => setTouch(null);
    const timer = setTimeout(close, 6000);
    document.addEventListener('pointerdown', close);
    document.addEventListener('scroll', close, true);
    return () => { clearTimeout(timer); document.removeEventListener('pointerdown', close); document.removeEventListener('scroll', close, true); };
  }, [touch]);
  if (!usage.length) return null;
  const own = Object.values(sessions).filter(s => !s.archived && s.agent === agent);
  const running = own.filter(s => s.status === 'running').length;
  const rows = usage.map(raw => usageSnapshot(raw, now ?? Date.now()));
  const detail = [AGENT_LABEL[agent] + '　作業中 ' + running + '　確認待ち ' + own.filter(s => s.rank <= 3).length,
    ...rows.map(u => [u.label, u.percent === undefined ? '不明' : '残り ' + Math.max(0, 100 - Math.round(u.percent)) + '%', resetLabel(u.resetsAt, now)?.full].filter(Boolean).join(' · '))].join('\n');
  return <>
    <button className="usage-compact" ref={ref} data-hover={detail} aria-label={detail}
      onPointerUp={e => { if (e.pointerType === 'touch') setTouch(e.currentTarget.getBoundingClientRect()); }}>
      <span className="usage-owner"><span><AgentIcon agent={agent} size={11}/> {AGENT_LABEL[agent]}</span>
        <span><span className="st-running">●</span> {running}</span></span>
      <span className="usage-lines">{rows.map((u,i) => {
        const [left, date] = (resetLabel(u.resetsAt, now)?.short ?? '').replace(/^あと/, '').split(' · ');
        const suffix = usageSuffix(u);
        return <span className="usage-line" key={i}>
          {!suffix && <span className="ellipsis">{u.label}</span>}
          <span className="usage-fill"><span style={{width: Math.min(100, u.percent ?? 0) + '%', background: usageColor(u.percent ?? 0)}}/>
            <b>{u.percent === undefined ? '—' : Math.round(u.percent)}{suffix}</b></span>
          <span className="usage-left">{u.expired ? '更新待ち' : left}</span>
          <span className="usage-date">{date}</span>
        </span>;
      })}</span>
    </button>
    {touch && <HoverCard anchor={touch}><div className="hover-card-text">{detail}</div></HoverCard>}
  </>;
}

export function UsageBar({ usage }: { usage: UsageInfo }) {
  const ticks = usageTicks(usage);
  const percent = usage.percent ?? 0;
  return (
    <div className="usage-bar">
      <div style={{ width: `${Math.min(100, percent)}%`, background: usageColor(percent) }} />
      {Array.from({ length: Math.max(0, ticks - 1) }, (_, i) => (
        <span key={i} className="usage-tick" style={{ left: `${((i + 1) * 100) / ticks}%` }} />
      ))}
    </div>
  );
}

export function UsageBars({ usage, now }: { usage: UsageInfo[]; now?: number }) {
  if (usage.length === 0) return null;
  return (
    <div className="usage">
      {usage.map((raw) => {
        const u = usageSnapshot(raw, now ?? Date.now());
        const p = u.percent ?? 0;
        const color = usageColor(p);
        return (
          <div key={u.label} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div className="usage-row">
              <span>
                {u.label}
                {u.expired ? ' · 更新待ち' : u.resetsAt && <span className="muted"> · {resetLabel(u.resetsAt, now)?.full}</span>}
                <small className="muted" style={{ display: 'block' }}>{u.receivedAt ? '受信 ' + new Date(u.receivedAt).toLocaleString() : '受信時刻不明'}</small>
              </span>
              <span style={{ color: u.percent !== undefined ? color : 'var(--fg)' }}>{u.percent !== undefined ? `${u.percent}%` : '—'}</span>
            </div>
            <UsageBar usage={u} />
          </div>
        );
      })}
    </div>
  );
}

export function ConnState() {
  const connected = useStore((s) => s.connected);
  if (connected) return null;
  return <span className="conn conn-off">● Hub に接続していません</span>;
}

/** 画面下の通知。「元に戻す」などのボタンを添えられる */
export function Toast() {
  const toast = useStore((s) => s.toast);
  if (!toast) return null;
  const action = toast.action;
  return (
    <div role="status" className={`toast${toast.tone === 'error' ? ' toast-error' : ''}`}>
      <span style={{ minWidth: 0 }}>{toast.text}</span>
      {action && (
        <button
          className="btn-link"
          style={{ flex: 'none' }}
          onClick={() => {
            dismissToast();
            action.run();
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

/** 確認ダイアログ（askConfirm）・文字入力ダイアログ（askText）・マウスオーバーの枠をまとめて出す */
export function ConfirmHost() {
  return (
    <>
      <ConfirmDialog />
      <TextDialog />
      <HoverCardHost />
    </>
  );
}

/** 文字を1行入れてもらうダイアログ（askText で出す。window.prompt の代わり） */
function TextDialog() {
  const p = useTextPrompt();
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const dialog = useDialog(p ? () => p.resolve(null) : undefined);
  useEffect(() => {
    if (!p) return;
    setValue(p.initial ?? '');
    // 出したらすぐ打てるように、入力欄に移して中身を選んでおく
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [p]);
  if (!p) return null;
  return (
    <div ref={dialog} className="overlay" style={{ zIndex: 70 }} onMouseDown={(e) => e.target === e.currentTarget && p.resolve(null)}>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="text-prompt-title"
        style={{ width: 'min(420px, 100%)' }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!p.requiredValue || p.requiredValue === value) p.resolve(value);
        }}
      >
        <div className="dialog-head" style={{ padding: '12px 16px' }}>
          <h2 id="text-prompt-title" className="ellipsis">{p.title}</h2>
        </div>
        <div className="dialog-body" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {p.body?.map((line, i) => <p key={i} style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{line}</p>)}
          <label htmlFor="text-prompt-input" className="muted" style={{ fontSize: 12 }}>
            {p.label}
          </label>
          {p.choices ? (
            <select id="text-prompt-input" className="input" value={value} required autoFocus onChange={e => setValue(e.target.value)}>
              <option value="" disabled>選択してください</option>
              {p.choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          ) : (
            <input id="text-prompt-input" ref={inputRef} className="input" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" />
          )}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={() => p.resolve(null)}>
            キャンセル
          </button>
          <button type="submit" className={p.requiredValue ? 'btn btn-danger' : 'btn btn-primary'} disabled={p.requiredValue ? value !== p.requiredValue : !value.trim()}>
            {p.confirmLabel ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** 確認ダイアログ（askConfirm で出す）。削除などの確定ボタンはエラー色の文字にする */
function ConfirmDialog() {
  const c = useStore((s) => s.confirm);
  const dialog = useDialog(c ? () => c.resolve(false) : undefined);
  if (!c) return null;
  return (
    <div className="overlay" style={{ zIndex: 70 }} onMouseDown={(e) => e.target === e.currentTarget && c.resolve(false)}>
      <div ref={dialog} className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" style={{ width: 'min(420px, 100%)' }}>
        <div className="dialog-head" style={{ padding: '12px 16px' }}>
          <h2 id="confirm-title" className="ellipsis">{c.title}</h2>
        </div>
        <div className="dialog-body" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {c.body.map((t) => (
            <p key={t} style={{ fontSize: 14 }}>{t}</p>
          ))}
        </div>
        <div className="dialog-foot">
          <button className="btn" onClick={() => c.resolve(false)}>
            キャンセル
          </button>
          <button className={`btn ${c.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => c.resolve(true)}>
            {c.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 戻るボタン（iPhone の画面の左上）。ふだんは 30px 角（見出しの高さに合わせる）、large は 44px 角 */
export function BackButton({ onClick, label = '戻る', large }: { onClick: () => void; label?: string; large?: boolean }) {
  return (
    <button className={`btn btn-ghost btn-back${large ? ' btn-back-lg' : ''}`} onClick={onClick} aria-label={label}>
      <IconBack size={large ? 20 : 18} />
    </button>
  );
}

/** 一覧が空のときの表示（iPhone と PC で同じ文言・同じ形にする）。action を渡すとボタンを添える。large は iPhone 向けにボタンを 44px にする */
export function EmptyState({ text, action, inline, large }: { text: string; action?: { label: string; onClick: () => void }; inline?: boolean; large?: boolean }) {
  return (
    <div className={inline ? 'empty empty-inline' : 'empty'}>
      <span>{text}</span>
      {action && (
        <button className={`btn btn-primary${large ? ' btn-lg' : ''}`} onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/** 「アーカイブ（件数）」の開け閉め。large は iPhone 向けに行の高さを 44px にする */
export function ArchiveToggle({ open, count, onToggle, large, label = 'アーカイブ済み' }: { open: boolean; count: number; onToggle: () => void; large?: boolean; label?: string }) {
  return (
    <button className={`archive-head${large ? ' archive-head-lg' : ''}`} aria-expanded={open} onClick={onToggle}>
      <span className={`disclosure${open ? ' open' : ''}`} aria-hidden="true">
        ▸
      </span>
      {label}（{count}）
    </button>
  );
}

/**
 * role="button" の div などで Enter・Space を押したときにも動かす（onKeyDown に渡す）。
 * 中のボタンや入力欄から来たキーは、それぞれの操作に任せる。
 */
export function activateOnKey(run: () => void) {
  return (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      run();
    }
  };
}

export function agentTitle(agent: AgentKind): string {
  return AGENT_LABEL[agent];
}
