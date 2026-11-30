// ビュワーの HTML が残すデータを、Hub に読み書きする（docs/architecture.md の 5.1「HTML の保存」）。
// HTML はサンドボックスの iframe で動いて localStorage が使えないので、postMessage で頼まれて代わりに保存する。
//
// 書き込みは、HTML が線を引くたびに来る。同じキーの保存は1つずつ送り、送っている間に来たものは最後の1つだけを次に送る。
// 送り終わっていない値は、読み込みの頼みにもそのまま返す（保存してすぐ読んでも古い値にならないように）。
import { api } from './api.ts';
import { postTo } from './pendingFiles.ts';

/** 1つの値の上限（Hub と同じ。文字数） */
export const MAX_STORE_VALUE = 4 * 1024 * 1024;
const MAX_KEY = 200;

interface Slot {
  /** 送っている最中か */
  busy: boolean;
  /** まだ送っていない最後の値（undefined なら無い） */
  next?: { value: string | null; req?: string; source: MessageEventSource };
  /** 送っている値（読み込みの頼みに返す） */
  sending?: string | null;
}

const slots = new Map<string, Slot>();
const slotKey = (sessionId: string, html: string, key: string) => `${sessionId}\n${html}\n${key}`;

type Msg = Record<string, unknown>;

function validKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY;
}

/** agentpwa:store-get */
export function storeGet(sessionId: string, html: string, m: Msg, source: MessageEventSource): void {
  const req = typeof m.req === 'string' ? m.req : undefined;
  const key = m.key;
  if (!validKey(key)) {
    postTo(source, { type: 'agentpwa:store-value', v: 1, req, key, value: null, error: `key は ${MAX_KEY} 文字までの文字列にしてください` });
    return;
  }
  const slot = slots.get(slotKey(sessionId, html, key));
  if (slot && (slot.next || slot.busy)) {
    const value = slot.next ? slot.next.value : (slot.sending ?? null);
    postTo(source, { type: 'agentpwa:store-value', v: 1, req, key, value });
    return;
  }
  api.viewerStoreGet(sessionId, html, key).then(
    (r) => postTo(source, { type: 'agentpwa:store-value', v: 1, req, key, value: r.value }),
    (e: Error) => postTo(source, { type: 'agentpwa:store-value', v: 1, req, key, value: null, error: e.message }),
  );
}

/** agentpwa:store-set（value が null なら消す） */
export function storeSet(sessionId: string, html: string, m: Msg, source: MessageEventSource): void {
  const req = typeof m.req === 'string' ? m.req : undefined;
  const key = m.key;
  if (!validKey(key)) {
    postTo(source, { type: 'agentpwa:store-saved', v: 1, req, key, ok: false, reason: `key は ${MAX_KEY} 文字までの文字列にしてください` });
    return;
  }
  const value = m.value === undefined ? null : m.value;
  if (value !== null && typeof value !== 'string') {
    postTo(source, { type: 'agentpwa:store-saved', v: 1, req, key, ok: false, reason: 'value は文字列か null にしてください（JSON は文字列にして）' });
    return;
  }
  if (typeof value === 'string' && value.length > MAX_STORE_VALUE) {
    postTo(source, { type: 'agentpwa:store-saved', v: 1, req, key, ok: false, reason: `value は ${MAX_STORE_VALUE / 1024 / 1024}MB（文字数）までです` });
    return;
  }
  const k = slotKey(sessionId, html, key);
  let slot = slots.get(k);
  if (!slot) slots.set(k, (slot = { busy: false }));
  slot.next = { value, req, source };
  if (!slot.busy) void flush(sessionId, html, key, k, slot);
}

async function flush(sessionId: string, html: string, key: string, k: string, slot: Slot): Promise<void> {
  while (slot.next) {
    const { value, req, source } = slot.next;
    slot.next = undefined;
    slot.busy = true;
    slot.sending = value;
    try {
      await api.viewerStoreSet(sessionId, html, key, value);
      // 後から別の値が来ていれば、それを送り終えたときに知らせる
      if (!slot.next) postTo(source, { type: 'agentpwa:store-saved', v: 1, req, key, ok: true });
    } catch (e) {
      postTo(source, { type: 'agentpwa:store-saved', v: 1, req, key, ok: false, reason: (e as Error).message });
    }
  }
  slot.busy = false;
  slot.sending = undefined;
  slots.delete(k);
}
