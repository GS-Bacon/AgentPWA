// 画面の状態（セッション一覧・イベント）と Hub との WebSocket 接続。
// useSyncExternalStore で購読する小さなストア。
import { useSyncExternalStore } from 'react';
import { agentRecord, type AgentKind, type EffortLevel, type SessionEvent, type WorkspaceFolder } from '@agentpwa/shared';
import type { AidbChange, AidbDbStatus, AidbViewPrefs, ClientMessage, CreateSessionRequest, FolderEntry, HubInfo, Notice, ProjectColor, ProjectTag, ServerMessage, SessionSummary, UsageInfo } from '@agentpwa/hub/api';
import type { TodoLocation } from './todoWindow.ts';
import { countBytes, effectiveMode, historyPage, preference, preferenceKey, setEffectiveMode, type Preference } from './traffic.ts';
import { api } from './api.ts';
import { logClientError, logClientPerf, webBuild } from './clientLog.ts';

export interface State {
  delegationSeq?: number;
  outputJump?: {id: string; seq: number};
  trafficMode?: ReturnType<typeof effectiveMode>;
  preference?: Preference;
  connected: boolean;
  /** 一度でも接続できたか（最初の読み込み表示に使う） */
  ready: boolean;
  info: HubInfo | null;
  sessions: Record<string, SessionSummary>;
  /** 読み込み済みのセッションのイベント（seq 順） */
  events: Record<string, SessionEvent[]>;
  /** 表示中の履歴より前にもイベントがあるセッション。 */
  older: Record<string, boolean>;
  usage: Record<AgentKind, UsageInfo[]>;
  toast: Toast | null;
  /** 表示中の確認ダイアログ */
  confirm: ConfirmRequest | null;
  /** 入力欄に入れてほしい文（巻き戻した発言など）。n は同じ文を続けて入れるときの区別 */
  draft: { sessionId: string; text: string; n: number } | null;
  /** aidb の DB ごとの状態と件数（docs/architecture.md の 5.2。Hub の aidb_status で更新） */
  aidb: Record<string, AidbDbStatus>;
  /** 開いてほしい Todo（通知を押したとき。Todo のペインが受け取って消す） */
  todoFocus: { db: string; coll?: string; id?: string; restore?: TodoLocation; n: number } | null;
}

/** 画面下の通知。action があれば「元に戻す」などのボタンを添える */
export interface Toast {
  id: number;
  text: string;
  tone: 'error' | 'info';
  action?: { label: string; run: () => void };
}

export interface ConfirmOptions {
  title: string;
  /** 本文（1要素1段落） */
  body: string[];
  confirmLabel: string;
  /** 確定ボタンの文字をエラー色にする（削除など） */
  danger?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

let state: State = {
  connected: false,
  ready: false,
  info: null,
  sessions: {},
  events: {},
  older: {},
  usage: agentRecord<UsageInfo[]>(() => []),
  toast: null,
  confirm: null,
  draft: null,
  aidb: {},
  todoFocus: null,
};

const listeners = new Set<() => void>();

function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  for (const l of listeners) l();
}

export function getState(): State {
  return state;
}

/** 状態が変わるたびに呼ぶ（React の外で使う。止めるときは戻り値を呼ぶ） */
export function subscribeState(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => selector(state),
    () => selector(state),
  );
}

const throttledSubscribes = new Map<number, (cb: () => void) => () => void>();

/** ms ごとに 1 回までしか知らせない購読（React が購読し直さないよう、ms ごとに同じ関数を使う） */
function throttledSubscribe(ms: number): (cb: () => void) => () => void {
  let sub = throttledSubscribes.get(ms);
  if (!sub) {
    sub = (cb) => {
      let last = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const fire = () => {
        timer = null;
        last = Date.now();
        cb();
      };
      const l = () => {
        if (timer) return;
        const wait = last + ms - Date.now();
        if (wait <= 0) fire();
        else timer = setTimeout(fire, wait);
      };
      listeners.add(l);
      return () => {
        listeners.delete(l);
        if (timer) clearTimeout(timer);
      };
    };
    throttledSubscribes.set(ms, sub);
  }
  return sub;
}

/**
 * useStore と同じだが、描き直しを ms ごとに 1 回までにする（流れてくる返答の断片で、会話全体を何度も描き直さないため）。
 * 最後の変更も、ms 以内に必ず描く。
 */
export function useThrottledStore<T>(selector: (s: State) => T, ms: number): T {
  return useSyncExternalStore(throttledSubscribe(ms), () => selector(state));
}

// ---- イベントの読み込み ----

const loading = new Map<string, Promise<void>>();
/** Hub が 1 回に返すイベントの上限（packages/hub/src/db.ts の EVENTS_PAGE） */
const EVENTS_PAGE = 5000;
const backfills = new Map<string, Promise<void>>();

/** 境界の手前を 1 件多く取得し、断片の削除で連番でなくても続きの有無を判定する。 */
async function prependPage(id: string, first?: SessionEvent) {
  const size = historyPage();
  const page = await api.eventsBefore(id, first?.seq ?? Number.MAX_SAFE_INTEGER, size + 1);
  if (!state.sessions[id] || state.events[id]?.[0] !== first) return;
  const older = page.length > size;
  const prefix = older ? page.slice(-size) : page;
  set((s) => ({
    events: { ...s.events, [id]: [...prefix, ...(s.events[id] ?? [])] },
    older: { ...s.older, [id]: older },
  }));
}

export function loadOlder(id: string): Promise<void> {
  const first = state.events[id]?.[0];
  if (!first || !state.older[id]) return Promise.resolve();
  const running = backfills.get(id);
  if (running) return running;
  const p = prependPage(id, first)
    .catch((e: Error) => { if (state.events[id]) showToast(`以前の履歴を読み込めませんでした: ${e.message}`); })
    .finally(() => backfills.delete(id));
  backfills.set(id, p);
  return p;
}
/** 読み込み中に抜けに気づいたセッション（読み込みが終わったら、もう一度差分を取る） */
const reloadAfter = new Set<string>();

function lastSeqOf(id: string): number {
  const evs = state.events[id];
  return evs && evs.length ? evs[evs.length - 1].seq : 0;
}

function mergeEvents(id: string, incoming: SessionEvent[]): void {
  if (incoming.length === 0) return;
  set((s) => {
    const cur = s.events[id] ?? [];
    const last = cur.length ? cur[cur.length - 1].seq : 0;
    const add = incoming.filter((e) => e.seq > last);
    if (add.length === 0) return {};
    return { events: { ...s.events, [id]: [...cur, ...add] } };
  });
}

/**
 * 非表示中に保留した読み込みと通信の失敗（fetch 自体の失敗。iOS の「Load failed」・Chrome の「Failed to fetch」）で読み込めなかったセッション。
 * 次の hello（つなぎ直し）で読み直す。初めての読み込みが失敗すると state.events に載らず、hello の読み直しから漏れるため
 */
const failedLoads = new Set<string>();
/** 通信の失敗のとき、つながったままなら少し待って 1 回だけ読み直す（スタンバイ明けで WebSocket の切れにまだ気づいていないとき） */
const LOAD_RETRY_MS = 2000;
/** ページを閉じる・読み込み直す最中（このときの通信の失敗は知らせない） */
let unloading = false;
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => (unloading = true));
  window.addEventListener('beforeunload', () => (unloading = true));
  window.addEventListener('pageshow', () => (unloading = false));
}

/** fetch 自体の失敗か（HTTP のエラーは api.ts が Error で投げるので含まない） */
function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError;
}

/** セッションのイベントを読み込む（読み込み済みなら差分だけ）。 */
export function loadEvents(id: string): Promise<void> {
  return loadEventsTry(id, 0);
}

function loadEventsTry(id: string, attempt: number): Promise<void> {
  const running = loading.get(id);
  if (running) return running;
  if (paused()) {
    failedLoads.add(id);
    return Promise.resolve();
  }
  reloadAfter.delete(id);
  // 取りに行く前に、このセッションの断片を送ってもらう（取ったあとの断片を取りこぼさないため）
  syncStream(id);
  const p = (async () => {
    try {
      // 初回だけ末尾から読む。再接続とライブ配信の欠落は従来どおり最後の seq 以降をすべて補う。
      if (!state.events[id] && (effectiveMode() !== 'normal' || state.sessions[id]?.lastSeq > historyPage())) {
        await prependPage(id);
        failedLoads.delete(id);
        return;
      }
      // Hub は 1 回に EVENTS_PAGE 件までしか返さないので、満杯なら続きを取る
      let after = lastSeqOf(id);
      for (;;) {
        const evs = await api.events(id, after, EVENTS_PAGE);
        if (!state.sessions[id]) return;
        failedLoads.delete(id);
        if (!state.events[id]) set((s) => ({ events: { ...s.events, [id]: [] } }));
        mergeEvents(id, evs);
        if (evs.length < EVENTS_PAGE) break;
        after = evs[evs.length - 1].seq;
      }
    } catch (e) {
      // 削除されたセッションは黙って捨てる
      if (!state.sessions[id]) return;
      if (isNetworkError(e)) {
        failedLoads.add(id);
        // 切れている・ページを閉じる最中なら知らせない（つなぎ直しの hello で読み直す）
        if (unloading || !state.connected) return;
        if (attempt === 0) {
          setTimeout(() => {
            if (!paused() && failedLoads.has(id)) void loadEventsTry(id, 1);
          }, LOAD_RETRY_MS);
          return;
        }
      }
      showToast(`履歴を読み込めませんでした: ${(e as Error).message}`);
    } finally {
      loading.delete(id);
      syncStream();
      if (reloadAfter.delete(id) && state.events[id]) void loadEventsTry(id, 0);
    }
  })();
  loading.set(id, p);
  return p;
}

// ---- 使っていないセッションの履歴を手放す ----
// 画面（SessionView・FileViewer）が retainEvents で使っている間は持ち、誰も使わなくなって EVENTS_IDLE_MS 経ったら
// state.events から外す（メモリと、届く断片を減らす）。また開いたら loadEvents で読み直す。

const EVENTS_IDLE_MS = 60_000;
const retains = new Map<string, number>();
const dropTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** セッションの履歴を使い始める。返した関数で使い終わる */
export function retainEvents(id: string): () => void {
  retains.set(id, (retains.get(id) ?? 0) + 1);
  const t = dropTimers.get(id);
  if (t) {
    clearTimeout(t);
    dropTimers.delete(id);
    syncStream();
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (retains.get(id) ?? 1) - 1;
    if (n > 0) {
      retains.set(id, n);
      return;
    }
    retains.delete(id);
    const drop = () => {
      dropTimers.delete(id);
      if (retains.has(id)) return;
      if (loading.has(id)) {
        dropTimers.set(id, setTimeout(drop, EVENTS_IDLE_MS));
        return;
      }
      failedLoads.delete(id);
      if (state.events[id]) {
        const events = { ...state.events };
        const older = { ...state.older };
        delete events[id];
        delete older[id];
        set({ events, older });
      }
      syncStream();
    };
    dropTimers.set(id, setTimeout(drop, EVENTS_IDLE_MS));
    syncStream();
  };
}

// 履歴を一時保持していても、閉じた会話の詳細は購読しない。再表示時に差分を取得する。
let streamSent: string | null = null;
let cursor: string | undefined;
let selected = preference();
function paused() {
  return effectiveMode() !== 'normal' && typeof document !== 'undefined' && document.hidden;
}

function syncStream(extra?: string): void {
  if (!ws || ws.readyState !== 1 /* WebSocket.OPEN */) return;
  const hidden = paused();
  const ids = hidden ? [] : [...new Set([...Object.keys(state.events).filter(id => !dropTimers.has(id)), ...loading.keys(), ...(extra ? [extra] : [])])].sort();
  const key = hidden ? 'hidden:' : ids.join(',');
  if (key === streamSent) return;
  streamSent = key;
  sendToHub({ type: 'stream', sessions: ids, details: true, ...(hidden ? { hidden: true } : {}) });
}

// ---- WebSocket ----

let ws: WebSocket | null = null;
let retry = 0;
/** 接続を始めた時刻と、切れた時刻（hello までの時間・切れていた時間を clientLog に送る） */
let connectStart = 0;
let downSince = 0;

// ---- アーカイブ・削除で閉じたセッション ----
// 一覧から外れた（アーカイブした・削除した）セッションを知らせる。ペインを閉じる・詳細画面から戻るのに使う。
// どの端末で操作しても、Hub の配信で全端末に届く。

const closeListeners = new Set<(ids: string[]) => void>();

export function onSessionsClosed(cb: (ids: string[]) => void): () => void {
  closeListeners.add(cb);
  return () => closeListeners.delete(cb);
}

function notifyClosed(ids: string[]): void {
  if (ids.length === 0) return;
  for (const l of closeListeners) l(ids);
}

// ---- 通知から Todo を開く ----

let focusN = 0;

/** Todo のペインに、そのレコードを開いてもらう（通知を押したとき） */
export function requestTodoFocus(db: string, coll?: string, id?: string, restore?: TodoLocation): void {
  set({ todoFocus: { db, coll, id, restore, n: ++focusN } });
}

export function clearTodoFocus(n: number): void {
  if (state.todoFocus?.n === n) set({ todoFocus: null });
}

// ---- aidb の変更の通知 ----
// 開いている Todo のペインが購読する。change が null なら全部読み直す（Hub の aidb_reset と、WebSocket のつなぎ直し）

type AidbListener = (db: string, change: AidbChange | null) => void;
const aidbListeners = new Set<AidbListener>();

export function onAidbChange(cb: AidbListener): () => void {
  aidbListeners.add(cb);
  return () => aidbListeners.delete(cb);
}

function notifyAidb(db: string, change: AidbChange | null): void {
  for (const l of aidbListeners) l(db, change);
}

type AidbPrefsListener = (db: string, collection: string, prefs: AidbViewPrefs | null) => void;
const aidbPrefsListeners = new Set<AidbPrefsListener>();

/** aidb の Todo の見た目の好みが変わったとき（ほかの端末で変えたものも届く） */
export function onAidbPrefs(cb: AidbPrefsListener): () => void {
  aidbPrefsListeners.add(cb);
  return () => aidbPrefsListeners.delete(cb);
}

// aidb のレコードを参照したセッションが増えたとき（Todo の詳細の「セッション」の欄が読み直す）
type AidbRefsListener = (db: string, ids: string[]) => void;
const aidbRefsListeners = new Set<AidbRefsListener>();

export function onAidbRefs(cb: AidbRefsListener): () => void {
  aidbRefsListeners.add(cb);
  return () => aidbRefsListeners.delete(cb);
}

function aidbMap(dbs: AidbDbStatus[] | undefined): Record<string, AidbDbStatus> {
  return Object.fromEntries((dbs ?? []).map((d) => [d.db, d]));
}

// ---- 通知（docs/architecture.md の 5.3） ----
// Hub の notice を lib/notify.ts が受け取り、この端末での出し方（画面の中のトースト・ブラウザの通知）を決める。
// presence（画面を見ているか）は lib/notify.ts が sendToHub で送り、つなぎ直したら onConnected で送り直す

const noticeListeners = new Set<(n: Notice) => void>();

export function onNotice(cb: (n: Notice) => void): () => void {
  noticeListeners.add(cb);
  return () => noticeListeners.delete(cb);
}

const connectedListeners = new Set<() => void>();

/** Hub につながったとき（つなぎ直したときも） */
export function onConnected(cb: () => void): () => void {
  connectedListeners.add(cb);
  return () => connectedListeners.delete(cb);
}

/** WebSocket で Hub へ送る（つながっていなければ捨てる。つなぎ直したときに onConnected で送り直す） */
export function sendToHub(m: ClientMessage): void {
  if (ws?.readyState === WebSocket.OPEN) {
    const raw = JSON.stringify(m);
    ws.send(raw);
    countBytes('wsOut', raw);
  }
}

// ---- AI が作ったセッション ----
// セッションの中の AI が Hub の API で新しいセッションを作ったら（parentSessionId 付きで届いたら）、画面で開く。

const openListeners = new Set<(id: string) => void>();

export function onSessionCreatedByAgent(cb: (id: string) => void): () => void {
  openListeners.add(cb);
  return () => openListeners.delete(cb);
}

/** 作成の応答だけで入力欄を開けるようにする。先に配信が届いていれば、新しい状態を優先する。 */
export async function createSession(request: CreateSessionRequest): Promise<SessionSummary> {
  const session = await api.create({ ...request, background: true });
  const current = state.sessions[session.id];
  if (current) return current;
  set({ sessions: { ...state.sessions, [session.id]: session } });
  return session;
}

/** セッションを画面で開く（デスクトップは新しいペイン、iPhone は詳細画面）。フォークしたセッションを開くのに使う */
export function openSession(id: string): void {
  for (const l of openListeners) l(id);
}

// ---- AI が開かせたページ・ファイル（POST /api/sessions/:id/view。docs/architecture.md の 5.1「URL を開く」） ----
// target は http(s) の URL か、セッションのプロジェクトのファイルのパス。開き方は DesktopApp / PhoneApp が決める

const viewListeners = new Set<(sessionId: string, target: string) => void>();

export function onViewRequest(cb: (sessionId: string, target: string) => void): () => void {
  viewListeners.add(cb);
  return () => viewListeners.delete(cb);
}

export function jumpToOutput(outputJump?: State['outputJump']) {
  set({outputJump});
}

let draftN = 0;

/** セッションの入力欄に文を入れる（入力中の文は置き換える） */
export function setDraft(sessionId: string, text: string): void {
  set({ draft: { sessionId, text, n: ++draftN } });
}

/** 入力欄が文を受け取ったら消す（開き直したときに、もう一度入れないため） */
export function clearDraft(n: number): void {
  if (state.draft?.n === n) set({ draft: null });
}

/**
 * 画面から外した（ペインを閉じた・別のセッションに切り替えた・詳細画面から戻った）セッションが空なら、Hub に消してもらう。
 * 何も書き込まれていない「新しいセッション」を残さないため。
 */
const protectsDraft = new Set<(id: string) => boolean>();
export function protectDraft(check: (id: string) => boolean) {
  protectsDraft.add(check);
}
export function discardIfEmpty(ids: Iterable<string>): void {
  for (const id of ids) {
    if (state.sessions[id]?.empty && ![...protectsDraft].some(check => check(id))) api.discard(id).catch(() => {});
  }
}

/** Hub からのメッセージを受け取る（テストからも呼ぶ） */
export function handleServerMessage(m: ServerMessage): void {
  onMessage(m);
}

function onMessage(m: ServerMessage): void {
  switch (m.type) {
    case 'delegations_changed':
      set({ delegationSeq: (state.delegationSeq ?? 0) + 1 });
      break;
    case 'hello': {
      logClientPerf('ws_hello', performance.now() - connectStart);
      if (downSince) {
        logClientPerf('ws_reconnect', Date.now() - downSince, document.visibilityState);
        downSince = 0;
      }
      setEffectiveMode(m.mode ?? 'normal');
      cursor = m.cursor;
      const sessions: Record<string, SessionSummary> = m.removed ? { ...state.sessions } : {};
      for (const id of m.removed ?? []) delete sessions[id];
      for (const s of m.sessions) sessions[s.id] = s;
      // 再接続時: 切れている間にアーカイブ・削除されたセッションも閉じる
      const closed = state.ready
        ? Object.values(state.sessions)
            .filter((s) => !s.archived && (!sessions[s.id] || sessions[s.id].archived))
            .map((s) => s.id)
        : [];
      const events = { ...state.events };
      const older = { ...state.older };
      for (const id of Object.keys(events)) if (!sessions[id]) {
        delete events[id];
        delete older[id];
      }
      const reconnected = state.ready;
      set({ sessions, events, older, preference: selected, trafficMode: effectiveMode(), info: m.info, usage: m.info.usage, connected: true, ready: true, aidb: aidbMap(m.info.aidb?.dbs) });
      notifyClosed(closed);
      // 切れているあいだの aidb の変更は分からないので、開いている Todo は読み直す
      if (reconnected) for (const db of Object.keys(state.aidb)) notifyAidb(db, null);
      // 再接続時: 読み込み済みのセッションは差分を取り直し、通信の失敗で読み込めなかったセッションは読み直す
      for (const id of failedLoads) if (!sessions[id]) failedLoads.delete(id);
      for (const id of new Set([...Object.keys(state.events), ...failedLoads])) {
        if (!paused() && !dropTimers.has(id) && (failedLoads.has(id) || !m.cursor || lastSeqOf(id) < sessions[id].lastSeq)) void loadEvents(id);
      }
      // つなぎ直した接続には、断片を受け取るセッションを伝え直す
      streamSent = null;
      syncStream();
      for (const l of connectedListeners) l();
      break;
    }
    case 'stream_ready': {
      for (const [id, seq] of Object.entries(m.latest)) {
        // 購読より HTTP が先に完了したときだけ再取得する。通信失敗時は通常の再試行に任せる。
        void Promise.resolve(loading.get(id)).then(() => {
          if (!paused() && state.events[id] && !dropTimers.has(id) && !failedLoads.has(id) && lastSeqOf(id) < seq) void loadEvents(id);
        });
      }
      break;
    }
    case 'session_patch': {
      const { id, changes, unset } = m.patch;
      const previous = state.sessions[id];
      if (!previous) {
        cursor = undefined;
        ws?.close();
        break;
      }
      const session = { ...previous, ...changes };
      for (const k of unset) delete session[k];
      onMessage({ type: 'session', session, cursor: m.cursor });
      break;
    }
    case 'session': {
      if (m.cursor) cursor = m.cursor;
      const prev = state.sessions[m.session.id];
      set((s) => ({ sessions: { ...s.sessions, [m.session.id]: m.session } }));
      if (prev && !prev.archived && m.session.archived) notifyClosed([m.session.id]);
      if (!prev && m.session.parentSessionId && !m.session.archived) for (const l of openListeners) l(m.session.id);
      break;
    }
    case 'session_removed': {
      const id = m.sessionId;
      if (!state.sessions[id] && !state.events[id]) break;
      set((s) => {
        const sessions = { ...s.sessions };
        const events = { ...s.events };
        const older = { ...s.older };
        delete sessions[id];
        delete events[id];
        delete older[id];
        return { sessions, events, older };
      });
      syncStream();
      notifyClosed([id]);
      break;
    }
    case 'events':
    case 'event': {
      const batch = m.type === 'events' ? m.events : [m.event];
      const end = batch.at(-1);
      if (!end || paused()) break;
      const id = end.sessionId;
      const cur = state.events[id];
      if (!cur) {
        // 読み込んでいないセッションのイベントは捨てる（開いたときに取得する）。初めての読み込みの最中なら、終わってから差分を取る
        if (loading.has(id)) reloadAfter.add(id);
        break;
      }
      const last = cur.length ? cur[cur.length - 1].seq : 0;
      // まとめた断片は fromSeq〜seq の分（Hub の ws-broadcast.ts）
      const from = m.fromSeq ?? end.seq;
      if (from === last + 1) mergeEvents(id, batch);
      // 抜けがあれば（まとめた断片の一部だけ持っていれば）取り直す。読み込み中なら、終わってからもう一度取る
      else if (end.seq > last) {
        if (loading.has(id)) reloadAfter.add(id);
        else void loadEvents(id);
      }
      break;
    }
    case 'usage':
      set((s) => ({ usage: { ...s.usage, [m.agent]: m.usage } }));
      break;
    case 'info': {
      // 許可待ちのユーザーが増えたら知らせる（許可は設定タブの「アクセス」から）
      const before = new Set(state.info?.access?.pending.map((p) => p.login.toLowerCase()) ?? []);
      const added = m.info.access?.pending.find((p) => !before.has(p.login.toLowerCase()));
      set({ info: m.info, aidb: aidbMap(m.info.aidb?.dbs) });
      if (added) showInfo(`${added.login} がアクセスを求めています（設定 → アクセス で許可できます）`);
      break;
    }
    case 'aidb_status':
      set({ aidb: aidbMap(m.dbs) });
      break;
    case 'aidb_change':
      notifyAidb(m.db, m.change);
      break;
    case 'aidb_reset':
      notifyAidb(m.db, null);
      break;
    case 'aidb_prefs':
      for (const l of aidbPrefsListeners) l(m.db, m.collection, m.prefs);
      break;
    case 'aidb_refs':
      for (const l of aidbRefsListeners) l(m.db, m.ids);
      break;
    case 'notice':
      for (const l of noticeListeners) l(m.notice);
      break;
    case 'view': {
      const target = m.url ?? m.path;
      const s = state.sessions[m.sessionId];
      if (target && s && !s.archived) for (const l of viewListeners) l(m.sessionId, target);
      break;
    }
  }
}

let canUnzip = typeof DecompressionStream !== 'undefined';
export function selectTraffic(next: Preference) {
  if (selected === next) return;
  try { localStorage.setItem(preferenceKey, next); } catch { /* タブ内のみで適用 */ }
  selected = next;
  set({ preference: selected });
  const old = ws;
  connect();
  old?.close();
}

export function connect(): void {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  connectStart = performance.now();
  // 自分の版の印を添える（Hub は POST /view の応答で、古い版の画面の数を返す）
  const build = webBuild();
  const query = new URLSearchParams({ traffic: selected });
  if (build) query.set('build', build);
  if (cursor) query.set('cursor', cursor);
  if (canUnzip) query.set('gzip', '1');
  const sock = new WebSocket(`${proto}//${location.host}/ws?${query}`);
  ws = sock;
  sock.onopen = () => {
    retry = 0;
  };
  // 圧縮一覧の展開が終わるまで、後続の更新を受信順に待たせる。
  let decoding = Promise.resolve();
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    const data: string | Blob = ev.data;
    countBytes('wsIn', typeof data === 'string' ? data : data.size);
    decoding = decoding.then(async () => {
      if (ws !== sock) return;
      const text = typeof data === 'string' ? data
        : await new Response(data.stream().pipeThrough(new DecompressionStream('gzip'))).text();
      if (ws === sock) onMessage(JSON.parse(text) as ServerMessage);
    }).catch(() => {
      if (ws !== sock) return;
      if (typeof data !== 'string') canUnzip = false;
      cursor = undefined;
      sock.close();
    });
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (!downSince) downSince = Date.now();
    set({ connected: false });
    const delay = Math.min(10_000, 500 * 2 ** retry++);
    setTimeout(() => { if (!ws) connect(); }, delay);
  };
}

// iOS でアプリに戻ってきたとき、切れていればすぐつなぎ直す
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!ws || ws.readyState === WebSocket.CLOSED)) {
      retry = 0;
      connect();
    }
  });
}

// 端末が回線を切り替えると古い接続は OPEN のまま数分残る場合がある。
if (typeof window !== 'undefined') {
  const resume = () => {
    if (!ws && !state.ready) return;
    const old = ws;
    retry = 0;
    connect();
    old?.close();
  };
  window.addEventListener('storage', e => {
    if (e.key === preferenceKey) selectTraffic(preference(e.newValue));
  });
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', e => { if (e.persisted) resume(); });
  let backgroundAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      backgroundAt = Date.now();
      syncStream();
    } else {
      if (backgroundAt && Date.now()-backgroundAt > 30000 && ws?.readyState === WebSocket.OPEN) resume();
      else syncStream();
      for (const id of failedLoads) if (!dropTimers.has(id)) void loadEvents(id);
      backgroundAt = 0;
    }
  });
}

// ---- 通知 ----

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastId = 0;

function putToast(t: Omit<Toast, 'id'>, ms: number): void {
  const id = ++toastId;
  set({ toast: { ...t, id } });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (state.toast?.id === id) set({ toast: null });
  }, ms);
}

/** 失敗などの知らせ（エラー色の枠） */
export function showToast(msg: string): void {
  logClientError(msg, undefined, 'toast');
  putToast({ text: msg, tone: 'error' }, 5000);
}

/** 操作が済んだことの知らせ（数秒で消える） */
export function showInfo(msg: string): void {
  putToast({ text: msg, tone: 'info' }, 4000);
}

/** 「元に戻す」付きの知らせ（数秒で消える） */
export function showUndo(text: string, undo: () => void, label = '元に戻す'): void {
  putToast({ text, tone: 'info', action: { label, run: undo } }, 6000);
}

export function dismissToast(): void {
  set({ toast: null });
}

// ---- 確認ダイアログ ----

/** 確認ダイアログを出し、確定なら true を返す（表示は ConfirmHost） */
export function askConfirm(opts: ConfirmOptions): Promise<boolean> {
  state.confirm?.resolve(false);
  return new Promise((resolve) => {
    set({
      confirm: {
        ...opts,
        resolve: (ok) => {
          set({ confirm: null });
          resolve(ok);
        },
      },
    });
  });
}

/**
 * 登録済みのプロジェクト（フォルダと AI の組）を、folders の to 番目へ動かす。全端末で共有する（Hub が設定ファイルの順を入れ替える）。
 * 画面にはすぐ反映し、Hub が断ったら元に戻す。
 */
export async function moveProject(project: { path: string; agent: AgentKind }, to: number): Promise<void> {
  const info = state.info;
  if (!info) return;
  const from = info.folders.findIndex((f) => f.path === project.path && f.agent === project.agent);
  const target = Math.max(0, Math.min(to, info.folders.length - 1));
  if (from < 0 || from === target) return;
  const folders = [...info.folders];
  const [moved] = folders.splice(from, 1);
  folders.splice(target, 0, moved);
  set({ info: { ...info, folders } });
  try {
    await api.reorderProjects({ projects: folders.map((f) => ({ path: f.path, agent: f.agent })) });
  } catch (e) {
    // その間に Hub から新しい info が届いていれば、そちらを残す
    if (state.info?.folders === folders) set({ info: { ...state.info, folders: info.folders } });
    showToast((e as Error).message);
  }
}

/** プロジェクト（フォルダと AI の組）の色を変える（null で外す）。全端末で共有する。画面にはすぐ反映し、Hub が断ったら元に戻す */
export async function setProjectColor(project: { path: string; agent: AgentKind }, color: ProjectColor | null): Promise<void> {
  const { path, agent } = project;
  const info = state.info;
  if (!info) return;
  const folders = info.folders.map((f) => {
    if (f.path !== path || f.agent !== agent) return f;
    const { color: _old, ...rest } = f;
    return color ? { ...rest, color } : rest;
  });
  set({ info: { ...info, folders } });
  try {
    await api.updateProject({ path, agent, color });
  } catch (e) {
    if (state.info?.folders === folders) set({ info: { ...state.info, folders: info.folders } });
    showToast((e as Error).message);
  }
}

/** プロジェクトを一覧に出さない（hidden: true）か、出す（false）。全端末で共有する。画面にはすぐ反映し、Hub が断ったら元に戻す */
export async function setProjectHidden(project: { path: string; agent: AgentKind }, hidden: boolean): Promise<void> {
  const { path, agent } = project;
  const info = state.info;
  if (!info) return;
  const folders = info.folders.map((f) => {
    if (f.path !== path || f.agent !== agent) return f;
    const { hidden: _old, ...rest } = f;
    return hidden ? { ...rest, hidden: true } : rest;
  });
  set({ info: { ...info, folders } });
  try {
    await api.updateProject({ path, agent, hidden });
  } catch (e) {
    if (state.info?.folders === folders) set({ info: { ...state.info, folders: info.folders } });
    showToast((e as Error).message);
  }
}

export async function setProjectWorkspace({ path, agent }: { path: string; agent: AgentKind }, workspace: WorkspaceFolder[]) {
  const entry = await api.updateProject({ path, agent, workspace });
  const info = state.info;
  if (info) set({ info: { ...info, folders: info.folders.map(f => f.path === path && f.agent === agent ? entry : f) } });
}

/** プロジェクトの入力欄の # の候補を置き換える（空で外す）。全端末で共有する。成功したら true */
export async function setProjectTags(project: { path: string; agent: AgentKind }, tags: ProjectTag[]): Promise<boolean> {
  const { path, agent } = project;
  try {
    const entry = await api.updateProject({ path, agent, tags });
    const info = state.info;
    if (info) set({ info: { ...info, folders: info.folders.map((f) => (f.path === path && f.agent === agent ? entry : f)) } });
    return true;
  } catch (e) {
    showToast((e as Error).message);
    return false;
  }
}

/** プロジェクトのビュワーの URL を変える（null で外す）。全端末で共有する。成功したら true */
export async function setProjectViewerUrl(project: { path: string; agent: AgentKind }, viewerUrl: string | null): Promise<boolean> {
  return updateProjectField(project, { viewerUrl });
}

export function setProjectScope(project: FolderEntry, scope: string | null) {
  return updateProjectField(project, { scope });
}

async function updateProjectField(project: Pick<FolderEntry, 'path' | 'agent'>, fields: { scope?: string | null; viewerUrl?: string | null }): Promise<boolean> {
  const { path, agent } = project;
  try {
    const entry = await api.updateProject({ path, agent, ...fields });
    const info = state.info;
    if (info) set({ info: { ...info, folders: info.folders.map((f) => (f.path === path && f.agent === agent ? entry : f)) } });
    return true;
  } catch (e) {
    showToast((e as Error).message);
    return false;
  }
}

/** AI ごとの既定のモデルとエフォート・Claude in Chrome を変える（null で外して CLI の既定に戻す）。全端末で共有する */
export async function setAgentDefaults(agent: AgentKind, patch: { model?: string | null; effort?: EffortLevel | null; chrome?: boolean }): Promise<void> {
  try {
    const agentDefaults = await api.updateAgentDefaults({ agent, ...patch });
    if (state.info) set({ info: { ...state.info, agentDefaults } });
  } catch (e) {
    showToast((e as Error).message);
  }
}

/** アクセスの許可・取り消し・許可待ちから外す。Hub の応答（新しい一覧）をすぐ画面に反映する */
export async function changeAccess(kind: 'personal' | 'allow' | 'revoke' | 'dismiss', login: string): Promise<void> {
  const call = kind === 'personal' ? api.enablePersonal : kind === 'allow' ? api.allowUser : kind === 'revoke' ? api.revokeUser : api.dismissUser;
  const access = await run(() => call(login));
  if (access && state.info) set({ info: { ...state.info, access } });
}

/** 操作を実行し、失敗したら通知を出す。 */
export async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    showToast((e as Error).message);
    return undefined;
  }
}

/** 一覧で使う: エージェントごとの並べ替え済みセッション（Hub と同じ規則で並べる。ピン止めが先頭、その中と残りは順位の順）。 */
export function sortedSessions(sessions: Record<string, SessionSummary>, agent?: AgentKind, includeArchived = false): SessionSummary[] {
  return Object.values(sessions)
    .filter((s) => (!agent || s.agent === agent) && (includeArchived || !s.archived))
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank === 5) return (a.laterSince ?? '').localeCompare(b.laterSince ?? '') || a.id.localeCompare(b.id);
      if (a.rank === 6) return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
      return a.statusSince.localeCompare(b.statusSince) || a.id.localeCompare(b.id);
    });
}

/**
 * 確認待ちか: 許可・質問のカードが実際に出ている（未解決の依頼がある）セッション。
 * 状態（waiting_*）だけでは判断しない。カードが出ていないのに待ちに見えるのを防ぐため。
 */
export function needsAnswer(s: SessionSummary | undefined): boolean {
  return !!s && !s.archived && (s.pendingApprovals.length > 0 || s.pendingQuestions.length > 0);
}

/** 未読か（確認待ちも含む）: 一覧の「あなたの番」と同じ範囲 */
export function isUnreadOrWaiting(s: SessionSummary): boolean {
  return !s.archived && s.rank <= 3;
}

/** 「あなたの番」（許可待ち・質問・完了未読）の件数 */
export function waitingCount(sessions: Record<string, SessionSummary>, agent?: AgentKind): number {
  return Object.values(sessions).filter((s) => !s.archived && s.rank <= 3 && (!agent || s.agent === agent)).length;
}

// アプリアイコンのバッジ（対応している環境だけ）
let lastBadge = -1;
listeners.add(() => {
  const n = waitingCount(state.sessions);
  if (n === lastBadge) return;
  lastBadge = n;
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  if (n > 0) nav.setAppBadge?.(n).catch(() => {});
  else nav.clearAppBadge?.().catch(() => {});
  document.title = n > 0 ? `(${n}) AgentPWA` : 'AgentPWA';
});
