// 自動で届け直すのは人が送信した通常の指示だけ。承認や質問への回答は対象外。
import { useSyncExternalStore } from 'react';
import type { Attachment } from '@agentpwa/shared';
import { deviceOp } from './deviceStore.ts';
import { flush, getDraftText, setDraftText } from './drafts.ts';
import { getPending, restoreFiles, takeSent } from './pendingFiles.ts';
import { getState, onConnected, onSessionsClosed, protectDraft, showInfo, showToast } from './store.ts';

interface Entry {
  id: string;
  sendId: string;
  created: number;
  original: string;
  fileIds: string[];
  text: string;
  attachments?: Attachment[];
  attempted: boolean;
}
type Phase = 'queued' | 'sending' | 'checking' | 'unknown' | 'expired';
const queue = new Map<string,Entry>();
const active = new Set<string>();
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
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => phases.get(id));
}

const saved = typeof indexedDB !== 'undefined';
const ready = saved ? deviceOp<Entry[]>('outbox', s => s.getAll()).then(async entries => {
  for (const e of entries) {
    if (Date.now() - e.created > 30 * 86400000) {
      await deviceOp('outbox',s => s.delete(e.sendId));
      continue;
    }
    queue.set(e.id,e);
    phase(e.id,e.attempted ? 'checking' : 'queued');
  }
}).catch(() => showToast('送信待ちの復元に失敗しました')) : Promise.resolve();
protectDraft(id => queue.has(id));

async function remove(e: Entry) {
  if (saved && !transient.has(e)) await deviceOp('outbox', s => s.delete(e.sendId));
  if (queue.get(e.id) === e) {
    queue.delete(e.id);
    phase(e.id);
  }
}
async function accepted(e: Entry) {
  await restoreFiles(e.id);
  const now = getDraftText(e.id);
  if (e.original && now.startsWith(e.original)) setDraftText(e.id,now.slice(e.original.length).trimStart());
  flush();
  takeSent(e.id,getPending(e.id).filter(f => e.fileIds.includes(f.id)));
  await remove(e);
}

export async function cancelDelivery(id: string) {
  const e = queue.get(id);
  if (!e || active.has(id)) return;
  await remove(e);
}

async function attempt(e: Entry) {
  const { id,sendId } = e;
  if (active.has(id) || queue.get(id) !== e || !getState().connected || navigator.onLine === false) return;
  const session = getState().sessions[id];
  if (!session || session.archived) return;
  active.add(id);
  const retry = e.attempted;
  try {
    if (saved && !transient.has(e) && !await deviceOp('outbox',s => s.getKey(sendId))) {
      queue.delete(id);
      phase(id);
      return;
    }
    const url = '/api/sessions/' + encodeURIComponent(id);
    if (retry) {
      phase(id,'checking');
      const r = await fetch(url + '/receipt/' + sendId,{cache:'no-store',signal:AbortSignal.timeout(10000)});
      if (r.status === 403 || r.status === 404) { phase(id,'unknown'); return; }
      if (!r.ok) throw new Error();
      const {state} = await r.json();
      if (state === 'accepted') { await accepted(e); showInfo('受付済みの指示を確認しました'); return; }
      if (state !== 'missing') {
        const count = (polls.get(e) ?? 0) + 1;
        polls.set(e,count);
        if (count < 4) setTimeout(() => void attempt(e), 5000);
        else phase(id, 'unknown');
        return;
      }
    }
    if (Date.now() - e.created > 24*3600000) { phase(id,'expired'); return; }
    if (!e.attempted) {
      e.attempted = true;
      if (saved && !transient.has(e)) await deviceOp('outbox',s => s.put(e,sendId));
    }
    if (queue.get(id) !== e || !getState().connected) return;
    phase(id,'sending');
    const r = await fetch(url + '/action',{
      method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(60000),
      body:JSON.stringify({type:'send',sendId,text:e.text,attachments:e.attachments}),
    });
    const data = await r.json().catch(() => null);
    if ((r.status >= 500 && !data?.error) || r.status === 408) throw new Error();
    if (!r.ok) {
      await remove(e);
      showToast(data?.error || '指示を受け付けられませんでした。下書きを確認してください');
      return;
    }
    if (!data?.ok) {
      if (data?.state === 'pending') throw new Error();
      phase(id,'unknown');
      return;
    }
    await accepted(e);
  } catch {
    if (queue.get(id) !== e) return;
    phase(id,e.attempted?'checking':'queued');
    setTimeout(() => void attempt(e),8000);
  } finally { active.delete(id); }
}

export async function deliver(id: string, original: string, fileIds: string[], text: string, attachments?: Attachment[]) {
  await ready;
  if (queue.has(id)) throw new Error('この会話には送信待ちの指示があります');
  const e: Entry = {id,original,fileIds,text,attachments,created:Date.now(),sendId:Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join(''),attempted:false};
  queue.set(id,e);
  phase(id,'queued');
  flush();
  try {
    if (saved) await deviceOp('outbox',s => s.put(e,e.sendId));
  } catch {
    if (!getState().connected) {
      queue.delete(id);
      phase(id);
      throw new Error('送信待ちを保存できません。端末の空き容量を確認してください');
    }
    transient.add(e);
    showToast('端末に保存できません。送信が完了するまで画面を閉じないでください');
  }
  await attempt(e);
  return true;
}

export function checkDelivery(id: string) {
  const e = queue.get(id);
  if (e) void attempt(e);
}
async function resume() {
  await ready;
  for (const e of queue.values()) {
    if (!getState().sessions[e.id] || getState().sessions[e.id].archived) await remove(e);
    else {
      if (!getDraftText(e.id) && e.original) setDraftText(e.id,e.original);
      void attempt(e);
    }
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
