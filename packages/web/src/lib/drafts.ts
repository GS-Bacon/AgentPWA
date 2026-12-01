// 入力欄の書きかけの文（下書き）を、セッションごとに持つ小さなストア。
// 入力欄（Composer）の状態に持つと、ペインを動かす・閉じる・別のセッションに切り替えるたびに消えるので、画面の外に置く。
// 端末ごとに localStorage へ保存し、ページを読み直しても残す（ペインの並びと同じく端末ごと。端末をまたいでは共有しない）。
// 同じセッションを2枚のペインで開いていれば、同じ下書きを見る。
import { useSyncExternalStore } from 'react';
import { onSessionsClosed } from './store.ts';

const KEY = 'agentpwa.drafts.v1';
/** 書き換えから保存までの待ち（打つたびに localStorage を書かない） */
const SAVE_DELAY = 400;
/** 古い下書きは捨てる（アーカイブ・削除を見逃したセッションの分が溜まらないように） */
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const MAX_COUNT = 200;

interface Entry {
  text: string;
  /** 最後に書き換えた時刻（ミリ秒） */
  at: number;
}

const bySession = new Map<string, Entry>();
const listeners = new Set<() => void>();

function load(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, Entry>;
    const now = Date.now();
    for (const [id, e] of Object.entries(raw)) {
      if (e && typeof e.text === 'string' && e.text && typeof e.at === 'number' && now - e.at < MAX_AGE) bySession.set(id, e);
    }
  } catch {
    // 壊れた保存は無視する
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;

function save(): void {
  timer = null;
  try {
    // 新しい順に上限まで残す
    const list = [...bySession.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_COUNT);
    if (list.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(list)));
  } catch {
    // 容量切れなどは諦める（画面の上の下書きは残る）
  }
}

function scheduleSave(): void {
  if (typeof localStorage === 'undefined') return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(save, SAVE_DELAY);
}

/** 待っている保存をすぐ書く（ページを閉じる・裏に回るとき） */
function flush(): void {
  if (!timer) return;
  clearTimeout(timer);
  save();
}

if (typeof localStorage !== 'undefined') load();
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
}

export function getDraftText(sessionId: string): string {
  return bySession.get(sessionId)?.text ?? '';
}

export function setDraftText(sessionId: string, text: string): void {
  if (getDraftText(sessionId) === text) return;
  if (text) bySession.set(sessionId, { text, at: Date.now() });
  else bySession.delete(sessionId);
  for (const l of listeners) l();
  scheduleSave();
}

export function useDraftText(sessionId: string): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => getDraftText(sessionId),
  );
}

// アーカイブ・削除したセッションの下書きは捨てる（添付と同じ。lib/pendingFiles.ts）
onSessionsClosed((ids) => {
  for (const id of ids) setDraftText(id, '');
});
