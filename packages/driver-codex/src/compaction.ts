import { randomUUID } from 'node:crypto';
import type { DriverEvent } from '@agentpwa/shared';

type Compact = {
  compactId: string;
  turnId?: string;
  itemId?: string;
  state: 'running' | 'done' | 'failed';
  preTokens?: number;
};

/** 項目の通知と旧 thread/compacted を、同じ圧縮の状態として扱う。 */
export class CompactionTracker {
  private records = new Map<string, Compact>();
  private usage?: { turnId: string; tokens: number };

  constructor(private emit: (event: DriverEvent) => void) {}

  context(turnId: string | undefined, tokens: number) {
    this.usage = turnId ? { turnId, tokens } : undefined;
  }

  private tokens(turnId: string | undefined) {
    return this.usage && this.usage.turnId === turnId ? this.usage.tokens : undefined;
  }

  item(itemId: string, turnId: string | undefined, done: boolean) {
    let record = [...this.records.values()].find((r) => r.itemId === itemId && r.turnId === turnId);
    if (!record) {
      // 旧通知が先に来た場合も、後の項目で別の区切りを作らない。
      const latest = this.latest(turnId);
      if (latest && !latest.itemId) {
        record = latest;
        record.itemId = itemId;
      }
    }
    if (!record) {
      record = { compactId: itemId, itemId, turnId, state: done ? 'done' : 'running' };
      if (!done) record.preTokens = this.tokens(turnId);
      this.records.set(record.compactId, record);
      this.publish(record);
    } else if (done && record.state === 'running') {
      record.state = 'done';
      this.publish(record);
    }
    this.trim();
  }

  compacted(turnId: string | undefined) {
    const record = this.latest(turnId);
    if (!record || !record.itemId) {
      const compact: Compact = { compactId: randomUUID(), turnId, state: 'done' };
      this.records.set(compact.compactId, compact);
      this.publish(compact);
    } else if (record.state === 'running') {
      record.state = 'done';
      this.publish(record);
    }
    this.trim();
  }

  fail(error: string, turnId?: string) {
    for (const record of this.records.values()) {
      if (record.state !== 'running' || (turnId !== undefined && record.turnId !== turnId)) continue;
      record.state = 'failed';
      this.publish(record, error);
    }
    this.trim();
  }

  private latest(turnId: string | undefined) {
    return [...this.records.values()].reverse().find((r) => r.turnId === turnId);
  }

  private publish(record: Compact, error?: string) {
    // この Driver は手動の thread/compact/start を発行しない。圧縮中に複数届く使用量は最後の値を使う。
    const { compactId, state, preTokens } = record;
    const last = this.tokens(record.turnId);
    this.emit({
      type: 'compact', compactId, state, trigger: 'auto',
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(state === 'done' && preTokens !== undefined && last !== undefined && last < preTokens ? { postTokens: last } : {}),
      ...(error ? { error } : {}),
    });
  }

  private trim() {
    // 長いセッションでも、重複通知を避けるための記録を際限なく残さない。
    for (const [id, record] of this.records) {
      if (this.records.size <= 128) break;
      if (record.state !== 'running') this.records.delete(id);
    }
  }
}
