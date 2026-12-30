// 左の一覧の、プロジェクト見出しより下の部分。開閉はプロジェクト・案件ごとに端末に覚える。
import type { ReactNode } from 'react';
import type { ProjectTag, SessionSummary } from '@agentpwa/hub/api';
import { IconPlus } from '../components/Icons.tsx';
import { EmptyState, ShowMoreButton, useShowMore } from '../components/common.tsx';
import { useDescribe } from '../lib/aidbRefs.ts';
import { setWorkspaceOpen, workspaceOpen, type LayoutState } from '../lib/layout.ts';
import { folderOf, type Project } from '../lib/projects.ts';
import { useStore } from '../lib/store.ts';

interface JobGroup {
  key: string;
  name: string;
  description?: string;
  sessions: SessionSummary[];
  canStart: boolean;
}

/** 案件の照合は大文字小文字を区別せず、開始時は登録された表記をそのまま使う。 */
export function jobGroups(project: Project, options: string[], tags: ProjectTag[]): JobGroup[] {
  const groups = new Map<string, JobGroup>();
  function group(name: string, registered: boolean) {
    const id = name.toLowerCase();
    let item = groups.get(id);
    if (!item) {
      item = { key: JSON.stringify([project.key, id]), name, sessions: [], canStart: registered };
      groups.set(id, item);
    }
    return item;
  }
  for (const name of options) group(name, true);
  for (const tag of tags) group(tag.name, true).description = tag.description;
  for (const s of project.sessions) group(s.job ?? '', !s.job).sessions.push(s);
  // 候補から外れた案件も残す。未指定の会話は最後にまとめる。
  const common = groups.get('');
  if (common) groups.delete('');
  return common ? [...groups.values(), common] : [...groups.values()];
}

/** 対象以外のプロジェクトと案件、固定グループの開閉状態には触れない。 */
export function setJobFolds(collapsed: string[], keys: string[], fold: boolean): string[] {
  const next = new Set(collapsed);
  for (const key of keys) {
    if (fold) next.add(key);
    else next.delete(key);
  }
  return [...next];
}

interface Rows {
  row: (session: SessionSummary) => ReactNode;
  keep: (session: SessionSummary) => boolean;
}

function SessionRows({ sessions, row, keep }: Rows & { sessions: SessionSummary[] }) {
  const page = useShowMore(sessions, keep, 3);
  return (
    <>
      <div className="project-rows">{page.shown.map(row)}</div>
      <ShowMoreButton rest={page.rest} onClick={page.more} />
    </>
  );
}

export function ProjectSessions({ project, db, layout, update, onNew, searching, ...rows }: Rows & {
  project: Project;
  db?: string;
  layout: LayoutState;
  update: (fn: (l: LayoutState) => LayoutState) => void;
  onNew: (job?: string) => void;
  searching: boolean;
}) {
  const folder = useStore(st => folderOf(st.info, project.path, project.agent));
  const tags = folder?.tags;
  const expanded = workspaceOpen(layout, project.key);
  const schema = useDescribe(db);
  const options = schema?.collections.flatMap(c => c.fields.job?.options ?? []) ?? [];
  const grouped = layout.groupedProjects?.includes(project.key) ?? false;
  // 検索中はヒットした会話を、畳んだ案件に隠さず一覧で出す。
  const switchable = !searching && (grouped || options.length > 0 || !!tags?.length || project.sessions.some(s => s.job));
  const groups = switchable && grouped ? jobGroups(project, options, tags ?? []) : [];
  const collapsed = new Set(layout.collapsed);
  const allClosed = groups.every(g => collapsed.has(g.key));
  const fold = (keys: string[], close: boolean) => update(l => ({ ...l, collapsed: setJobFolds(l.collapsed, keys, close) }));
  const changeMode = (byJob: boolean) => update(l => {
    const other = (l.groupedProjects ?? []).filter(k => k !== project.key);
    return { ...l, groupedProjects: byJob ? [...other, project.key] : other };
  });
  return (
    <>
      {!searching && !!folder?.workspace?.length && (
        <div className="project-workspace">
          <div className="project-job-head">
            <button className="project-toggle" aria-expanded={expanded}
              onClick={() => update(l => setWorkspaceOpen(l, project.key, !expanded))}>
              <span className={`disclosure${expanded ? ' open' : ''}`} aria-hidden="true">▸</span>
              ワークスペース（{folder.workspace.length + 1}）
            </button>
          </div>
          {expanded && (
            <ul aria-label={`${project.name} の登録フォルダとアクセス権`}>
              {[folder, ...folder.workspace].map(f => (
                <li key={f.path} data-hover={`${f.name} · ${f.path}`}>
                  <span className="ellipsis">{f.name}</span>
                  {f === folder && <small>メイン</small>}
                  <small className="muted">{'access' in f && f.access === 'read' ? '読み取り専用' : '読み書き'}</small>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {switchable && (
        <div className={groups.length ? 'project-modes grouped' : 'project-modes'} role="group" aria-label={`${project.name} の表示`}>
          <button className="btn btn-ghost" aria-pressed={grouped} onClick={() => changeMode(true)}>案件別</button>
          <button className="btn btn-ghost" aria-pressed={!grouped} onClick={() => changeMode(false)}>一覧</button>
          {groups.length > 0 && (
            <button className="btn btn-ghost fold-jobs" onClick={() => fold(groups.map(g => g.key), !allClosed)}>
              {allClosed ? 'すべて開く' : 'すべて畳む'}
            </button>
          )}
        </div>
      )}
      {groups.length ? groups.map(g => {
        const open = !collapsed.has(g.key);
        const name = g.name || '共通';
        const label = [name, g.description].filter(Boolean).join(' ');
        return (
          <div key={g.key} className="project-job">
            <div className="project-job-head">
              <button className="project-toggle" aria-expanded={open} data-hover={label} onClick={() => fold([g.key], open)}>
                <span className={`disclosure${open ? ' open' : ''}`} aria-hidden="true">▸</span>
                <b className="ellipsis">{name}</b>
                {g.description && <span className="ellipsis">{g.description}</span>}
                <small className="muted">{g.sessions.length}</small>
              </button>
              {project.registered && !project.archived && g.canStart && (
                <button className="btn btn-ghost btn-icon-sm" aria-label={`${project.name} の ${label} で新しいセッション`}
                  data-hover={`${label} で新しいセッション`} onClick={() => onNew(g.name || undefined)}>
                  <IconPlus size={14} />
                </button>
              )}
            </div>
            {open && <SessionRows sessions={g.sessions} {...rows} />}
          </div>
        );
      }) : project.sessions.length ? (
        <SessionRows sessions={project.sessions} {...rows} />
      ) : <EmptyState inline text="セッションはまだありません" />}
    </>
  );
}
