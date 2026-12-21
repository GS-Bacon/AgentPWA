import { useEffect, useRef, useState } from 'react';
import { aidbApi, aidbDbFor } from '../lib/aidb.ts';
import { api } from '../lib/api.ts';
import { openNoticeUrl } from '../lib/push.ts';
import { openSession, sortedSessions, useStore } from '../lib/store.ts';
import { openFile } from '../lib/viewer.ts';
import { t } from '../lib/lang.ts';
import { SearchField } from './ListControls.tsx';

interface Hit {
  source: string;
  preview: string;
  open: () => void;
  message?: () => Promise<string>;
}

function Result({ hit, leave }: { hit: Hit; leave: () => void }) {
  const [body, setBody] = useState('');
  return <div style={{ borderTop: '1px solid var(--border-muted)', padding: '10px 0', overflowWrap: 'anywhere' }}>
    <small>{hit.source}</small>
    <div>{hit.preview}</div>
    {hit.message && <details onToggle={e => {
      if (e.currentTarget.open && !body) void hit.message?.().then(setBody, () => setBody(t('読み込み失敗', 'Could not load message')));
    }}>
      <summary>{t('発言を開く', 'Show message')}</summary>
      <div style={{ whiteSpace: 'pre-wrap' }}>{body}</div>
    </details>}
    <button className="btn" onClick={() => { leave(); hit.open(); }}>{hit.message ? t('会話へ', 'Open session') : t('開く', 'Open')}</button>
  </div>;
}

export function Search({ leave }: { leave: () => void }) {
  const info = useStore(s => s.info);
  const sessions = useStore(s => s.sessions);
  const [q, query] = useState('');
  const [kind, choose] = useState('');
  const [folder, select] = useState('');
  const [days, period] = useState(0);
  const [archived, include] = useState(false);
  const [hits, show] = useState<Hit[]>([]);
  const [status, report] = useState('');
  const [busy, setBusy] = useState(false);
  const run = useRef(0);
  useEffect(() => () => { ++run.current; }, []);
  const folders = (info?.folders ?? []).filter(f => !folder || f.path === folder);

  async function search() {
    const n = ++run.current;
    const out: Hit[] = [];
    const needle = q.trim().normalize('NFKC').toLowerCase();
    const since = days ? Date.now() - days * 86400000 : 0;
    let errors = 0;
    let limited = false;
    setBusy(true);
    show([]);
    report(t('検索中…', 'Searching…'));
    const seen = new Set<string>();
    // 表と会話の一方で他方の結果が埋まらないよう、各100件まで。
    if (!kind || kind === 'record') for (const f of folders) {
      const db = aidbDbFor(info, f.path);
      if (!db || seen.has(db)) continue;
      seen.add(db);
      try {
        if (run.current !== n) return;
        for (const c of (await aidbApi.describe(db)).collections) {
          for (let offset = 0; ; ) {
            if (run.current !== n) return;
            if (out.length >= 100) { limited = true; break; }
            const { items, total } = await aidbApi.list(db, c.name, { offset, limit: 200 });
            for (const r of items) {
              if (since && !(Date.parse(r.updated_at ?? r.created_at ?? '') >= since)) continue;
              const text = [r.id, ...Object.keys(c.fields).map(k => r[k])].join(' ');
              const i = text.normalize('NFKC').toLowerCase().indexOf(needle);
              if (i < 0) continue;
              const url = '#/t/' + encodeURIComponent(db) + '?' + new URLSearchParams({path:f.path, agent:f.agent, id:r.id, coll:c.name});
              out.push({source: [f.name, c.label ?? c.name, r.id].join(' · '), preview: text.slice(Math.max(0, i-48), i+160), open: () => openNoticeUrl(url)});
              if (out.length >= 100) { limited = true; break; }
            }
            offset += items.length;
            if (!items.length || offset >= total) break;
          }
        }
      } catch { errors++; }
    }
    const max = out.length + 100;
    if (kind !== 'record') for (const s of sortedSessions(sessions, undefined, archived)) {
      if (run.current !== n) return;
      if (!folders.some(f => f.path === s.cwd && f.agent === s.agent)) continue;
      if (out.length >= max) { limited = true; break; }
      try {
        const matches = await api.search(s.id, q.trim(), kind, since, archived);
        if (matches.length > 30 || out.length + matches.length > max) limited = true;
        for (const h of matches.slice(0, Math.min(30, max - out.length))) {
          const source = [s.folderName, s.title, new Date(h.at).toLocaleString()].join(' · ');
          const path = h.path;
          out.push(path ? {source, preview: path, open: () => openFile(s.id, path)} : {
            source, preview: h.preview, open: () => openSession(s.id),
            message: async () => {
              const [e] = await api.events(s.id, h.seq - 1, 1);
              if (e?.type !== 'message' || e.seq !== h.seq) throw Error();
              return e.text;
            },
          });
        }
        if (run.current === n && matches.length) show([...out]);
      } catch { errors++; }
    }
    if (run.current !== n) return;
    show(out);
    report(out.length + t('件', ' results') + (limited ? t('（上限あり。条件を絞ってください）',' (limited, refine your search)') : '') +
      (errors ? t(' 一部を検索できませんでした', ' Some sources unavailable') : ''));
    setBusy(false);
  }

  return <details style={{padding: 16}}>
    <summary>{t('プロジェクト横断検索', 'Search across projects')}</summary>
    <form style={{display:'grid',gap:8, marginBlock:12}} onSubmit={e => {e.preventDefault(); if (!busy && q.trim()) void search();}}>
      <SearchField label={t('キーワード', 'Keyword')} maxLength={128} value={q} onChange={query} placeholder={t('キーワード', 'Keyword')} required />
      <select className="select" aria-label={t('プロジェクト','Project')} value={folder} onChange={e=>select(e.target.value)}>
        <option value="">{t('全プロジェクト','All projects')}</option>
        {[...new Map(info?.folders.map(f=>[f.path,f.name])).entries()].map(([path,name])=><option key={path} value={path}>{name} · {path}</option>)}
      </select>
      <select className="select" aria-label={t('種類','Type')} value={kind} onChange={e=>choose(e.target.value)}>
        <option value="">{t('すべて','All types')}</option>
        <option value="message">{t('発言','Messages')}</option>
        <option value="file">{t('ツールのファイル名','Files in tool history')}</option>
        <option value="record">AIDB</option>
      </select>
      <select className="select" aria-label={t('期間','Period')} value={days} onChange={e=>period(Number(e.target.value))}>
        <option value={0}>{t('全期間','Any time')}</option>
        {[1,7,30,365].map(d=><option key={d} value={d}>{d}{t('日以内',' days')}</option>)}
      </select>
      <label><input type="checkbox" checked={archived} onChange={e=>include(e.target.checked)} /> {t('アーカイブも含む','Include archived sessions')}</label>
      {busy ? <button type="button" className="btn" onClick={()=>{++run.current;setBusy(false);report(t('中止','Canceled'));}}>{t('中止','Cancel')}</button> :
        <button type="submit" className="btn btn-primary" disabled={!q.trim()}>{t('検索','Search')}</button>}
      <div role="status">{status}</div>
    </form>
    {hits.map((hit,i)=><Result key={run.current + '-' + i} hit={hit} leave={leave} />)}
  </details>;
}
