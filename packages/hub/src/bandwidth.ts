import { randomUUID } from 'node:crypto';
import type { SessionEvent } from '@agentpwa/shared';
import type { DisplayEvent, ServerMessage, SessionSummary, TrafficMode } from './api.ts';

export function trafficMode(value: unknown, local: boolean): TrafficMode {
  if (value === 'auto') return local ? 'normal' : 'saver';
  return value === 'saver' || value === 'ultra' ? value : 'normal';
}

function excerpt(s: string, limit: number) {
  if (s.length <= limit) return s;
  const chars = Array.from(s.slice(0, 2 * limit + 2));
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : s;
}

export function preview(ev: SessionEvent): DisplayEvent {
  if (ev.type !== 'tool') return ev;
  const summary = excerpt(ev.summary, 96);
  const output = ev.state === 'failed' && ev.output ? excerpt(ev.output, 256) : undefined;
  if (summary === ev.summary && output === ev.output) return ev;
  return { ...ev, summary, output, deferred: true };
}

// プロセスをまたがない一覧の差分用。削除も記録し、古い印では常に全件を返す。
export class ListCursor {
  private epoch = randomUUID();
  private revision = 0;
  private changed = new Map<string, number>();
  get value() { return this.epoch + '.' + this.revision; }
  mark(id: string) {
    if (this.changed.size >= 4096) {
      this.epoch = randomUUID();
      this.changed.clear();
      this.revision = 0;
    }
    this.changed.set(id, ++this.revision);
  }
  snapshot(list: SessionSummary[], since?: unknown) {
    const full = { sessions: list, cursor: this.value };
    if (typeof since !== 'string' || !since.startsWith(this.epoch + '.')) return full;
    const n = Number(since.slice(this.epoch.length + 1));
    if (!Number.isSafeInteger(n) || n < 0 || n > this.revision) return full;
    const changed = new Set<string>();
    for (const [id, at] of this.changed) if (at > n) changed.add(id);
    const sessions = list.filter(s => changed.delete(s.id));
    return { sessions, removed: [...changed], cursor: this.value };
  }
}

type Key = keyof SessionSummary;
const progress = new Set<Key>(['updatedAt', 'lastSeq', 'context', 'activity']);
function differs(a: unknown, b: unknown) {
  return a !== b && (typeof a !== 'object' || typeof b !== 'object' || JSON.stringify(a) !== JSON.stringify(b));
}
function fields(a: SessionSummary, b: SessionSummary) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])] as Key[];
}

interface Timer { timer: NodeJS.Timeout; due: number }
function schedule(prev: Timer | undefined, delay: number, send: () => void): Timer {
  const due = Date.now() + delay;
  if (prev && prev.due <= due) return prev;
  clearTimeout(prev?.timer);
  const timer = setTimeout(send, delay);
  timer.unref?.();
  return { timer, due };
}

type Usage = Extract<ServerMessage, { type: 'usage' }>;
type Batch = { events: DisplayEvent[]; fromSeq: number; timer?: Timer; size: number };

// 端末ごとに独立した配信待ち。通常モードと保存する履歴には手を加えない。
export class Saver {
  private sent = new Map<string, SessionSummary>();
  private summaries = new Map<string, { session: SessionSummary; timer: Timer }>();
  private usage = new Map<string, { message: Usage; timer: Timer }>();
  private batches = new Map<string, Batch>();
  private hidden = false;

  constructor(private mode: 'saver' | 'ultra', private cursor: ListCursor, private send: (m: ServerMessage) => void) {}

  seed(sessions: SessionSummary[]) {
    for (const s of sessions) this.sent.set(s.id, s);
  }

  stream(ids: Set<string>, hidden: boolean) {
    for (const id of this.batches.keys()) if (!ids.has(id) || hidden) this.drop(id);
    if (this.hidden && !hidden) {
      for (const { session } of this.summaries.values()) this.publish(session);
      for (const { timer, message } of this.usage.values()) {
        clearTimeout(timer.timer);
        this.send(message);
      }
      this.usage.clear();
    }
    this.hidden = hidden;
  }

  update(m: ServerMessage, cause?: SessionEvent) {
    if (m.type === 'usage') {
      const timer = schedule(this.usage.get(m.agent)?.timer, 60_000, () => {
        const item = this.usage.get(m.agent);
        if (item && !this.hidden) {
          this.usage.delete(m.agent);
          this.send(item.message);
        }
      });
      this.usage.set(m.agent, { message: m, timer });
      return;
    }
    if (m.type !== 'session') return this.send(m);
    const s = m.session, prev = this.sent.get(s.id);
    // 権限要求、質問、状態、未読、設定など進捗以外の変更は待たない。
    if (!prev || (cause?.type === 'tool' && cause.state === 'failed') || fields(prev, s).some(k => !progress.has(k) && differs(prev[k], s[k]))) {
      return this.publish(s);
    }
    const tokens = cause?.type === 'context' || cause?.type === 'usage';
    const delay = this.hidden ? 60_000 : tokens ? 30_000 : 5000;
    const timer = schedule(this.summaries.get(s.id)?.timer, delay, () => {
      const pending = this.summaries.get(s.id);
      if (pending) this.publish(pending.session);
    });
    this.summaries.set(s.id, { session: s, timer });
  }

  private publish(s: SessionSummary) {
    clearTimeout(this.summaries.get(s.id)?.timer.timer);
    this.summaries.delete(s.id);
    // 配信待ちの更新を飛び越えた印を渡さない。
    const cursor = this.summaries.size ? undefined : this.cursor.value;
    const prev = this.sent.get(s.id);
    this.sent.set(s.id, s);
    if (!prev) return this.send({ type: 'session', session: s, cursor });
    const keys = fields(prev, s).filter(k => differs(prev[k], s[k]));
    const changes = Object.fromEntries(keys.map(k => [k, s[k]]));
    const unset = keys.filter(k => s[k] === undefined);
    this.send({ type: 'session_patch', patch: { id: s.id, changes, unset }, cursor });
  }

  event(ev: SessionEvent) {
    if (this.hidden) return;
    const id = ev.sessionId;
    const delay = ev.type === 'message_delta' ? (this.mode === 'ultra' ? 2000 : 500)
      : ev.type === 'tool' && ev.state !== 'failed' ? (this.mode === 'ultra' ? 15_000 : 5000)
      : ev.type === 'context' || ev.type === 'usage' ? 30_000 : 0;
    let batch = this.batches.get(id);
    if (batch && batch.events.at(-1)!.seq + 1 !== ev.seq) {
      this.flush(id);
      batch = undefined;
    }
    if (!batch) {
      batch = { events: [], fromSeq: ev.seq, size: 0 };
      this.batches.set(id, batch);
    }
    const events = batch.events, last = events.at(-1);
    if (ev.type === 'message_delta' && last?.type === 'message_delta' &&
        last.messageId === ev.messageId && last.parentToolId === ev.parentToolId) {
      events[events.length - 1] = { ...ev, text: last.text + ev.text };
    } else {
      if (ev.type === 'context' || ev.type === 'usage') {
        const i = events.findIndex(e => e.type === 'context' ? ev.type === 'context'
          : e.type === 'usage' && ev.type === 'usage' && e.label === ev.label);
        if (i >= 0) events.splice(i, 1);
      }
      events.push(preview(ev));
    }
    batch.size += ev.type === 'message_delta' ? ev.text.length : 1;
    if (!delay || events.length >= 128 || batch.size >= 64 * 1024) return this.flush(id);
    batch.timer = schedule(batch.timer, delay, () => this.flush(id));
  }

  private flush(id: string) {
    const batch = this.batches.get(id);
    if (!batch) return;
    this.drop(id);
    this.send({ type: 'events', events: batch.events, fromSeq: batch.fromSeq });
  }
  private drop(id: string) {
    clearTimeout(this.batches.get(id)?.timer?.timer);
    this.batches.delete(id);
  }
  remove(id: string) {
    this.drop(id);
    this.sent.delete(id);
    clearTimeout(this.summaries.get(id)?.timer.timer);
    this.summaries.delete(id);
  }
  close() {
    for (const id of this.batches.keys()) this.drop(id);
    for (const id of this.summaries.keys()) this.remove(id);
    for (const item of this.usage.values()) clearTimeout(item.timer.timer);
    this.usage.clear();
    this.sent.clear();
  }
}
