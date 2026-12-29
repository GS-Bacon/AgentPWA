import { workspaceLabel } from '../lib/workspace.ts';
import { useSessionFolder } from '../lib/projects.ts';
import { useEffect, useState } from 'react';
import type { SessionOutput, SessionSummary } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { aidbDbFor } from '../lib/aidb.ts';
import { openRef } from '../lib/aidbRefs.ts';
import { askText } from '../lib/textPrompt.ts';
import { jumpToOutput, run, useStore } from '../lib/store.ts';
import { openFile } from '../lib/viewer.ts';
import { IconClose, IconFile } from './Icons.tsx';

export const OUTPUTS = 'agentpwa:outputs';

function useOutputs(id: string) {
  const [items,setItems] = useState<SessionOutput[]>();
  const [error,setError] = useState('');
  const [version,setVersion] = useState(0);
  const workspace = useSessionFolder(useStore(s => s.sessions[id]))?.workspace;
  const status = useStore(s => s.sessions[id]?.status);
  useEffect(() => {
    let live = true;
    api.outputs(id).then(rows => {
      if (live) { setItems(rows); setError(''); }
    }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [id, status, version, workspace]);
  return {items, error, refresh: () => setVersion(v => v+1)};
}

export function OutputMenu({s, close}: {s: SessionSummary; close: () => void}) {
  const {items} = useOutputs(s.id);
  const until = s.muteUntil ?? 0;
  const muted = until > Date.now();
  return <>
    <button className="output-menu" role="menuitem" onClick={() => { close(); openFile(s.id, OUTPUTS); }}>
      成果物 <span className="muted">{items && items.length + '件'} ›</span>
    </button>
    {!s.archived && <label className="session-choice">通知
      <select value={muted ? 'current' : 'off'} onChange={e => {
        const v = e.target.value;
        const morning = new Date();
        morning.setHours(8,0,0,0);
        morning.setDate(morning.getDate()+1);
        const muteUntil = v === 'hour' ? Date.now()+3600000 : v === 'day' ? +morning : v === 'always' ? Number.MAX_SAFE_INTEGER : 0;
        close();
        void run(() => api.update(s.id,{muteUntil}));
      }}>
        {muted && <option disabled value="current">{until === Number.MAX_SAFE_INTEGER ? 'ミュート中' : new Date(until).toLocaleString('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) + 'まで'}</option>}
        <option value="off">{muted ? 'ミュート解除' : 'プロジェクトに従う'}</option>
        <option value="hour">1時間ミュート</option>
        <option value="day">明朝8時までミュート</option>
        <option value="always">解除までミュート</option>
      </select>
    </label>}
  </>;
}

export function Outputs({id, onClose, onAnswer, lead}: {id: string; onClose?: () => void; onAnswer?: () => void; lead?: React.ReactNode}) {
  const folder = useSessionFolder(useStore(s => s.sessions[id]));
  const {items,error,refresh} = useOutputs(id);
  const db = useStore(s => s.sessions[id] ? aidbDbFor(s.info,s.sessions[id].cwd) : undefined);
  const link = async (item: SessionOutput) => {
    if (!db) return;
    const todo = await askText({title:'成果物をTodoに紐づける',label:'Todo番号（外す場合は - ）',initial:item.todo,confirmLabel:'保存'});
    if (todo && await run(() => api.linkOutput(id,item.path,db,todo === '-' ? '' : todo.replace(/^@/,'').toUpperCase()))) refresh();
  };
  return <section className="session-outputs" aria-label="成果物一覧">
    <header className="viewer-head output-cap">
      {lead}<span style={{flex:1}}>成果物 {items?.length}</span>
      <button className="btn btn-ghost" onClick={refresh}>更新</button>
      {onClose && <button className="btn btn-ghost btn-icon" data-close-pane aria-label="プレビューを閉じる" data-hover="成果物を閉じる" onClick={onClose}>
        <IconClose size={18} />
      </button>}
    </header>
    {error ? <p className="note">{error}</p> : !items ? <p className="note">読み込み中…</p> : !items.length && <p className="note">この会話にはまだ成果物がありません</p>}
    {items?.map(item => <div key={item.path} className="output-row">
      <button className="output-file" data-hover={item.path} onClick={() => openFile(id,item.path)}>
        <IconFile size={15}/><span className="ellipsis">{workspaceLabel(folder, item.path, item.path.split('/').pop())}</span>
      </button>
      {db && <span className="output-todo">
        {item.todo && <button onClick={() => openRef(id,item.todo!,db)}>{item.todo}</button>}
        <button aria-label="Todoの紐づけを編集" data-hover="Todoの紐づけを編集" onClick={() => void link(item)}>{item.todo ? '⋯' : '＋Todo'}</button>
      </span>}
      <time data-hover={new Date(item.at).toLocaleString()}>{new Date(item.at).toLocaleString('ja-JP',new Date(item.at).toDateString()===new Date().toDateString()?{hour:'2-digit',minute:'2-digit'}:{month:'numeric',day:'numeric'})}</time>
      <button aria-label="元の回答へ" data-hover="元の回答へ" disabled={!item.answer} onClick={() => {
        if (item.answer) jumpToOutput({id,seq:item.answer});
        onAnswer?.();
      }}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg></button>
    </div>)}
  </section>;
}
