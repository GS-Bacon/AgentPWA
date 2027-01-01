import { t as label } from '../lib/lang.ts';
import { DelegationButton, useDelegationApprovals } from './Delegations.tsx';
// セッションの中身（会話・許可要求・入力欄）。iPhone の詳細画面と、iPad / Web のペインで共通に使う。
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { autoScrollbar } from '../lib/autoScrollbar.ts';
import { jumpToOutput, showToast, getState, loadEvents, loadOlder, retainEvents, run, useStore, useThrottledStore } from '../lib/store.ts';
import { useViewingSession } from '../lib/notify.ts';
import { relPath } from '../lib/format.ts';
import { captureHistoryPosition, watchHistoryStart } from '../lib/historyScroll.ts';
import { unarchiveSession } from '../lib/sessionActions.ts';
import { latestAnswerKey, transcriptSnapshot, type TranscriptSnapshot, workStartedAt, type Item, type SubagentInfo, type ToolItem } from '../lib/transcript.ts';
import { SubagentLine, SubCtx, SubPane, subLabel, subOfRequest, useSubCtx, type SubLayout, type SubPaneState } from './Subagents.tsx';
import { ApprovalCard, QuestionCard, useNow } from './Requests.tsx';
import { IconChevron, IconSend } from './Icons.tsx';
import { Composer, useFiles } from './Composer.tsx';
import { FileLink } from './FileLink.tsx';
import { PathMarkdown } from './PathMarkdown.tsx';
import { SentMessage, UserMessage } from './UserMessage.tsx';
import { CompactDivider } from './Compact.tsx';
import { WorkspaceSummary } from './Workspace.tsx';
import { useSessionFolder } from '../lib/projects.ts';
import { workspaceLocation } from '../lib/workspace.ts';
import { ScopeCheck } from './ScopeCheck.tsx';
import { scopeRequest } from '../lib/projectScope.ts';
import { WorkDetails } from './WorkDetails.tsx';

function ToolLine({ t, cwd, sessionId }: { t: ToolItem; cwd: string; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ seq: number; text: string }>();
  const expandable = !!(t.detailSeq || t.output);
  const seq = t.detailSeq;
  useEffect(() => {
    if (!open || !seq) return;
    let active = true;
    api.tool(sessionId, seq).then(({ summary, output }) => {
      if (active) setResult({ seq, text: [summary, output].filter(Boolean).join('\n\n') });
    }).catch((e: Error) => {
      if (!active) return;
      showToast(e.message);
      setOpen(false);
    });
    return () => { active = false; };
  }, [open, sessionId, seq]);
  const mark = t.state === 'done' ? <span className="ok">✓</span> : t.state === 'failed' ? <span className="ng">✗</span> : <span className="run">…</span>;
  const folder = useSessionFolder(useStore(s => s.sessions[sessionId]));
  const file = t.paths?.[0];
  const links = folder?.workspace?.length && t.paths?.length ? [...new Set(t.paths)] : undefined;
  return (
    <>
      <div className="tool-line">
        <button
          onClick={() => { if (expandable) { setResult(undefined); setOpen(!open); } }}
          aria-expanded={expandable ? open : undefined}
          data-hover={expandable ? label('出力を表示', 'Show output') : undefined}
          // パスを横に出すときは、ツール名が縮んでパスと重ならないようにする
          style={file ? { flex: 'none' } : undefined}
        >
          {mark}
          <span className="tool-name">{t.name}</span>
          {!file && <span className="ellipsis">{relPath(t.summary, cwd)}</span>}
        </button>
        {/* 対象ファイルのあるツールは、要約のパスをタップするとビュワーで開く */}
        {links ? <div style={{ minWidth: 0 }}>
          {links.map(path => <div key={path}>
            <FileLink sessionId={sessionId} path={path} className="path-link ellipsis">
              {workspaceLocation(folder, path)?.relative ?? relPath(path, cwd)}
            </FileLink>
          </div>)}
          <div className="ellipsis muted" title={t.summary}>{relPath(t.summary, cwd)}</div>
        </div> : file && (
          <FileLink sessionId={sessionId} path={file} className="path-link ellipsis">
            {relPath(t.summary, cwd)}
          </FileLink>
        )}
      </div>
      {!open && seq && t.output && <div className="codebox tool-out">{t.output}</div>}
      {open && expandable && <div className="codebox tool-out">
        {seq ? result?.seq === seq ? result.text : label('読み込み中…', 'Loading…') : t.output}
      </div>}
    </>
  );
}

/** ツールの数と種類（例: 「Read 3 · Bash 2」） */
function toolCounts(tools: ToolItem[]): string {
  const m = new Map<string, number>();
  for (const t of tools) m.set(t.name, (m.get(t.name) ?? 0) + 1);
  return [...m].map(([n, c]) => (c > 1 ? `${n} ${c}` : n)).join(' · ');
}

/**
 * 続けて呼ばれたツールを1行にまとめる（デスクトップアプリと同じく、既定は折りたたむ）。
 * 実行中は、いま動いているツールを横に出す。押すと1件ずつの行が開く。
 */
function ToolGroup({ tools, cwd, sessionId }: { tools: ToolItem[]; cwd: string; sessionId: string }) {
  const [open, setOpen] = useState(false);
  if (tools.length === 1) return <ToolLine t={tools[0]} cwd={cwd} sessionId={sessionId} />;
  const runningTool = [...tools].reverse().find((t) => t.state === 'running');
  const failed = tools.filter((t) => t.state === 'failed').length;
  return (
    <>
      <div className="tool-line tool-group">
        <button onClick={() => setOpen(!open)} aria-expanded={open} data-hover={open ? '折りたたむ' : '1件ずつ表示'}>
          <span className={open ? 'chev open' : 'chev'}>
            <IconChevron size={12} />
          </span>
          {runningTool ? <span className="run">…</span> : failed > 0 ? <span className="ng">✗</span> : <span className="ok">✓</span>}
          <span className="tool-name">ツール {tools.length}件</span>
          <span className="ellipsis">
            {runningTool && !open ? `${runningTool.name} ${relPath(runningTool.summary, cwd)}` : toolCounts(tools)}
            {failed > 0 && !runningTool ? `（失敗 ${failed}）` : ''}
          </span>
        </button>
      </div>
      {open && (
        <div className="tool-children">
          {tools.map((t) => (
            <ToolLine key={t.toolId} t={t} cwd={cwd} sessionId={sessionId} />
          ))}
        </div>
      )}
    </>
  );
}

/** サブエージェントが出した許可要求・質問には、出どころを添える */
function SubOrigin({ requestId }: { requestId: string }) {
  const sub = subOfRequest(useSubCtx(), requestId);
  if (!sub) return null;
  return (
    <div className="note sub-origin ellipsis">
      <span className="sub-icon">◆</span> {subLabel(sub)}（{sub.description}）から
    </div>
  );
}

type ItemViewProps = { item: Item; session: SessionSummary; focused: boolean; lastUser?: boolean; answerRef?: React.Ref<HTMLDivElement> };

/** session の中身（状態・許可待ちなど）を見る項目。ほかの項目は id と cwd しか使わない */
const USES_SESSION = new Set<Item['kind']>(['user', 'approval', 'question']);

/**
 * 会話の 1 行。イベントが届くたびに全部の行を描き直さないよう、項目（reuseItems で同じものは同じオブジェクト）と、
 * その行が使う session の値が変わったときだけ描き直す。
 */
const ItemView = memo(
  ItemViewImpl,
  (a: ItemViewProps, b: ItemViewProps) =>
    a.item === b.item &&
    a.focused === b.focused &&
    a.lastUser === b.lastUser &&
    a.answerRef === b.answerRef &&
    (a.session === b.session || (!USES_SESSION.has(b.item.kind) && a.session.id === b.session.id && a.session.cwd === b.session.cwd)),
);

function ItemViewImpl({ item, session, focused, lastUser = false, answerRef }: ItemViewProps) {
  switch (item.kind) {
    case 'subagent':
      return <SubagentLine toolId={item.toolId} />;
    case 'peer_sent':
      return <SentMessage key={session.id} session={session} to={item.to} text={item.text} at={item.at} />;
    case 'user':
      return (
        <UserMessage
          key={session.id}
          session={session}
          messageId={item.messageId}
          text={item.text}
          at={item.at}
          attachments={item.attachments}
          rewindable={item.rewindable}
          last={lastUser}
        />
      );
    case 'assistant':
      return <PathMarkdown answerKey={item.key} text={item.text} sessionId={session.id} ref={answerRef} />;
    case 'work':
      return (
        <WorkDetails key={session.id} done={item.done} failed={item.failed} previewText={item.previewText} previewTool={item.previewTool} cwd={session.cwd}>
          {item.entries.map((entry) => <ItemView key={entry.key} item={entry} session={session} focused={focused} />)}
        </WorkDetails>
      );
    case 'tools':
      return (
        <div className="tools">
          <ToolGroup tools={item.tools} cwd={session.cwd} sessionId={session.id} />
        </div>
      );
    case 'approval': {
      const pending = session.pendingApprovals.find((a) => a.requestId === item.req.requestId);
      if (pending)
        return (
          <>
            <SubOrigin requestId={pending.requestId} />
            <ApprovalCard session={session} req={pending} focused={focused} />
          </>
        );
      // 許可したものはツールの行で分かるので出さない。拒否・常に許可・取り下げだけ残す
      if (item.decision === 'allow') return null;
      const label = item.decision === 'deny' ? '✗ 拒否' : item.decision === 'allow_session' ? '✓ セッション中のみ許可'
        : item.decision === 'allow_prefix' ? '✓ 継続許可' : '– 取り下げ';
      const target = item.decision === 'allow_prefix' ? JSON.stringify(item.req.prefixRule)
        : item.req.command?.split('\n')[0] ?? item.req.changes?.map((c) => c.path).join(', ') ?? item.req.title;
      return (
        <div className="resolved ellipsis">
          {label}: {relPath(target, session.cwd)}
        </div>
      );
    }
    case 'question': {
      const pending = session.pendingQuestions.find((q) => q.requestId === item.req.requestId);
      if (pending)
        return (
          <>
            <SubOrigin requestId={pending.requestId} />
            <QuestionCard session={session} req={pending} />
          </>
        );
      return <div className="resolved ellipsis">? {item.req.prompt.split('\n')[0]}</div>;
    }
    case 'note':
      return <div className="note">— {item.text}</div>;
    case 'error':
      return <div className="note note-error">{item.text}</div>;
    case 'compact':
      return <CompactDivider item={item} />;
  }
}

type DivRef = React.RefObject<HTMLDivElement | null>;

/** 非表示ペインの履歴更新を止める。再表示時はストアの最新状態を読む。 */
function usePaneVisible(scroller: DivRef) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let inView = true;
    const sync = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(entries => {
      inView = !!entries.at(-1)?.isIntersecting;
      sync();
    });
    observer.observe(el);
    document.addEventListener('visibilitychange', sync);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', sync); };
  }, [scroller]);
  return visible;
}

/** 先頭が近づいたら、スクロールできない短い会話でも前のページを読む。 */
function HistoryStart({ scroller, load }: { scroller: DivRef; load: (target: HTMLElement) => Promise<boolean> }) {
  const marker = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const connected = useStore((s) => s.connected);
  const previous = useCallback(async () => {
    if (!marker.current) return;
    setFailed(false);
    if (!(await load(marker.current))) setFailed(true);
  }, [load]);

  useEffect(() => {
    const root = scroller.current;
    const target = marker.current;
    if (!root || !target || !connected) return;
    return watchHistoryStart(root, target, previous);
  }, [scroller, previous, connected]);

  return (
    <div ref={marker} className="note" style={{ height: 32, display: 'grid', placeItems: 'center' }}>
      {!connected ? '再接続を待っています…' : failed
        ? <button type="button" className="btn" onClick={previous}>以前の履歴を再読み込み</button>
        : '以前の履歴を読み込み中…'}
    </div>
  );
}

/** 会話欄より下に回答が隠れている間だけ表示する。ペインの高さが変わったときも追従する。 */
function AnswerJump({ scroller, answer }: { scroller: DivRef; answer: HTMLDivElement }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const observer = new IntersectionObserver((entries) => {
      if (!root.contains(answer)) return;
      const entry = entries[entries.length - 1];
      setVisible(!entry.isIntersecting && !!entry.rootBounds && entry.boundingClientRect.top >= entry.rootBounds.bottom);
    }, { root });
    observer.observe(answer);
    return () => observer.disconnect();
  }, [scroller, answer]);

  if (!visible) return null;
  const jump = () => {
    const root = scroller.current;
    if (!root) return;
    // 長文でも冒頭から読める位置へ。この会話の外側はスクロールさせない。
    root.scrollTop += answer.getBoundingClientRect().top - root.getBoundingClientRect().top - 10;
  };
  return (
    <div className="answer-jump">
      <button type="button" className="btn btn-icon" aria-label="最新の回答へ" data-hover="最新の回答へ" onClick={jump}>
        <IconSend size={20} />
      </button>
    </div>
  );
}

/** これより低い領域では、サブペインに分けずに会話へ埋め込む */
const MIN_SPLIT_HEIGHT = 360;

/**
 * サブエージェントの一覧と、サブペインの開け閉め。
 * 新しいサブエージェントが動き出したら、タブの帯だけを出す（中身はタブを押したときに開く）。
 * 中身を開いているときは、そのまま見ているタブを変えない。終わっても勝手には畳まない。
 * full（スマホ）では自動では出さない（画面を奪わないため）。
 */
function useSubagents(session: SessionSummary, snapshot: TranscriptSnapshot | undefined, full: boolean) {
  const events = snapshot?.events;
  const subs = useMemo(() => {
    const list = snapshot?.subs ?? [];
    // CLI ごと止まったセッションでは、動いたままの記録も止まったものとして出す
    const dead = session.status === 'stopped' || session.status === 'error';
    return dead ? list.map((s): SubagentInfo => (s.state === 'running' ? { ...s, state: 'stopped', progress: undefined } : s)) : list;
  }, [snapshot?.subs, session.status]);
  const [ui, setUi] = useState<SubPaneState>({ visible: false, active: null, body: false });
  const known = useRef<{ sessionId: string; ids: Set<string> } | null>(null);

  useEffect(() => {
    if (!events) return;
    if (known.current?.sessionId !== session.id) {
      // 開いたときは、動いているものがあればタブの帯を出す
      known.current = { sessionId: session.id, ids: new Set(subs.map((s) => s.toolId)) };
      const running = subs.filter((s) => s.state === 'running');
      setUi(running.length > 0 && !full ? { visible: true, active: running[running.length - 1].toolId, body: false } : { visible: false, active: null, body: false });
      return;
    }
    const ids = known.current.ids;
    const fresh = subs.filter((s) => !ids.has(s.toolId));
    for (const s of fresh) ids.add(s.toolId);
    const started = fresh.filter((s) => s.state === 'running');
    if (started.length === 0 || full) return;
    const last = started[started.length - 1].toolId;
    // 中身を開いて見ているときはそのまま。それ以外は帯だけ出し、▴ で開いたときに新しいものを見せる
    setUi((u) => (u.visible && u.body ? u : { visible: true, active: last, body: false }));
  }, [subs, events, session.id, full]);

  return { subs, ui, setUi };
}

/** 毎秒の描き直しは時計だけにする。 */
function WorkElapsed({ start }: { start: string }) {
  const now = useNow(1000);
  const sec = Math.max(0, Math.floor((now - Date.parse(start)) / 1000));
  if (!Number.isFinite(sec)) return null;
  const min = Math.floor(sec / 60);
  const hours = Math.floor(min / 60);
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {hours > 0 && `${hours}時間`}{min > 0 && `${min % 60}分`}{sec % 60}秒
    </span>
  );
}

export function SessionView({
  session,
  focused = true,
  autoRead = true,
  subLayout = 'split',
  aboveComposer,
}: {
  session: SessionSummary;
  focused?: boolean;
  /** フォーカス中に既読にするか（ペインを閉じて自動でフォーカスが移ったときは、触るまで既読にしない） */
  autoRead?: boolean;
  /** サブエージェントの出し方（スマホは 'full'） */
  subLayout?: 'split' | 'full';
  /** 入力欄のすぐ上に出すもの（iPad / Web の「ペインに戻す」） */
  aboveComposer?: React.ReactNode;
}) {
  // 返答の断片は次々に届くので、会話の描き直しは 100ms ごとに 1 回までにする
  const scroller = useRef<HTMLDivElement>(null);
  const visible = usePaneVisible(scroller);
  const last = useRef<ReturnType<typeof getState>['events'][string] | undefined>(undefined);
  const rawEvents = useThrottledStore(s =>
    visible || last.current?.[0]?.sessionId !== session.id ? s.events[session.id] : last.current, 100);
  useLayoutEffect(() => { last.current = rawEvents; }, [rawEvents]);
  // 表示している間は、このセッションの通知を出さない（Hub に presence で伝える）
  useViewingSession(session.id);
  const previousSnapshot = useRef<TranscriptSnapshot | undefined>(undefined);
  const snapshot = useMemo(() => rawEvents && transcriptSnapshot(rawEvents, session.status === 'running',
    previousSnapshot.current?.events[0]?.sessionId === session.id ? previousSnapshot.current : undefined),
    [rawEvents, session.id, session.status]);
  useLayoutEffect(() => { previousSnapshot.current = snapshot; }, [snapshot]);
  const events = snapshot?.events;
  const items = snapshot?.items ?? [];
  const check = scopeRequest(items, session);
  const full = subLayout === 'full';
  const { subs, ui, setUi } = useSubagents(session, snapshot, full);
  const area = useRef<HTMLDivElement>(null);
  const [short, setShort] = useState(false);
  const layout: SubLayout = full ? 'full' : short ? 'inline' : 'split';

  // ペインの高さが足りないときは、サブペインに分けずに会話へ埋め込む
  useEffect(() => {
    const el = area.current;
    if (!el || full) return;
    const ro = new ResizeObserver(() => setShort(el.clientHeight < MIN_SPLIT_HEIGHT));
    ro.observe(el);
    return () => ro.disconnect();
  }, [full]);

  const subMap = useMemo(() => new Map(subs.map((s) => [s.toolId, s])), [subs]);
  const select = useCallback((toolId: string) => setUi(() => ({ visible: true, active: toolId, body: true })), [setUi]);
  const waiting = useCallback(
    (sub: SubagentInfo) =>
      session.pendingApprovals.some((a) => sub.toolIds.has(a.requestId)) || session.pendingQuestions.some((q) => sub.toolIds.has(q.requestId)),
    [session.pendingApprovals, session.pendingQuestions],
  );
  const renderItem = useCallback((it: Item) => <ItemView item={it} session={session} focused={focused} />, [session, focused]);
  const subCtx = useMemo(
    () => ({ sessionId: session.id, subs: subMap, layout, select, waiting, renderItem }),
    [session.id, subMap, layout, select, waiting, renderItem],
  );
  const showPane = layout !== 'inline' && ui.visible && subs.length > 0;
  const lastUserKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === 'user') return items[i].key;
    return undefined;
  }, [items]);
  // 履歴の追加で同じ回答の DOM が作り直されたときも、監視先を切り替える。
  const [answer, setAnswer] = useState<HTMLDivElement | null>(null);
  const answerKey = latestAnswerKey(items, session.status);
  const older = useStore((s) => s.older[session.id]);
  const first = rawEvents?.[0]?.seq;
  const anchor = useRef<{ first: number; restore: () => void } | null>(null);
  const previous = useCallback(async (marker: HTMLElement) => {
    const el = scroller.current;
    // ストアの更新から描画までの間に、次のページまで先読みしない。
    if (!el || first === undefined || getState().events[session.id]?.[0]?.seq !== first) return true;
    const saved = { first, restore: captureHistoryPosition(el, marker) };
    anchor.current = saved;
    await loadOlder(session.id);
    const changed = getState().events[session.id]?.[0]?.seq !== first;
    if (!changed && anchor.current === saved) anchor.current = null;
    return changed || !getState().older[session.id];
  }, [session.id, first]);
  const stick = useRef(true);
  const jump = useStore(s => s.outputJump?.id === session.id ? s.outputJump : undefined);
  const jumpKey = useMemo(() => {
    if (!jump || !events) return;
    const msg = events.find(e => e.seq === jump.seq);
    const start = msg?.type === 'message' ? events.find(e => e.type === 'message_delta' && e.messageId === msg.messageId) : undefined;
    return 'a' + (start?.seq ?? jump.seq);
  }, [jump, events]);
  useEffect(() => {
    if (!jump || first === undefined || !events) return;
    if (jump.seq < first && older) {
      void loadOlder(session.id).then(() => {
        if (getState().outputJump === jump && getState().events[session.id]?.[0]?.seq === first) {
          jumpToOutput();
          showToast('以前の回答を取得できませんでした');
        }
      });
      return;
    }
    const node = scroller.current?.querySelector<HTMLElement>('[data-answer="' + jumpKey + '"]');
    if (node) {
      stick.current = false;
      node.scrollIntoView({block:'center'});
      node.animate?.([{background:'var(--accent-bg)'},{background:'transparent'}],1800);
    } else showToast('元の回答が見つかりません');
    jumpToOutput();
  }, [jump, first, older, events, session.id, jumpKey]);
  useLayoutEffect(() => {
    stick.current = true;
    anchor.current = null;
  }, [session.id]);
  const files = useFiles(session.id);
  const [dragging, setDragging] = useState(false);
  const canAttach = useStore((s) => s.info?.agents[session.agent]?.attachments === true) && !session.archived;

  useEffect(() => {
    void loadEvents(session.id);
    return retainEvents(session.id);
  }, [session.id]);

  // フォーカス中で画面が見えているときに、未読を既読にする。
  // 「未読にする」の印（markedUnread）も、フォーカスを移して開き直したときや新しい内容が届いたときに外す。
  // 印そのものは依存に入れない（このペインのメニューで「未読にする」を選んだ直後に、すぐ既読へ戻さないため）
  useEffect(() => {
    if (!focused || !autoRead) return;
    if (session.readSeq >= session.lastSeq && !getState().sessions[session.id]?.markedUnread) return;
    const mark = () => {
      if (document.visibilityState === 'visible') void api.read(session.id, session.lastSeq).catch(() => {});
    };
    const t = setTimeout(mark, 400);
    document.addEventListener('visibilitychange', mark);
    return () => {
      clearTimeout(t);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [focused, autoRead, session.id, session.lastSeq, session.readSeq]);

  // 一番下にいるときは、新しい内容に合わせてスクロールする
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
    const saved = anchor.current;
    if (saved && first !== undefined && first < saved.first) {
      if (!stick.current) saved.restore();
      anchor.current = null;
    }
  }, [items, first, session.id]);

  // 会話の中に出ていない許可要求・質問（読み込み前など）も必ず表示する
  const approvals = useDelegationApprovals(session.id);
  const shownApprovals = new Set(items.filter((i) => i.kind === 'approval').map((i) => (i.kind === 'approval' ? i.req.requestId : '')));
  const shownQuestions = new Set(items.filter((i) => i.kind === 'question').map((i) => (i.kind === 'question' ? i.req.requestId : '')));

  return (
    <div
      className={dragging ? 'session-drop dragging' : 'session-drop'}
      style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' }}
      // ファイルをペインにドロップすると添付する
      onDragOver={(e) => {
        if (!canAttach || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!canAttach || e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        setDragging(false);
        files.add([...e.dataTransfer.files]);
      }}
    >
      <WorkspaceSummary session={session} />
      {session.status === 'error' && session.lastError && (
        <div className="banner banner-error">
          <span className="ellipsis" data-hover={session.lastError}>{session.lastError.split('\n')[0]}</span>
        </div>
      )}
      {session.archived && (
        <div className="banner banner-info">
          {session.projectClosed ? <span>{session.projectClosed === 'removed' ? '登録解除済みのプロジェクトです' : 'アーカイブ済みのプロジェクトです'}（閲覧のみ）</span> : <>
          <span>アーカイブ済みのセッションです（読むことはできます）</span>
          <button className="btn" style={{ height: 28 }} onClick={() => void unarchiveSession(session.id)}>
            アーカイブを解除
          </button>
          </>}
        </div>
      )}
      {session.status === 'stopped' && !session.archived && (
        <div className="banner banner-info">
          <span>{session.statusReason ?? '停止しています'}</span>
          {session.resumable && (
            <button className="btn" style={{ height: 28 }} onClick={() => run(() => api.resume(session.id))}>
              再開
            </button>
          )}
        </div>
      )}
      <SubCtx.Provider value={subCtx}>
      {/* 本流の会話と、その下のサブペイン（スマホでは全面に重ねる） */}
      <div ref={area} style={{ flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
      <div
        {...autoScrollbar}
        ref={scroller}
        style={{ flex: '1 1 auto', overflowY: 'auto', minHeight: 0, overscrollBehavior: 'contain', overflowAnchor: 'none' }}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        <div className="transcript">
          {/* ページごとに監視し直し、折りたたみで先頭がまだ見えていれば続けて読む。 */}
          {older && <HistoryStart key={session.id + ':' + first} scroller={scroller} load={previous} />}
          {!events && <div className="note">読み込み中…</div>}
          {/* 取得済みの行は画面外でも残し、スクロール中に高さや開閉状態を変えない。 */}
          <Fragment key={session.id}>
            {items.map(it => (
              <ItemView key={it.key} item={it} session={session} focused={focused} lastUser={it.key === lastUserKey}
                answerRef={it.key === answerKey ? setAnswer : undefined} />
            ))}
          </Fragment>
          {check && <ScopeCheck key={session.id + ':' + check.seq} session={session} request={check} />}
          {session.pendingApprovals.concat(approvals)
            .filter((a) => !shownApprovals.has(a.requestId))
            .map((a) => (
              <Fragment key={a.requestId}>
                <SubOrigin requestId={a.requestId} />
                <ApprovalCard session={session} req={a} focused={focused} />
              </Fragment>
            ))}
          {session.pendingQuestions
            .filter((q) => !shownQuestions.has(q.requestId))
            .map((q) => (
              <Fragment key={q.requestId}>
                <SubOrigin requestId={q.requestId} />
                <QuestionCard session={session} req={q} />
              </Fragment>
            ))}
          {(session.status === 'running' || session.status === 'starting') && (
            <div className="note st-running">
              ● {session.status === 'starting' ? '準備中…' : session.compact?.state === 'running' ? '会話を圧縮しています…' : '作業中…'}
              {session.status === 'running' && <> <WorkElapsed start={workStartedAt(events ?? [], session.statusSince)} /></>}
            </div>
          )}
        </div>
      </div>
      {answerKey && answer && <AnswerJump key={session.id + answerKey} scroller={scroller} answer={answer} />}
      {showPane && <SubPane subs={subs} ui={ui} setUi={setUi} layout={full ? 'full' : 'split'} area={area} />}
      </div>
      </SubCtx.Provider>
      {aboveComposer}
      <DelegationButton sessionId={session.id} />
      <Composer session={session} files={files} />
    </div>
  );
}
