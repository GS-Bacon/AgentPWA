// 入力欄の添付ファイル（送信待ち）を、セッションごとに持つ小さなストア。
// セッションの画面（SessionView）の外にも置くのは、ファイルビュワーの HTML から添付を足すため（lib/viewerBridge.ts）。
// iPhone ではビュワーを開くと会話の画面が消えるので、画面の状態に持つと添付が消えてしまう。
import { useSyncExternalStore } from 'react';
import { MAX_ATTACHMENTS, releasePending, toPending, type PendingFile, type ViewerMarkup } from './attachments.ts';
import { onSessionsClosed, showToast } from './store.ts';

const bySession = new Map<string, PendingFile[]>();
const listeners = new Set<() => void>();
const EMPTY: PendingFile[] = [];

function put(sessionId: string, files: PendingFile[]): void {
  if (files.length === 0) bySession.delete(sessionId);
  else bySession.set(sessionId, files);
  for (const l of listeners) l();
}

export function getPending(sessionId: string): PendingFile[] {
  return bySession.get(sessionId) ?? EMPTY;
}

export function usePending(sessionId: string): PendingFile[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => getPending(sessionId),
  );
}

/** 送るときに要る添付の数（ビュワーの書き込みがあれば、場所などを書いた .json を1つ足す） */
export function slotsNeeded(files: readonly { viewer?: unknown }[]): number {
  return files.length + (files.some((f) => f.viewer) ? 1 : 0);
}

/** 選んだ・貼り付けた・ドロップしたファイルを足す（上限を超えた分は捨てて知らせる） */
export function addFiles(sessionId: string, list: File[]): void {
  if (list.length === 0) return;
  const cur = getPending(sessionId);
  const room = MAX_ATTACHMENTS - slotsNeeded(cur);
  if (list.length > room) showToast(`添付できるファイルは ${MAX_ATTACHMENTS} 件までです`);
  const add = list.slice(0, Math.max(0, room)).map((f) => toPending(f));
  if (add.length > 0) put(sessionId, [...cur, ...add]);
}

/**
 * ビュワーの HTML が確定した絵を足す。同じ key（HTML 側の id）が同じ HTML から来ていれば差し替える。
 * 上限で足せないときは理由の文を返す。
 */
export function putViewerFile(sessionId: string, file: File, viewer: ViewerMarkup): { ok: true; replaced: boolean } | { ok: false; reason: string } {
  const cur = getPending(sessionId);
  const i = cur.findIndex((f) => f.viewer && f.viewer.key === viewer.key && f.viewer.html === viewer.html);
  if (i >= 0) {
    releasePending(cur[i]);
    const next = [...cur];
    next[i] = toPending(file, viewer);
    put(sessionId, next);
    return { ok: true, replaced: true };
  }
  if (slotsNeeded([...cur, { viewer }]) > MAX_ATTACHMENTS) {
    return { ok: false, reason: `入力欄に添付できるのは ${MAX_ATTACHMENTS} 件まで（書き込みの絵があるときは説明の .json を含めて）です` };
  }
  put(sessionId, [...cur, toPending(file, viewer)]);
  return { ok: true, replaced: false };
}

/** ビュワーの HTML が外した絵を外す（HTML には知らせ返さない） */
export function dropViewerFile(sessionId: string, html: string, key: string): void {
  const cur = getPending(sessionId);
  const hit = cur.filter((f) => f.viewer && f.viewer.key === key && f.viewer.html === html);
  if (hit.length === 0) return;
  hit.forEach(releasePending);
  put(sessionId, cur.filter((f) => !hit.includes(f)));
}

/** 入力欄の × で外す。ビュワーの絵なら、その HTML に外したことを知らせる */
export function removePending(sessionId: string, id: string): void {
  const cur = getPending(sessionId);
  const f = cur.find((x) => x.id === id);
  if (!f) return;
  releasePending(f);
  put(sessionId, cur.filter((x) => x !== f));
  if (f.viewer) postTo(f.viewer.source, { type: 'agentpwa:detached', v: 1, id: f.viewer.key });
}

/** 送信できた添付を外す（送信中に足された・差し替えられたものは残す）。ビュワーの絵は、その HTML に送ったことを知らせる */
export function takeSent(sessionId: string, sent: readonly PendingFile[]): void {
  const cur = getPending(sessionId);
  const ids = new Set(sent.map((f) => f.id));
  cur.filter((f) => ids.has(f.id)).forEach(releasePending);
  put(sessionId, cur.filter((f) => !ids.has(f.id)));
  // 送り元の HTML（iframe の window）ごとにまとめて知らせる
  const groups = new Map<MessageEventSource, string[]>();
  for (const f of sent) {
    if (!f.viewer) continue;
    const g = groups.get(f.viewer.source) ?? [];
    g.push(f.viewer.key);
    groups.set(f.viewer.source, g);
  }
  for (const [source, keys] of groups) postTo(source, { type: 'agentpwa:sent', v: 1, ids: keys });
}

/** サンドボックスの iframe はオリジンが null なので、送り先のオリジンは '*' にする（中身は id だけ） */
export function postTo(source: MessageEventSource, msg: Record<string, unknown>): void {
  try {
    (source as Window).postMessage(msg, '*');
  } catch {
    // 閉じた・読み直したビュワーには届かなくてよい
  }
}

// アーカイブ・削除したセッションの添付は捨てる
onSessionsClosed((ids) => {
  for (const id of ids) {
    const cur = bySession.get(id);
    if (!cur) continue;
    cur.forEach(releasePending);
    put(id, []);
  }
});
