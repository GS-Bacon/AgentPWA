import { useState } from 'react';
import type { DirListing, FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import type { WorkspaceFolder } from '@agentpwa/shared';
import { api } from '../lib/api.ts';
import { setProjectWorkspace } from '../lib/store.ts';
import { useSessionFolder } from '../lib/projects.ts';
import { workspaceAccess } from '../lib/workspace.ts';

export function WorkspaceEditor({ folder }: { folder: FolderEntry }) {
  const [rows, setRows] = useState<WorkspaceFolder[]>();
  const [listing, setListing] = useState<DirListing>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reset = (draft?: WorkspaceFolder[]) => {
    setRows(draft);
    setListing(undefined);
    setError('');
  };
  const browse = async (path?: string) => {
    setBusy(true);
    setError('');
    try { setListing(await api.dirs(path, folder.machine)); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const save = async () => {
    if (!rows) return;
    setBusy(true);
    try { await setProjectWorkspace(folder, rows); reset(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  if (folder.agent !== 'codex') return <span className="project-value muted">追加フォルダ非対応（フォルダごとの編集制限を保証できません）</span>;
  const update = (i: number, patch: Partial<WorkspaceFolder>) => setRows(rows?.map((w, j) => i === j ? { ...w, ...patch } : w));
  const selected = listing?.path;
  const configured = folder.workspace ?? [];
  return <div className="workspace-editor">
    <div className="project-value">
      <span className="muted">ワークスペース</span>
      <span>追加 {configured.length} 件</span>
      {!rows && <button className="btn btn-sm" type="button" onClick={() => reset(configured)}>編集</button>}
    </div>
    {!rows && configured.map(w => <div key={w.path} title={w.path}>{w.name} · {w.access === 'write' ? '読み書き' : '読み取りのみ'}</div>)}
    {rows && <fieldset disabled={busy}>
      <div>メイン · {folder.name}</div>
      <div className="mono muted">{folder.path}</div>
      {rows.map((w, i) => <div key={w.path} className="workspace-row">
        <div className="mono muted">{w.path}</div>
        <div className="workspace-actions">
          <input className="input" aria-label={'追加先の表示名 ' + (i + 1)} value={w.name} maxLength={80} onChange={e => update(i, { name: e.target.value })} />
          <select className="select" aria-label={'追加先の権限 ' + (i + 1)} value={w.access} onChange={e => update(i, { access: e.target.value === 'write' ? 'write' : 'read' })}>
            <option value="read">読み取りのみ</option><option value="write">読み書き</option>
          </select>
          <button type="button" className="btn btn-sm" onClick={() => setRows(rows.filter(r => r !== w))}>外す</button>
        </div>
      </div>)}
      {listing ? <div className="workspace-row">
        <div>{selected ?? 'このマシンで許可された場所'}</div>
        <div className="workspace-actions">
          {selected && <button type="button" className="btn btn-sm" onClick={() => void browse(listing.parent)}>上へ</button>}
          {selected && <button type="button" className="btn btn-sm" disabled={selected === folder.path || rows.some(w => w.path === selected)}
            onClick={() => reset([...rows, { path: selected, name: selected.split(/[\\/]/).pop() || '追加', access: 'read' }])}>ここを追加</button>}
          <button type="button" className="btn btn-sm" onClick={() => setListing(undefined)}>閉じる</button>
        </div>
        <div className="workspace-dirs">
          {!listing.entries.length && !selected && <span>このマシンにプロジェクト用のルートフォルダがありません。</span>}
          {listing.entries.map(d => <button type="button" className="btn btn-sm ellipsis" key={d.path} title={d.path} onClick={() => void browse(d.path)}>{selected ? d.name : d.path} ›</button>)}
        </div>
      </div> : <button type="button" className="btn btn-sm" onClick={() => void browse()}>＋ フォルダを追加</button>}
      <div className="muted">追加先はこのプロジェクト専用です。閲覧用ビュワーの設定は編集権限に影響しません。複数フォルダでは「すべて自動」は使えず、範囲外の操作は個別確認です。作業中は保存できません。保存すると待機中の会話は次回送信時に再開します。</div>
      {error && <div role="alert" className="ng">{error}</div>}
      <div className="workspace-actions">
        <button type="button" className="btn btn-sm" onClick={() => reset()}>キャンセル</button>
        <button type="button" className="btn btn-sm btn-primary" disabled={!!listing || rows.some(w => !w.name.trim())} onClick={() => void save()}>保存</button>
      </div>
    </fieldset>}
  </div>;
}

export function WorkspaceSummary({ session }: { session: SessionSummary }) {
  const folder = useSessionFolder(session);
  if (!folder?.workspace?.length) return null;
  return <details className="workspace-summary">
    <summary>メイン · {folder.name}　追加 {folder.workspace.length} 件</summary>
    {[folder, ...folder.workspace].map(w => <div key={w.path}>
      <strong>{w === folder ? 'メイン' : '追加'} · {w.name}</strong>　{workspaceAccess(session.permissionMode, !('access' in w) || w.access === 'write')}
      <div className="mono muted">{w.path}</div>
    </div>)}
    <div className="muted">範囲外のコマンドを承認すると編集制限が外れます。Git の差分とコミット先はリポジトリごとに確認してください。</div>
  </details>;
}
