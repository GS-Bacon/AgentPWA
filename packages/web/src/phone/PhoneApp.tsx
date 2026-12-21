import { t } from '../lib/lang.ts';
import { toggleArchive } from '../lib/projectActions.ts';
// iPhone: 下部タブ（セッション / 設定）と、上部のプロジェクトのタブ（すべて / プロジェクト…）。
// AI はプロジェクトごとに固定なので、プロジェクトのタブの横のアイコンで示す。
// セッションの詳細へは1画面ずつ遷移する。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SessionHeading } from '../components/SessionHeading.tsx';
import { sessionDetail, sessionJob } from '../lib/sessionOverview.ts';
import type { SessionSummary } from '@agentpwa/hub/api';
import { DEFAULT_AGENT, isAgentKind, type AgentKind } from '@agentpwa/shared';
import { discardIfEmpty, onSessionCreatedByAgent, onSessionsClosed, onViewRequest, sortedSessions, useStore, waitingCount } from '../lib/store.ts';
import type { ArchiveSectionProps } from '../App.tsx';
import { elapsed, projectHeadStyle, projectListStyle, shortPath, statusView, timeLabel } from '../lib/format.ts';
import { archivedSessions, buildProjects, findProject, folderOf, hiddenSession, listedProjects, useFolderColor, useSessionFolder, type Project, type ProjectRef } from '../lib/projects.ts';
import { setLater } from '../lib/sessionActions.ts';
import { ApprovalInline, useNow } from '../components/Requests.tsx';
import { activateOnKey, ArchiveToggle, AutoWarn, BackButton, ConnState, EmptyState, PinMark, SessionMenu, sessionSwipeItems, ShowMoreButton, StatusDot, StatusLabel, useShowMore } from '../components/common.tsx';
import { CompactMark } from '../components/Compact.tsx';
import { SessionControls } from '../components/SessionControls.tsx';
import { ContextLine } from '../components/ContextMeter.tsx';
import { SessionView } from '../components/SessionView.tsx';
import { NewSessionForm, startSessionIn } from '../components/NewSession.tsx';
import { FileViewer, Settings, TodoPane, TodoRefPane } from '../components/lazy.tsx';
import { uniqueTodos } from '../lib/overview.ts';
import { TodoCounts } from '../components/todo/TodoCounts.tsx';
import { aidbDbFor } from '../lib/aidb.ts';
import { onPushOpen, parseSessionUrl, parseTodoUrl } from '../lib/push.ts';
import { requestTodoFocus } from '../lib/store.ts';
import { Outputs, OUTPUTS } from '../components/Outputs.tsx';
import { onOpenFile } from '../lib/viewer.ts';
import { onOpenRef } from '../lib/aidbRefs.ts';
import { AgentIcon, IconGear, IconGlobe, IconPlus, IconTodo } from '../components/Icons.tsx';

type Route =
  | { name: 'list'; project: string | null }
  | { name: 'settings' }
  | { name: 'session'; id: string }
  | { name: 'file'; id: string; path: string }
  /** aidb の Todo（docs/architecture.md の 5.2）。db は DB 名、path はプロジェクトのフォルダ */
  | { name: 'todo'; db: string; path: string; agent?: AgentKind }
  /** 会話の中の番号から開いた Todo の詳細（docs/architecture.md の 5.2「会話の中の番号」）。id はセッション、ref はレコード */
  | { name: 'ref'; id: string; ref: string; db?: string }
  | { name: 'new'; project?: ProjectRef };

function parse(hash: string): Route {
  const [path, query = ''] = hash.replace(/^#/, '').split('?');
  const [, a, b] = path.split('/');
  if (a === 'settings') return { name: 'settings' };
  if (a === 's' && b) return { name: 'session', id: b };
  if (a === 'f' && b) return { name: 'file', id: b, path: new URLSearchParams(query).get('path') ?? '' };
  if (a === 'r' && b) {
    const q = new URLSearchParams(query);
    return { name: 'ref', id: b, ref: q.get('id') ?? '', db: q.get('db') || undefined };
  }
  if (a === 'p' && b) return { name: 'list', project: decodeURIComponent(b) };
  if (a === 't' && b) {
    const q = new URLSearchParams(query);
    const agent = q.get('agent');
    return { name: 'todo', db: decodeURIComponent(b), path: q.get('path') ?? '', agent: isAgentKind(agent) ? agent : undefined };
  }
  if (a === 'new') {
    const q = new URLSearchParams(query);
    const cwd = q.get('cwd');
    const requested = q.get('agent');
    const agent = isAgentKind(requested) ? requested : DEFAULT_AGENT;
    return { name: 'new', project: cwd ? { path: cwd, agent } : undefined };
  }
  return { name: 'list', project: null };
}

function useRoute(): [Route, (hash: string, replace?: boolean) => void] {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (hash: string, replace = false) => {
    if (replace) history.replaceState(null, '', hash);
    else history.pushState(null, '', hash);
    setRoute(parse(hash));
  };
  return [route, go];
}

/** セッションの行。「すべて」ではプロジェクト名（と AI のアイコン）、プロジェクトのタブではマシン名を添える */
function PhoneRow({ s, now, onOpen, showProject }: { s: SessionSummary; now: number; onOpen: () => void; showProject: boolean }) {
  const place = showProject ? (
    <>
      <AgentIcon agent={s.agent} size={12} /> {s.folderName || shortPath(s.cwd)}
    </>
  ) : (
    s.machine
  );
  if (s.rank <= 3) {
    const approval = s.pendingApprovals[0];
    const question = s.pendingQuestions[0];
    return (
      <article className={`row${s.rank === 1 ? ' row-attention' : ''}`} onClick={onOpen} role="button" tabIndex={0} onKeyDown={activateOnKey(onOpen)}>
        <div className="row-top">
          <StatusLabel s={s} />
          <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <PinMark s={s} />
            <AutoWarn s={s} />
            <CompactMark s={s} />
            <span className="muted">{timeLabel(s, now)}</span>
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <h3 className="row-title">{s.title}</h3>
          <p className="row-sub">{place}</p>
        </div>
        {approval && <ApprovalInline session={s} req={approval} />}
        {question && <p style={{ fontSize: 14, lineHeight: 1.5 }}>{question.prompt}</p>}
        {s.rank === 3 && s.activity && <p className="row-sub ellipsis">{s.activity}</p>}
      </article>
    );
  }
  const status = statusView(s);
  return (
    <div className="row row-compact" onClick={onOpen} role="button" tabIndex={0} onKeyDown={activateOnKey(onOpen)}>
      <span className={`dot ${status.cls}`} aria-hidden="true">●</span>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span className="row-title ellipsis">{s.title}</span>
        <span className="muted ellipsis" style={{ fontSize: 12 }}>
          {s.rank === 4 ? (
            <>
              {showProject && <>{place} · </>}
              <span className="mono">{s.activity ?? status.label + '…'}</span>
            </>
          ) : (
            <>{place}{!s.archived && (s.status !== 'idle' || s.laterSince) && <span className={status.cls}> · {status.label}</span>}</>
          )}
        </span>
      </div>
      <PinMark s={s} />
      <AutoWarn s={s} />
      <CompactMark s={s} />
      <span className="muted" style={{ fontSize: 12, flex: 'none' }}>{s.archived ? elapsed(s.updatedAt, now) : timeLabel(s, now)}</span>
    </div>
  );
}

const SWIPE_BTN_W = 72;

interface SwipeAction {
  label: string;
  onClick: () => void;
  danger?: boolean;
}

/**
 * 左にスワイプすると操作のボタン（ピン止め・未読・アーカイブ・削除）が出る行。
 * 縦のスクロールはブラウザに任せ（touch-action: pan-y）、横の動きだけを扱う。開いている行は1つだけ。
 */
function SwipeRow({ id, color, openId, setOpenId, actions, children }: { id: string; color?: Project['color']; openId: string | null; setOpenId: (id: string | null) => void; actions: SwipeAction[]; children: React.ReactNode }) {
  const width = actions.length * SWIPE_BTN_W;
  const open = openId === id;
  const [drag, setDrag] = useState<number | null>(null);
  // 指を離したときの判定は、描画を待たずに最新の位置で行う（速いスワイプでも取りこぼさない）
  const st = useRef<{ x: number; y: number; base: number; decided: boolean; horiz: boolean; pos: number } | null>(null);
  const moved = useRef(false);
  const offset = drag ?? (open ? -width : 0);
  const end = () => {
    const s0 = st.current;
    st.current = null;
    if (s0?.horiz) setOpenId(s0.base === 0 ? (s0.pos < -48 ? id : null) : s0.pos > -width + 48 ? null : id);
    setDrag(null);
  };
  return (
    <div style={{ position: 'relative', overflow: 'hidden' }}>
      <div className="swipe-actions" style={{ width }} aria-hidden={!open}>
        {actions.map((a) => (
          <button
            key={a.label}
            className={a.danger ? 'swipe-btn swipe-danger' : 'swipe-btn'}
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOpenId(null);
              a.onClick();
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
      <div
        className="swipe-content"
        style={{ ...projectListStyle(color), transform: `translateX(${offset}px)`, transition: drag === null ? 'transform .18s ease-out' : 'none' }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          moved.current = false;
          st.current = { x: e.clientX, y: e.clientY, base: open ? -width : 0, decided: false, horiz: false, pos: open ? -width : 0 };
        }}
        onPointerMove={(e) => {
          const s0 = st.current;
          if (!s0) return;
          const dx = e.clientX - s0.x;
          const dy = e.clientY - s0.y;
          if (!s0.decided) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            s0.decided = true;
            s0.horiz = Math.abs(dx) > Math.abs(dy);
            if (s0.horiz) e.currentTarget.setPointerCapture(e.pointerId);
          }
          if (!s0.horiz) return;
          moved.current = true;
          s0.pos = Math.max(-width - 24, Math.min(0, s0.base + dx));
          setDrag(s0.pos);
        }}
        onPointerUp={end}
        onPointerCancel={() => {
          st.current = null;
          setDrag(null);
        }}
        onClickCapture={(e) => {
          // スワイプの直後のクリックと、開いている行のタップ（閉じるだけ）では、セッションを開かない
          if (moved.current) {
            moved.current = false;
            e.preventDefault();
            e.stopPropagation();
          } else if (open) {
            e.preventDefault();
            e.stopPropagation();
            setOpenId(null);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}

/** 上部のプロジェクトのタブ（横にスクロール） */
function ProjectTabs({ projects, current, total, go }: { projects: Project[]; current: string | null; total: number; go: (h: string, replace?: boolean) => void }) {
  const ref = useRef<HTMLElement>(null);
  // 選んだタブが見えるようにする
  useLayoutEffect(() => {
    ref.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [current]);
  const tab = (project: Project | null) => {
    const key = project?.key ?? null;
    const count = project?.waiting ?? total;
    const on = current === key;
    return (
      <a
        key={key ?? 'all'}
        href={key ? `#/p/${encodeURIComponent(key)}` : '#/'}
        onClick={(e) => {
          e.preventDefault();
          go(key ? `#/p/${encodeURIComponent(key)}` : '#/', true);
        }}
        aria-current={on ? 'page' : undefined}
        className={project ? 'project-tab' : undefined}
        style={{
          ...(project && projectListStyle(project.color)),
          flex: 'none', height: 44, padding: '0 10px', display: 'flex', alignItems: 'center', gap: 6, textDecoration: 'none',
          borderBottom: `2px solid ${on ? 'var(--tab-active)' : 'transparent'}`, color: on ? 'var(--fg)' : 'var(--fg-muted)', fontWeight: on ? 600 : 500, fontSize: 13, whiteSpace: 'nowrap',
        }}
      >
        {project ? <><AgentIcon agent={project.agent} />{project.name}</> : 'すべて'}
        {count > 0 && <span className="count" style={{ minWidth: 16, height: 16 }}>{count}</span>}
      </a>
    );
  };
  return (
    <nav ref={ref} aria-label={t("プロジェクト", "Projects")} style={{ flex: 'none', display: 'flex', background: 'var(--bg-muted)', borderBottom: '1px solid var(--border)', padding: '0 8px', overflowX: 'auto', scrollbarWidth: 'none' }}>
      {tab(null)}
      {projects.map(tab)}
    </nav>
  );
}

function ListScreen({ projectKey, archivedOpen, setArchivedOpen, go }: ArchiveSectionProps & { projectKey: string | null; go: (h: string, replace?: boolean) => void }) {
  const sessions = useStore((s) => s.sessions);
  const info = useStore((s) => s.info);
  const ready = useStore((s) => s.ready);
  const now = useNow();
  const [openId, setOpenId] = useState<string | null>(null);
  const [archiveProjectsOpen, setArchiveProjectsOpen] = useState(false);
  const projects = buildProjects(info, sessions);
  const archivedProjects = projects.filter((p) => p.archived);
  const project = projectKey ? findProject(projects, projectKey) : undefined;
  // 非表示のプロジェクトはタブに出さない（開いているときと、対応待ち・作業中のセッションがあるときは出す）。
  // 「すべて」にも、そのプロジェクトのセッションは対応待ち・作業中のものだけを出す
  const [search, setSearch] = useState('');
  const [opening, setOpening] = useState(false);
  const query = search.trim().toLowerCase();
  const match = (s: SessionSummary) => !query || s.title.toLowerCase().includes(query) || s.folderName.toLowerCase().includes(query);
  const tabs = query ? projects : listedProjects(projects).shown;
  if ((project?.hidden || project?.archived) && !tabs.some((p) => p.key === project.key)) tabs.push(project);
  const list = (project ? project.sessions : sortedSessions(sessions).filter((s) => query || !hiddenSession(info, s))).filter(match);
  const archived = archivedSessions(sessions, project?.key).filter(match);

  // 一覧からは添付先が未選択なので、PC でペインが空のときと同じく新規の会話に結び付ける。
  const openViewer = async () => {
    if (!project?.viewerUrl || project.archived || opening) return;
    const folder = folderOf(info, project.path, project.agent);
    if (!folder) return;
    const origin = location.hash;
    setOpening(true);
    const session = await startSessionIn(folder);
    setOpening(false);
    if (!session) return;
    if (origin !== location.hash) {
      discardIfEmpty([session.id]);
      return;
    }
    go(`#/s/${session.id}`);
    go(`#/f/${session.id}?path=${encodeURIComponent(project.viewerUrl)}`);
  };
  const row = (s: SessionSummary) => (
    <SwipeRow
      key={s.id}
      id={s.id}
      color={folderOf(info, s.cwd, s.agent)?.color}
      openId={openId}
      setOpenId={setOpenId}
      actions={sessionSwipeItems(s)}
    >
      <PhoneRow s={s} now={now} showProject={!project} onOpen={() => go(`#/s/${s.id}`)} />
    </SwipeRow>
  );
  const total = waitingCount(sessions);
  // ピン止めを先頭にまとめ、残りを「対応待ち / 作業中 / 後で読む / アイドル」に分ける。アイドルとアーカイブ済みは多いと長いので、LIST_PAGE 件ずつ出す
  const pinned = list.filter((s) => s.pinned);
  const rest = list.filter((s) => !s.pinned);
  const mine = rest.filter((s) => !s.archived && s.rank <= 3);
  const running = rest.filter((s) => !s.archived && s.rank === 4);
  const later = rest.filter((s) => !s.archived && s.rank === 5);
  const idle = rest.filter((s) => s.archived || s.rank === 6);
  const idlePage = useShowMore(idle);
  const archivedPage = useShowMore(archived);
  const newHash = project ? `#/new?cwd=${encodeURIComponent(project.path)}&agent=${project.agent}` : '#/new';
  // aidb の Todo（docs/architecture.md の 5.2）。DB が結び付いたプロジェクトでは、一覧の先頭に「Todo n・? m」の行を出す
  const todoDb = project?.registered && !project.archived ? aidbDbFor(info, project.path) : undefined;
  const canCreate = !project || (project.registered && !project.archived);
  const dbStatus = useStore(s => s.aidb);
  const todos = uniqueTodos(tabs.flatMap(p => {
    const db = p.registered && !p.archived && aidbDbFor(info, p.path);
    return db ? [{ db, p, questions: dbStatus[db]?.questions ?? 0 }] : [];
  }));
  const todoRow = ({ db, p, questions }: typeof todos[number]) => (
    <button key={db} className="todo-entry" style={{ minHeight: 46, padding: '0 16px', gap: 8 }}
      onClick={() => go(`#/t/${encodeURIComponent(db)}?path=${encodeURIComponent(p.path)}&agent=${p.agent}`)}>
      <IconTodo size={16} />
      <span className="ellipsis">{p.name}</span>
      {questions > 0 && <span style={{ color: 'var(--question)' }}>{t("質問", "Question")}</span>}
      <TodoCounts db={db} />
    </button>
  );
  return (
    <>
      <header style={{ flex: 'none', padding: 'calc(16px + var(--safe-top)) 16px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, background: 'var(--bg-muted)' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          {project ? (
            <>
              <h1 className="ellipsis" style={{ fontSize: 22, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
                <AgentIcon agent={project.agent} size={18} />
                {project.name}
              </h1>
              <p className="mono muted ellipsis" style={{ fontSize: 11 }}>{project.path}</p>
            </>
          ) : (
            <>
              <h1 style={{ fontSize: 22, fontWeight: 600 }}>{t("セッション", "Sessions")}</h1>
              <p style={{ fontSize: 13 }} className="muted">
                {list.length} セッション
                {total > 0 && (
                  <>
                    {' · '}
                    <span style={{ color: 'var(--attention)', fontWeight: 600 }}>対応待ち {total} 件</span>
                  </>
                )}{' '}
                <ConnState />
              </p>
            </>
          )}
        </div>
        {canCreate && (
          <button className="btn btn-lg" onClick={() => go(newHash)} style={{ flex: 'none' }}>
            <IconPlus />
            {t("新規", "New")}
          </button>
        )}
      </header>
      <ProjectTabs projects={tabs} current={project ? project.key : null} total={total} go={go} />
      <main style={{ flex: '1 1 auto', overflowY: 'auto', minHeight: 0 }}>
        <div className="phone-tools">
          <input type="search" className="input" aria-label={t("セッションを検索", "Search sessions")} placeholder={t("セッションを検索", "Search sessions")} value={search} onChange={(e) => setSearch(e.target.value)} />
          {project?.viewerUrl && !project.archived && (
            <button className="btn btn-lg" disabled={opening} data-hover="新しいセッションでビュワーを開く" onClick={() => void openViewer()} aria-label={`${project.name} のビュワーを新しいセッションで開く`}>
              <IconGlobe size={16} /> ビュワー
            </button>
          )}
        </div>
        {!project && !query && ready && <>
          {list.length > 0 && <p className="list-heading">
            会話の確認 {list.filter(s => s.pendingApprovals.length || s.pendingQuestions.length).length}
            {' · '}作業中 {list.filter(s => s.rank === 4).length}
            {' · '}完了・未読 {list.filter(s => s.status === 'idle' && s.unread).length}
          </p>}
          {todos.filter(t => t.questions > 0).map(todoRow)}
          {todos.some(t => !t.questions) && <details>
            <summary className="list-heading" style={{ minHeight: 44 }}>その他の Todo（{todos.filter(t => !t.questions).length}）</summary>
            {todos.filter(t => !t.questions).map(todoRow)}
          </details>}
        </>}
        {project?.archived && <button className="btn btn-lg" style={{ margin: 12 }} onClick={() => void toggleArchive(project)}>アーカイブを解除</button>}
        {project && todoDb && (
          <button
            className="todo-entry"
            style={{ minHeight: 48, padding: '0 16px', fontSize: 14, gap: 10 }}
            onClick={() => go(`#/t/${encodeURIComponent(todoDb)}?path=${encodeURIComponent(project.path)}&agent=${project.agent}`)}
          >
            <IconTodo size={18} />
            <TodoCounts db={todoDb} />
          </button>
        )}
        {ready && projectKey && !project && <EmptyState text="プロジェクトが見つかりません" />}
        {ready && list.length === 0 && (project || !projectKey) && (
          <EmptyState
            large
            text={query ? t("一致するセッションがありません", "No matching sessions") : projects.length === 0 ? t("プロジェクトがまだありません", "No projects yet") : 'セッションはまだありません'}
            action={!query && canCreate ? { label: t("新しいセッションを始める", "Start a new session"), onClick: () => go(newHash) } : undefined}
          />
        )}
        {pinned.length > 0 && <h2 className="list-heading">ピン止め · {pinned.length}</h2>}
        {pinned.map(row)}
        {mine.length > 0 && <h2 className="list-heading">対応待ち · {mine.length}</h2>}
        {mine.map(row)}
        {running.length > 0 && <h2 className="list-heading">作業中 · {running.length}</h2>}
        {running.map(row)}
        {later.length > 0 && <h2 className="list-heading">後で読む · {later.length}</h2>}
        {later.map(row)}
        {idle.length > 0 && <h2 className="list-heading">{project?.archived ? '会話履歴' : 'アイドル'} · {idle.length}</h2>}
        {idlePage.shown.map(row)}
        <ShowMoreButton rest={idlePage.rest} onClick={idlePage.more} className="show-more show-more-lg" />
        {!project && archivedProjects.length > 0 && <>
          <ArchiveToggle large label="アーカイブ済みのプロジェクト" open={archiveProjectsOpen} count={archivedProjects.length} onToggle={() => setArchiveProjectsOpen(!archiveProjectsOpen)} />
          {archiveProjectsOpen && archivedProjects.map((p) => (
            <button key={p.key} className="todo-entry" style={{ minHeight: 44, padding: '0 16px', gap: 8 }} onClick={() => go('#/p/' + encodeURIComponent(p.key))}>
              <AgentIcon agent={p.agent} /><span className="ellipsis">{p.name}</span>
            </button>
          ))}
        </>}
        {archived.length > 0 && (
          <>
            <ArchiveToggle large label="アーカイブ済みのセッション" open={archivedOpen} count={archived.length} onToggle={() => setArchivedOpen(!archivedOpen)} />
            {archivedOpen && (
              <>
                {archivedPage.shown.map(row)}
                <ShowMoreButton rest={archivedPage.rest} onClick={archivedPage.more} className="show-more show-more-lg" />
              </>
            )}
          </>
        )}
      </main>
    </>
  );
}

/** Todo の画面。見出しはセッションの画面と同じ形（戻る 44px・プロジェクトの色） */
function TodoScreen({ db, path, agent, back }: { db: string; path: string; agent?: AgentKind; back: () => void }) {
  const color = useFolderColor(path, agent);
  return (
    <div
      className="vv-frame"
      style={{
        display: 'flex', flexDirection: 'column', paddingTop: 'var(--safe-top)',
        // 上の帯を隠したときも、時計の並ぶ所はプロジェクトの色のままにする
        background: projectHeadStyle(color).background ?? 'var(--bg-muted)',
      }}
    >
      <TodoPane
        db={db}
        path={path}
        agent={agent}
        lead={
          <BackButton large onClick={back} />
        }
      />
      <div style={{ flex: 'none', height: 'var(--safe-bottom)', background: 'var(--bg)' }} />
    </div>
  );
}

function DetailScreen({ id, back }: { id: string; back: () => void }) {
  const s = useStore((st) => st.sessions[id]);
  const folder = useSessionFolder(s);
  const job = sessionJob(s?.job, folder?.tags);
  const now = useNow();
  if (!s) {
    return (
      <div className="empty" style={{ paddingTop: 'calc(48px + var(--safe-top))' }}>
        <span>セッションが見つかりません</span>
        <button className="btn" onClick={back}>{t("戻る", "Back")}</button>
      </div>
    );
  }
  return (
    <div className="vv-frame" style={{ display: 'flex', flexDirection: 'column', background: 'var(--bg)', paddingBottom: 'var(--safe-bottom)' }}>
      {/* 案件があるときも高さは44px。下端の線はコンテキストの使用量 */}
      <header className="session-head" style={{ paddingTop: 'var(--safe-top)', ...projectHeadStyle(folder?.color) }}>
        <div className="session-head-row" style={{ height: 'var(--control-lg)', padding: '0 2px 0 0', gap: 4 }}>
          <BackButton large onClick={back} />
          <StatusDot s={s} now={now} />
          <SessionHeading s={s} job={job} />
          <SessionControls session={s} />
          <SessionMenu
            s={s}
            size={44}
            head={
              <>
                <b style={{ whiteSpace: 'pre-line' }}>{sessionDetail(s)}</b>
                {job && <span>案件　{job.label}</span>}
                <span className="muted">{s.folderName}{s.machine ? ` · ${s.machine}` : ''}</span>
              </>
            }
            extra={s.archived || s.laterSince ? undefined : [{ label: '後で読むに追加して戻る', onClick: () => void setLater(s.id, true).then(back) }]}
          />
        </div>
        <ContextLine session={s} />
      </header>
      <SessionView session={s} focused subLayout="full" />
    </div>
  );
}

function TabBar({ route, go }: { route: Route; go: (h: string, replace?: boolean) => void }) {
  const sessions = useStore((s) => s.sessions);
  const active = route.name === 'settings' ? 'settings' : 'list';
  const tab = (key: 'list' | 'settings', hash: string, label: string, icon: React.ReactNode, count?: number) => {
    const on = active === key;
    return (
      <a
        href={hash}
        onClick={(e) => {
          e.preventDefault();
          go(hash, true);
        }}
        aria-current={on ? 'page' : undefined}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3, textDecoration: 'none', color: on ? 'var(--fg)' : 'var(--fg-muted)', fontSize: 11, fontWeight: on ? 600 : 500 }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {icon}
          {count ? <span className="count" style={{ minWidth: 16, height: 16 }}>{count}</span> : null}
        </span>
        {label}
      </a>
    );
  };
  return (
    <nav aria-label="タブ" style={{ flex: 'none', minHeight: 58, padding: '6px 16px calc(6px + var(--safe-bottom))', background: 'var(--bg-muted)', borderTop: '1px solid var(--border)', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
      {tab(
        'list',
        '#/',
        t("セッション", "Sessions"),
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h10" />
        </svg>,
        waitingCount(sessions),
      )}
      {tab('settings', '#/settings', t("設定", "Settings"), <IconGear size={22} />)}
    </nav>
  );
}

export function PhoneApp({ archivedOpen, setArchivedOpen }: ArchiveSectionProps) {
  const [route, go] = useRoute();
  const back = () => {
    if (history.length > 1) history.back();
    else go('#/', true);
  };
  // 表示中のセッションがアーカイブ・削除されたら（どの端末で操作しても）一覧に戻る
  const routeRef = useRef(route);
  routeRef.current = route;
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(
    () =>
      onSessionsClosed((ids) => {
        const r = routeRef.current;
        if ((r.name === 'session' || r.name === 'file' || r.name === 'ref') && ids.includes(r.id)) goRef.current('#/', true);
      }),
    [],
  );
  // 会話の中のパスをタップしたら、全画面のビュワーを重ねて開く（戻るで会話に戻る）
  useEffect(() => onOpenFile((sid, path) => goRef.current(`#/f/${sid}?path=${encodeURIComponent(path)}`)), []);
  // 会話の中の Todo の番号を押したら、全画面の Todo の詳細を重ねて開く（戻るで会話に戻る）。
  // 詳細を開いたまま別の番号を押したとき（詳細の中の会話は無いので、ふつうは起きない）は、重ねずに置き換える
  useEffect(
    () =>
      onOpenRef((sid, id, db) => {
        const hash = `#/r/${sid}?${new URLSearchParams({ id, ...(db ? { db } : {}) })}`;
        goRef.current(hash, routeRef.current.name === 'ref');
      }),
    [],
  );
  // 通知を押したとき: そのセッション・Todo を全画面で開く（Service Worker と画面の中のトーストから届く）
  useEffect(
    () =>
      onPushOpen((url) => {
        const sid = parseSessionUrl(url);
        if (sid) goRef.current(`#/s/${sid}`);
        else if (parseTodoUrl(url)) goRef.current(url.slice(url.indexOf('#')));
      }),
    [],
  );
  // Todo の URL にレコードがあれば（通知から開いたとき）、ペインに開いてもらう
  const todoTarget = route.name === 'todo' ? parseTodoUrl(location.hash) : null;
  const focusKey = todoTarget?.id ? `${todoTarget.db}:${todoTarget.coll}:${todoTarget.id}` : '';
  useEffect(() => {
    if (todoTarget?.id) requestTodoFocus(todoTarget.db, todoTarget.coll, todoTarget.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);
  // AI が Hub の API で開かせたページ・ファイルは、そのセッションを見ているときだけ全画面のビュワーで開く
  // （ほかの画面を見ているときに割り込まない。ビュワーを開いていれば置き換える）
  useEffect(
    () =>
      onViewRequest((sid, target) => {
        const r = routeRef.current;
        if ((r.name !== 'session' && r.name !== 'file') || r.id !== sid) return;
        goRef.current(`#/f/${sid}?path=${encodeURIComponent(target)}`, r.name === 'file');
      }),
    [],
  );
  // AI が作ったセッションは、その会話の画面を開く（戻るで元の画面に戻る）
  useEffect(() => onSessionCreatedByAgent((id) => goRef.current(`#/s/${id}`)), []);
  // 表示していたセッションから離れたとき（一覧に戻った・別のセッションを開いた）、空なら消す
  const shownId = route.name === 'session' || route.name === 'file' || route.name === 'ref' ? route.id : null;
  const prevShown = useRef(shownId);
  useEffect(() => {
    const prev = prevShown.current;
    prevShown.current = shownId;
    if (prev && prev !== shownId) discardIfEmpty([prev]);
  }, [shownId]);

  if (route.name === 'session') return <DetailScreen id={route.id} back={back} />;
  if (route.name === 'file') {
    return (
      <div className="vv-frame" style={{ display: 'flex', flexDirection: 'column', background: 'var(--bg)', paddingTop: 'var(--safe-top)', paddingBottom: 'var(--safe-bottom)' }}>
        {route.path === OUTPUTS ? <Outputs key={route.id} id={route.id} lead={<BackButton large onClick={back}/>} onAnswer={back}/> : <FileViewer
          sessionId={route.id}
          path={route.path}
          lead={
            <BackButton large onClick={back} />
          }
        />}
      </div>
    );
  }
  if (route.name === 'ref') {
    return (
      <div className="vv-frame" style={{ display: 'flex', flexDirection: 'column', background: 'var(--bg)', paddingTop: 'var(--safe-top)', paddingBottom: 'var(--safe-bottom)' }}>
        <TodoRefPane
          sessionId={route.id}
          id={route.ref}
          db={route.db}
          lead={
            <BackButton large onClick={back} />
          }
        />
      </div>
    );
  }
  if (route.name === 'todo') {
    return <TodoScreen db={route.db} path={route.path} agent={route.agent} back={back} />;
  }
  if (route.name === 'new') {
    return <NewSessionForm project={route.project} fullscreen onClose={back} onCreated={(s) => go(`#/s/${s.id}`, true)} />;
  }
  return (
    <div className="vv-frame" style={{ display: 'flex', flexDirection: 'column' }}>
      {route.name === 'settings' ? (
        <>
          <header style={{ flex: 'none', padding: 'calc(16px + var(--safe-top)) 16px 12px', background: 'var(--bg-muted)', borderBottom: '1px solid var(--border)' }}>
            <h1 style={{ fontSize: 22, fontWeight: 600 }}>{t("設定", "Settings")}</h1>
          </header>
          <main style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
            <Settings fullscreen />
          </main>
        </>
      ) : (
        <ListScreen projectKey={route.project} archivedOpen={archivedOpen} setArchivedOpen={setArchivedOpen} go={go} />
      )}
      <TabBar route={route} go={go} />
    </div>
  );
}
