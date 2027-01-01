import { useEffect, useRef, useState } from 'react';
import type { AidbCollection, AidbRecord, FolderEntry, OperationPage, OperationSettings, ProjectOperation } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { MODE_LABEL } from '../lib/format.ts';
import { buildDisplay } from '../lib/aidbView.ts';
import { emptyQuery, matchCondition } from '../lib/todoQuery.ts';
import { SearchField } from './ListControls.tsx';
import { TodoCards } from './todo/TodoCards.tsx';
import { TodoTable } from './todo/TodoTable.tsx';
import { FilterEditor } from './todo/TodoControls.tsx';
import { TodoDetail } from './todo/TodoDetail.tsx';
import './todo/todoViews.css';

const groups: Record<ProjectOperation, string> = {
  todo: '連携した Todo・コメントの確認、追加、編集',
  conversations: '同じ作業フォルダの会話一覧・発言の検索と参照',
  checks: '隔離したテスト・ビルド・Chromium 検証（Linux）',
  layout: 'ペインの配置・表示の変更（閉じる操作を除く）',
};
const outcomes: Record<string, string> = {
  applied: '完了', failed: '失敗', pending: '確認待ち', denied: '拒否', canceled: '取消', queued: '予約',
  conflict: '競合', unconfirmed: '未確認', expired: '失効',
};
const collection: AidbCollection = {
  name: 'operation', prefix: 'OP', label: '操作履歴', count: 0, human_create: false, human_delete: false,
  fields: Object.fromEntries(Object.entries({ title: '操作', time: '日時', decision: '判定', outcome: '結果',
    agent: 'AI', session: '会話ID', operation: '種別' }).map(([k,label]) => [k,{ label, type: 'text', human: 'r', ai: 'r' }])),
};
const titles = new Map<string,string>();
const empty = new Set<string>();
const columns = ['title','time','decision','outcome'];
const noop = () => {};

function History({ page }: { page: OperationPage }) {
  const host = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(0);
  const [query, change] = useState(emptyQuery);
  const [field, filter] = useState('');
  const [record, select] = useState<AidbRecord>();
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => resize(e.contentRect.width));
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const records = page.items.map(r => ({ ...r, outcome: outcomes[String(r.outcome)] ?? r.outcome,
    time: new Date(String(r.time)).toLocaleString('sv-SE') }));
  const items = buildDisplay({ c: collection, records, sort: query.order.map(o => (o.desc ? '-' : '') + o.key).join(',') || '-time',
    visible: r => query.filters.every(f => matchCondition(r, collection, f, titles)),
    collapsed: empty, groupsClosed: empty, expandAll: false, titles });
  return <div ref={host} className="tv-flat" style={{ maxHeight: '50vh', overflow: 'auto' }}>
    {record ? <div className="todo-detail">
      <TodoDetail c={collection} record={record} titles={titles} onSave={noop} onOpenRecord={noop} onJump={noop} onClose={() => select(undefined)} />
    </div> : <>
      {field && <div className="tv-panel" style={{ position: 'relative', maxWidth: '100%' }}>
        <button onClick={() => filter('')}>閉じる</button>
        <FilterEditor key={field} c={collection} field={field} current={query.filters.find(f => f.key === field)}
          records={records} titles={titles} apply={f => {
            change({ ...query, filters: [...query.filters.filter(v => v.key !== field), ...(f ? [f] : [])] });
            filter('');
          }} />
      </div>}
      {width < 620 ?
        <TodoCards c={collection} items={items} columns={columns} titles={titles} selected={null} flash={empty}
          board={false} partList={false} onOpen={item => select(item.rec)} onToggle={noop} onGroup={noop} /> :
        <TodoTable c={collection} items={items} columns={columns} titles={titles} selectedId={null} flash={empty}
          rowHeight={34} compact={false} paneWidth={width} controls={{ c: collection, query, change, open: filter }}
          onSelect={id => select(records.find(r => r.id === id))} onSave={noop} onToggle={noop} onToggleGroup={noop} />}
      {!items.length && !page.unavailable && <p className="muted">該当する操作はありません</p>}
    </>}
  </div>;
}

function Permissions({ policy, save, busy }: { policy: OperationSettings; save: (next: OperationSettings) => void; busy: boolean }) {
  const [next, set] = useState(policy);
  function toggle<T extends string>(list: T[], item: T) {
    return list.includes(item) ? list.filter(x => x !== item) : [...list, item];
  }
  return <details>
    <summary>継続許可を管理</summary>
    <p>このプロジェクトの次の会話にも適用します。オフにすると操作ごとに確認します。実行先の制限が優先されます。</p>
    <p>Todo・コメントをオンにすると、「毎回確認」でも専用操作で確認なしに読み書きできます。「計画のみ」では読み取りに限ります。その他の操作はどちらのモードでも自動化しません。</p>
    {(Object.keys(groups) as ProjectOperation[]).map(k => <label key={k} style={{ display: 'block', padding: '5px 0' }}>
      <input type="checkbox" checked={next.enabled.includes(k)} disabled={busy}
        onChange={() => set({ ...next, enabled: toggle(next.enabled, k) })} /> {groups[k]}
    </label>)}
    {!!policy.targets.length && <details>
      <summary>他のプロジェクトの会話を参照可能にする（{next.sources.length}）</summary>
      <p>このプロジェクトの AI から、選択先の会話 ID を指定したときだけ発言を参照できます。</p>
      {policy.targets.map(t => <label key={t.key} style={{ display: 'block', padding: '5px 0' }}>
        <input type="checkbox" disabled={busy} checked={next.sources.includes(t.key)}
          onChange={() => set({ ...next, sources: toggle(next.sources, t.key) })} /> {t.name} · {t.agent}
        <small className="muted" style={{ display: 'block', overflowWrap: 'anywhere', paddingLeft: 20 }}>{t.path}</small>
      </label>)}
    </details>}
    <button type="button" className="btn btn-primary btn-sm" disabled={busy || JSON.stringify(next) === JSON.stringify(policy)}
      onClick={() => save(next)}>許可範囲を保存</button>
  </details>;
}

function Content({ folder }: { folder: FolderEntry }) {
  const [result, set] = useState<Awaited<ReturnType<typeof api.operations>>>();
  const [offset, move] = useState(0);
  const [q, search] = useState('');
  const [loading, wait] = useState(false);
  const [saving, lock] = useState(false);
  const busy = loading || saving;
  const [error, fail] = useState('');
  const [version, refresh] = useState(0);
  async function revoke(id: string) {
    lock(true);
    try {
      set(await api.operations(folder, offset, q.trim(), undefined, id));
      fail('');
    } catch (e) { fail((e as Error).message); }
    finally { lock(false); }
  }
  async function save({ enabled, sources, revision }: OperationSettings) {
    lock(true);
    try {
      set(await api.operations(folder, offset, q.trim(), { enabled, sources, revision }));
      fail('');
    } catch (e) { fail((e as Error).message); }
    finally { lock(false); }
  }
  useEffect(() => {
    let live = true;
    wait(true);
    const timer = setTimeout(() => {
      api.operations(folder, offset, q.trim()).then(data => {
        if (live) { set(data); fail(''); }
      }).catch(e => { if (live) fail(e.message); }).finally(() => {
        if (live) wait(false);
      });
    }, 220);
    return () => { clearTimeout(timer); live = false; };
  }, [folder.path, folder.agent, q, offset, version]);
  const page = result?.history;
  return <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, marginTop: 8 }}>
    {result && <Permissions key={result.policy.revision} policy={result.policy} busy={busy} save={save} />}
    {!!result?.policy.commands?.length && <details>
      <summary>コマンドの継続許可（{result.policy.commands.length}）</summary>
      {result.policy.commands.map(g => <div key={g.id}>
        <div className="codebox">{JSON.stringify(g.rule)}</div>
        <small>{g.sessionId ? '会話 ' + g.sessionId.slice(0, 8) : 'このプロジェクト'} · {MODE_LABEL[g.mode]}</small>{' '}
        <button className="btn btn-sm" disabled={busy} onClick={() => revoke(g.id)}>解除</button>
      </div>)}
    </details>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <strong>操作履歴 · AIDB</strong>
      <button className="btn btn-sm" disabled={busy} onClick={() => refresh(version + 1)}>更新</button>
      {busy && <span role="status">読み込み中…</span>}
    </div>
    <SearchField label="操作履歴を検索" maxLength={128} value={q} onChange={v => { if (!saving) { search(v); move(0); } }} />
    {error && <div role="alert" className="st-error">{error}</div>}
    {page && <>
      {(page.unavailable || page.pending > 0) && <div role="status">{page.unavailable && 'AIDB に接続できません。'}保存待ち {page.pending} 件</div>}
      <History key={offset + q + version} page={page} />
      {page.total > 0 && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button className="btn btn-sm" disabled={busy || !offset} onClick={() => move(offset - 100)}>前へ</button>
        {offset + 1}–{offset + page.items.length} / {page.total} 件
        <button className="btn btn-sm" disabled={busy || offset + 100 >= page.total} onClick={() => move(offset + 100)}>次へ</button>
      </div>}
    </>}
  </div>;
}

export function ProjectOperations({ folder }: { folder: FolderEntry }) {
  const [open, show] = useState(false);
  return <details className="project-notes" onToggle={e => { if (e.target === e.currentTarget) show(e.currentTarget.open); }}>
    <summary>自動承認・操作履歴</summary>
    {open && <Content folder={folder} />}
  </details>;
}
