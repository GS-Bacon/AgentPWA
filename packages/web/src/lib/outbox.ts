// 自動で届け直すのは人が送信した通常の指示だけ。承認や質問への回答は対象外。
import { useSyncExternalStore } from 'react';
import type { Attachment } from '@agentpwa/shared';
import { formatBytes, MAX_ATTACHMENTS, MAX_TOTAL_BYTES, toAttachment, viewerNotes, type PendingFile } from './attachments.ts';
import { deviceOp } from './deviceStore.ts';
import { beginSending, finishPreparing, getDraftText, setDraftText } from './drafts.ts';
import { getPending, restoreFiles, takeSent } from './pendingFiles.ts';
import { getState, onConnected, onSessionsClosed, protectDraft, showInfo, showToast } from './store.ts';

interface Entry {
  id: string;
  sendId: string;
  created: number;
  original: string;
  fileIds: string[];
  names?: string[];
  text: string;
  attachments?: Attachment[];
  attempted: boolean;
  cancel?: boolean;
}
const GRACE = 2000;
type Phase = 'preparing' | 'waiting' | 'queued' | 'sending' | 'checking' | 'unknown' | 'expired' | 'canceling';
const queue = new Map<string,Entry>();
const active = new WeakSet<Entry>();
const transient = new WeakSet<Entry>();
const polls = new WeakMap<Entry, number>();
const phases = new Map<string,Phase>();
const listeners = new Set<() => void>();
function phase(id: string, value?: Phase) {
  if (value) phases.set(id,value);
  else phases.delete(id);
  for (const l of listeners) l();
}
export function useDelivery(id: string) {
  const status = useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => phases.get(id));
  const e = queue.get(id);
  return status && e ? {status, original:e.original, fileIds:e.fileIds, names:e.names ?? [], cancel:e.cancel} : undefined;
}

const saved = typeof indexedDB !== 'undefined';
const ready = saved ? deviceOp<Entry[]>('outbox', s => s.getAll()).then(async entries => {
  for (const e of entries) {
    if (Date.now() - e.created > 30 * 86400000) {
      await deviceOp('outbox',s => s.delete(e.sendId));
      continue;
    }
    // 旧版では送った本文が下書きにも残っていた。新しい下書きには触れない。
    if (!e.names) {
      e.names = e.attachments?.slice(0,e.fileIds.length).map(a => a.name) ?? [];
      if (getDraftText(e.id) === e.original) setDraftText(e.id,'');
      await deviceOp('outbox',s => s.put(e,e.sendId));
    }
    queue.set(e.id,e);
    phase(e.id,e.cancel ? 'canceling' : e.attempted ? 'checking' : 'queued');
  }
}).catch(() => showToast('送信待ちの復元に失敗しました')) : Promise.resolve();
protectDraft(id => queue.has(id));

export async function restoreComposer(id: string) {
  await Promise.all([ready, restoreFiles(id)]);
}

function current(e: Entry) {
  return queue.get(e.id) === e;
}

async function remove(e: Entry, restore = false) {
  if (saved && !transient.has(e)) await deviceOp('outbox', s => s.delete(e.sendId));
  if (!current(e)) return;
  queue.delete(e.id);
  if (restore && e.original) {
    const next = getDraftText(e.id);
    setDraftText(e.id, next ? e.original + '\n\n' + next : e.original);
  }
  finishPreparing(e.id);
  phase(e.id);
}
async function accepted(e: Entry) {
  await restoreFiles(e.id);
  if (!current(e)) return;
  takeSent(e.id,getPending(e.id).filter(f => e.fileIds.includes(f.id)));
  await remove(e);
  if (e.cancel) showInfo('すでに受付済みのため取り消せませんでした');
}

// 複数のタブからの送信開始と取消を同じストアの書き込みトランザクションで順番に処理する。
async function reserve(e: Entry, cancel: boolean) {
  if (!saved || transient.has(e)) return e;
  return deviceOp<Entry | undefined>('outbox', store => {
    const read = store.get(e.sendId);
    read.onsuccess = () => {
      const row: Entry | undefined = read.result;
      if (!row) return;
      if (cancel) {
        row.cancel = true;
        if (!row.attempted) { store.delete(e.sendId); return; }
      } else {
        if (row.cancel || row.attempted) return;
        row.attempted = true;
      }
      store.put(row,e.sendId);
    };
    return read;
  });
}

function url(e: Entry) {
  return '/api/sessions/' + encodeURIComponent(e.id);
}

async function requestCancel(e: Entry) {
  if (!current(e)) return;
  active.add(e);
  phase(e.id,'canceling');
  try {
    const r = await fetch(url(e) + '/receipt/' + e.sendId + '/cancel', {method:'POST',signal:AbortSignal.timeout(10000)});
    if (!r.ok) throw new Error();
    const {state} = await r.json();
    if (!current(e)) return;
    if (state === 'canceled') return await remove(e,true);
    if (state === 'accepted') return await accepted(e);
    if (state !== 'pending') throw new Error();
    polls.delete(e);
    showInfo('AIへの受け渡しが始まったため取り消せません。受付結果を確認します');
    phase(e.id,'checking');
    setTimeout(() => void attempt(e), 1500);
  } catch {
    if (current(e)) phase(e.id,'unknown');
  } finally { active.delete(e); }
}

export async function cancelDelivery(id: string) {
  const e = queue.get(id);
  if (!e || e.cancel) return;
  e.cancel = true;
  const preparing = phases.get(id) === 'preparing';
  // 取消中はタイマーや再接続による再送を止める。古い通信の結果は反映しない。
  active.add(e);
  phase(id,'canceling');
  try {
    const row = preparing ? e : await reserve(e,true);
    if (!current(e)) return;
    if (!row) return await remove(e);
    if (!row.attempted) return await remove(e,true);
    e.attempted = true;
    await requestCancel(e);
  } catch {
    active.delete(e);
    if (current(e)) {
      phase(id,'unknown');
      showToast('取消を保存できませんでした。再読み込みせずに受付結果を確認してください');
    }
  }
}

async function attempt(e: Entry, now = false) {
  const { id,sendId } = e;
  if (active.has(e) || !current(e) || phases.get(id) === 'preparing') return;
  const session = getState().sessions[id];
  if (!session || session.archived) return;
  if (!getState().connected || navigator.onLine === false) {
    if (!e.attempted && !e.cancel) phase(id,'queued');
    return;
  }
  if (e.cancel && phases.get(id) !== 'checking') return requestCancel(e);
  const remaining = e.created + GRACE - Date.now();
  if (!now && !e.attempted && remaining > 0) {
    phase(id,'waiting');
    setTimeout(() => { if (phases.get(id) === 'waiting') void attempt(e); }, remaining);
    return;
  }
  active.add(e);
  const retry = e.attempted;
  const checkingCancel = !!e.cancel;
  const stale = () => !current(e) || (!!e.cancel !== checkingCancel);
  try {
    if (retry) {
      phase(id,'checking');
      const r = await fetch(url(e) + '/receipt/' + sendId,{cache:'no-store',signal:AbortSignal.timeout(10000)});
      if (stale()) return;
      if (r.status === 403 || r.status === 404) { phase(id,'unknown'); return; }
      if (!r.ok) throw new Error();
      const {state} = await r.json();
      if (stale()) return;
      if (state === 'canceled') return await remove(e,true);
      if (state === 'accepted') { await accepted(e); if (!e.cancel) showInfo('受付済みの指示を確認しました'); return; }
      if (state !== 'missing' || e.cancel) {
        const count = (polls.get(e) ?? 0) + 1;
        polls.set(e,count);
        if (count < 4) setTimeout(() => void attempt(e), 5000);
        else phase(id, 'unknown');
        return;
      }
    }
    if (Date.now() - e.created > 24*3600000) { phase(id,'expired'); return; }
    const row = await reserve(e,false);
    if (stale()) return;
    if (!row) return await remove(e);
    e.attempted = true;
    if (row.cancel) {
      e.cancel = true;
      return await requestCancel(e);
    }
    if (!getState().connected) { phase(id,'checking'); return; }
    phase(id,'sending');
    const r = await fetch(url(e) + '/action',{
      method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(60000),
      body:JSON.stringify({type:'send',sendId,text:e.text,attachments:e.attachments}),
    });
    const data = await r.json().catch(() => null);
    if (stale()) return;
    if ((r.status >= 500 && !data?.error) || r.status === 408) throw new Error();
    if (!r.ok) {
      await remove(e,true);
      showToast(data?.error || '指示を受け付けられませんでした。下書きを確認してください');
      return;
    }
    if (data?.state === 'canceled') return await remove(e,true);
    if (!data?.ok) {
      if (data?.state === 'pending') throw new Error();
      phase(id,'unknown');
      return;
    }
    await accepted(e);
  } catch {
    if (stale()) return;
    phase(id,e.attempted?'checking':'queued');
    setTimeout(() => void attempt(e),8000);
  } finally { if (!stale()) active.delete(e); }
}

export async function deliver(id: string, original: string, files: PendingFile[]) {
  if (queue.has(id)) throw new Error('この会話には送信待ちの指示があります');
  const e: Entry = {id,original,fileIds:files.map(f => f.id),names:files.map(f => f.file.name),text:original.trim(),
    created:Date.now(),sendId:Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join(''),attempted:false};
  queue.set(id,e);
  phase(id,'preparing');
  beginSending(id);
  try {
    if (files.length) {
      const attachments = await Promise.all(files.map(f => toAttachment(f.file)));
      if (!current(e) || e.cancel) return;
      const notes = viewerNotes(files, attachments);
      if (notes.json) attachments.push(notes.json);
      if (attachments.length > MAX_ATTACHMENTS) throw new Error(`添付できるファイルは ${MAX_ATTACHMENTS} 件までです`);
      const total = attachments.reduce((n,a) => n + Math.floor((a.data.length * 3) / 4),0);
      if (total > MAX_TOTAL_BYTES) throw new Error(`添付ファイルは合計 ${MAX_TOTAL_BYTES / 1024 / 1024}MB までです（いま ${formatBytes(total)}）`);
      e.attachments = attachments;
      e.text = notes.text ? (original.trim() ? original.trimEnd() + '\n\n' + notes.text : notes.text) : original.trimEnd();
    }
    if (saved) {
      try { await deviceOp('outbox',s => s.put(e,e.sendId)); }
      catch {
        transient.add(e);
        if (!getState().connected) throw new Error('送信待ちを保存できません。端末の空き容量を確認してください');
        showToast('端末に保存できません。送信が完了するまで画面を閉じないでください');
      }
    }
  } catch (err) {
    if (!current(e) || e.cancel) return;
    transient.add(e);
    await remove(e,true);
    throw err;
  }
  if (!current(e) || e.cancel) return;
  finishPreparing(id);
  phase(id,'queued');
  void attempt(e);
}

export function checkDelivery(id: string) {
  const e = queue.get(id);
  if (e) { polls.delete(e); void attempt(e,true); }
}
export async function stopDelivery(id: string) {
  const e = queue.get(id);
  if (e && phases.get(id) === 'unknown') return remove(e,true);
}
async function resume() {
  await ready;
  for (const e of queue.values()) {
    if (!getState().sessions[e.id] || getState().sessions[e.id].archived) await remove(e);
    else void attempt(e);
  }
}
onConnected(() => void resume());
if (getState().connected) void resume();
onSessionsClosed(ids => {
  for (const id of ids) {
    const e = queue.get(id);
    if (e) void remove(e);
  }
});
