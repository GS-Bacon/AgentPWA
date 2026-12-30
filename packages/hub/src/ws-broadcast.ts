// WebSocket への配信（server.ts の /ws）。
// - 全部の接続へ同じものを送るメッセージは、JSON を1回だけ作って使い回す（接続ごとに JSON.stringify しない）。
// - 発話の断片（message_delta）はセッションごとに少しためて、続いた断片を1件にまとめて送る。
//   ほかのイベントが来たら、先にためた断片を送ってから送る（seq の順は崩さない）。
// - 詳細の購読に対応する Web には、表示中の会話のイベントだけ送る。旧版は断片だけを絞る。
import type { SessionEvent } from '@agentpwa/shared';
import { Saver, ListCursor } from './bandwidth.ts';
import type { ServerMessage, SessionSummary, TrafficMode } from './api.ts';

/** 送り先（ws の WebSocket の必要な部分） */
export interface WsSink {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount?: number;
  terminate?(): void;
  send(data: string): void;
}

type DeltaEvent = Extract<SessionEvent, { type: 'message_delta' }>;

/** 断片をためる時間 */
export const DELTA_FLUSH_MS = 50;
/** stream で受け付けるセッションの数の上限 */
const MAX_STREAM_SESSIONS = 200;

/**
 * 続いた断片（同じ発話・同じサブエージェント）を1件にまとめる。まとめたものの seq と時刻は最後の断片のもの、
 * fromSeq は最初の断片の seq（Web は fromSeq で抜けが無いかを確かめる）。
 */
export function coalesceDeltas(deltas: readonly DeltaEvent[]): { event: DeltaEvent; fromSeq: number }[] {
  const out: { event: DeltaEvent; fromSeq: number; parts: string[] }[] = [];
  for (const d of deltas) {
    const last = out[out.length - 1];
    if (last && last.event.messageId === d.messageId && last.event.parentToolId === d.parentToolId && last.event.seq + 1 === d.seq) {
      last.parts.push(d.text);
      last.event = { ...last.event, seq: d.seq, at: d.at };
      continue;
    }
    out.push({ event: d, fromSeq: d.seq, parts: [d.text] });
  }
  return out.map((r) => ({ event: r.parts.length > 1 ? { ...r.event, text: r.parts.join('') } : r.event, fromSeq: r.fromSeq }));
}

export class WsBroadcaster {
  /** 接続 → 断片を受け取るセッション（null ならすべて） */
  readonly cursor = new ListCursor();
  private clients = new Map<WsSink, { stream: Set<string> | null; details?: boolean; saver?: Saver }>();
  /** セッション → ためている断片 */
  private pending = new Map<string, { deltas: DeltaEvent[]; timer: NodeJS.Timeout }>();

  constructor(private readonly flushMs = DELTA_FLUSH_MS) {}

  get size(): number {
    return this.clients.size;
  }

  add(sock: WsSink, mode: TrafficMode = 'normal', list: SessionSummary[] = []): void {
    if (mode === 'normal') this.clients.set(sock, { stream: null });
    else {
      const saver = new Saver(mode, this.cursor, m => writeSocket(sock, JSON.stringify(m)));
      saver.seed(list);
      this.clients.set(sock, { stream: new Set(), details: true, saver });
    }
  }

  remove(sock: WsSink): void {
    this.clients.get(sock)?.saver?.close();
    this.clients.delete(sock);
  }

  /** 新しく購読した会話だけ、購読開始時点の末尾を知らせる。 */
  setStream(sock: WsSink, sessions: readonly string[], details = false, hidden = false): string[] {
    const c = this.clients.get(sock);
    if (!c) return [];
    const next = new Set(sessions.slice(0, MAX_STREAM_SESSIONS));
    const added = details ? [...next].filter(id => !c.details || !c.stream?.has(id)) : [];
    c.saver?.stream(next, hidden);
    c.stream = next;
    c.details = details;
    return added;
  }

  /** 全部の接続へ送る（JSON は1回だけ作る） */
  broadcast(m: ServerMessage, cause?: SessionEvent): void {
    if (m.type === 'session') this.cursor.mark(m.session.id);
    let raw: string | undefined;
    for (const [s, c] of this.clients) {
      if (c.saver) c.saver.update(m, cause);
      else writeSocket(s, raw ??= JSON.stringify(m));
    }
  }

  /** セッションのイベント（SessionManager の event） */
  event(ev: SessionEvent): void {
    let normal = false;
    for (const client of this.clients.values()) {
      if (!client.saver) normal = true;
      else if (client.stream?.has(ev.sessionId)) client.saver.event(ev);
    }
    if (!normal) return;
    if (ev.type === 'message_delta') {
      const p = this.pending.get(ev.sessionId);
      if (p) p.deltas.push(ev);
      else {
        const timer = setTimeout(() => this.flush(ev.sessionId), this.flushMs);
        timer.unref?.();
        this.pending.set(ev.sessionId, { deltas: [ev], timer });
      }
      return;
    }
    this.flush(ev.sessionId);
    let raw: string | undefined;
    for (const [socket, client] of this.clients) {
      if (client.saver || (client.details && !client.stream?.has(ev.sessionId))) continue;
      raw ??= JSON.stringify({ type: 'event', event: ev });
      writeSocket(socket, raw);
    }
  }

  /** セッションを削除した（ためている断片は捨てる） */
  removed(sessionId: string): void {
    this.drop(sessionId);
    this.cursor.mark(sessionId);
    for (const c of this.clients.values()) c.saver?.remove(sessionId);
    this.broadcast({ type: 'session_removed', sessionId });
  }

  /** ためている断片を送る */
  flush(sessionId: string): void {
    const p = this.pending.get(sessionId);
    if (!p) return;
    this.drop(sessionId);
    for (const run of coalesceDeltas(p.deltas)) {
      // 1件だけなら今までと同じ形で送る（fromSeq を付けない）
      const m: ServerMessage = run.fromSeq === run.event.seq ? { type: 'event', event: run.event } : { type: 'event', event: run.event, fromSeq: run.fromSeq };
      const raw = JSON.stringify(m);
      for (const [s, c] of this.clients) if (!c.saver && (!c.stream || c.stream.has(sessionId))) writeSocket(s, raw);
    }
  }

  close(): void {
    for (const id of [...this.pending.keys()]) this.drop(id);
    for (const c of this.clients.values()) c.saver?.close();
    this.clients.clear();
  }

  private drop(sessionId: string): void {
    const p = this.pending.get(sessionId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(sessionId);
  }
}

// 遅い端末では送信待ちを溜めず、再接続時に保存済みの履歴から補う。
export function writeSocket(s: WsSink, raw: string): void {
  if (s.readyState !== s.OPEN) return;
  if ((s.bufferedAmount ?? 0) >= 4 * 1024 ** 2) return s.terminate?.();
  s.send(raw);
}
