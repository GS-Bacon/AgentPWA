// 直接開いたビュワーのタブからの中継（docs/architecture.md の 5.1「直接開いたタブ」）。
//
// アドレスバーやブックマークから開いたビュワーのタブは、親も opener も無いので AgentPWA に postMessage できない。
// そこで AgentPWA（PC）が、プロジェクトのビュワーの URL ごとに、ビュワー側の中継のページ（agentpwa-bridge.html）を
// 見えない iframe で読み込んでおく。タブと中継のページは同じオリジンなので BroadcastChannel('agentpwa') で話せる。
//   タブ → 中継: { dir: 'up', tab, msg }      中継 → 画面: { type: 'agentpwa:relay', v: 1, tab, data: msg }
//   画面 → 中継: { type: 'agentpwa:relay', v: 1, tab, data }      中継 → タブ: { dir: 'down', tab, msg: data }
// 入れる先は「最後に触った AgentPWA の画面の、フォーカス中のペインのセッション」。ほかの画面は黙る。
// フォーカス中のペインにセッションが無ければ noTarget: true で断り、タブはクリップボードに戻る。
import { getState } from './store.ts';
import { dropViewerFile } from './pendingFiles.ts';
import { handleViewerMessage } from './viewerBridge.ts';

// ---- 最後に触った画面 ----
// 同じオリジンの AgentPWA の画面どうしで localStorage に「最後に触った画面」の印を持つ。

const ACTIVE_KEY = 'agentpwa:activeScreen';
const screenId = Math.random().toString(36).slice(2) + Date.now().toString(36);

/** この画面を「最後に触った画面」にする */
export function markActiveScreen(): void {
  try {
    if (localStorage.getItem(ACTIVE_KEY) !== screenId) localStorage.setItem(ACTIVE_KEY, screenId);
  } catch {
    // 保存できないブラウザでは、どの画面も受け取る（isActiveScreen が true）
  }
}

/** この画面が最後に触った画面か（印を読めないときは true） */
export function isActiveScreen(): boolean {
  try {
    const v = localStorage.getItem(ACTIVE_KEY);
    return v === null || v === screenId;
  } catch {
    return true;
  }
}

let tracking = false;
/** 触ったら印を付ける（DesktopApp が一度呼ぶ）。閉じるときは自分の印を消す */
export function trackActiveScreen(): void {
  if (tracking) return;
  tracking = true;
  if (document.hasFocus()) markActiveScreen();
  for (const ev of ['focus', 'pointerdown', 'keydown'] as const) window.addEventListener(ev, markActiveScreen, true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && document.hasFocus()) markActiveScreen();
  });
  window.addEventListener('pagehide', () => {
    try {
      if (localStorage.getItem(ACTIVE_KEY) === screenId) localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // 消せなくてもよい
    }
  });
}

// ---- フォーカス中のペインのセッション ----

let focusedSession: () => string | null = () => null;
/** フォーカス中のペインのセッションを返す関数を決める（DesktopApp） */
export function setFocusedSessionGetter(fn: () => string | null): void {
  focusedSession = fn;
}

// ---- 中継のページ ----

/** ビュワーの URL から、中継のページの URL（同じ場所の agentpwa-bridge.html）。http(s) でないものは null */
export function bridgeUrl(viewerUrl: string): string | null {
  try {
    const u = new URL('agentpwa-bridge.html', viewerUrl);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** 読み込める中継のページ（重複を除く）。https の画面からは http のページを読めない（混在コンテンツ）ので外す */
export function bridgeUrls(viewerUrls: readonly (string | undefined)[], pageProtocol: string): string[] {
  const out: string[] = [];
  for (const v of viewerUrls) {
    const b = v ? bridgeUrl(v) : null;
    if (!b || out.includes(b)) continue;
    const u = new URL(b);
    if (pageProtocol === 'https:' && u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) continue;
    out.push(b);
  }
  return out;
}

type Bridge = { win: Window; origin: string; viewerUrl: string };
const bridges = new Map<string, Bridge>();

/** 中継のページの iframe を覚える・忘れる（components/ViewerBridges.tsx） */
export function setBridge(url: string, win: Window | null, viewerUrl: string): void {
  if (win) bridges.set(url, { win, origin: new URL(url).origin, viewerUrl });
  else bridges.delete(url);
}

/** タブの id（中継のページが付けてくる。100 文字までの文字列） */
const okTab = (t: unknown): t is string => typeof t === 'string' && t.length > 0 && t.length <= 100;

// タブごとの返事の送り先（添付の sent / detached の送り先にもなるので、同じタブには同じものを使う）
const proxies = new Map<string, MessageEventSource>();
function proxyOf(bridgeKey: string, tab: string): MessageEventSource {
  const key = `${bridgeKey}\n${tab}`;
  let p = proxies.get(key);
  if (!p) {
    p = {
      postMessage(msg: unknown) {
        const b = bridges.get(bridgeKey);
        try {
          b?.win.postMessage({ type: 'agentpwa:relay', v: 1, tab, data: msg }, b.origin);
        } catch {
          // 中継のページが消えた
        }
      },
    } as unknown as MessageEventSource;
    proxies.set(key, p);
  }
  return p;
}

// タブが添付した先のセッション（detach で外すため）
const attachedTo = new Map<string, Set<string>>();

type Msg = Record<string, unknown>;

/**
 * 中継のページから届いたメッセージを扱う（扱ったら true）。
 * e.source が覚えている中継のページの iframe で、e.origin がそのオリジンのものだけ。
 */
export function handleBridgeMessage(e: Pick<MessageEvent, 'data' | 'origin' | 'source'>): boolean {
  if (!e.source || bridges.size === 0) return false;
  let bridgeKey: string | undefined;
  for (const [k, b] of bridges) if (b.win === e.source && b.origin === e.origin) bridgeKey = k;
  if (!bridgeKey) return false;
  const d = e.data as Msg | null;
  if (!d || typeof d !== 'object' || d.type !== 'agentpwa:relay' || !okTab(d.tab)) return true;
  const m = d.data as Msg | null;
  if (!m || typeof m !== 'object' || typeof m.type !== 'string') return true;
  // 最後に触った画面だけが受け取る（画面が複数あっても 1 回だけ入る）
  if (!isActiveScreen()) return true;
  const bridge = bridges.get(bridgeKey) as Bridge;
  const tab = d.tab;
  const source = proxyOf(bridgeKey, tab);
  const html = `${bridge.viewerUrl}#tab=${tab}`;
  const st = getState();
  const sid = focusedSession();
  const session = sid ? st.sessions[sid] : undefined;
  const key = `${bridgeKey}\n${tab}`;
  const post = (msg: Msg) => source.postMessage(msg as never);

  switch (m.type) {
    case 'agentpwa:hello':
      // 入れる先は押したときに決めるので、いまの先は目安（session）。添付できるかは attach のときに断る
      post({ type: 'agentpwa:ready', v: 1, session: session?.title ?? null, insert: true, direct: true });
      return true;
    case 'agentpwa:insert':
      if (!session || !sid) {
        post({ type: 'agentpwa:insert-rejected', v: 1, req: typeof m.req === 'string' ? m.req.slice(0, 200) : undefined, reason: 'AgentPWA でフォーカス中のペインにセッションがありません', noTarget: true });
        return true;
      }
      handleViewerMessage(sid, html, m, source, { url: true });
      return true;
    case 'agentpwa:attach':
      if (!session || !sid) {
        post({ type: 'agentpwa:rejected', v: 1, id: typeof m.id === 'string' ? m.id : undefined, reason: 'AgentPWA でフォーカス中のペインにセッションがありません', noTarget: true });
        return true;
      }
      {
        const set = attachedTo.get(key) ?? new Set<string>();
        set.add(sid);
        attachedTo.set(key, set);
      }
      handleViewerMessage(sid, html, m, source, { url: true });
      return true;
    case 'agentpwa:detach':
      if (typeof m.id === 'string') for (const s of attachedTo.get(key) ?? []) dropViewerFile(s, html, m.id);
      return true;
    default:
      // store・popout などは使わない
      return true;
  }
}

/** テスト用 */
export function _resetDirectForTest(): void {
  bridges.clear();
  proxies.clear();
  attachedTo.clear();
  focusedSession = () => null;
}
