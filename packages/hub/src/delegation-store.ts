// 履歴と再開に必要な情報を同じトランザクションで保存する。許可画面の印・端末の受領証・共有結果は保存しない。
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Delegation } from './api.ts';
import type { Store } from './db.ts';
import type { PendingOperation } from './delegations.ts';
import { catalog } from './operation-catalog.ts';
import { loadSessionSecret } from './session-token.ts';

const historyKey = 'delegations.history.v1';
const resumeKey = 'delegations.resume.v1';
export const waiting = (row: Delegation) => row.status === 'pending' || row.status === 'queued';
export const unfinished = (row: Delegation) => waiting(row) || row.status === 'applying' || row.status === 'device';
export const usedKey = (session: string, request: string) =>
  'delegations.used.' + createHash('sha256').update(JSON.stringify([session, request])).digest('hex');

// Hub の起動時と同じ秘密から用途別の鍵を導出する。履歴の更新ごとにはファイルを読み直さない。
const keys = new WeakMap<Store, Buffer>();
function key(store: Store, dir: string) {
  let value = keys.get(store);
  if (!value) {
    value = createHmac('sha256', loadSessionSecret(dir)).update(resumeKey).digest();
    keys.set(store, value);
  }
  return value;
}

function seal(secret: Buffer, data: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function open(secret: Buffer, value: string) {
  const data = Buffer.from(value, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
}

function resumeEntry({ row, requestId, digest, revision, folders, user }: PendingOperation) {
  const entry = { id: row.id, requestId, digest };
  if (!waiting(row) || !row.review) return { ...entry, row: undefined };
  const { input, before } = row.review;
  return { ...entry, row: { ...row, review: { input, before } }, revision, folders, user };
}

export function saveDelegations(store: Store, dir: string, items: PendingOperation[], accepted: PendingOperation[] = []) {
  const history = items.map(({ row: { review, ...entry } }) => entry);
  const resume = items.map(resumeEntry);
  const sealed = seal(key(store, dir), resume);
  store.transaction(() => {
    store.setCacheValue(historyKey, JSON.stringify(history));
    store.setCacheValue(resumeKey, sealed);
    // 履歴の整理や復元不能の後も同じ依頼を再作成させない。
    for (const { row, requestId } of accepted) {
      if (requestId) store.setCacheValue(usedKey(row.sessionId, requestId), '1');
    }
  });
}

export function restoreDelegations(store: Store, dir: string, items: Map<string, PendingOperation>) {
  const saved = store.cacheValue(historyKey);
  if (!saved) return;
  let history: Delegation[];
  try {
    history = JSON.parse(saved).filter((r: Delegation) => r && Object.hasOwn(catalog, r.operation) && !r.review);
  } catch { console.warn('[hub] 委任履歴を読み込めませんでした'); return; }
  const sealed = store.cacheValue(resumeKey);
  let resume: ReturnType<typeof resumeEntry>[] = [];
  if (sealed) {
    try { resume = open(key(store, dir), sealed); }
    catch { console.warn('[hub] 委任内容を復元できませんでした'); }
  }
  let recovered = false;
  for (const row of history) {
    const entry = resume.find(x => x.id === row.id);
    if (waiting(row)) {
      if (row.expires === undefined && entry?.row && entry.row.id === row.id && entry.row.sessionId === row.sessionId &&
          entry.row.operation === row.operation && entry.row.status === row.status) {
        const { row: original, ...rest } = entry;
        items.set(row.id, { ...rest, row: { ...original, review: { ...original.review, key: randomUUID() } } });
        continue;
      }
      row.status = 'expired';
      recovered = true;
      row.detail = '依頼内容を復元できませんでした';
    } else if (unfinished(row)) {
      recovered = true;
      row.status = 'unconfirmed';
      row.detail = 'Hub の再起動前に実行を開始しました。結果を確認してください';
    }
    items.set(row.id, { row, revision: '', digest: entry?.digest ?? '', requestId: entry?.requestId ?? '' });
  }
  if (recovered) saveDelegations(store, dir, [...items.values()]);
}

// 旧 Hub から稼働中に引き継ぐときだけ、まだ有効な依頼を期限なしに移行する。
export function migrateDelegations(store: Store, dir: string, items: Map<string, PendingOperation>) {
  const legacy = [...items.values()].filter(({ row }) => waiting(row) && row.expires !== undefined);
  if (!legacy.length) return;
  const next = new Map(items);
  for (const item of legacy) {
    const { expires, ...row } = item.row;
    if (!row.review || !expires || expires <= Date.now()) {
      row.status = 'expired';
      delete row.review;
    }
    next.set(row.id, { ...item, row });
  }
  const migrated = [...next.values()];
  saveDelegations(store, dir, migrated, migrated);
  for (const [id, item] of next) items.set(id, item);
}
