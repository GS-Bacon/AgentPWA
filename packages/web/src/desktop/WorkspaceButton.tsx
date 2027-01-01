import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FolderEntry } from '@agentpwa/hub/api';
import { IconClose, IconPaneLock, IconPencil, IconRepository } from '../components/Icons.tsx';
import { api } from '../lib/api.ts';
import { t } from '../lib/lang.ts';

type Repositories = Set<string> | null | undefined;

export function WorkspaceFolders({ folder, repositories }: { folder: FolderEntry; repositories: Repositories }) {
  const rows = [folder, ...(folder.workspace ?? [])];
  const repos = rows.filter(row => repositories?.has(row.path));
  const extra = rows.filter(row => row !== folder && !repositories?.has(row.path));
  function render(row: typeof rows[number]) {
    const read = 'access' in row && row.access === 'read';
    return (
      <li key={row.path}>
        {repositories?.has(row.path) && <IconRepository size={15} />}
        <div>
          {row.name}
          {row === folder && <small>{t('メイン', 'Main')}</small>}
          <code>{row.path}</code>
        </div>
        <span className={read ? 'muted' : 'workspace-write'}>
          {read ? <IconPaneLock locked size={14} /> : <IconPencil size={14} />}
          {read ? t('読取専用', 'Read only') : t('読み書き', 'Read/write')}
        </span>
      </li>
    );
  }
  return (
    <div className="workspace-body">
      <h3>{folder.name}</h3>
      {repositories && !repositories.has(folder.path) && <ul>{render(folder)}</ul>}
      <div className="workspace-caption muted">
        <span>{repositories ? t('リポジトリ', 'Repositories') + ' ' + repositories.size : t('登録フォルダ', 'Folders')}</span>
        <span>{t('設定上の権限', 'Configured access')}</span>
      </div>
      <ul>{(repositories ? repos : rows).map(render)}</ul>
      {repositories && extra.length > 0 && <details>
        <summary>{t('補助フォルダ', 'Additional folders')}　{extra.length}</summary>
        <ul>{extra.map(render)}</ul>
      </details>}
      {!repositories && <p role="status">{repositories === null
        ? t('リポジトリを判別できないため、登録順に表示しています。', 'Repositories could not be identified. Showing folders in registration order.')
        : t('リポジトリを確認中…', 'Checking repositories…')}</p>}
      <p className="muted">{t('実際に編集できる範囲は会話の承認モードによっても変わります。変更の確認とコミットはリポジトリごとに行います。',
        'Session permissions also apply. Review and commit changes separately in each repository.')}</p>
    </div>
  );
}

export function WorkspaceButton({ folder, open, setOpen }: {
  folder: FolderEntry; open: boolean; setOpen: (open: boolean) => void;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [repositories, setRepositories] = useState<Repositories>();
  const [retry, setRetry] = useState(0);
  const roots = JSON.stringify([folder.machine, folder.path, ...(folder.workspace ?? []).map(row => row.path)]);
  useEffect(() => {
    setHost(button.current?.closest<HTMLElement>('.session-sidebar') ?? null);
  }, []);
  useEffect(() => {
    let current = true;
    setRepositories(undefined);
    api.workspaceRepositories(folder.path).then(
      paths => { if (current) setRepositories(new Set(paths)); },
      () => { if (current) setRepositories(null); },
    );
    return () => { current = false; };
  }, [roots, retry]);

  useEffect(() => {
    if (open && host && button.current?.matches(':focus-visible')) {
      panel.current?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [open, host]);

  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (e.target instanceof Element && !panel.current?.contains(e.target)
        && !button.current?.closest('.project-modes')?.contains(e.target)) setOpen(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || document.querySelector('.overlay, [role="menu"]')) return;
      e.preventDefault();
      close();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open, setOpen]);

  const label = t('リポジトリ', 'Repositories');
  return (
    <>
      <button ref={button} className="btn btn-ghost mode-icon workspace-toggle"
        aria-label={repositories ? t('リポジトリ ' + repositories.size + '件', 'Repositories: ' + repositories.size) : label}
        aria-expanded={open} aria-controls={open ? id : undefined}
        data-hover={open ? t('リポジトリの詳細を閉じる', 'Close repository details') : t('リポジトリと権限を表示', 'Show repositories and permissions')}
        onClick={() => {
          if (!open && repositories === null) setRetry(n => n + 1);
          setOpen(!open);
        }}>
        <IconRepository size={17} />{repositories?.size ?? '–'}
      </button>
      {/* スクロールする会話一覧の外に置き、案件や会話の行を押し下げない。 */}
      {open && host && createPortal(
        <div className="workspace-panel" role="dialog" aria-label={t('ワークスペース', 'Workspace') + ' · ' + folder.name} id={id} ref={panel}>
          <div className="sidebar-head">
            {t('ワークスペース', 'Workspace')}
            <button className="btn btn-ghost btn-icon-sm" aria-label={t('閉じる', 'Close')} onClick={close}><IconClose size={18} /></button>
          </div>
          <WorkspaceFolders folder={folder} repositories={repositories} />
        </div>, host)}
    </>
  );
}
