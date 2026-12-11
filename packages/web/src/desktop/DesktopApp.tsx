// iPad / Web: 左の一覧と、何枚でも並べられるペイン。
// 並べ方は VS Code のエディターグループと同じ操作: ペインの見出しをドラッグして、ほかのペインの上下左右の端に落とすと分割、
// 中央に落とすと入れ替え。境界をドラッグして大きさを変え、境界のダブルクリックで均等にする。
// 画面に収まらないときは横スクロール（iPad は横スワイプ）で表示する。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import type { SessionSummary } from '@agentpwa/hub/api';
import { discardIfEmpty, getState, isUnreadOrWaiting, needsAnswer, onSessionCreatedByAgent, onSessionsClosed, onViewRequest, run, sortedSessions, useStore } from '../lib/store.ts';
import { isRunning, projectHeadStyle } from '../lib/format.ts';
import { isFolder, projectKey, useProjectColor, type ProjectRef } from '../lib/projects.ts';
import type { ArchiveSectionProps } from '../App.tsx';
import { DRAG_TYPE, Rail, Sidebar } from './Sidebar.tsx';
import { ViewerBridges } from '../components/ViewerBridges.tsx';
import { setFocusedSessionGetter } from '../lib/viewerDirect.ts';
import {
  addPane,
  closePane,
  dropSession,
  equalizeCols,
  equalizeRows,
  focusPaneStep,
  isEmptyPane,
  movePane,
  movePaneStep,
  openSessionInNewPane,
  openTodo,
  openTodoRef,
  openViewer,
  popOutViewer,
  restorePopped,
  dismissPopped,
  type PoppedView,
  resizeWeights,
  setPaneSession,
  useLayout,
  zoneAt,
  type DropZone,
  type LayoutState,
  type Pane,
} from '../lib/layout.ts';
import { decide, useNow } from '../components/Requests.tsx';
import { AutoWarn, ConnState, SessionMenu, StatusDot, StatusLabel } from '../components/common.tsx';
import { MenuControls } from '../components/SessionControls.tsx';
import { PaneHeadInfo } from './PaneHeadInfo.tsx';
import { ContextLine } from '../components/ContextMeter.tsx';
import { SessionView } from '../components/SessionView.tsx';
import { NewSessionForm, startSessionIn } from '../components/NewSession.tsx';
import { FileViewer, Settings, TodoPane, TodoRefPane } from '../components/lazy.tsx';
import { onOpenRef } from '../lib/aidbRefs.ts';
import { onPushOpen, parseSessionUrl, parseTodoUrl } from '../lib/push.ts';
import { requestTodoFocus } from '../lib/store.ts';
import { displayPath, isViewUrl, onOpenFile, viewUrlLabel } from '../lib/viewer.ts';
import { keepTypingFocus } from '../lib/focus.ts';
import { expectLanding, paneRect, playLandings } from './paneMotion.ts';
import { getPaneDrag, setPaneDrag, usePaneDrag } from './paneDrag.ts';
import { setLater, setUnread } from '../lib/sessionActions.ts';
import { actionOf, comboLabel, useShortcuts, type ShortcutAction } from '../lib/shortcuts.ts';
import { ShortcutList } from '../components/ShortcutList.tsx';
import { AgentIcon, IconClock, IconClose, IconMaximize, IconPlus, IconSidebar } from '../components/Icons.tsx';

/** ペインを動かすドラッグのデータの種類 */
const PANE_DRAG_TYPE = 'application/x-agentpwa-pane';
/** ドラッグ中のペイン（dragover の間は dataTransfer の中身を読めないため、ここに持つ） */
let draggingPane: string | null = null;

/** ドロップ先の重ね表示の位置 */
// 分割後のペインの形が分かるように、ペインの縁から少し内側に、新しいペインが入る半分を四角で示す
// 範囲が変わるときに VS Code と同じく滑らかに動かせるよう、どの範囲も left / top / width / height で表す（styles.css の .drop-overlay）
const G = 4;
const HALF = `calc(50% - ${G * 1.5}px)`;
const FAR = `calc(50% + ${G / 2}px)`;
const FULL = `calc(100% - ${G * 2}px)`;
const ZONE_STYLE: Record<DropZone, React.CSSProperties> = {
  left: { left: G, top: G, width: HALF, height: FULL },
  right: { left: FAR, top: G, width: HALF, height: FULL },
  top: { left: G, top: G, width: FULL, height: HALF },
  bottom: { left: G, top: FAR, width: FULL, height: HALF },
  center: { left: G, top: G, width: FULL, height: FULL },
};
/** 分割したときに、元のペインが残る側（新しいペインの反対側）。中央のときは出さない */
const REST_ZONE: Record<DropZone, DropZone> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top', center: 'center' };
const ZONE_LABEL: Record<Exclude<DropZone, 'center'>, string> = { left: '左に分割', right: '右に分割', top: '上に分割', bottom: '下に分割' };

// ドラッグ中は、ビュワーの iframe などがドラッグを横取りしないように、body に印を付ける（styles.css の body.dragging）
if (typeof document !== 'undefined') {
  const on = () => document.body.classList.add('dragging');
  const off = () => document.body.classList.remove('dragging');
  document.addEventListener('dragstart', on);
  document.addEventListener('dragend', off);
  document.addEventListener('drop', off);
  // 掴んだ要素が移動して dragend が届かなかったときの保険（ドラッグ中は mousemove が来ない）
  document.addEventListener('mousemove', off);
}

// ---- 入力欄へのフォーカス ----

/**
 * 最後の操作の種類。マウスとキーボードで選んだときだけ入力欄へ移す
 * （タッチで移すと、iPad で画面のキーボードが出てしまうため）
 */
let lastInput: 'mouse' | 'key' | 'touch' | '' = '';
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => (lastInput = e.pointerType === 'mouse' ? 'mouse' : 'touch'), true);
  window.addEventListener('keydown', () => (lastInput = 'key'), true);
}
const canAutoFocus = () => lastInput === 'mouse' || lastInput === 'key';

/**
 * ペインの入力欄へカーソルを移す。許可・質問のカードが出ているセッション（force でないとき）と、入力欄の無いペインは、
 * ペインそのものへ移す（Enter の許可が効くように。また、前のペインの入力欄に打ち続けてしまわないように）
 */
function focusPaneInput(paneId: string, force = false, tries = 10): void {
  const sec = document.querySelector<HTMLElement>(`section[data-pane="${paneId}"]`);
  if (!sec) {
    if (tries > 0) requestAnimationFrame(() => focusPaneInput(paneId, force, tries - 1));
    return;
  }
  const input = sec.querySelector<HTMLTextAreaElement>('textarea[id^="c-"]');
  const sid = input?.id.slice(2);
  const asking = !force && needsAnswer(sid ? getState().sessions[sid] : undefined);
  if (input && !input.disabled && !asking) {
    if (document.activeElement !== input) input.focus({ preventScroll: true });
    return;
  }
  if (!sec.contains(document.activeElement)) sec.focus({ preventScroll: true });
}

/** ペインの中をクリックしたとき、入力欄へ移さない場所（ボタン・リンク・入力・メニューなど） */
const NO_AUTOFOCUS = 'button, a, input, textarea, select, label, summary, iframe, [contenteditable="true"], [role="menu"], [role="dialog"], [role="separator"]';

// ---- ペイン ----

/** ペインが表示しているセッション（ビュワー・Todo の詳細のペインは、開いた元のセッション） */
function paneSession(p: Pane): string | null {
  return p.sessionId ?? p.view?.sessionId ?? p.todoRef?.sessionId ?? null;
}

/** ドラッグ中の説明に出す、ペインの番号と名前（番号は見出しの左の数字と同じ） */
function paneTitle(p: Pane | undefined, sessions: Record<string, SessionSummary>, panes: Pane[]): string {
  if (!p) return '';
  const name = p.todo ? `Todo（${p.todo.db}）` : p.todoRef ? p.todoRef.id : p.view && isViewUrl(p.view.path) ? viewUrlLabel(p.view.path) : p.view ? p.view.path.split(/[\\/]/).pop() || p.view.path : (p.sessionId && sessions[p.sessionId]?.title) || '空のペイン';
  return `ペイン${panes.indexOf(p) + 1}「${name}」`;
}

/**
 * 別タブに出して閉じたビュワーを、ペインに戻すボタン（docs/architecture.md の 5.1）。セッションのペインの入力欄の上に出す。
 * 押すと閉じる前の位置に戻す。× はボタンだけを消す
 */
function PoppedStrip({ popped, cwd, onRestore, onDismiss }: { popped: PoppedView; cwd: string; onRestore: () => void; onDismiss: () => void }) {
  const name = isViewUrl(popped.path) ? viewUrlLabel(popped.path) : displayPath(popped.path, cwd);
  return (
    <div className="popped-strip">
      <span className="popped-label">別タブで表示中</span>
      <button className="btn popped-chip" onClick={onRestore} data-hover="ビュワーのペインに戻す">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="1" />
          <path d="M14 4v16" />
        </svg>
        <span className="ellipsis mono">{name} をペインに戻す</span>
      </button>
      <span style={{ flex: '1 1 auto' }} />
      <button className="btn btn-ghost popped-x" aria-label="ペインに戻すボタンを消す" data-hover="消す" onClick={onDismiss}>
        <IconClose size={12} />
      </button>
    </div>
  );
}

function PaneView({
  pane,
  index,
  layout,
  update,
  maximized,
  setMaximized,
  pickUpdate,
  closeKeepUnread,
}: {
  pane: Pane;
  index: number;
  layout: LayoutState;
  update: (fn: (s: LayoutState) => LayoutState) => void;
  maximized: boolean;
  setMaximized: (id: string | null) => void;
  /** ユーザーが選んだ操作（選んだ後に入力欄へ移す） */
  pickUpdate: (fn: (s: LayoutState) => LayoutState) => void;
  /** このペインを閉じ、セッションを未読にする */
  closeKeepUnread: (paneId: string) => void;
}) {
  const s = useStore((st) => (pane.sessionId ? st.sessions[pane.sessionId] : undefined));
  const sessions = useStore((st) => st.sessions);
  const color = useProjectColor(s);
  const now = useNow();
  const [zone, setZone] = useState<DropZone | null>(null);
  const [dragKind, setDragKind] = useState<'pane' | 'session'>('pane');
  // ドラッグを取りやめたときや、ほかの場所に落としたときに、重ね表示を消す
  useEffect(() => {
    if (!zone) return;
    const clear = () => setZone(null);
    document.addEventListener('dragend', clear);
    document.addEventListener('drop', clear);
    return () => {
      document.removeEventListener('dragend', clear);
      document.removeEventListener('drop', clear);
    };
  }, [zone]);
  const focused = layout.focused === pane.id;
  // 別タブに出して閉じた、このセッションのビュワー（「ペインに戻す」）
  const popped = s ? layout.popped?.find((x) => x.sessionId === s.id) : undefined;
  // ペインを閉じて自動でフォーカスが移っただけのペイン（触るまで既読にしない）
  const passive = focused && layout.passiveFocus === pane.id;
  const focusPane = (e: React.SyntheticEvent) => {
    // 閉じるボタンを押しただけでは、そのペインにフォーカスを移さない（閉じる前に既読になるのを防ぐ）
    if ((e.target as HTMLElement).closest?.('[data-close-pane]')) return;
    if (!focused || passive) update((l) => ({ ...l, focused: pane.id }));
  };
  const waiting = needsAnswer(s);
  // ペインが2枚以上見えているときは、フォーカスのあるペインを青い枠で囲み、ほかのペインの中身を少し暗くする（見出しは暗くしない）
  const focusCls = layout.panes.length > 1 && !maximized ? (focused ? ' pane-focused' : ' pane-dim') : '';
  const tag = (
    <span className={`pane-tag${focusCls === ' pane-focused' ? ' pane-tag-on' : ''}`} style={focused && !focusCls ? { borderColor: 'var(--link)', color: 'var(--fg)' } : undefined}>
      {index + 1}
    </span>
  );
  // ペインの中（ボタンや入力の外）をマウスでクリックしたら、入力欄へ移す。文字を選んだとき・ダブルクリックでは移さない
  const onPaneClick = (e: React.MouseEvent) => {
    if (lastInput !== 'mouse' || e.detail > 1) return;
    if ((e.target as HTMLElement).closest?.(NO_AUTOFOCUS)) return;
    if (window.getSelection()?.toString()) return;
    focusPaneInput(pane.id);
  };

  // 見出しをドラッグしてペインを動かす
  const onHeadDragStart = (e: React.DragEvent) => {
    // 見出しの中のボタンやメニューからのドラッグは扱わない
    if ((e.target as HTMLElement).closest?.('button, [role="menu"]')) {
      e.preventDefault();
      return;
    }
    draggingPane = pane.id;
    e.dataTransfer.setData(PANE_DRAG_TYPE, pane.id);
    e.dataTransfer.effectAllowed = 'move';
    // dragstart の中で画面を書き換えると Chrome はドラッグを取りやめることがあるので、次の順番で印を付ける
    const id = pane.id;
    setTimeout(() => {
      if (draggingPane === id) setPaneDrag({ source: id, target: null, zone: null });
    }, 0);
  };
  const onHeadDragEnd = () => {
    draggingPane = null;
    setPaneDrag(null);
  };

  // ペインのドラッグと、一覧からのセッションのドラッグを受け付ける
  const dropTarget = {
    onDragOver: (e: React.DragEvent) => {
      const types = e.dataTransfer.types;
      const isPane = types.includes(PANE_DRAG_TYPE);
      if (!isPane && !types.includes(DRAG_TYPE)) return;
      if (isPane && draggingPane === pane.id) {
        setZone(null);
        setPaneDrag({ source: pane.id, target: null, zone: null });
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = isPane ? 'move' : 'copy';
      const z = zoneAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
      if (z !== zone) setZone(z);
      // 掴んだペインの側にも、落とすとどうなるかを出す
      if (isPane && draggingPane) setPaneDrag({ source: draggingPane, target: pane.id, zone: z });
      const kind = isPane ? 'pane' : 'session';
      if (kind !== dragKind) setDragKind(kind);
    },
    onDragLeave: (e: React.DragEvent) => {
      // Safari などは relatedTarget が空のことがあるので、ポインターがペインの外に出たかを位置で見る
      // （中の要素をまたぐたびに消えると、重ね表示がちらつく）
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) {
        setZone(null);
        const d = getPaneDrag();
        if (d?.target === pane.id) setPaneDrag({ ...d, target: null, zone: null });
      }
    },
    onDrop: (e: React.DragEvent) => {
      const z = zone ?? zoneAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
      setZone(null);
      setPaneDrag(null);
      const paneId = e.dataTransfer.getData(PANE_DRAG_TYPE);
      const sessionId = e.dataTransfer.getData(DRAG_TYPE);
      if (!paneId && !sessionId) return;
      e.preventDefault();
      // 動いた・増えたペインが分かるように、ドロップの枠を新しい位置まで飛ばす（paneMotion.ts）
      const here = e.currentTarget.getBoundingClientRect();
      const overlay = e.currentTarget.querySelector('.drop-overlay')?.getBoundingClientRect() ?? here;
      if (paneId && z === 'center') {
        // 入れ替え: 2枚がそれぞれ相手の位置へ動く
        expectLanding(() => paneId, paneRect(paneId));
        expectLanding(() => pane.id, here);
      } else if (paneId) expectLanding(() => paneId, overlay);
      else if (z === 'center') expectLanding(() => pane.id, null);
      else expectLanding((l) => l.panes.find((p) => p.sessionId === sessionId)?.id, overlay);
      setMaximized(null);
      if (paneId) update((l) => movePane(l, paneId, pane.id, z));
      else update((l) => dropSession(l, sessionId, pane.id, z));
    },
  };
  // ドロップすると何が起きるかを、落とす前に範囲と文字で示す（VS Code と同じく、分割なら新しいペインが入る半分を塗り、
  // 範囲が変わるときは四角が滑らかに動く）。掴んだペインの名前も出して、どのペインがここに来るかを分かるようにする
  const drag = usePaneDrag();
  const srcTitle = dragKind === 'pane' && drag ? paneTitle(layout.panes.find((p) => p.id === drag.source), sessions, layout.panes) : '';
  const dropOverlay = zone && (
    <>
      <div aria-hidden className="drop-rest" style={{ ...ZONE_STYLE[REST_ZONE[zone]], opacity: zone === 'center' ? 0 : 1 }} />
      <div aria-hidden className="drop-overlay" style={ZONE_STYLE[zone]}>
        <span className="drop-label">
          <b>{zone === 'center' ? (dragKind === 'pane' ? '入れ替え' : 'このペインに表示') : ZONE_LABEL[zone]}</b>
          {srcTitle && <span className="drop-sub ellipsis">{srcTitle}がここに来ます</span>}
        </span>
      </div>
    </>
  );
  // 掴んでいるペインの側: 落とした後、ここがどうなるか（入れ替えなら相手のペインが来る、分割・移動ならここは詰まる）
  const sourceOverlay = drag?.source === pane.id && (
    <div aria-hidden className={`drag-source${drag.target && drag.zone === 'center' ? ' swap' : ''}`}>
      <span className="drop-label">
        {!drag.target ? (
          <b>移動するペイン</b>
        ) : drag.zone === 'center' ? (
          <>
            <b>入れ替え</b>
            <span className="drop-sub ellipsis">{paneTitle(layout.panes.find((p) => p.id === drag.target), sessions, layout.panes)}がここに来ます</span>
          </>
        ) : (
          <>
            <b>ここから移動</b>
            <span className="drop-sub">この場所は詰まり、隣のペインが広がります</span>
          </>
        )}
      </span>
    </div>
  );

  const quick = sortedSessions(sessions).filter((x) => !layout.panes.some((p) => p.sessionId === x.id)).slice(0, 6);

  const paneButtons = (
    <>
      <button className="btn btn-ghost btn-icon-sm" aria-label={maximized ? '元に戻す' : '最大化'} data-hover={maximized ? '元に戻す' : '最大化'} onClick={() => setMaximized(maximized ? null : pane.id)}>
        <IconMaximize size={14} />
      </button>
      <button
        className="btn btn-ghost btn-icon-sm"
        aria-label="ペインを閉じる"
        data-close-pane
        data-hover="ペインを閉じる"
        onClick={() => {
          if (maximized) setMaximized(null);
          update((l) => closePane(l, pane.id));
        }}
      >
        <IconClose size={14} />
      </button>
    </>
  );

  // aidb の Todo のペイン（docs/architecture.md の 5.2）
  if (pane.todo) {
    return (
      <section
        data-pane={pane.id}
        className={`pane-section${focusCls}`}
        aria-label={`ペイン${index + 1}（Todo）`}
        tabIndex={-1}
        onMouseDownCapture={focusPane}
        onFocusCapture={focusPane}
        {...dropTarget}
        onDragEnd={onHeadDragEnd}
        style={{ position: 'relative', minWidth: 0, minHeight: 0, background: 'var(--bg)', display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <TodoPane
          db={pane.todo.db}
          path={pane.todo.path}
          agent={pane.todo.agent}
          lead={tag}
          trail={paneButtons}
          onHeadDragStart={onHeadDragStart}
        />
        {dropOverlay}
        {sourceOverlay}
      </section>
    );
  }

  // 会話の中の番号から開いた Todo の詳細のペイン（docs/architecture.md の 5.2「会話の中の番号」）
  if (pane.todoRef) {
    return (
      <section
        data-pane={pane.id}
        className={`pane-section${focusCls}`}
        aria-label={`ペイン${index + 1}（Todo ${pane.todoRef.id}）`}
        tabIndex={-1}
        onMouseDownCapture={focusPane}
        onFocusCapture={focusPane}
        {...dropTarget}
        onDragEnd={onHeadDragEnd}
        style={{ position: 'relative', minWidth: 0, minHeight: 0, background: 'var(--bg)', display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <TodoRefPane
          sessionId={pane.todoRef.sessionId}
          id={pane.todoRef.id}
          db={pane.todoRef.db}
          lead={tag}
          trail={paneButtons}
          onHeadDragStart={onHeadDragStart}
        />
        {dropOverlay}
        {sourceOverlay}
      </section>
    );
  }

  // ビュワーのペイン（docs/architecture.md の 5.1）
  if (pane.view) {
    return (
      <section
        data-pane={pane.id}
        className={`pane-section${focusCls}`}
        aria-label={`ペイン${index + 1}（ファイル）`}
        tabIndex={-1}
        onMouseDownCapture={focusPane}
        onFocusCapture={focusPane}
        {...dropTarget}
        onDragEnd={onHeadDragEnd}
        style={{ position: 'relative', minWidth: 0, minHeight: 0, background: 'var(--bg)', display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <FileViewer
          sessionId={pane.view.sessionId}
          path={pane.view.path}
          onPopOut={() => {
            if (maximized) setMaximized(null);
            update((l) => popOutViewer(l, pane.id));
          }}
          lead={tag}
          trail={paneButtons}
          onHeadDragStart={onHeadDragStart}
        />
        {dropOverlay}
        {sourceOverlay}
      </section>
    );
  }

  return (
    <section
      data-pane={pane.id}
      className={`pane-section${focusCls}`}
      aria-label={`ペイン${index + 1}`}
      tabIndex={-1}
      onMouseDownCapture={focusPane}
      onFocusCapture={focusPane}
      onClick={onPaneClick}
      {...dropTarget}
      style={{ position: 'relative', minWidth: 0, minHeight: 0, background: 'var(--bg)', display: 'flex', flexDirection: 'column', height: '100%' }}
    >
      <header
        className="session-head pane-head"
        draggable
        onDragStart={onHeadDragStart}
        onDragEnd={onHeadDragEnd}
        // セッションのペインは、題名とプロジェクトにマウスを載せると枠で詳しく出す（PaneHeadInfo）
        data-hover={s ? undefined : 'ドラッグしてペインを移動・分割'}
        style={{
          cursor: 'grab', borderTop: `2px solid ${waiting ? 'var(--attention)' : 'transparent'}`,
          // プロジェクトの色（設定画面で選ぶ）で左端の帯と背景を塗り、どのプロジェクトのペインかを見分けやすくする
          ...projectHeadStyle(color),
        }}
      >
        <div className="session-head-row" style={{ height: 26, padding: '0 2px 0 6px', gap: 6 }}>
        {tag}
        {s ? (
          <>
            <PaneHeadInfo s={s} />
            {/* 権限モード・モデル・エフォートの切り替えは「⋯」メニューに入れる。すべて自動のときだけ印を出す */}
            <AutoWarn s={s} />
            <StatusDot s={s} now={now} />
            <SessionMenu
              s={s}
              size={24}
              top={(close) => <MenuControls session={s} onPick={close} />}
              extra={[
                { label: 'ペインから外す', onClick: () => update((l) => setPaneSession(l, pane.id, null)) },
                ...(s.archived ? [] : [{ label: '未読のまま閉じる', onClick: () => closeKeepUnread(pane.id) }]),
              ]}
            />
            {!s.archived && (
              // 「あとで返信」の印を付けて（既読にもなる）ペインを閉じる。印はこのセッションに送信・回答すると外れる
              <button
                className="btn btn-ghost btn-icon-sm"
                aria-label="あとで返信にして閉じる"
                data-close-pane
                data-hover="あとで返信にして閉じる"
                onClick={() => {
                  void setLater(s.id, true);
                  if (maximized) setMaximized(null);
                  update((l) => closePane(l, pane.id));
                }}
              >
                <IconClock size={14} />
              </button>
            )}
          </>
        ) : (
          <span className="muted" style={{ flex: 1, fontSize: 13 }}>空のペイン</span>
        )}
        {paneButtons}
        </div>
        <ContextLine session={s} />
      </header>
      {s ? (
        <SessionView
          key={s.id}
          session={s}
          focused={focused}
          autoRead={!passive}
          aboveComposer={
            popped && (
              <PoppedStrip
                popped={popped}
                cwd={s.cwd}
                onRestore={() => {
                  setMaximized(null);
                  update((l) => restorePopped(l, s.id));
                }}
                onDismiss={() => update((l) => dismissPopped(l, s.id))}
              />
            )
          }
        />
      ) : (
        <div className="empty" style={{ flex: 1, justifyContent: 'center' }}>
          <span>左の一覧からセッションをドラッグするか、選んで表示します</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: 'min(320px, 100%)' }}>
            {quick.map((x) => (
              <button key={x.id} className="btn" style={{ justifyContent: 'space-between' }} onClick={() => pickUpdate((l) => setPaneSession(l, pane.id, x.id))}>
                <span className="ellipsis">{x.title}</span>
                <StatusLabel s={x} />
              </button>
            ))}
          </div>
        </div>
      )}
      {dropOverlay}
      {sourceOverlay}
    </section>
  );
}

/** ペインの境界。ドラッグで大きさを変え、ダブルクリックで均等にする */
function Splitter({ dir, onDrag, onReset }: { dir: 'col' | 'row'; onDrag: (deltaPx: number) => void; onReset: () => void }) {
  const start = useRef(0);
  return (
    <div
      role="separator"
      aria-orientation={dir === 'col' ? 'vertical' : 'horizontal'}
      data-hover="ドラッグで大きさを変更 · ダブルクリックで均等"
      onDoubleClick={onReset}
      onPointerDown={(e) => {
        start.current = dir === 'col' ? e.clientX : e.clientY;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!(e.target as HTMLElement).hasPointerCapture(e.pointerId)) return;
        const pos = dir === 'col' ? e.clientX : e.clientY;
        const d = pos - start.current;
        if (d !== 0) {
          start.current = pos;
          onDrag(d);
        }
      }}
      style={{
        // 掴みやすい 9px のうち、真ん中の 1px だけを線として塗る。全体の box-sizing: border-box のままだと
        // 透明な枠 8px が幅 1px を食いつぶして線が消えるので、ここだけ content-box にする
        flex: 'none', boxSizing: 'content-box', background: 'var(--border)', touchAction: 'none', position: 'relative', zIndex: 2,
        ...(dir === 'col' ? { width: 1, cursor: 'col-resize', margin: '0 -4px', borderLeft: '4px solid transparent', borderRight: '4px solid transparent', backgroundClip: 'padding-box' } : { height: 1, cursor: 'row-resize', margin: '-4px 0', borderTop: '4px solid transparent', borderBottom: '4px solid transparent', backgroundClip: 'padding-box' }),
      }}
    />
  );
}

function CustomPanes({ layout, update, renderPane }: { layout: LayoutState; update: (fn: (s: LayoutState) => LayoutState) => void; renderPane: (p: Pane, i: number) => React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const byId = new Map(layout.panes.map((p, i) => [p.id, { p, i }]));
  return (
    <div ref={box} style={{ flex: '1 1 auto', display: 'flex', minWidth: 0, minHeight: 0, background: 'var(--border)', overflowX: 'auto', overflowY: 'hidden', overscrollBehaviorX: 'contain' }}>
      {layout.custom.map((col, ci) => (
        <div key={col.id} style={{ display: 'contents' }}>
          {ci > 0 && (
            <Splitter
              dir="col"
              onDrag={(d) => {
                const w = box.current?.scrollWidth ?? 1;
                update((l) => ({ ...l, custom: resizeWeights(l.custom, ci - 1, d / w) }));
              }}
              onReset={() => update(equalizeCols)}
            />
          )}
          <div style={{ flex: `${col.weight} 1 0`, minWidth: 160, display: 'flex', flexDirection: 'column', minHeight: 0 }} data-col={col.id}>
            {col.rows.map((r, ri) => {
              const entry = byId.get(r.paneId);
              if (!entry) return null;
              return (
                <div key={r.paneId} style={{ display: 'contents' }}>
                  {ri > 0 && (
                    <Splitter
                      dir="row"
                      onDrag={(d) => {
                        const h = (document.querySelector(`[data-col="${col.id}"]`) as HTMLElement | null)?.clientHeight ?? 1;
                        update((l) => ({ ...l, custom: l.custom.map((c) => (c.id === col.id ? { ...c, rows: resizeWeights(c.rows, ri - 1, d / h) } : c)) }));
                      }}
                      onReset={() => update((l) => equalizeRows(l, col.id))}
                    />
                  )}
                  <div style={{ flex: `${r.weight} 1 0`, minHeight: 120, display: 'flex', flexDirection: 'column' }}>{renderPane(entry.p, entry.i)}</div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---- 全体 ----

/** キーボードショートカットの一覧の画面（Alt+/ でも開閉する。Esc・外側のクリックでも閉じる） */
function ShortcutDialog({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    // 割り当ての変更でキーを待っている間の Esc は、一覧（ShortcutList）が先に受け取って取りやめにする
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && !document.querySelector('[role="menu"]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="キーボードショートカット" data-shortcut-dialog style={{ width: 'min(640px, 100%)' }}>
        <div className="dialog-head">
          <h2>キーボードショートカット</h2>
          <button className="btn btn-ghost btn-icon" aria-label="閉じる" onClick={onClose}>
            <IconClose size={18} />
          </button>
        </div>
        <div className="dialog-body" style={{ paddingBottom: 16 }}>
          <ShortcutList />
        </div>
      </div>
    </div>
  );
}

export function DesktopApp({ archivedOpen, setArchivedOpen }: ArchiveSectionProps) {
  const [layout, update] = useLayout();
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // 直接開いたビュワーのタブの「& チャットへ」は、フォーカス中のペインのセッションに入れる（lib/viewerDirect.ts）
  useEffect(() => {
    setFocusedSessionGetter(() => {
      const l = layoutRef.current;
      const p = l.panes.find((x) => x.id === l.focused) ?? (l.panes.length === 1 ? l.panes[0] : undefined);
      return p ? paneSession(p) : null;
    });
    return () => setFocusedSessionGetter(() => null);
  }, []);
  const sessions = useStore((s) => s.sessions);
  // 新しいセッションの画面。project は初めに選んでおくプロジェクト
  const [newSession, setNewSession] = useState<{ project?: ProjectRef } | null>(null);
  const [settings, setSettings] = useState(false);
  // キーボードショートカットの一覧（Alt+/ か、左の一覧の下のボタンで開く）
  const [shortcutList, setShortcutList] = useState(false);
  const [maximized, setMaximized] = useState<string | null>(null);
  // ドロップで並びが変わったら、着地の動きを見せる
  useLayoutEffect(() => playLandings(layout), [layout, maximized]);
  const isFinePointer = useMemo(() => window.matchMedia('(pointer: fine)').matches, []);

  // 未読（確認待ちも含む）と、確認待ち（許可・質問のカードが出ている）
  const unread = sortedSessions(sessions).filter(isUnreadOrWaiting);
  const asking = sortedSessions(sessions).filter(needsAnswer);

  // アーカイブ・削除されたセッションのペインを閉じる（どの端末で操作しても届く）。並びの自動保存からも外れる
  useEffect(() => {
    const closeFor = (ids: Set<string>) => {
      update((l) => {
        let next = l;
        for (const p of l.panes) if (paneSession(p) && ids.has(paneSession(p) as string)) next = closePane(next, p.id);
        return next;
      });
      setMaximized((m) => (m && layoutRef.current.panes.some((p) => p.id === m && paneSession(p) && ids.has(paneSession(p) as string)) ? null : m));
    };
    // 開いていない間に削除されたセッションのペインも閉じる（そのセッションのビュワーのペインも）
    const known = getState().sessions;
    const missing = layoutRef.current.panes.map(paneSession).filter((id): id is string => !!id && !known[id]);
    if (missing.length) closeFor(new Set(missing));
    return onSessionsClosed((ids) => closeFor(new Set(ids)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * AI が（ユーザーの操作でなく）ペインを開くとき。入力中なら、フォーカス中のペインを入力中のペインのままにし、
   * 最大化の解除などでペインが作り直されて入力欄が外れたら、同じ入力欄へ戻す（打っている途中の文を横取りしないため）
   */
  const autoUpdate = (fn: (s: LayoutState) => LayoutState) => {
    const typingPane = keepTypingFocus();
    update((l) => {
      const next = fn(l);
      return typingPane && next.panes.some((p) => p.id === typingPane) ? { ...next, focused: typingPane } : next;
    });
  };

  // AI が作ったセッションは、新しいペインで開く
  useEffect(
    () =>
      onSessionCreatedByAgent((id) => {
        setMaximized(null);
        autoUpdate((l) => openSessionInNewPane(l, id));
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 通知を押したとき: そのセッション・Todo をペインで開く（セッションは新しいペインで開き、開いているペインを上書きしない）（画面が無かったときは、通知の URL で開いたので起動時に読む）
  useEffect(() => {
    const open = (url: string) => {
      const sid = parseSessionUrl(url);
      if (sid) {
        if (!getState().sessions[sid]) return;
        setMaximized(null);
        update((l) => openSessionInNewPane(l, sid));
        return;
      }
      const t = parseTodoUrl(url);
      if (!t) return;
      setMaximized(null);
      update((l) => openTodo(l, t.db, t.path, t.agent));
      if (t.id) requestTodoFocus(t.db, t.coll, t.id);
    };
    if (location.hash.startsWith('#/t/') || location.hash.startsWith('#/s/')) {
      open(location.hash);
      history.replaceState(null, '', location.pathname);
    }
    return onPushOpen(open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ペインから外れたセッション（閉じた・別のセッションに切り替えた）が空なら消す
  const shownRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const shown = new Set(layout.panes.map(paneSession).filter((id): id is string => !!id));
    const prev = shownRef.current;
    shownRef.current = shown;
    if (prev) discardIfEmpty([...prev].filter((id) => !shown.has(id)));
  }, [layout.panes]);

  // 会話の中のパスをタップしたら、ビュワーのペインで開く
  useEffect(
    () =>
      onOpenFile((sessionId, path) => {
        setMaximized(null);
        update((l) => openViewer(l, sessionId, path));
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // AI が Hub の API（POST /api/sessions/:id/view）で開かせたページ・ファイルも、そのセッションのビュワーのペインで開く
  useEffect(
    () =>
      onViewRequest((sessionId, target) => {
        setMaximized(null);
        autoUpdate((l) => openViewer(l, sessionId, target));
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 会話の中の Todo の番号を押したら、そのセッションの Todo の詳細のペインで開く
  useEffect(
    () =>
      onOpenRef((sessionId, id, db) => {
        setMaximized(null);
        update((l) => openTodoRef(l, sessionId, id, db));
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 条件に合うセッションへ順に移動する。開いていなければ新しいペインで開く（開いているペインを上書きしない）
  const goNext = useCallback(
    (pick: (s: SessionSummary) => boolean) => {
      update((l) => {
        const list = sortedSessions(getState().sessions).filter(pick);
        if (list.length === 0) return l;
        const cur = l.panes.find((p) => p.id === l.focused)?.sessionId;
        const idx = list.findIndex((s) => s.id === cur);
        const next = list[(idx + 1) % list.length];
        return openSessionInNewPane(l, next.id);
      });
    },
    [update],
  );
  // ---- 入力欄へのフォーカス ----
  // ユーザーが選んだ操作で並びを変えたら、描き終えた後に、フォーカス中のペインの入力欄へ移す。
  // 'changed' はフォーカスするペイン（か、その中身）が変わったときだけ（一覧の折りたたみなどでは移さない）。
  // AI が開いたペイン・通知から開いたペイン・閉じて自動で移ったペインでは移さない（打っている途中の文を横取りしないため）
  const inputReq = useRef<'always' | 'changed' | null>(null);
  // フォーカス中のペインと、そこに出ているもの（空のペインにセッションを出したときも「変わった」とみなす）
  const focusedPane = layout.panes.find((p) => p.id === layout.focused);
  const focusKey = `${layout.focused}:${focusedPane ? paneSession(focusedPane) : ''}`;
  const prevFocused = useRef(focusKey);
  useEffect(() => {
    const req = inputReq.current;
    inputReq.current = null;
    const changed = prevFocused.current !== focusKey;
    prevFocused.current = focusKey;
    if (!req || !layout.focused || (req === 'changed' && !changed) || layout.passiveFocus === layout.focused) return;
    focusPaneInput(layout.focused);
  }, [layout]);
  /** キーボードの操作で並びを変え、入力欄へ移す */
  const keyUpdate = useCallback(
    (fn: (s: LayoutState) => LayoutState) => {
      inputReq.current = 'always';
      update(fn);
    },
    [update],
  );
  /** ペインの中のボタンで選んだとき（マウスなら入力欄へ移す） */
  const pickUpdate = (fn: (s: LayoutState) => LayoutState) => {
    if (canAutoFocus()) inputReq.current = 'always';
    update(fn);
  };
  /** 左の一覧で選んだとき（マウスなら、フォーカスするペインが変わったときに入力欄へ移す） */
  const sideUpdate = (fn: (s: LayoutState) => LayoutState) => {
    if (canAutoFocus()) inputReq.current = 'changed';
    update(fn);
  };

  const nextUnread = useCallback(() => {
    if (canAutoFocus()) inputReq.current = 'always';
    goNext(isUnreadOrWaiting);
  }, [goNext]);
  const nextAsking = useCallback(() => {
    if (canAutoFocus()) inputReq.current = 'always';
    goNext(needsAnswer);
  }, [goNext]);

  /** ペインを閉じる。keepUnread なら、そのセッションを未読にする（見たけれど、あとで読み直すとき） */
  const closePaneBy = useCallback(
    (paneId: string, keepUnread: boolean) => {
      const p = layoutRef.current.panes.find((x) => x.id === paneId);
      if (!p) return;
      const s = p.sessionId ? getState().sessions[p.sessionId] : undefined;
      setMaximized((m) => (m === paneId ? null : m));
      update((l) => closePane(l, paneId));
      if (keepUnread && s && !s.archived) void setUnread(s.id, true);
    },
    [update],
  );

  /** ショートカットの操作（lib/shortcuts.ts。割り当ては設定画面で変えられる） */
  const runShortcut = useCallback(
    (action: ShortcutAction) => {
      const l = layoutRef.current;
      const cur = l.panes.find((p) => p.id === l.focused);
      switch (action) {
        case 'nextUnread':
          return nextUnread();
        case 'nextAsking':
          return nextAsking();
        case 'prevPane':
        case 'nextPane':
          setMaximized(null);
          return keyUpdate((x) => focusPaneStep(x, action === 'prevPane' ? -1 : 1));
        case 'movePanePrev':
        case 'movePaneNext': {
          const i = cur ? l.panes.indexOf(cur) : -1;
          const target = cur && l.panes[i + (action === 'movePanePrev' ? -1 : 1)];
          if (!cur || !target) return;
          // 入れ替わった2枚が、それぞれ相手の位置へ動くのを見せる（ドラッグで入れ替えたときと同じ）
          setMaximized(null);
          expectLanding(() => cur.id, paneRect(cur.id));
          expectLanding(() => target.id, paneRect(target.id));
          return keyUpdate((x) => movePaneStep(x, action === 'movePanePrev' ? -1 : 1));
        }
        case 'closeKeepUnread':
        case 'closePane':
          if (cur) closePaneBy(cur.id, action === 'closeKeepUnread');
          return;
        case 'focusInput':
          if (l.focused) focusPaneInput(l.focused, true);
          return;
        case 'showShortcuts':
          setShortcutList((v) => !v);
          return;
      }
    },
    [nextUnread, nextAsking, keyUpdate, closePaneBy],
  );

  // フォーカスが移ったペインを画面内に入れる
  useEffect(() => {
    const el = document.querySelector(`[data-pane="${layout.focused}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }, [layout.focused]);

  // キーボード: 割り当てたショートカット（lib/shortcuts.ts）、Alt+1〜9 でペインへ、Enter でフォーカス中ペインの許可、Esc でフォーカス中ペインの中断
  useEffect(() => {
    // メニューやダイアログが開いているときの Esc は、それを閉じるだけにする。
    // 閉じる処理が先に走って DOM から消えることがあるので、押した時点（捕捉フェーズ）で調べておく
    let popupOpen = false;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key === 'Escape') popupOpen = !!document.querySelector('.overlay, [role="menu"], [role="dialog"]');
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (popupOpen || e.defaultPrevented) return;
        const p = layout.panes.find((x) => x.id === layout.focused);
        const s = p?.sessionId ? getState().sessions[p.sessionId] : undefined;
        if (s && !s.archived && isRunning(s)) {
          e.preventDefault();
          const id = s.id;
          void run(() => api.action(id, { type: 'interrupt' }));
        }
        return;
      }
      if (e.isComposing) return;
      // 設定・新しいセッションの画面などが開いている間は、後ろのペインを動かさない
      const dialogOpen = !!document.querySelector('.overlay, [role="dialog"]');
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        const p = layout.panes[Number(e.code.slice(5)) - 1];
        if (p && !dialogOpen) {
          e.preventDefault();
          setMaximized((m) => (m && m !== p.id ? null : m));
          keyUpdate((l) => ({ ...l, focused: p.id }));
        }
        return;
      }
      const action = actionOf(e);
      if (action) {
        // ほかの画面が開いている間は効かせない（ショートカット一覧を閉じるのだけは、一覧が開いていても効かせる）
        if (dialogOpen && !(action === 'showShortcuts' && document.querySelector('[data-shortcut-dialog]'))) return;
        e.preventDefault();
        runShortcut(action);
        return;
      }
      if (e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        const ae = document.activeElement as HTMLElement | null;
        const inField = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.tagName === 'BUTTON' || ae.isContentEditable);
        if (inField) return;
        const sid = layout.panes.find((p) => p.id === layout.focused)?.sessionId;
        const s = sid ? getState().sessions[sid] : undefined;
        const req = s?.pendingApprovals[0];
        if (s && req) {
          e.preventDefault();
          void decide(s.id, req.requestId, 'allow');
        }
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKeyCapture, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [layout, runShortcut, keyUpdate]);

  // 新しいセッションを、フォーカス中の空のペインか新しいペインで開く
  const showCreated = (id: string) => {
    setMaximized(null);
    if (canAutoFocus()) inputReq.current = 'always';
    update((l) => {
      const target = l.panes.find((p) => p.id === l.focused);
      return target && isEmptyPane(target) ? setPaneSession(l, target.id, id) : addPane(l, id);
    });
  };

  // プロジェクト横の＋: 画面を挟まずに、そのプロジェクトで（前回のモデルとエフォートで）始めてペインで開く
  const starting = useRef(false);
  const startIn = async (project: ProjectRef) => {
    const folder = getState().info?.folders.find((f) => isFolder(f, project.path, project.agent));
    if (!folder) {
      setNewSession({ project });
      return;
    }
    if (starting.current) return;
    starting.current = true;
    try {
      const s = await startSessionIn(folder);
      if (s) showCreated(s.id);
    } finally {
      starting.current = false;
    }
  };

  // プロジェクト横のビュワーのボタン: プロジェクトのビュワー（Web ページ）を、そのプロジェクトのセッションのビュワーのペインに開く。
  // ビュワーのページは開いたセッションの入力欄に添付できる（agentpwa:attach）ので、セッションに結び付けて開く。
  // フォーカス中のペインがそのプロジェクトのセッションならそれ、なければペインに出ているそのプロジェクトのセッション（並びの先頭から）、
  // どれも無ければ＋と同じく新しいセッションを始めて、その右に開く
  const openProjectViewer = async (project: ProjectRef, url: string) => {
    const key = projectKey(project.path, project.agent);
    const ofProject = (id: string | null | undefined): id is string => {
      const s = id ? getState().sessions[id] : undefined;
      return !!s && !s.archived && projectKey(s.cwd, s.agent) === key;
    };
    const l = layoutRef.current;
    const focused = l.panes.find((p) => p.id === l.focused);
    const fid = focused ? paneSession(focused) : null;
    let sid = ofProject(fid) ? fid : l.panes.map(paneSession).find(ofProject);
    if (!sid) {
      const folder = getState().info?.folders.find((f) => isFolder(f, project.path, project.agent));
      if (!folder || starting.current) return;
      starting.current = true;
      try {
        const s = await startSessionIn(folder);
        if (!s) return;
        showCreated(s.id);
        sid = s.id;
      } finally {
        starting.current = false;
      }
    }
    const target = sid;
    setMaximized(null);
    update((x) => openViewer(x, target, url));
  };

  const closeKeepUnread = useCallback((paneId: string) => closePaneBy(paneId, true), [closePaneBy]);
  const renderPane = (p: Pane, i: number) => (
    <PaneView key={p.id} pane={p} index={i} layout={layout} update={update} maximized={maximized === p.id} setMaximized={setMaximized} pickUpdate={pickUpdate} closeKeepUnread={closeKeepUnread} />
  );
  const keys = useShortcuts();

  const hint = `${layout.panes.length} ペイン · 見出しをドラッグして移動・分割 · 境界のダブルクリックで均等`;

  const sidebarShown = layout.sidebarOpen;
  const maxPane = maximized ? layout.panes.find((p) => p.id === maximized) : undefined;

  return (
    <div className="vv-frame" style={{ display: 'flex', flexDirection: 'column', background: 'var(--border)', gap: 1, paddingBottom: 'var(--safe-bottom)' }}>
      <ViewerBridges />
      {/* アプリの見出し（36px）。ペインの数と操作の説明は、題名の title に回す */}
      <header style={{ flex: 'none', minHeight: 36, padding: 'var(--safe-top) 8px 0 4px', background: 'var(--bg-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
        <button className="btn btn-ghost btn-icon-sm" aria-label={sidebarShown ? '一覧を畳む' : '一覧を広げる'} aria-pressed={sidebarShown} onClick={() => update((l) => ({ ...l, sidebarOpen: !l.sidebarOpen }))}>
          <IconSidebar size={18} />
        </button>
        <h1 style={{ fontSize: 13, fontWeight: 600 }} data-hover={hint}>AgentPWA</h1>
        <span style={{ flex: '1 1 auto' }} />
        <ConnState />
        <button className="btn btn-sm" onClick={nextUnread} disabled={unread.length === 0} data-hover={`未読のセッション（確認待ちを含む）へ順に移動${keys.nextUnread ? `（${comboLabel(keys.nextUnread)}）` : ''}`}>
          次の未読へ
          {isFinePointer && keys.nextUnread && <kbd>{comboLabel(keys.nextUnread)}</kbd>}
          {unread.length > 0 && <span className="count">{unread.length}</span>}
        </button>
        <button className={`btn btn-sm${asking.length ? ' btn-attention' : ''}`} onClick={nextAsking} disabled={asking.length === 0} data-hover={`許可・質問が出ているセッションへ順に移動${keys.nextAsking ? `（${comboLabel(keys.nextAsking)}）` : ''}`}>
          確認待ちへ
          {isFinePointer && keys.nextAsking && <kbd>{comboLabel(keys.nextAsking)}</kbd>}
          {asking.length > 0 && <span className="count">{asking.length}</span>}
        </button>
        <button className="btn btn-sm" style={{ width: 28, padding: 0 }} aria-label="ペインを追加" data-hover="ペインを追加" onClick={() => update((l) => addPane(l))}>
          <IconPlus size={14} />
        </button>
      </header>
      <div style={{ flex: '1 1 auto', minHeight: 0, display: 'flex', gap: 1 }}>
        {sidebarShown ? (
          <Sidebar layout={layout} update={sideUpdate} onNew={(project) => {
              // プロジェクトの指定がなければ、フォーカス中のペインのセッションのプロジェクトにする
              const sid = layout.panes.find((p) => p.id === layout.focused)?.sessionId;
              const s = sid ? sessions[sid] : undefined;
              setNewSession({ project: project ?? (s ? { path: s.cwd, agent: s.agent } : undefined) });
            }} onStartIn={(project) => void startIn(project)} onViewer={(project, url) => void openProjectViewer(project, url)} archivedOpen={archivedOpen} setArchivedOpen={setArchivedOpen} onSettings={() => setSettings(true)} onShortcuts={() => setShortcutList(true)} />
        ) : (
          <Rail layout={layout} update={sideUpdate} onSettings={() => setSettings(true)} onShortcuts={() => setShortcutList(true)} />
        )}
        <main style={{ flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex' }}>
          {maxPane ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>{renderPane(maxPane, layout.panes.indexOf(maxPane))}</div>
          ) : (
            <CustomPanes layout={layout} update={update} renderPane={renderPane} />
          )}
        </main>
      </div>
      {newSession && (
        <NewSessionForm
          project={newSession.project}
          onClose={() => setNewSession(null)}
          onCreated={(s) => {
            setNewSession(null);
            showCreated(s.id);
          }}
        />
      )}
      {settings && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setSettings(false)}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label="設定" style={{ width: 'min(640px, 100%)' }}>
            <div className="dialog-head">
              <h2>設定</h2>
              <button className="btn btn-ghost btn-icon" aria-label="閉じる" onClick={() => setSettings(false)}>
                <IconClose size={18} />
              </button>
            </div>
            <div className="dialog-body">
              <Settings />
            </div>
          </div>
        </div>
      )}
      {shortcutList && <ShortcutDialog onClose={() => setShortcutList(false)} />}
    </div>
  );
}
