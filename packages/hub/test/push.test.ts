// Web Push（docs/architecture.md の 5.3）: 暗号化（RFC 8291）を受け手の側で解いて確かめる、VAPID の署名、登録の API。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AgentDriver } from '@agentpwa/shared';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { PushService, checkSubscription, encryptPayload, loadVapid, vapidAuthorization, type PushSubscriptionJson } from '../src/push.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

/** ブラウザの代わりの受け手（鍵を持ち、届いた本文を解く） */
function receiver() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub: PushSubscriptionJson = { endpoint: 'https://push.example.com/send/abc', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const decrypt = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    const rs = body.readUInt32BE(16);
    const idlen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idlen);
    const data = body.subarray(21 + idlen);
    expect(rs).toBe(4096);
    const secret = ecdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, keyInfo, 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2); // 最後のレコードの区切り
    return plain.subarray(0, plain.length - 1).toString('utf8');
  };
  return { sub, decrypt };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-push-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('暗号化と署名', () => {
  it('aes128gcm で暗号化したものを、受け手の鍵で解ける', () => {
    const r = receiver();
    const text = JSON.stringify({ title: '質問: 長さはどれにしますか', url: '/#/t/demo?id=T-1' });
    const body = encryptPayload(Buffer.from(text), r.sub);
    expect(r.decrypt(body)).toBe(text);
    // 送るたびに鍵と salt が変わる
    expect(encryptPayload(Buffer.from(text), r.sub).equals(body)).toBe(false);
  });

  it('VAPID の JWT は公開鍵で確かめられ、aud は Push サービスのオリジン', () => {
    const v = loadVapid(dir);
    const h = vapidAuthorization('https://push.example.com/send/abc', 'https://pc.example.ts.net', v.publicKey, v.privateKey, Date.UTC(2026, 11, 1));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m[4]).toBe(v.publicKey);
    const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
    expect(claims).toMatchObject({ aud: 'https://push.example.com', sub: 'https://pc.example.ts.net' });
    const pub = Buffer.from(v.publicKey, 'base64url');
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'))).toBe(true);
  });

  it('VAPID の鍵は一度作ったら使い続ける', () => {
    expect(loadVapid(dir).publicKey).toBe(loadVapid(dir).publicKey);
  });

  it('購読の宛先は Push サービスの https だけ', () => {
    const r = receiver();
    expect(checkSubscription(r.sub)).toEqual(r.sub);
    expect(typeof checkSubscription({ ...r.sub, endpoint: 'http://push.example.com/x' })).toBe('string');
    expect(typeof checkSubscription({ ...r.sub, endpoint: 'https://127.0.0.1/x' })).toBe('string');
    expect(typeof checkSubscription({ ...r.sub, endpoint: 'https://pc.tail1.ts.net/api/sessions' })).toBe('string');
    expect(typeof checkSubscription({ endpoint: 'https://push.example.com/x' })).toBe('string');
  });
});

describe('送信と登録', () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(path.join(dir, 'hub.db'));
  });
  afterEach(() => store.close());

  it('登録した端末へ送り、404 / 410 の登録は消す', async () => {
    const a = receiver();
    const b = receiver();
    b.sub.endpoint = 'https://push.example.com/send/gone';
    const sent: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const push = new PushService({
      dataDir: dir,
      store,
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) });
        return new Response(null, { status: url.endsWith('gone') ? 410 : 201 });
      }) as typeof fetch,
    });
    push.subscribe({ subscription: a.sub, origin: 'https://pc.example.ts.net', createdAt: 'x' });
    push.subscribe({ subscription: b.sub, origin: 'https://pc.example.ts.net', createdAt: 'x' });
    const ok = await push.broadcast({ title: 't', body: 'b', url: '/x', tag: 'k' }, { urgency: 'high' });
    expect(ok).toBe(1);
    expect(sent).toHaveLength(2);
    const toA = sent.find((s) => s.url === a.sub.endpoint)!;
    expect(toA.headers['content-encoding']).toBe('aes128gcm');
    expect(toA.headers.urgency).toBe('high');
    expect(toA.headers.authorization).toMatch(/^vapid t=/);
    expect(JSON.parse(a.decrypt(toA.body))).toEqual({ title: 't', body: 'b', url: '/x', tag: 'k' });
    expect(push.list().map((s) => s.subscription.endpoint)).toEqual([a.sub.endpoint]);
  });

  it('Hub の API で登録・確認・解除できる。別のオリジンからは登録できない', async () => {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ allowedUsers: ['me@example.com'], folders: [] }));
    const config: HubConfig = loadConfig(configPath).config;
    const driver = (kind: 'claude' | 'codex'): AgentDriver => ({ kind, checkAuth: async () => ({ ok: true, auth: 'subscription' }), start: async () => ({ send: async () => {}, stop: async () => {} }) });
    const manager = new SessionManager(store, new Map([['claude', driver('claude')], ['codex', driver('codex')]]), config);
    manager.init();
    const push = new PushService({ dataDir: dir, store, fetch: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch });
    const app: FastifyInstance = await buildServer({ manager, config, configPath, fakeAgents: [], push });
    const HOST = 'pc.example.ts.net';
    const as = { 'tailscale-user-login': 'me@example.com', host: HOST, 'content-type': 'application/json' };
    const r = receiver();
    try {
      const k = await app.inject({ method: 'GET', url: `/api/push?endpoint=${encodeURIComponent(r.sub.endpoint)}`, headers: as });
      expect(k.json()).toMatchObject({ publicKey: push.publicKey, subscribed: false });
      const evil = await app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...as, origin: 'https://evil.example' }, payload: { subscription: r.sub } });
      expect(evil.statusCode).toBe(403);
      const ok = await app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...as, origin: `https://${HOST}`, 'user-agent': 'Mozilla/5.0 (iPhone)' }, payload: { subscription: r.sub } });
      expect(ok.statusCode).toBe(200);
      expect(push.list()[0]).toMatchObject({ origin: `https://${HOST}`, user: 'me@example.com', label: 'iPhone' });
      const t = await app.inject({ method: 'POST', url: '/api/push/test', headers: { ...as, origin: `https://${HOST}` }, payload: { endpoint: r.sub.endpoint } });
      expect(t.statusCode).toBe(200);
      const off = await app.inject({ method: 'POST', url: '/api/push/unsubscribe', headers: { ...as, origin: `https://${HOST}` }, payload: { endpoint: r.sub.endpoint } });
      expect(off.json()).toEqual({ ok: true });
      expect(push.list()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
