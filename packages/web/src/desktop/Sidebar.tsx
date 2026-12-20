import { OutputMenu } from '../components/Outputs.tsx';
import { t } from '../lib/lang.ts';
import { deleteProject, toggleArchive } from '../lib/projectActions.ts';
// iPad / Web の左の一覧: プロジェクト（作業フォルダ）ごとにセッションをまとめる。
// AI はプロジェクトごとに固定なので、プロジェクト名の横のアイコンだけで示す。
import { useCallback, useRef, useState } from 'react';
import { AGENT_KINDS, type AgentKind } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import { getState, moveProject, needsAnswer, setProjectHidden, useStore, waitingCount } from '../lib/store.ts';
import { sessionDetail } from '../lib/sessionOverview.ts';
import { AGENT_LABEL, PROJECT_COLOR_VAR, elapsed, statusView, timeLabel } from '../lib/format.ts';
import { openSessionInNewPane, openTodo, type LayoutState } from '../lib/layout.ts';
import { useDescribe } from '../lib/aidbRefs.ts';
import { folderByPath } from '../lib/projects.ts';
import { aidbDbFor } from '../lib/aidb.ts';
import { TodoCounts } from '../components/todo/TodoCounts.tsx';
import { archivedSessions, buildProjects, listedProjects, projectKey, sidebarGroups, type Project, type ProjectRef, type SidebarEntry } from '../lib/projects.ts';
import { useNow } from '../components/Requests.tsx';
import { ArchiveToggle, AutoWarn, ConnState, ContextMenu, EmptyState, PinMark, sessionMenuItems, ShowMoreButton, StatusLabel, UsageCompact, useLongPress, useShowMore } from '../components/common.tsx';
import { CompactMark } from '../components/Compact.tsx';
import { AgentIcon, IconClock, IconGear, IconGlobe, IconPaneLock, IconPlus, IconSidebar, IconTodo, ProjectSwatch } from '../components/Icons.tsx';
import { ProjectSettings } from '../components/ProjectSettings.tsx';
import { SettingsPopup, settingsPoint, type SettingsPoint } from './SettingsPopup.tsx';
import { ProjectEditor } from './ProjectEditor.tsx';

export const DRAG_TYPE = 'application/x-agentpwa-session';
// dragover 中は getData が読めないので、ロック済みの会話を移そうとしているかの判定に使う。
export let draggingSessionId: string | null = null;
/** プロジェクトの並べ替え用（ペインへのドロップとは別の種類にする） */
const PROJECT_DRAG_TYPE = 'application/x-agentpwa-project';

/**
 * ドラッグしたプロジェクト（from。projectKey）を、target の前か後ろへ動かす。並び順は設定ファイルの folders の順（全端末で共有）。
 */
function dropProject(from: string, target: string, after: boolean): void {
  const folders = getState().info?.folders ?? [];
  const i = folders.findIndex((f) => projectKey(f.path, f.agent) === from);
  let to = folders.findIndex((f) => projectKey(f.path, f.agent) === target);
  if (i < 0 || to < 0 || from === target) return;
  if (after) to++;
  if (i < to) to--;
  void moveProject(folders[i], to);
}

type Update = (fn: (s: LayoutState) => LayoutState) => void;
/** 行の右クリック・長押しでメニューを開く */
type OnMenu = (id: string, x: number, y: number) => void;
/** プロジェクトの見出しの右クリック・長押しでメニューを開く */
type OnProjectMenu = (p: Project, x: number, y: number) => void;

/** 固定グループでは「後で読む」の印よりも元の状態を示す。 */
function summaryStatus(s: SessionSummary) {
  if (s.status === 'idle') return s.unread ? { label: '未読', cls: 'st-unread' } : { label: '既読', cls: 'st-idle' };
  if (s.status === 'running') return { label: '進行中', cls: 'st-running' };
  return statusView(s.laterSince ? { ...s, laterSince: undefined } : s);
}

function SideRow({ s, project, paneNo, selected, now, onOpen, onMenu }: { s: SessionSummary; project?: Project; paneNo?: number; selected: boolean; now: number; onOpen: () => void; onMenu: OnMenu }) {
  const longPress = useLongPress((x, y) => onMenu(s.id, x, y));
  const overview = sessionDetail(s);
  const status = project ? summaryStatus(s) : statusView(s);
  const sub = project ? null : s.archived ? (
    <span className="srow-sub ellipsis muted">
      {s.folderName} · {elapsed(s.updatedAt, now)}
    </span>
  ) : s.rank <= 3 && s.status !== 'idle' ? (
    <span className="srow-sub ellipsis">
      <StatusLabel s={s} withTime now={now} />
    </span>
  ) : s.rank === 5 ? (
    <span className="srow-sub ellipsis">
      <StatusLabel s={s} /> <span className="muted">· {timeLabel(s, now)}</span>
    </span>
  ) : s.status === 'stopped' || s.status === 'error' ? (
    <span className="srow-sub ellipsis muted">{status.label} · {elapsed(s.updatedAt, now)}</span>
  ) : null;
  const detail = project ? `${project.name} · ${status.label}` : sub ? undefined : status.label;
  return (
    <div
      className={`srow${project ? ' summary-row' : ''}${s.rank === 1 ? ' srow-attention' : ''}${selected ? ' selected' : ''}`}
      draggable={!project}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, s.id);
        e.dataTransfer.effectAllowed = 'copyMove';
        draggingSessionId = s.id;
      }}
      onDragEnd={() => { draggingSessionId = null; }}
      onClick={onOpen}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(s.id, e.clientX, e.clientY);
      }}
      {...longPress}
      role="button"
      tabIndex={0}
      aria-haspopup="menu"
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onOpen();
        }
        // キーボードでもメニューを開ける（Shift+F10 / コンテキストメニューキー）
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          onMenu(s.id, r.left + 24, r.bottom);
        }
      }}
      data-hover={detail ? `${overview}\n${detail} · ${timeLabel(s, now)}` : overview}
      style={project ? { borderLeftColor: project.color ? PROJECT_COLOR_VAR[project.color] : 'var(--border)' } : { paddingLeft: selected ? 26 : 28 }}
    >
      {project && <span className={`summary-dot ${status.cls}`} aria-hidden="true" />}
      {!project && (!sub || s.rank === 6 || s.archived) && (
        <span className={`dot ${status.cls}`} aria-hidden="true">
          ●
        </span>
      )}
      <span className="srow-main">
        <span className="srow-title ellipsis" style={s.rank === 6 ? { fontWeight: 500 } : undefined}>{s.title}</span>
        {detail && <span className="sr-only">{detail}</span>}
        {sub}
      </span>
      <PinMark s={project ? { pinned: s.pinned } : s} />
      <AutoWarn s={s} />
      <CompactMark s={s} />
      {project && <time className="muted">{timeLabel(s, now)}</time>}
      {paneNo && (
        <span className={project && selected ? 'pane-tag pane-tag-on' : 'pane-tag'} data-hover={`ペイン${paneNo}で表示中`} aria-label={`ペイン${paneNo}で表示中`}>
          {paneNo}
        </span>
      )}
    </div>
  );
}

/** プロジェクトの並べ替え・設定の対象にしない、一覧先頭の固定グループ。 */
function SummaryGroup({ later, entries, collapsed, toggle, row }: {
  later: boolean;
  entries: SidebarEntry[];
  collapsed: boolean;
  toggle: () => void;
  row: (entry: SidebarEntry) => React.ReactNode;
}) {
  const title = later ? '後で読む' : '確認・未読・進行中';
  return (
    <section aria-label={title}>
      <div className="summary-head">
        <button className="project-toggle" aria-expanded={!collapsed} onClick={toggle}>
          <span className={`disclosure${collapsed ? '' : ' open'}`} aria-hidden="true">▸</span>
          {later ? <IconClock size={15} /> : <IconSidebar size={15} />}
          <span className="ellipsis">{title}</span>
          <small className="muted">{entries.length}</small>
          <span className="summary-lock muted" data-hover="並べ替え不可" aria-label="並べ替え不可">
            <IconPaneLock locked size={13} />
          </span>
        </button>
      </div>
      {!collapsed && (entries.length ? entries.map(row) : <EmptyState inline text="該当するセッションはありません" />)}
    </section>
  );
}

function JobRows({sessions, row}: {sessions: SessionSummary[]; row: (s: SessionSummary) => React.ReactNode}) {
  const page = useShowMore(sessions, s => s.pinned || s.rank <= 5);
  return <>{page.shown.map(row)}<ShowMoreButton rest={page.rest} onClick={page.more}/></>;
}

function ProjectGroup({
  p,
  collapsed,
  toggle,
  onNew,
  onViewer,
  layout,
  update,
  now,
  onMenu,
  onProjectMenu,
  onProjectSettings,
}: {
  p: Project;
  collapsed: boolean;
  toggle: () => void;
  onNew: (project: ProjectRef, job?: string) => void;
  onViewer: (project: ProjectRef, url: string) => void;
  layout: LayoutState;
  update: Update;
  now: number;
  onMenu: OnMenu;
  onProjectMenu: OnProjectMenu;
  onProjectSettings: (key: string, point: SettingsPoint) => void;
}) {
  const headLongPress = useLongPress((x, y) => p.registered && onProjectMenu(p, x, y));
  const paneNo = new Map(layout.panes.map((x, i) => [x.sessionId, i + 1]));
  const focusedSession = layout.panes.find((x) => x.id === layout.focused)?.sessionId;
  // 並べ替えでドラッグ中のプロジェクトが、この見出しの上半分（before）か下半分（after）にあるか
  const [dropAt, setDropAt] = useState<'before' | 'after' | null>(null);
  // 多いときは LIST_PAGE 件ずつ出す。ピン止め・あなたの番・実行中と、ペインに出しているものは常に出す
  const page = useShowMore(p.sessions, (s) => s.pinned || s.rank <= 5 || paneNo.has(s.id));
  const accepts = (e: React.DragEvent) => p.registered && e.dataTransfer.types.includes(PROJECT_DRAG_TYPE);
  // aidb の Todo（docs/architecture.md の 5.2）。DB が結び付いたプロジェクトだけ、見出しの下に「Todo n・? m」の行を出す
  const todoDb = useStore((st) => (p.registered && !p.archived ? aidbDbFor(st.info, p.path) : undefined));
  const tags = useStore(st => folderByPath(st.info, p.path, p.agent)?.tags);
  const schema = useDescribe(collapsed ? undefined : todoDb);
  const jobs = new Map<string, string>();
  for (const job of schema?.collections.flatMap(c => c.fields.job?.options ?? []) ?? []) jobs.set(job.toLowerCase(), job);
  for (const t of tags ?? []) if (!jobs.has(t.name.toLowerCase())) jobs.set(t.name.toLowerCase(), t.name);
  const grouped = layout.groupedProjects?.includes(p.key) ?? false;
  const row = (s: SessionSummary) => (
    <SideRow key={s.id} s={s} now={now} paneNo={paneNo.get(s.id)} selected={s.id === focusedSession} onOpen={() => update((l) => openSessionInNewPane(l, s.id))} onMenu={onMenu} />
  );
  const groups = new Map<string, SessionSummary[]>([...jobs.keys()].map(key => [key, []]));
  for (const s of p.sessions) {
    const key = s.job?.toLowerCase() ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  const todoPane = todoDb ? layout.panes.find((x) => x.todo?.db === todoDb) : undefined;
  return (
    <div>
      <div
        draggable={p.registered}
        onDragStart={(e) => {
          e.dataTransfer.setData(PROJECT_DRAG_TYPE, p.key);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => {
          if (!accepts(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const r = e.currentTarget.getBoundingClientRect();
          setDropAt(e.clientY < r.top + r.height / 2 ? 'before' : 'after');
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt(null);
        }}
        onDrop={(e) => {
          if (!accepts(e)) return;
          e.preventDefault();
          const from = e.dataTransfer.getData(PROJECT_DRAG_TYPE);
          const r = e.currentTarget.getBoundingClientRect();
          setDropAt(null);
          if (from) dropProject(from, p.key, e.clientY >= r.top + r.height / 2);
        }}
        onDragEnd={() => setDropAt(null)}
        onContextMenu={(e) => {
          if (!p.registered) return;
          e.preventDefault();
          onProjectMenu(p, e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          // キーボードでもメニューを開ける（Shift+F10 / コンテキストメニューキー）
          if (p.registered && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            onProjectMenu(p, r.left + 24, r.bottom);
          }
        }}
        {...headLongPress}
        data-hover={p.registered ? 'ドラッグで並べ替え・右クリックでメニュー' : undefined}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, padding: '0 6px 0 8px', minHeight: 36, borderBottom: '1px solid var(--border)',
          background: 'var(--bg-muted)', position: 'sticky', top: 0, zIndex: 1,
        }}
      >
        {dropAt && (
          <span aria-hidden="true" style={{ position: 'absolute', left: 0, right: 0, height: 2, background: 'var(--link)', pointerEvents: 'none', ...(dropAt === 'before' ? { top: -1 } : { bottom: -1 }) }} />
        )}
        <button className="project-toggle" onClick={toggle} aria-expanded={!collapsed} data-hover={`${p.path}（${AGENT_LABEL[p.agent]}）`}>
          <span className={`disclosure${collapsed ? '' : ' open'}`} aria-hidden="true">
            ▸
          </span>
          <AgentIcon agent={p.agent} />
          <span className="ellipsis" style={{ fontSize: 13, fontWeight: 600 }}>{p.name}</span>
          <ProjectSwatch color={p.color} />
          {!p.registered && <span className="muted" style={{ fontSize: 11, flex: 'none' }}>登録外</span>}
          {p.archived && <span className="muted" style={{ fontSize: 11 }}>保管中</span>}
          {!p.archived && p.hidden && <span className="muted" style={{ fontSize: 11, flex: 'none' }}>非表示</span>}
          <span className="muted" style={{ fontSize: 11, flex: 'none' }}>{p.sessions.length}</span>
        </button>
        {p.waiting > 0 && <span className="count">{p.waiting}</span>}
        {p.registered && !p.archived && p.viewerUrl && (
          <button
            className="btn btn-ghost btn-icon-sm"
            aria-label={`${p.name} のビュワーを開く`}
            data-hover={`ビュワーを開く（${p.viewerUrl}）`}
            onClick={() => onViewer(p, p.viewerUrl!)}
          >
            <IconGlobe size={14} />
          </button>
        )}
        {p.registered && (
          <button
            className="btn btn-ghost btn-icon-sm"
            aria-label={`${p.name}（${AGENT_LABEL[p.agent]}）のプロジェクト設定`}
            data-hover="プロジェクトの設定"
            aria-haspopup="dialog"
            onClick={(e) => onProjectSettings(p.key, settingsPoint(e))}
          >
            <IconGear size={16} />
          </button>
        )}
        {p.registered && !p.archived && (
          <button className="btn btn-ghost btn-icon-sm" aria-label={`${p.name} で新しいセッション`} data-hover="このプロジェクトで新しいセッション" onClick={() => onNew(p)}>
            <IconPlus size={14} />
          </button>
        )}
      </div>
      {!collapsed && (jobs.size > 0 || grouped || p.sessions.some(s => s.job)) && (
        <button className="btn btn-ghost job-mode" aria-pressed={grouped} onClick={() => update(l => ({
          ...l, groupedProjects: grouped ? l.groupedProjects?.filter(k => k !== p.key) : [...(l.groupedProjects ?? []), p.key],
        }))}>{grouped ? '案件別 ▾' : '一覧 ▾'}</button>
      )}
      {!collapsed && todoDb && (
        <button
          className={`todo-entry${todoPane && todoPane.id === layout.focused ? ' on' : ''}`}
          data-hover={`Todo を開く（aidb: ${todoDb}）`}
          onClick={() => update((l) => openTodo(l, todoDb, p.path, p.agent))}
        >
          <IconTodo size={14} />
          <TodoCounts db={todoDb} />
          {todoPane && <span className="pane-tag" style={{ marginLeft: 'auto' }}>{layout.panes.indexOf(todoPane) + 1}</span>}
        </button>
      )}
      {!collapsed && (grouped ? [...groups].map(([key, sessions]) => {
        const groupKey = JSON.stringify([p.key, key]);
        const open = !layout.collapsed.includes(groupKey);
        const label = key.toUpperCase() || '共通';
        const description = tags?.find(t => t.name.toLowerCase() === key)?.description;
        return <div key={key} className="job-group">
          <div className="job-head">
            <button className="project-toggle" aria-expanded={open} onClick={() => update(l => ({
              ...l, collapsed: open ? [...l.collapsed, groupKey] : l.collapsed.filter(k => k !== groupKey),
            }))}>
              <span className={'disclosure' + (open ? ' open' : '')}>▸</span>
              <b>{label}</b><span className="ellipsis">{description}</span><small>{sessions.length}</small>
            </button>
            {p.registered && !p.archived && (!key || jobs.has(key)) &&
              <button className="btn btn-ghost btn-icon-sm" aria-label={label + ' で開始'} onClick={() => onNew(p, jobs.get(key))}><IconPlus size={14} /></button>}
          </div>
          {open && <JobRows sessions={sessions} row={row} />}
        </div>;
      }) : p.sessions.length ? <>
        {page.shown.map(row)}
        <ShowMoreButton rest={page.rest} onClick={page.more} />
      </> : <EmptyState inline text="セッションはまだありません" />)}
    </div>
  );
}

export function Sidebar({
  layout,
  update,
  onNew,
  onStartIn,
  onViewer,
  archivedOpen,
  setArchivedOpen,
  onSettings,
}: {
  layout: LayoutState;
  update: Update;
  /** 「新規」: 新しいセッションの画面を開く */
  onNew: (project?: ProjectRef) => void;
  /** プロジェクト横の＋: 画面を挟まずにそのプロジェクトでセッションを始める */
  onStartIn: (project: ProjectRef, job?: string) => void;
  /** プロジェクト横のビュワーのボタン: プロジェクトのビュワー（Web ページ）をペインに開く */
  onViewer: (project: ProjectRef, url: string) => void;
  archivedOpen: boolean;
  setArchivedOpen: (v: boolean) => void;
  onSettings: (point: SettingsPoint) => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const info = useStore((s) => s.info);
  const usage = useStore((s) => s.usage);
  const [popup, setPopup] = useState<{ point: SettingsPoint; key?: string } | null>(null);
  const folders = info?.folders ?? [];
  const index = popup?.key ? folders.findIndex((f) => projectKey(f.path, f.agent) === popup.key) : -1;
  const folder = folders[index];
  const [q, setQ] = useState('');
  const now = useNow();
  const query = q.trim().toLowerCase();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const onMenu = useCallback<OnMenu>((id, x, y) => setMenu({ id, x, y }), []);
  const closeMenu = useCallback(() => setMenu(null), []);
  const menuSession = menu ? sessions[menu.id] : undefined;
  const collapsed = new Set(layout.collapsed);
  const [projectMenu, setProjectMenu] = useState<{ p: Project; x: number; y: number } | null>(null);
  const onProjectMenu = useCallback<OnProjectMenu>((p, x, y) => setProjectMenu({ p, x, y }), []);
  const closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  // 非表示のプロジェクト（一覧の末尾に畳んでまとめる。開いたかどうかは画面を開いている間だけ覚える）
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [archiveProjectsOpen, setArchiveProjectsOpen] = useState(false);
  const all = buildProjects(info, sessions);
  const archivedProjects = query ? [] : all.filter((p) => p.archived);
  let archived = archivedSessions(sessions);
  // 検索するときは、非表示のプロジェクトも探す
  const listed = query ? { shown: all, hiddenOnly: [] as Project[] } : listedProjects(all);
  const hiddenOnly = listed.hiddenOnly;
  let projects = listed.shown;
  if (query) {
    projects = projects
      .map((p) => p.name.toLowerCase().includes(query) ? p : { ...p, sessions: p.sessions.filter((s) => s.title.toLowerCase().includes(query)) })
      .filter((p) => p.sessions.length > 0 || p.name.toLowerCase().includes(query));
    archived = archived.filter((s) => s.title.toLowerCase().includes(query));
  }
  const summaries = sidebarGroups(query ? projects : all);
  const toggleGroup = (key: string) => update((l) => ({
    ...l, collapsed: l.collapsed.includes(key) ? l.collapsed.filter((k) => k !== key) : [...l.collapsed, key],
  }));
  const group = (p: Project) => (
    <ProjectGroup
      key={p.key}
      p={p}
      collapsed={!query && collapsed.has(p.key)}
      toggle={() => toggleGroup(p.key)}
      onNew={onStartIn}
      onViewer={onViewer}
      layout={layout}
      update={update}
      now={now}
      onMenu={onMenu}
      onProjectMenu={onProjectMenu}
      onProjectSettings={(key, point) => setPopup({ key, point })}
    />
  );
  const paneNo = new Map(layout.panes.map((x, i) => [x.sessionId, i + 1]));
  const focusedSession = layout.panes.find((x) => x.id === layout.focused)?.sessionId;
  const archivedPage = useShowMore(archived, (s) => paneNo.has(s.id));
  const summaryRow = ({ session: s, project }: SidebarEntry) => (
    <SideRow key={s.id} s={s} project={project} now={now} paneNo={paneNo.get(s.id)} selected={s.id === focusedSession}
      onOpen={() => update((l) => openSessionInNewPane(l, s.id))} onMenu={onMenu} />
  );
  const usageAgents = AGENT_KINDS.filter((a) => usage[a].length > 0);
  const total = waitingCount(sessions);
  const start = useRef(0);
  const width = layout.sidebarWidth ?? 300;
  const resize = (px: number) => update(l => ({...l, sidebarWidth: Math.max(200, Math.min(570, window.innerWidth - 260, Math.round(px)))}));
  return (
    <aside className="session-sidebar" style={{ width, flex: 'none', background: 'var(--bg-muted)', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', height: 40, borderBottom: '1px solid var(--border)', flex: 'none' }}>
        <h2 style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{t("プロジェクト", "Projects")}</h2>
        {total > 0 && (
          <span style={{ fontSize: 12, color: 'var(--attention)', fontWeight: 600 }}>
            対応待ち {total} 件
          </span>
        )}
        {folders.length > 0 && (
          <button
            className="btn btn-link"
            aria-label="プロジェクトを編集"
            aria-haspopup="dialog"
            data-hover="プロジェクトの設定と並べ替え"
            onClick={(e) => setPopup({ point: settingsPoint(e) })}
          >
            編集
          </button>
        )}
      </div>
      <div role="separator" className="sidebar-resize" tabIndex={0} aria-orientation="vertical" aria-label="一覧の幅" aria-valuenow={width} aria-valuemin={200} aria-valuemax={570}
        data-hover="ドラッグで幅を変更・ダブルクリックで元に戻す"
        onPointerDown={e => {
          if (e.button !== 0) return;
          start.current = e.clientX - e.currentTarget.parentElement!.offsetWidth;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX - start.current); }}
        onDoubleClick={() => resize(300)}
        onKeyDown={e => {
          if (e.key === 'Enter') resize(300);
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') resize(width + (e.key === 'ArrowLeft' ? -10 : 10));
          else return;
          e.preventDefault();
        }} />
      {popup && !popup.key && (
        <SettingsPopup kind="order" title="プロジェクトの編集" point={popup.point} onClose={() => setPopup(null)}>
          <ProjectEditor folders={folders} />
        </SettingsPopup>
      )}
      {popup && folder && (
        <SettingsPopup key={popup.key} kind="project" title={`${folder.name}（${AGENT_LABEL[folder.agent]}）の設定`}
          point={popup.point} onClose={() => setPopup(null)}>
          <div className="dialog-body project-edit-fields">
            <ProjectSettings folder={folder} index={index} count={folders.length} compact />
          </div>
        </SettingsPopup>
      )}
      {usageAgents.length > 0 && (
        <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--border)', flex: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {usageAgents.map((a) => (
            <UsageCompact key={a} agent={a} usage={usage[a]} now={now} />
          ))}
        </div>
      )}
      <div style={{ padding: '8px 10px', display: 'flex', gap: 8, borderBottom: '1px solid var(--border)', flex: 'none' }}>
        <label htmlFor="side-search" className="sr-only">セッションを検索</label>
        <input id="side-search" type="search" className="input" placeholder={t("検索…", "Search…")} value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, height: 'var(--control)', padding: '4px 8px' }} />
        <button className="btn" onClick={() => onNew()}>
          <IconPlus size={14} /> {t("新規", "New")}
        </button>
      </div>
      <div style={{ flex: '1 1 auto', overflowY: 'auto', minHeight: 0 }}>
        {(['later', 'active'] as const).map((key) => (
          <SummaryGroup key={key} later={key === 'later'} entries={summaries[key]} row={summaryRow}
            collapsed={collapsed.has(key)} toggle={() => toggleGroup(key)} />
        ))}
        {projects.length === 0 &&
          hiddenOnly.length === 0 && archivedProjects.length === 0 &&
          (query ? (
            <EmptyState text={`「${q.trim()}」に合うセッションはありません`} />
          ) : (
            <EmptyState text="プロジェクトがまだありません" action={{ label: t("新しいセッションを始める", "Start a new session"), onClick: () => onNew() }} />
          ))}
        {projects.map(group)}
        {hiddenOnly.length > 0 && (
          <div>
            <ArchiveToggle label="非表示のプロジェクト" open={hiddenOpen} count={hiddenOnly.length} onToggle={() => setHiddenOpen(!hiddenOpen)} />
            {hiddenOpen && hiddenOnly.map(group)}
          </div>
        )}
        {archivedProjects.length > 0 && (
          <div>
            <ArchiveToggle label="アーカイブ済みのプロジェクト" open={archiveProjectsOpen} count={archivedProjects.length} onToggle={() => setArchiveProjectsOpen(!archiveProjectsOpen)} />
            {archiveProjectsOpen && archivedProjects.map(group)}
          </div>
        )}
        {archived.length > 0 && (
          <div>
            <ArchiveToggle label="アーカイブ済みのセッション" open={archivedOpen || Boolean(query)} count={archived.length} onToggle={() => setArchivedOpen(!archivedOpen)} />
            {(archivedOpen || query) && (
              <>
                {archivedPage.shown.map((s) => (
                  <SideRow key={s.id} s={s} now={now} paneNo={paneNo.get(s.id)} selected={s.id === focusedSession} onOpen={() => update((l) => openSessionInNewPane(l, s.id))} onMenu={onMenu} />
                ))}
                <ShowMoreButton rest={archivedPage.rest} onClick={archivedPage.more} />
              </>
            )}
          </div>
        )}
      </div>
      {menu && menuSession && <ContextMenu x={menu.x} y={menu.y} top={<OutputMenu s={menuSession} close={closeMenu} />} items={sessionMenuItems(menuSession)} onClose={closeMenu} />}
      {projectMenu && (
        <ContextMenu
          x={projectMenu.x}
          y={projectMenu.y}
          items={[
            { label: 'プロジェクトの設定', onClick: () => setPopup({ key: projectMenu.p.key, point: { x: projectMenu.x, y: projectMenu.y } }) },
            ...(projectMenu.p.archived ? [] : [projectMenu.p.hidden
              ? { label: '再表示する', onClick: () => void setProjectHidden(projectMenu.p, false) }
              : { label: '非表示にする', onClick: () => void setProjectHidden(projectMenu.p, true) }]),
            { label: projectMenu.p.archived ? 'アーカイブを解除' : 'アーカイブ', onClick: () => void toggleArchive(projectMenu.p) },
            { label: 'プロジェクトを削除', danger: true, onClick: () => void deleteProject(projectMenu.p) },
          ]}
          onClose={closeProjectMenu}
        />
      )}
      <div style={{ borderTop: '1px solid var(--border)', padding: '6px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
        <ConnState />
        <span style={{ flex: 1 }} />
        <button className="btn btn-ghost" style={{ height: 30 }} aria-haspopup="dialog" onClick={(e) => onSettings(settingsPoint(e))}>
          <IconGear size={18} /> {t("設定", "Settings")}
        </button>
      </div>
    </aside>
  );
}

/** 一覧を畳んだときの細い帯（iPad 向け） */
export function Rail({ layout, update, onSettings }: { layout: LayoutState; update: Update; onSettings: (point: SettingsPoint) => void }) {
  const sessions = useStore((s) => s.sessions);
  const n = waitingCount(sessions);
  return (
    <nav aria-label={t("セッション", "Sessions")} style={{ width: 60, flex: 'none', background: 'var(--bg-muted)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '10px 0' }}>
      <button
        aria-label={`プロジェクト一覧${n ? `（待ち${n}）` : ''}`}
        className="btn btn-ghost"
        style={{ width: 44, height: 44, padding: 0, position: 'relative', color: 'var(--fg)' }}
        onClick={() => update((s) => ({ ...s, sidebarOpen: true }))}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h7l2 2h9v11H3z" />
        </svg>
        {n > 0 && <span className="count" style={{ position: 'absolute', top: 2, right: 2, minWidth: 16, height: 16, fontSize: 10 }}>{n}</span>}
      </button>
      <span style={{ width: 32, height: 1, background: 'var(--border)', margin: '4px 0' }} />
      {layout.panes.map((p, i) => {
        const s = p.sessionId ? sessions[p.sessionId] : undefined;
        const waiting = needsAnswer(s);
        const focused = layout.focused === p.id;
        return (
          <button
            key={p.id}
            data-hover={s?.title}
            aria-label={`ペイン${i + 1}${s ? ` ${s.title}` : p.todo ? ` Todo ${p.todo.db}` : p.todoRef ? ` Todo ${p.todoRef.id}` : '（空）'}`}
            onClick={() => update((l) => ({ ...l, focused: p.id, previewFocus: null }))}
            className={`btn${waiting ? ' btn-attention' : ''}`}
            style={{ width: 44, height: 36, padding: 0, fontSize: 12, fontWeight: 600, borderStyle: s || p.todo || p.todoRef ? 'solid' : 'dashed', outline: focused ? '2px solid var(--link)' : undefined, outlineOffset: -2 }}
          >
            {i + 1}
          </button>
        );
      })}
      <span style={{ flex: 1 }} />
      <button className="btn btn-ghost" aria-label={t("設定", "Settings")} style={{ width: 44, height: 44, padding: 0 }} aria-haspopup="dialog" onClick={(e) => onSettings(settingsPoint(e))}>
        <IconGear size={20} />
      </button>
    </nav>
  );
}
