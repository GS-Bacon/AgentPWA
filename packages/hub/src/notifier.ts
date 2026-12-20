import { safeDiagnostic } from './redact.ts';
// 通知（docs/architecture.md の 5.3）。知らせる出来事を見つけて、経路ごとに配る。
// - 見つけるもの: セッションの許可待ち・質問・返答の終わり（未読）・エラーと、aidb の Todo（AidbHub の notify）
// - 配る先: WebSocket の notice（画面の中のトーストと、Web Push を使わないブラウザの通知）、Web Push、Hub のPCのデスクトップ通知
// - 見ている人には出さない: 画面を見ている端末（presence）がそのセッションを表示していれば、どこにも出さない。
//   画面を見ている端末には Web Push を送らず（画面の中のトーストで知らせる）、このPCで画面を見ていればデスクトップ通知も出さない
import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { SessionEvent } from '@agentpwa/shared';
import type { DesktopNotifySettings, Notice, NoticeKind, SessionSummary } from './api.ts';
import { NoticeSchedule, allowedNotice } from './notice-rules.ts';
import type { DesktopNotifier } from './desktop-notify.ts';
import type { PushService } from './push.ts';

// ---- 画面を見ているか ----

/** WebSocket の接続ごとの、画面の状態（Web が presence で送る） */
export interface PresenceState {
  /** 画面が表示されていてフォーカスがある */
  active: boolean;
  /** 表示しているセッション */
  sessions: string[];
  /** この端末の Web Push の登録（あれば） */
  endpoint?: string;
  /** Hub と同じPCのブラウザか */
  local: boolean;
}

export class Presence {
  private conns = new Map<object, PresenceState>();
  /** このPCのブラウザが最後に使った PWA のオリジン（デスクトップ通知を押したときに開く） */
  localOrigin?: string;

  set(conn: object, s: PresenceState): void {
    this.conns.set(conn, s);
  }

  delete(conn: object): void {
    this.conns.delete(conn);
  }

  private active(): PresenceState[] {
    return [...this.conns.values()].filter((s) => s.active);
  }

  /** どこかの端末で、そのセッションを見ているか */
  viewing(sessionId: string): boolean {
    return this.active().some((s) => s.sessions.includes(sessionId));
  }

  /** その Web Push の登録の端末で、画面を見ているか */
  endpointActive(endpoint: string): boolean {
    return this.active().some((s) => s.endpoint === endpoint);
  }

  /** Hub と同じPCで、画面を見ているか */
  localActive(): boolean {
    return this.active().some((s) => s.local);
  }
}

/** 自分のPCの IP アドレス（Tailscale の 100.x も入る） */
function ownAddresses(): Set<string> {
  const out = new Set<string>(['127.0.0.1', '::1']);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) out.add(a.address.replace(/^::ffff:/, ''));
  return out;
}

/**
 * Hub と同じPCのブラウザからの接続か。
 * tailscale serve を通ると X-Forwarded-For に相手の tailnet の IP が入るので、それがこのPCの IP なら同じPC。
 * 直接（http://127.0.0.1:<port>）開いたときは X-Forwarded-For が無く、相手はループバック
 */
export function isLocalClient(forwardedFor: string | undefined, remoteAddress: string | undefined, own: Set<string> = ownAddresses()): boolean {
  const norm = (a: string) => a.trim().replace(/^::ffff:/, '');
  if (forwardedFor) return own.has(norm(forwardedFor.split(',')[0]));
  return !!remoteAddress && /^(127\.|::1$)/.test(norm(remoteAddress));
}

// ---- 出来事を見つける ----

interface Snapshot {
  status: SessionSummary['status'];
  approvals: Set<string>;
  questions: Set<string>;
}

function snap(s: SessionSummary): Snapshot {
  return { status: s.status, approvals: new Set(s.pendingApprovals.map((a) => a.requestId)), questions: new Set(s.pendingQuestions.map((q) => q.requestId)) };
}

function safeNotice(n: Notice): Notice {
  return { ...n, title: safeDiagnostic(n.title), body: safeDiagnostic(n.body) };
}

const one = (s: string, n = 200) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** 状態の変化から、知らせる出来事を作る（無ければ空） */
export function detectNotices(prev: Snapshot | undefined, s: SessionSummary, lastText?: string): Notice[] {
  if (s.archived) return [];
  const base = { url: `/#/s/${s.id}`, tag: `session:${s.id}`, sessionId: s.id };
  const where = s.folderName || s.cwd;
  const out: Notice[] = [];
  for (const a of s.pendingApprovals) {
    if (prev?.approvals.has(a.requestId)) continue;
    const what = a.command ? one(a.command, 120) : a.title;
    out.push({ ...base, requestId:a.requestId, kind: 'approval', title: `許可を待っています: ${s.title}`, body: `${where} · ${what}` });
  }
  // 「あとで返信」の印を付けたものは、質問・返答の終わりを知らせない（docs/architecture.md の 4。許可待ちとエラーは知らせる）
  for (const q of s.laterSince ? [] : s.pendingQuestions) {
    if (prev?.questions.has(q.requestId)) continue;
    out.push({ ...base, requestId:q.requestId, kind: 'question', title: `質問: ${s.title}`, body: `${where} · ${one(q.prompt)}` });
  }
  const wasRunning = prev?.status === 'running' || prev?.status === 'starting';
  if (wasRunning && s.status === 'idle' && s.unread && !s.laterSince) {
    out.push({ ...base, kind: 'done', title: `完了: ${s.title}`, body: lastText ? `${where} · ${one(lastText)}` : where });
  }
  if (prev && prev.status !== 'error' && s.status === 'error') {
    out.push({ ...base, kind: 'error', title: `エラーで止まりました: ${s.title}`, body: s.statusReason ? `${where} · ${one(s.statusReason)}` : where });
  }
  return out.map(safeNotice);
}

/** 少し待ってから、まだ知らせる意味があるか（許可が済んでいない・まだ未読か）を確かめる */
export function stillRelevant(n: Notice, s: SessionSummary, requestId?: string): boolean {
  if (s.archived) return false;
  switch (n.kind) {
    case 'approval':
      return s.pendingApprovals.some((a) => a.requestId === requestId);
    case 'question':
      return s.pendingQuestions.some((q) => q.requestId === requestId);
    case 'done':
      return s.status === 'idle' && s.unread;
    case 'error':
      return s.status === 'error';
    default:
      return true;
  }
}

// ---- 配る ----

/**
 * Web Push の TTL（秒）。端末がつながっていない間、Push サービスが通知をためておく時間。
 * 長いと、閉じていた PC のブラウザや眠っていた端末を開いたときに、ほかの端末で済んだ通知がまとめて届く。
 * 完了・エラーはすぐに届かなければ意味が薄いので短く、許可待ち・質問・Todo は少し長くする
 */
export const PUSH_TTL: Record<NoticeKind, number> = {
  approval: 3600,
  question: 3600,
  todo: 3600,
  done: 600,
  error: 600,
};

export interface NotifierSource {
  list(): SessionSummary[];
  get(id: string): SessionSummary;
  on(ev: 'session', fn: (s: SessionSummary) => void): unknown;
  on(ev: 'event', fn: (e: SessionEvent) => void): unknown;
  on(ev: 'removed', fn: (id: string) => void): unknown;
}

export interface NotifierOptions {
  source: NotifierSource;
  presence: Presence;
  push?: PushService;
  desktop?: DesktopNotifier;
  /** デスクトップ通知の設定（設定ファイルが変わると変わるので、毎回読む） */
  desktopSettings: () => DesktopNotifySettings | undefined;
  /** デスクトップ通知を押したときに開く PWA のオリジン（例 https://pc.example.ts.net） */
  publicOrigin: () => string;
  /** 出来事から知らせるまで待つ時間（すぐ済む許可や、見ている人が既読にするのを待つ） */
  delayMs?: number;
}

export interface NotifierEvents {
  notice: [Notice];
}

export class Notifier extends EventEmitter<NotifierEvents> {
  private schedule = new NoticeSchedule();
  private prev = new Map<string, Snapshot>();
  private lastText = new Map<string, string>();
  private timers = new Set<NodeJS.Timeout>();
  private readonly delayMs: number;

  constructor(private readonly opts: NotifierOptions) {
    super();
    // WebSocket の接続ごとにリスナーを足す（server.ts の /ws）。画面と端末が増えると 10 本を超えるので上限を外す
    this.setMaxListeners(0);
    this.delayMs = opts.delayMs ?? 1500;
    // 起動した時点の状態は覚えるだけで、知らせない
    for (const s of opts.source.list()) this.prev.set(s.id, snap(s));
    opts.source.on('event', (e) => {
      if (e.type === 'message' && e.role === 'assistant' && !e.parentToolId && e.text.trim()) this.lastText.set(e.sessionId, e.text);
    });
    opts.source.on('session', (s) => this.onSession(s));
    opts.source.on('removed', (id) => {
      this.prev.delete(id);
      this.lastText.delete(id);
    });
  }

  private onSession(s: SessionSummary): void {
    const prev = this.prev.get(s.id);
    const next = snap(s);
    this.prev.set(s.id, next);
    const notices = detectNotices(prev, s, this.lastText.get(s.id));
    for (const n of notices) {
      // 新しく出た許可・質問の ID（待ったあとに、まだ残っているかを確かめる）
      const requestId = n.requestId;
      this.later(() => {
        let cur: SessionSummary;
        try {
          cur = this.opts.source.get(s.id);
        } catch {
          return; // 消えた
        }
        if (!stillRelevant(n, cur, requestId) || (cur.muteUntil ?? 0) > Date.now()) return;
        if (this.opts.presence.viewing(s.id)) return;
        void this.dispatch(n);
      });
    }
  }

  private later(fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, this.delayMs);
    this.timers.add(t);
  }

  /** 出来事を全部の経路に配る（aidb の Todo の通知もここを通す） */
  async dispatch(n: Notice): Promise<void> {
    this.emit('notice', n);
    const { push, desktop, presence } = this.opts;
    const tasks: Promise<unknown>[] = [];
    if (push) {
      for (const rec of push.list()) {
        if (rec.events && !rec.events.includes(n.kind)) continue;
        // 画面を見ている端末は、画面の中のトーストで知らせる
        const endpoint = rec.subscription.endpoint;
        const rules = rec.rules ?? {};
        // 待ち時間中に画面を閉じた場合にも備え、遅延分は配信直前にもう一度判定する。
        const delayed = (rules.batch && n.kind === 'done') || (rules.repeat && (n.kind === 'approval' || n.kind === 'question'));
        if (!delayed && presence.endpointActive(endpoint)) continue;
        const valid = (notice: Notice) => {
          const latest = push.find(endpoint);
          if (!latest || latest.events && !latest.events.includes(notice.kind) || presence.endpointActive(endpoint)) return false;
          try {
            const s = notice.sessionId ? this.opts.source.get(notice.sessionId) : undefined;
            return (!s || !presence.viewing(s.id) && stillRelevant(notice,s,notice.requestId) && (!s.laterSince || notice.kind === 'approval')) &&
              allowedNotice(notice,latest.rules ?? {},s);
          } catch { return false; }
        };
        if (!allowedNotice(n,rules,n.sessionId && rec.rules ? this.opts.source.get(n.sessionId) : undefined)) continue;
        this.schedule.submit(endpoint,n,rules,valid,notice => {
          if (presence.endpointActive(endpoint)) return;
          const {title, body, url, tag, kind} = notice;
          const p = push.sendTo(rec, {title,body,url,tag,kind}, {ttl:PUSH_TTL[kind],urgency:kind === 'done' ? 'normal':'high'});
          tasks.push(p);
          void p.catch(() => {});
        });
      }
    }
    const ds = this.opts.desktopSettings();
    if (desktop?.available && ds?.enabled && ds.events.includes(n.kind) && !presence.localActive()) {
      tasks.push(desktop.show({ title: n.title, body: n.body, url: this.toastUrl(n.url), tag: n.tag }));
    }
    await Promise.all(tasks);
  }

  /** デスクトップ通知を押したときに開く URL */
  toastUrl(url: string): string {
    return new URL(url, this.opts.publicOrigin()).toString();
  }

  close(): void {
    this.schedule.close();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

/** aidb の Todo の通知を Notice にする */
export function todoNotice(n: { kind: 'question' | 'assigned'; db: string; id: string; title: string; assignee?: string }, target: { url: string; project: string }): Notice {
  return safeNotice({
    kind: 'todo',
    title: n.kind === 'question' ? `質問: ${n.title}` : `担当になりました: ${n.title}`,
    body: n.kind === 'question' ? `${target.project} · ${n.id}` : `${n.assignee} · ${target.project} · ${n.id}`,
    url: target.url,
    tag: `aidb:${n.db}:${n.id}:${n.kind}`,
  });
}

export type { NoticeKind };
