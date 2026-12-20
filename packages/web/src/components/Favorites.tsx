import { useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { findFavorites, parseFavorites, type Favorite } from '../lib/favorites.ts';
import { getDraftText, insertDraftText } from '../lib/drafts.ts';

const key = 'agentpwa.favorites.v1';

export function Favorites({ session }: { session: SessionSummary }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scope = JSON.stringify([session.machine, session.cwd, session.agent]);
  const [rows, setRows] = useState<Favorite[]>([]);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<Favorite>();
  const [error, setError] = useState('');
  const [remove, setRemove] = useState('');
  function open() {
    setQuery('');
    setEditing(undefined);
    setError('');
    setRemove('');
    try { setRows(parseFavorites(localStorage.getItem(key))); }
    catch { setRows([]); setError('保存データを読めません。ブラウザの設定を確認してください。'); }
    dialog.current?.showModal();
  }
  function save(id: string, value?: Favorite) {
    try {
      const latest = parseFavorites(localStorage.getItem(key));
      if (JSON.stringify(rows.find(r => r.id === id)) !== JSON.stringify(latest.find(r => r.id === id))) {
        setError('ほかの画面で変更されました。開き直してください。');
        return;
      }
      const next = latest.filter(r => r.id !== id);
      if (value) next.unshift(value);
      localStorage.setItem(key, JSON.stringify(next));
      setRows(next);
      setEditing(undefined);
      setRemove('');
      setError('');
      setQuery('');
    } catch { setError('保存できません。ブラウザの空き容量と設定を確認してください。'); }
  }
  return <>
    <button type="button" className="btn btn-ghost tap-44" aria-label="指示のお気に入り" data-hover="指示のお気に入り" onClick={open}>☆</button>
    <dialog ref={dialog} aria-label="指示のお気に入り" className="favorite-dialog">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <strong>指示のお気に入り</strong>
        <button className="btn" onClick={() => dialog.current?.close()}>閉じる</button>
      </div>
      <p className="muted">このブラウザに本文だけを保存します。音声入力はキーボードのマイクから下書きに入れられます。</p>
      {error && <p role="alert">{error}</p>}
      {editing ? <>
        <input aria-label="名前" placeholder="名前" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} />
        <textarea aria-label="指示" rows={6} value={editing.text} onChange={e => setEditing({ ...editing, text: e.target.value })} />
        <label><input type="checkbox" checked={!editing.scope} onChange={e => setEditing({ ...editing, scope: e.target.checked ? '' : scope })} /> 全プロジェクトで共通にする</label>
        <div>
          <button className="btn btn-primary" disabled={!editing.name.trim() || !editing.text.trim()} onClick={() => save(editing.id, editing)}>保存</button>
          <button className="btn" onClick={() => setEditing(undefined)}>戻る</button>
        </div>
      </> : <>
        <button className="btn" onClick={() => setEditing({ id: crypto.randomUUID(), scope, name: '', text: getDraftText(session.id) })}>今の下書きから作成</button>
        <input type="search" aria-label="お気に入りを検索" placeholder="名前・本文で検索" value={query} onChange={e => setQuery(e.target.value)} />
        {findFavorites(rows, scope, query).map(r => <section key={r.id}>
          <strong>{r.name}</strong> · {r.scope ? 'このプロジェクト' : '共通'}
          <p style={{ whiteSpace: 'pre-wrap' }}>{r.text}</p>
          {remove === r.id ? <>
            <button className="btn" onClick={() => save(r.id)}>削除を確定</button>
            <button className="btn" onClick={() => setRemove('')}>取り消す</button>
          </> : <>
            <button className="btn" onClick={() => { dialog.current?.close(); insertDraftText(session.id, r.text); }}>下書きに挿入</button>
            <button className="btn" onClick={() => setEditing(r)}>編集</button>
            <button className="btn" onClick={() => setRemove(r.id)}>削除</button>
          </>}
        </section>)}
      </>}
    </dialog>
  </>;
}
