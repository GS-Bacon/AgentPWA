// 通知（docs/architecture.md の 5.3）。この端末での受け取り方。
// Hub は出来事（Notice）を WebSocket の notice・Web Push・Hub のPCのデスクトップ通知で配る。この端末では次のように出す。
// - 画面を見ている（表示中でフォーカスがある）: 画面の中のトースト（パソコンは右上、iPhone は上）。そのセッションを表示していれば出さない
// - 画面を開いているが見ていない: この端末が Web Push に登録済みなら Web Push に任せる（Hub が送る）。
//   登録していなければ、「ブラウザの通知」を有効にしたときだけ、ここから OS の通知を出す（Windows ではトースト）
// - 画面を閉じている: Web Push だけが届く
// presence（画面を見ているか・表示しているセッション・Web Push の endpoint）を Hub に送り、Hub はそれを見て Web Push を止める。
// 画面が Hub とつながっている間は、出ている OS の通知のうち、ほかの端末で済んだものを閉じる（staleNotice.ts）。
import { useEffect, useSyncExternalStore } from 'react';
import { NoticeSchedule, readRules, allowedNotice, type NoticeRules } from '@agentpwa/hub/api';
import type { Notice, NoticeKind } from '@agentpwa/hub/api';
import { onPushEndpoint, openNoticeUrl, pushEndpoint, pushState, registration, setPushEvents } from './push.ts';
import { isStaleNotice } from './staleNotice.ts';
import { getState, onConnected, onNotice, sendToHub, subscribeState } from './store.ts';

export const NOTICE_KINDS: readonly NoticeKind[] = ['approval', 'question', 'done', 'error', 'todo'];

export const NOTICE_LABEL: Record<NoticeKind, string> = {
  approval: '許可待ち',
  question: '質問',
  done: '完了',
  error: 'エラー',
  todo: 'aidb の Todo',
};

// ---- この端末の設定（端末ごと。localStorage） ----

export interface NotifyPrefs {
  rules?: NoticeRules;
  /** 画面の中のトースト */
  inApp: boolean;
  /** ブラウザの通知（Web Push を使わず、画面を開いている間だけ） */
  system: boolean;
  /** 知らせる種類（画面の中のトースト・ブラウザの通知・この端末の Web Push に使う） */
  events: NoticeKind[];
}

const PREFS_KEY = 'agentpwa:notify';
const DEFAULT_PREFS: NotifyPrefs = { inApp: true, system: false, events: [...NOTICE_KINDS] };

function loadPrefs(): NotifyPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<NotifyPrefs> | null;
    if (!v) return DEFAULT_PREFS;
    return {
      rules: readRules(v.rules),
      inApp: v.inApp !== false,
      system: v.system === true,
      events: Array.isArray(v.events) ? NOTICE_KINDS.filter((k) => v.events!.includes(k)) : [...NOTICE_KINDS],
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

let prefs: NotifyPrefs = typeof localStorage !== 'undefined' ? loadPrefs() : DEFAULT_PREFS;
const prefListeners = new Set<() => void>();

export function getNotifyPrefs(): NotifyPrefs {
  return prefs;
}

/** 設定を変える。種類を変えたら、この端末の Web Push の登録にも伝える */
export async function setNotifyPrefs(patch: Partial<NotifyPrefs>): Promise<void> {
  const before = prefs.events;
  prefs = { ...prefs, ...patch };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 保存できなくても、開いている間は使う */
  }
  for (const l of prefListeners) l();
  schedulePresence();
  if (patch.rules || patch.events && patch.events.join() !== before.join()) await setPushEvents(prefs.events,prefs.rules);
}

export function useNotifyPrefs(): NotifyPrefs {
  return useSyncExternalStore(
    (cb) => {
      prefListeners.add(cb);
      return () => prefListeners.delete(cb);
    },
    () => prefs,
  );
}

// ---- ブラウザの通知（Web Push なし） ----

export type SystemNotifyState = 'unsupported' | 'default' | 'denied' | 'granted';

export function systemNotifyState(): SystemNotifyState {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

/** ブラウザの通知を有効にする（ボタンを押したときに呼ぶ。許可を聞く） */
export async function enableSystemNotify(): Promise<void> {
  if (typeof Notification === 'undefined') throw new Error('このブラウザは通知に対応していません');
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知が許可されませんでした（ブラウザや OS の設定で、このサイトの通知を許可してください）');
  await setNotifyPrefs({ system: true });
}

/** OS の通知を出す。Service Worker があればそこから出す（押したときの処理は public/push-sw.js） */
export async function showSystemNotice(n: Pick<Notice, 'title' | 'body' | 'url' | 'tag'> & { kind?: NoticeKind }): Promise<void> {
  const opts = { body: n.body, tag: n.tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: n.url, kind: n.kind } };
  const reg = await registration().catch(() => null);
  if (reg) {
    await reg.showNotification(n.title, { ...opts, renotify: true } as NotificationOptions);
    return;
  }
  const x = new Notification(n.title, opts);
  x.onclick = () => {
    window.focus();
    openNoticeUrl(n.url);
    x.close();
  };
}

// ---- 画面の中のトースト ----

export interface NoticeToast extends Notice {
  id: number;
}

let toasts: NoticeToast[] = [];
let toastN = 0;
const toastListeners = new Set<() => void>();
const MAX_TOASTS = 3;

function setToasts(next: NoticeToast[]): void {
  toasts = next;
  for (const l of toastListeners) l();
}

export function useNoticeToasts(): NoticeToast[] {
  return useSyncExternalStore(
    (cb) => {
      toastListeners.add(cb);
      return () => toastListeners.delete(cb);
    },
    () => toasts,
  );
}

export function dismissNoticeToast(id: number): void {
  setToasts(toasts.filter((t) => t.id !== id));
}

function showNoticeToast(n: Notice): void {
  const id = ++toastN;
  // 同じ tag（同じセッション）のものは置き換える
  setToasts([...toasts.filter((t) => t.tag !== n.tag), { ...n, id }].slice(-MAX_TOASTS));
  // 許可待ち・質問は長めに残す
  const ms = n.kind === 'approval' || n.kind === 'question' ? 20_000 : 8_000;
  setTimeout(() => dismissNoticeToast(id), ms);
}

// ---- 画面を見ているか（presence） ----

/** 表示しているセッション（同じセッションを2つのペインで出すこともあるので数える） */
const viewing = new Map<string, number>();

function isActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

let lastSent = '';
let timer: ReturnType<typeof setTimeout> | null = null;

function sendPresence(force = false): void {
  // endpoint を送ると、画面を見ている間は Hub がこの端末に Web Push を送らない（画面の中のトーストで知らせる）。
  // 「画面の中」をオフにした端末は送らず、見ている間も Web Push で受け取る
  const ep = prefs.inApp ? pushEndpoint() : null;
  const msg = { type: 'presence' as const, active: isActive(), sessions: [...viewing.keys()], ...(ep ? { endpoint: ep } : {}) };
  const s = JSON.stringify(msg);
  if (!force && s === lastSent) return;
  lastSent = s;
  sendToHub(msg);
}

function schedulePresence(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    sendPresence();
  }, 100);
}

/** このセッションを表示している間、Hub に伝える（SessionView が呼ぶ） */
export function useViewingSession(id: string | undefined): void {
  useEffect(() => {
    if (!id) return;
    viewing.set(id, (viewing.get(id) ?? 0) + 1);
    schedulePresence();
    scheduleCleanup();
    return () => {
      const n = (viewing.get(id) ?? 1) - 1;
      if (n <= 0) viewing.delete(id);
      else viewing.set(id, n);
      schedulePresence();
    };
  }, [id]);
}

// ---- 済んだ通知を閉じる ----
// Web Push は送ったあとに取り消せない。閉じていた PC のブラウザや眠っていた端末を開くと、ほかの端末で済んだ通知がまとめて届くので、
// 画面が Hub とつながったとき・セッションの状態が変わったとき・Service Worker が通知を出したときに、今の状態と比べて閉じる

let cleanTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleCleanup(): void {
  if (cleanTimer) return;
  cleanTimer = setTimeout(() => {
    cleanTimer = null;
    void closeStaleNotifications().catch(() => {});
  }, 500);
}

/** 出ている通知のうち、済んだセッションのものを閉じる（Hub とつながっていて、セッションの状態が新しいときだけ） */
export async function closeStaleNotifications(): Promise<void> {
  if (!getState().connected || !getState().ready) return;
  const reg = await registration();
  if (!reg || typeof reg.getNotifications !== 'function') return;
  const list = await reg.getNotifications();
  if (!getState().connected) return;
  const active = isActive();
  const sessions = getState().sessions;
  for (const n of list) {
    const kind = (n.data as { kind?: NoticeKind } | null)?.kind;
    if (isStaleNotice({ tag: n.tag, kind }, sessions, (id) => active && viewing.has(id))) n.close();
  }
}

// ---- notice の受け取り ----

const schedule = new NoticeSchedule();
function handleNotice(n: Notice): void {
  const allowed = (item: Notice) => {
    const sessions = getState().sessions;
    const session = item.sessionId ? sessions[item.sessionId] : undefined;
    if (session && item.requestId && ![...session.pendingApprovals,...session.pendingQuestions].some(r => r.requestId === item.requestId)) return false;
    return prefs.events.includes(item.kind) && !isStaleNotice(item,sessions,id => viewing.has(id) && isActive()) &&
      allowedNotice(item,prefs.rules ?? {},session);
  };
  if (!allowed(n)) return;
  schedule.submit('device',n,prefs.rules ?? {},allowed,deliverNotice);
}

function deliverNotice(n: Notice): void {
  if (!prefs.events.includes(n.kind)) return;
  if (isActive()) {
    if (n.sessionId && viewing.has(n.sessionId)) return;
    if (prefs.inApp) showNoticeToast(n);
    return;
  }
  // Web Push に登録済みなら、Hub が Web Push で送る（ここから出すと二重になる）
  if (pushEndpoint()) return;
  if (prefs.system && systemNotifyState() === 'granted') void showSystemNotice(n).catch(() => {});
}

let installed = false;

/** 通知の受け取りを始める（main.tsx で1回呼ぶ） */
export function installNotify(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  onNotice(handleNotice);
  onConnected(() => sendPresence(true));
  // セッションの状態が変わったら（つないだときの一覧も含む）、済んだ通知を閉じる
  let lastSessions = getState().sessions;
  subscribeState(() => {
    const cur = getState().sessions;
    if (cur === lastSessions) return;
    lastSessions = cur;
    scheduleCleanup();
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
      if ((e.data as { type?: string } | null)?.type === 'agentpwa:notified') scheduleCleanup();
    });
  }
  onPushEndpoint(() => schedulePresence());
  // フォーカスや表示が変わったら、間引かずにすぐ送る（ページを離れるときは、待つ間にページごと消えるため）
  const now = () => {
    sendPresence();
    if (isActive()) scheduleCleanup();
  };
  window.addEventListener('focus', now);
  window.addEventListener('blur', now);
  document.addEventListener('visibilitychange', now);
  window.addEventListener('pagehide', () => sendToHub({ type: 'presence', active: false, sessions: [] }));
  // この端末が Web Push に登録済みかを確かめておく（presence の endpoint に使う）
  void pushState().catch(() => {});
}
