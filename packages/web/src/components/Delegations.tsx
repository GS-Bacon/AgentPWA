import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ApprovalRequest, Delegation } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { deviceState, runDevice } from '../lib/deviceActions.ts';
import { openSession, showUndo, useStore } from '../lib/store.ts';
import { useDialog } from './useDialog.ts';

const labels: Record<Delegation['status'], string> = {
  pending: '権限の確認待ち', ready: '対象端末の接続待ち', queued: '作業終了後に反映予定', applying: '実行中', device: '端末で実行中',
  applied: '完了', denied: '拒否済み', canceled: '取消済み', expired: '期限切れ',
  conflict: '競合', failed: '失敗', unconfirmed: '結果未確認',
};
const active = (row: Delegation) => !!row.review || row.status === 'device';
// 端末待ちはバックグラウンドで引き受ける。設定からは引き続き状況の確認・取消ができる。
export const visibleInConversation = (row: Delegation) => !row.automatic || !['applying', 'ready', 'device', 'applied'].includes(row.status);
const Reviews = createContext<{ rows: Delegation[]; open: (id: string) => void }>({ rows: [], open: () => {} });

// 審査の内容と一回限りの印は、本人だけが読める応答から通常の権限カードへ渡す。
export function useDelegationApprovals(sessionId: string): ApprovalRequest[] {
  return useContext(Reviews).rows.flatMap<ApprovalRequest>(row =>
    row.sessionId === sessionId && row.status === 'pending' && row.review ? [{
      type: 'approval_request', kind: 'permission', requestId: 'delegation:' + row.review.key,
      title: row.label, at: new Date(row.created).toISOString(), choices: ['allow', 'deny'],
      command: JSON.stringify({ operation: row.operation, before: row.review.before, input: row.review.input }, null, 2),
    }] : []);
}

export function DelegationButton({ sessionId }: { sessionId?: string }) {
  const { rows, open } = useContext(Reviews);
  const [dismissed, hide] = useState('');
  const own = rows.filter(r => !sessionId || (r.sessionId === sessionId && visibleInConversation(r)));
  const waiting = own.filter(active);
  const row = waiting[0] ?? own[0];
  if (!row || (sessionId && !waiting.length && (dismissed === row.id || Date.now() > (row.expires ?? row.created)))) return null;
  return <div className="delegation-bar">
    <button className="btn-link" onClick={() => open(sessionId ?? '*')}>
      {sessionId ? labels[row.status] + ' · ' + row.label : 'AI への操作の委任・履歴'}
      {waiting.length > 1 && '（' + waiting.length + '件）'}
    </button>
    {sessionId && !waiting.length && <button className="btn btn-ghost" aria-label="閉じる" onClick={() => hide(row.id)}>×</button>}
  </div>;
}

function value(v: unknown) {
  return <pre>{JSON.stringify(v, null, 2)}</pre>;
}

function Folders({ rows }: { rows: unknown }) {
  if (!Array.isArray(rows) || !rows.length) return <p>なし</p>;
  return <ul>{rows.map(({ name, path, access }) => <li key={path}>
    <b>{name}</b> · {access === 'write' ? '編集時に読み書き可' : '読み取り専用'}<br /><code>{path}</code>
  </li>)}</ul>;
}

function Changes({ row, before }: { row: Delegation; before: unknown }) {
  const input = row.review!.input;
  if (row.operation.startsWith('workspace.')) {
    const f = before as { path: string; agent: string; machine: string; mode: string; workspace: unknown };
    return <>
      <p>{f.agent} · {f.machine} · {f.mode}<br /><code>{f.path}</code></p>
      <h4>現在の追加フォルダ</h4><Folders rows={f.workspace} />
      <h4>変更後の追加フォルダ</h4><Folders rows={input.workspace} />
      <p>設定はこのプロジェクトの全会話に残ります。作業・質問・承認待ちが終わってから保存し、待機中の接続を閉じます。依頼元は再開可能なら再接続します。</p>
    </>;
  }
  return <>
    {before != null && <><h4>現在の状態</h4>{value(before)}</>}
    {!!Object.keys(input).length && <><h4>対象・依頼内容</h4>{value(input)}</>}
    {(input.mode === 'full_auto' || input.permissionMode === 'full_auto' || input.allowFullAuto === true) &&
      <p className="st-error">「すべて自動」はファイルとネットワークへのアクセスを制限せず、操作ごとの確認を省きます。</p>}
    {row.operation === 'machine.save' && <p className="st-error">この接続先でコマンドを実行できるようになります。ホスト名・実行ファイルと引数を確認してください。</p>}
    {row.label.endsWith('共有') && <p>結果は依頼元の AI に渡ります。非公開情報が含まれないか確認してください。</p>}
    {row.operation === 'device.assist' && <p>画面を開いた後、ご自身で操作し、完了または取消を報告してください。この依頼でコマンドが実行されることはありません。</p>}
    {row.operation.startsWith('device.') && row.operation !== 'device.assist' && <p>対象に合う表示中の端末1台で実行します。通知にはブラウザや OS の許可が必要な場合があります。</p>}
  </>;
}

type Props = { phone: boolean; archivedOpen: boolean; setArchivedOpen: (open: boolean) => void; children: ReactNode };
export function DelegationHost({ phone, archivedOpen, setArchivedOpen, children }: Props) {
  const enabled = useStore(s => s.connected && s.info?.delegations);
  const seq = useStore(s => s.delegationSeq);
  const sessions = useStore(s => s.sessions);
  const [rows, setRows] = useState<Delegation[]>([]);
  const last = useRef<Delegation[]>([]);
  const [filter, open] = useState('');
  const [busy, working] = useState(false);
  const [manual, setManual] = useState<{ row: Delegation; receipt: string }>();
  const [error, fail] = useState('');
  const [reload, refresh] = useState(0);
  const close = () => { open(''); fail(''); };
  const dialog = useDialog(filter ? close : undefined);
  useEffect(() => {
    if (!enabled) { setRows([]); return; }
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = () => api.reviews().then(next => {
      if (stale) return;
      const changed = next.find(r => {
        if (!visibleInConversation(r)) return false;
        const old = last.current.find(x => x.id === r.id);
        return old ? old.status !== r.status && !['applying', 'device'].includes(r.status) : active(r);
      });
      if (changed) showUndo(labels[changed.status] + ' · ' + changed.label, () => open(changed.sessionId), '詳細');
      setRows(next);
      last.current = next;
    }).catch(e => {
      if (!stale && e.message !== '403') timer = setTimeout(load, 5000);
    });
    void load();
    return () => { stale = true; clearTimeout(timer); };
  }, [enabled, seq, reload]);
  const selected = rows.filter(r => filter === '*' || (r.sessionId === filter && visibleInConversation(r)))
    .sort((a, b) => Number(active(b)) - Number(active(a)));
  const canUse = (row: Delegation) => {
    if (manual && rows.some(r => r.id === manual.row.id && r.status === 'device') && row.operation === 'device.assist') return false;
    const target = row.review?.input.target;
    if (row.operation === 'device.layout' || row.operation === 'device.shortcut') {
      if (phone) return false;
    }
    return !target || target === 'here' || target === (phone ? 'phone' : 'desktop');
  };
  async function cancel(row: Delegation) {
    if (busy || !row.review) return;
    working(true);
    fail('');
    try { await api.cancelDelegation(row.id, row.review.key); }
    catch (e) { fail('取り下げられませんでした。' + (e as Error).message); }
    finally { working(false); refresh(n => n + 1); }
  }

  const claiming = useRef(false);
  const current = useRef({ phone, archivedOpen });
  current.current = { phone, archivedOpen };
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let stale = false;
    async function claim() {
      if (document.hidden || claiming.current) return;
      const row = rows.find(r => r.status === 'ready' && canUse(r));
      if (!row?.review) return;
      claiming.current = true;
      const before = deviceState(row.operation, archivedOpen);
      try {
        const result = await api.claimDevice(row.id, row.review.key, phone ? 'phone' : 'desktop');
        let ok = false;
        let manualReport = false;
        try {
          if (document.hidden || current.current.phone !== phone || Date.now() >= result.expires ||
            JSON.stringify(before) !== JSON.stringify(deviceState(row.operation, current.current.archivedOpen))) return;
          if (row.operation === 'device.assist') {
            const action = row.review.input.action;
            if (action === 'permission' || action === 'login')
              await runDevice('device.settings', { tab: action === 'permission' ? 'notifications' : 'general' }, setArchivedOpen);
            else openSession(row.sessionId);
            setManual({ row, receipt: result.receipt });
            manualReport = true;
          } else {
            await runDevice(row.operation, row.review.input, setArchivedOpen);
            ok = true;
          }
        } finally {
          if (!manualReport) await api.report(row.id, result.receipt, ok, ok && row.operation === 'device.read' ? before : undefined);
        }
      } catch {
        // 別画面が先に引き受けた場合も履歴を再取得する。
        if (!stale) timer = setTimeout(() => refresh(n => n + 1), 5000);
        return;
      } finally { claiming.current = false; }
      refresh(n => n + 1);
    }
    void claim();
    document.addEventListener('visibilitychange', claim);
    return () => { stale = true; clearTimeout(timer); document.removeEventListener('visibilitychange', claim); };
  }, [enabled, rows, phone, archivedOpen, manual]);
  async function reportManual(ok: boolean) {
    if (!manual || busy) return;
    working(true);
    try { await api.report(manual.row.id, manual.receipt, ok); setManual(undefined); }
    catch { fail('報告できませんでした。履歴で状態を確認してください'); open('*'); }
    finally { working(false); refresh(n => n + 1); }
  }
  return <Reviews.Provider value={{ rows, open }}>
    {children}
    {manual && rows.some(r => r.id === manual.row.id && r.status === 'device') &&
      <div className="delegation-manual" role="status">
        <span>{manual.row.label}</span>
        <button className="btn" disabled={busy} onClick={() => reportManual(false)}>取消</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => reportManual(true)}>完了を報告</button>
      </div>}
    {filter && <div className="overlay" style={{ zIndex: 75 }}>
      <div ref={dialog} className="dialog delegation" role="dialog" aria-modal="true" aria-label="AI への操作の委任">
        <div className="dialog-head"><h2>AI への操作の委任</h2><button className="btn" onClick={close}>閉じる</button></div>
        <div className="dialog-body">
          {!selected.length && <p>接続と依頼の状態を確認してください。</p>}
          {selected.map(row => {
            const session = sessions[row.sessionId];
            const before = row.operation.startsWith('device.') ? deviceState(row.operation, archivedOpen) ?? row.review?.before ?? null : row.review?.before;
            return <section key={row.id}>
              <div className="muted">{session?.title} · {session?.agent} · {new Date(row.created).toLocaleString()}</div>
              <h3>{row.label}</h3>
              <p role="status">{labels[row.status]}　{row.detail}</p>
              {row.review && <>
                <Changes row={row} before={before} />
                {(row.status === 'pending' || row.status === 'ready' || row.status === 'queued') && <>
                  <p>{row.expires ? '期限　' + new Date(row.expires).toLocaleString() : '期限はありません。実行前なら取り下げられます。'}</p>
                  <button className="btn" disabled={busy} onClick={() => cancel(row)}>
                    {row.status === 'queued' ? '予約を取り下げる' : '依頼を取り下げる'}
                  </button>
                </>}
                {row.status === 'pending' && <p>依頼元の会話で通常の権限確認に回答できます。</p>}
              </>}
            </section>;
          })}
        </div>
        {error && <p role="alert" className="st-error">{error}</p>}
      </div>
    </div>}
  </Reviews.Provider>;
}
