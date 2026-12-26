import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AgentIcon, IconCheck } from '../components/Icons.tsx';
import { SearchField } from '../components/ListControls.tsx';
import { EmptyState } from '../components/common.tsx';
import { PhoneSheet } from './PhoneSheet.tsx';
import { autoScrollbar } from '../lib/autoScrollbar.ts';
import { projectListStyle } from '../lib/format.ts';
import { t } from '../lib/lang.ts';
import { buildProjects, findProject, hiddenSession, listedProjects, type Project } from '../lib/projects.ts';
import { useStore, waitingCount } from '../lib/store.ts';

export function SessionListIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h10" />
    </svg>
  );
}

interface Props {
  current: string | null;
  close: () => void;
  select: (key: string | null) => void;
}

/** セッションの検索とは独立して、プロジェクト名で絞り込む。 */
export function ProjectSheet({ current, close, select }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const sessions = useStore(s => s.sessions);
  const info = useStore(s => s.info);
  const projects = useMemo(() => buildProjects(info, sessions), [info, sessions]);
  const selected = current ? findProject(projects, current) : undefined;
  const query = search.trim().toLowerCase();
  const rows = query ? projects.filter(p => p.name.toLowerCase().includes(query)) : listedProjects(projects).shown;
  // 非表示・アーカイブ済みでも開いているプロジェクトは残す。
  if (!query && selected && !rows.some(p => p.key === selected.key)) rows.push(selected);
  const total = Object.values(sessions).filter(s => !s.archived && !hiddenSession(info, s)).length;

  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const active = !query && box.querySelector<HTMLElement>('[aria-current]');
    box.scrollTop = active ? active.offsetTop - (box.clientHeight - active.offsetHeight) / 2 : 0;
  }, [current, query]);

  const row = (p: Project | null) => {
    const key = p?.key ?? null;
    const count = p?.waiting ?? waitingCount(sessions);
    const size = p?.sessions.length ?? total;
    const on = key === (selected?.key ?? null);
    return (
      <button key={key ?? 'all'} className="phone-project" style={p ? projectListStyle(p.color) : undefined}
        aria-current={on ? 'page' : undefined} onClick={() => select(key)}>
        {p ? <AgentIcon agent={p.agent} size={16} /> : <SessionListIcon />}
        <span className="phone-project-name">{p?.name ?? t('すべて', 'All')}</span>
        {count > 0 && <span className="count" aria-label={t(`対応待ち ${count} 件`, `${count} pending`)}>{count}</span>}
        <span className="muted">{t(`${size} 件`, String(size))}</span>
        <span className="phone-project-check">{on && <IconCheck size={18} />}</span>
      </button>
    );
  };
  const label = t('プロジェクト', 'Projects');
  const placeholder = t('プロジェクトを検索', 'Search projects');
  return (
    <PhoneSheet label={label} close={close}>
      <div className="phone-tools">
        <SearchField label={placeholder} placeholder={placeholder} value={search} onChange={setSearch} />
      </div>
      <div ref={list} className="dialog-body" {...autoScrollbar}>
        {rows.map(row)}
        {!rows.length && <EmptyState text={query ? t('一致するプロジェクトがありません', 'No matching projects') : t('プロジェクトがまだありません', 'No projects yet')} />}
      </div>
      {row(null)}
    </PhoneSheet>
  );
}
