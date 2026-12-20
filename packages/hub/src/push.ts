// Web Push（docs/architecture.md の 5.3）。依存のパッケージを増やさず、node:crypto だけで送る。
// - 暗号化: RFC 8291（aes128gcm。受け手の p256dh と auth で、送るたびに作る鍵と ECDH）
// - 送り手の確認: RFC 8292（VAPID。ES256 の JWT）。鍵は dataDir の vapid.json に1つだけ作って使い続ける
// - 送り先（端末の登録）は hub.db の push_subs 表。押し先の Push サービスが 404 / 410 を返したら消す
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NoticeKind } from './api.ts';
import type { Store } from './db.ts';

/** ブラウザの PushSubscription.toJSON() の形 */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Hub に残す、端末の登録 */
export interface PushSubRecord {
  rules?: import('./notice-rules.ts').NoticeRules;
  subscription: PushSubscriptionJson;
  /** VAPID の sub（PWA のオリジン。例 https://pc.example.ts.net） */
  origin: string;
  /** 登録した Tailscale ユーザー（このPCから直接なら undefined） */
  user?: string;
  /** 端末の説明（User-Agent の一部。設定タブに出す） */
  label?: string;
  createdAt: string;
  /** 届ける通知の種類（docs/architecture.md の 5.3）。省略は全部（種類を選べるようになる前に登録した端末） */
  events?: NoticeKind[];
}

/** 通知の中身（Service Worker の public/push-sw.js が受け取る） */
export interface PushPayload {
  title: string;
  body?: string;
  /** 押したときに開く画面（PWA の中の URL。例 /#/t/<db>?…） */
  url?: string;
  /** 同じ tag の通知は置き換える */
  tag?: string;
  /** 通知の種類。画面を開いたときに、ほかの端末で済んだ通知を閉じるのに使う（packages/web/src/lib/notify.ts） */
  kind?: NoticeKind;
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');

interface VapidFile {
  publicKey: string;
  privateJwk: crypto.JsonWebKey;
}

/** VAPID の鍵（無ければ作って dataDir/vapid.json に残す） */
export function loadVapid(dataDir: string): { publicKey: string; privateKey: crypto.KeyObject } {
  const file = path.join(dataDir, 'vapid.json');
  let v: VapidFile | null = null;
  try {
    v = JSON.parse(fs.readFileSync(file, 'utf8')) as VapidFile;
  } catch {
    v = null;
  }
  if (!v?.publicKey || !v.privateJwk) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    v = {
      publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)])),
      privateJwk: privateKey.export({ format: 'jwk' }),
    };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
  }
  return { publicKey: v.publicKey, privateKey: crypto.createPrivateKey({ key: v.privateJwk, format: 'jwk' }) };
}

/** RFC 8291 の aes128gcm で暗号化した本文（ヘッダー＋暗号文） */
export function encryptPayload(plaintext: Buffer, sub: PushSubscriptionJson, salt = crypto.randomBytes(16), ecdh?: crypto.ECDH): Buffer {
  const uaPublic = fromB64u(sub.keys.p256dh);
  const authSecret = fromB64u(sub.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error('購読の鍵の形が正しくありません');
  // 送るたびに作る鍵（試験では決まった鍵を渡せる）
  if (!ecdh) {
    ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 最後のレコードの区切り 0x02（詰め物なし）
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** RFC 8292 の VAPID の Authorization ヘッダー */
export function vapidAuthorization(endpoint: string, subject: string, publicKey: string, privateKey: crypto.KeyObject, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${publicKey}`;
}

/** 購読の形を確かめる（正しくなければ誤りの説明） */
export function checkSubscription(v: unknown): PushSubscriptionJson | string {
  const s = v as Partial<PushSubscriptionJson> | null;
  if (!s || typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return 'subscription の形が正しくありません';
  let u: URL;
  try {
    u = new URL(s.endpoint);
  } catch {
    return 'endpoint が正しくありません';
  }
  // Push サービスは https だけ（Hub から任意の宛先へ送らせないため、ローカルの宛先も断る）
  if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname) || u.hostname.endsWith('.ts.net')) return 'endpoint は Push サービスの https の URL にしてください';
  if (s.endpoint.length > 2000 || s.keys.p256dh.length > 200 || s.keys.auth.length > 100) return 'subscription が大きすぎます';
  return { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
}

export interface PushOptions {
  dataDir: string;
  store: Store;
  /** 試験用 */
  fetch?: typeof fetch;
}

/** 端末の登録と送信 */
export class PushService {
  readonly publicKey: string;
  private privateKey: crypto.KeyObject;
  private store: Store;
  private fetchImpl: typeof fetch;

  constructor(opts: PushOptions) {
    const v = loadVapid(opts.dataDir);
    this.publicKey = v.publicKey;
    this.privateKey = v.privateKey;
    this.store = opts.store;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  list(): PushSubRecord[] {
    return this.store.pushSubs().map((s) => JSON.parse(s) as PushSubRecord);
  }

  subscribe(rec: PushSubRecord): void {
    this.store.savePushSub(rec.subscription.endpoint, JSON.stringify(rec));
  }

  unsubscribe(endpoint: string): boolean {
    return this.store.deletePushSub(endpoint);
  }

  has(endpoint: string): boolean {
    return this.list().some((s) => s.subscription.endpoint === endpoint);
  }

  find(endpoint: string): PushSubRecord | undefined {
    return this.list().find((s) => s.subscription.endpoint === endpoint);
  }

  /** 届ける通知の種類を変える。登録が無ければ false */
  setEvents(endpoint: string, events: NoticeKind[], rules?: import('./notice-rules.ts').NoticeRules): boolean {
    const rec = this.find(endpoint);
    if (!rec) return false;
    this.subscribe({ ...rec, events, rules: rules ?? rec.rules });
    return true;
  }

  /** 1つの端末へ送る。Push サービスが 404 / 410（購読が切れた）を返したら登録を消す */
  async sendTo(rec: PushSubRecord, payload: PushPayload, opts: { ttl?: number; urgency?: 'normal' | 'high' } = {}): Promise<{ ok: boolean; status: number }> {
    const body = encryptPayload(Buffer.from(JSON.stringify(payload)), rec.subscription);
    let res: Response;
    try {
      res = await this.fetchImpl(rec.subscription.endpoint, {
        method: 'POST',
        headers: {
          authorization: vapidAuthorization(rec.subscription.endpoint, rec.origin, this.publicKey, this.privateKey),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(opts.ttl ?? 24 * 3600),
          urgency: opts.urgency ?? 'normal',
          ...(payload.tag ? { topic: crypto.createHash('sha256').update(payload.tag).digest('base64url').slice(0, 32) } : {}),
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      console.warn(`[hub] Web Push を送れませんでした: ${(e as Error).message}`);
      return { ok: false, status: 0 };
    }
    if (res.status === 404 || res.status === 410) {
      this.unsubscribe(rec.subscription.endpoint);
      console.log('[hub] 切れた Web Push の登録を消しました');
    } else if (!res.ok) {
      console.warn(`[hub] Web Push の送信が断られました: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }
    return { ok: res.ok, status: res.status };
  }

  /** 登録した全端末へ送る */
  async broadcast(payload: PushPayload, opts: { ttl?: number; urgency?: 'normal' | 'high' } = {}): Promise<number> {
    const subs = this.list();
    const results = await Promise.all(subs.map((s) => this.sendTo(s, payload, opts)));
    return results.filter((r) => r.ok).length;
  }
}
