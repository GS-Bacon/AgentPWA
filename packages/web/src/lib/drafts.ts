// 入力欄の書きかけの文（下書き）を、セッションごとに持つ小さなストア。
// 入力欄（Composer）の状態に持つと、ペインを動かす・閉じる・別のセッションに切り替えるたびに消えるので、画面の外に置く。
// 端末ごとに localStorage へ保存し、ページを読み直しても残す（ペインの並びと同じく端末ごと。端末をまたいでは共有しない）。
// 同じセッションを2枚のペインで開いていれば、同じ下書きを見る。
import { useSyncExternalStore } from 'react';
import { getState, onSessionsClosed, subscribeState, protectDraft, showToast } from './store.ts';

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
// 添付の変換中に閉じても、送信待ちに保存されるまでは元の本文を端末に残す。
const preparing = new Map<string, Entry>();
const listeners = new Set<() => void>();
protectDraft(id => bySession.has(id));
let warned = false;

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
    const entries = new Map(bySession);
    for (const [id, original] of preparing) {
      const next = entries.get(id);
      entries.set(id, next ? {text: original.text + '\n\n' + next.text, at: next.at} : original);
    }
    const list = [...entries.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_COUNT);
    if (list.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(list)));
  } catch {
    if (!warned) showToast('端末に下書きを保存できません。画面を閉じる前にコピーしてください');
    warned = true;
  }
}

function scheduleSave(): void {
  if (typeof localStorage === 'undefined') return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(save, SAVE_DELAY);
}

/** 待っている保存をすぐ書く（ページを閉じる・裏に回るとき） */
export function flush(): void {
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

/** 作成フォームを閉じたあとに起動が失敗したら、最初の指示を編集中の文の前に戻す。自動では再送しない。 */
export function keepInitialPrompt(id: string, prompt: string): void {
  const check = () => {
    const session = getState().sessions[id];
    if (session && !session.live && session.status !== 'error' && session.status !== 'stopped' && !session.archived) return;
    unsubscribe();
    if (session?.status === 'error' && !session.live) {
      const draft = getDraftText(id);
      setDraftText(id, draft ? `${prompt}\n\n${draft}` : prompt);
    }
  };
  const unsubscribe = subscribeState(check);
  check();
}

export function setDraftText(sessionId: string, text: string): void {
  if (getDraftText(sessionId) === text) return;
  if (text) bySession.set(sessionId, { text, at: Date.now() });
  else bySession.delete(sessionId);
  for (const l of listeners) l();
  scheduleSave();
}

export function beginSending(id: string): void {
  const original = bySession.get(id);
  if (original) preparing.set(id, original);
  setDraftText(id, '');
}

export function finishPreparing(id: string): void {
  if (preparing.delete(id)) scheduleSave();
  flush();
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
  for (const id of ids) {
    preparing.delete(id);
    setDraftText(id, '');
    carets.delete(id);
  }
});

// ---- カーソルの位置への差し込み（ビュワーの HTML の agentpwa:insert。lib/viewerBridge.ts） ----
// 入力欄が出ていない（iPhone でビュワーを全画面で見ている）ときも入れられるように、カーソルの位置も画面の外に持つ。
// 端末のメモリだけに持つ（読み直したら末尾に入れる）。

const carets = new Map<string, number>();
const insertListeners = new Map<string, Set<(caret: number) => void>>();

/** 入力欄のカーソルの位置を覚える（Composer が入力・選択のたびに呼ぶ） */
export function setDraftCaret(sessionId: string, caret: number): void {
  carets.set(sessionId, caret);
}

/**
 * text の pos に ins を入れる。前後が空白・改行・文の端でなければ、空白を1つ足す。
 * 返す caret は、入れた文字（と後ろに足した空白）の直後。
 */
export function insertSpaced(text: string, pos: number, ins: string): { text: string; caret: number } {
  const p = Math.max(0, Math.min(pos, text.length));
  const before = text.slice(0, p);
  const after = text.slice(p);
  const head = before && !/\s$/.test(before) ? ' ' : '';
  const tail = /^\s/.test(after) ? '' : ' ';
  const head2 = before + head + ins + tail;
  return { text: head2 + after, caret: head2.length };
}

/** セッションの入力欄のカーソルの位置（分からなければ末尾）に文字を入れる。入力欄が出ていれば、そのカーソルも動かす */
export function insertDraftText(sessionId: string, ins: string): void {
  const cur = getDraftText(sessionId);
  const r = insertSpaced(cur, carets.get(sessionId) ?? cur.length, ins);
  setDraftText(sessionId, r.text);
  carets.set(sessionId, r.caret);
  for (const l of insertListeners.get(sessionId) ?? []) l(r.caret);
}

/** insertDraftText で入ったとき（Composer がカーソルを合わせる） */
export function onDraftInserted(sessionId: string, cb: (caret: number) => void): () => void {
  let set = insertListeners.get(sessionId);
  if (!set) insertListeners.set(sessionId, (set = new Set()));
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) insertListeners.delete(sessionId);
  };
}
