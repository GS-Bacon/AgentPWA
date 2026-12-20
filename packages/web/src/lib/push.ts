import type { NoticeRules } from '@agentpwa/hub/api';
import { isAgentKind, type AgentKind } from '@agentpwa/shared';
// Web Push（docs/architecture.md の 5.3）。この端末を Hub の通知の送り先に登録する・外す。
// iPhone / iPad は、ホーム画面に追加した PWA の中でだけ使える（Safari のタブでは使えない）。
import type { NoticeKind } from '@agentpwa/hub/api';

export type PushState = 'unsupported' | 'needs-install' | 'denied' | 'off' | 'on';

function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function standalone(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function keyBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * この端末が Hub に登録済みなら、その endpoint（pushState・enablePush・disablePush で更新する）。
 * 画面の presence で Hub に送り、画面を見ている間は Web Push を止めてもらう。登録済みなら、ブラウザの通知は Web Push に任せる
 */
let endpoint: string | null = null;
const endpointListeners = new Set<(ep: string | null) => void>();

export function pushEndpoint(): string | null {
  return endpoint;
}

export function onPushEndpoint(cb: (ep: string | null) => void): () => void {
  endpointListeners.add(cb);
  return () => endpointListeners.delete(cb);
}

function setEndpoint(ep: string | null): void {
  if (ep === endpoint) return;
  endpoint = ep;
  for (const l of endpointListeners) l(ep);
}

export async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

async function post(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* 本文が無い */
    }
    throw new Error(msg);
  }
}

/** この端末の今の状態 */
export async function pushState(): Promise<PushState> {
  if (!('PushManager' in window) || !('Notification' in window)) return isIos() && !standalone() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) {
    setEndpoint(null);
    return 'off';
  }
  // Hub に登録が残っているか（Hub のデータを消したときなど）
  const r = await fetch(`/api/push?endpoint=${encodeURIComponent(sub.endpoint)}`, { credentials: 'same-origin' }).catch(() => null);
  if (!r?.ok) return endpoint ? 'on' : 'off'; // 確かめられないときは、前の値のまま
  const on = ((await r.json()) as { subscribed: boolean }).subscribed;
  setEndpoint(on ? sub.endpoint : null);
  return on ? 'on' : 'off';
}

/** 通知を許可して、Hub に登録する（ボタンを押したときに呼ぶ。iPhone は押したときでないと許可を聞けない） */
export async function enablePush(events: NoticeKind[], rules?: NoticeRules): Promise<void> {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知が許可されませんでした');
  const reg = (await registration()) ?? (await navigator.serviceWorker.ready);
  const info = await fetch('/api/push', { credentials: 'same-origin' });
  if (!info.ok) throw new Error(`Hub が Web Push に対応していません（${info.status}）`);
  const { publicKey } = (await info.json()) as { publicKey: string };
  let sub = await reg.pushManager.getSubscription();
  // Hub の鍵が変わっていたら、登録し直す
  const key = sub?.options.applicationServerKey;
  if (sub && key && btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== publicKey) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await post('/api/push/subscribe', { subscription: sub.toJSON(), events, rules });
  setEndpoint(sub.endpoint);
}

/** この端末に Web Push で届ける種類を変える（登録していなければ何もしない） */
export async function setPushEvents(events: NoticeKind[], rules?: NoticeRules): Promise<void> {
  if (!endpoint) return;
  await post('/api/push/events', { endpoint, events, rules });
}

/** Hub の登録を外し、この端末の購読もやめる */
export async function disablePush(): Promise<void> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  setEndpoint(null);
  if (!sub) return;
  await post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}

/** 試しの通知を、この端末へ送ってもらう */
export async function testPush(): Promise<void> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) throw new Error('この端末は通知に登録されていません');
  await post('/api/push/test', { endpoint: sub.endpoint });
}

// ---- 通知を押したとき ----
// Service Worker（public/push-sw.js）が、開いている画面に { type: 'agentpwa:open', url } を送る。
// 画面が無かったときは、その URL で開く（DesktopApp / PhoneApp が起動時に location.hash を読む）。

type OpenListener = (url: string) => void;
const openListeners = new Set<OpenListener>();

export function onPushOpen(cb: OpenListener): () => void {
  openListeners.add(cb);
  return () => openListeners.delete(cb);
}

/** 通知の URL の画面を開く（画面の中のトーストや、Service Worker を通さない通知を押したとき） */
export function openNoticeUrl(url: string): void {
  for (const l of openListeners) l(url);
}

/** 通知の URL（/#/s/<id>）を読む。セッションを指していなければ null */
export function parseSessionUrl(url: string): string | null {
  const hash = url.includes('#') ? url.slice(url.indexOf('#')) : url;
  const m = /^#\/s\/([^/?]+)/.exec(hash);
  return m ? decodeURIComponent(m[1]) : null;
}

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: string } | null;
    if (d?.type === 'agentpwa:open' && typeof d.url === 'string') for (const l of openListeners) l(d.url);
  });
}

/** 通知の URL（/#/t/<db>?path=&agent=&coll=&id=）を読む。Todo を指していなければ null */
export function parseTodoUrl(url: string): { db: string; path: string; agent?: AgentKind; coll?: string; id?: string } | null {
  const hash = url.includes('#') ? url.slice(url.indexOf('#')) : url;
  const m = /^#\/t\/([^?]+)(?:\?(.*))?$/.exec(hash);
  if (!m) return null;
  const q = new URLSearchParams(m[2] ?? '');
  const agent = q.get('agent');
  return {
    db: decodeURIComponent(m[1]),
    path: q.get('path') ?? '',
    agent: isAgentKind(agent) ? agent : undefined,
    coll: q.get('coll') ?? undefined,
    id: q.get('id') ?? undefined,
  };
}
