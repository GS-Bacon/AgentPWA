// 待ち受けを残し、HTTP の要求単位で現行の Hub に渡す。既存の接続でも次の要求から新版になる。
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Generation, Host, prepare } from './generation.ts';

export function serve(current: () => Generation) {
  const listener = createServer((req, res) => {
    const active = current();
    // 本文のアップロード中も受付済みの書き込みとして扱う。切断後はハンドラー自身が完了まで数える。
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      active.writes.count++;
      res.once('close', () => active.writes.count--);
    }
    active.app.routing(req, res);
  });
  listener.on('upgrade', (req, socket, head) => {
    current().app.server.emit('upgrade', req, socket, head);
  });
  return listener;
}

interface Controller {
  host: Host;
  entry: string;
  gitCommit(): string | undefined;
  current(): Generation;
  switchTo(next: Generation): void;
  closing(): boolean;
  close(): Promise<void>;
}

interface Request {
  pid: number;
  from: string;
  to: string;
  hash: string;
  until: number;
  action: 'reload' | 'stop';
}

function read(file: string) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function matches(req: Request, dir: string) {
  const current = read(path.join(dir, 'live-request.json'));
  return req.until > Date.now() && read(path.join(dir, 'deploy-owner.json'))?.pid === req.pid &&
    current?.pid === req.pid && current.until === req.until && current.to === req.to && current.action === req.action;
}

// 更新の操作は HTTP に出さない。反映の持ち主からの短時間の依頼だけを扱い、読むコードのパスは固定する。
export async function applyDeployment(c: Controller, req: Request, dir: string): Promise<void> {
  const respond = (result: string) => {
    const file = path.join(dir, 'live-response.json');
    fs.writeFileSync(file, JSON.stringify({ until: req.until, pid: req.pid, result, hubPid: process.pid }));
  };
  const old = c.current();
  if (c.closing() || !old.commit || old.commit !== req.from || !matches(req, dir)) return;
  if (req.action === 'stop') {
    // 確認と受付停止の間で新しい送信を受けないよう、同じイベントループの中で行う。
    if (old.canSwitch(true)) {
      respond('stopping');
      await c.close();
    } else respond('busy');
    return;
  }
  if (req.action !== 'reload' || c.host.imports >= 32 || !/^[a-f0-9]{40,64}$/.test(req.to) || c.gitCommit() !== req.to) return;
  const entry = new URL(c.entry);
  if (createHash('sha256').update(fs.readFileSync(entry)).digest('hex') !== req.hash) throw new Error('更新用ビルドが一致しません');
  entry.searchParams.set('revision', req.to);
  c.host.imports++;
  const bundle = await import(entry.href) as { prepare: typeof prepare };
  const next = await bundle.prepare(c.host, req.to, old.manager);
  try {
    // 待ち受けを切り替える前に実際のルートを検査し、失敗なら旧版に任せる。
    const headers = { host: '127.0.0.1:' + c.host.config.port };
    const info = await next.app.inject({ url: '/api/info', headers });
    const page = await next.app.inject({ url: '/', headers: { ...headers, accept: 'text/html' } });
    if (info.statusCode !== 200 || info.json().hubCommit !== req.to ||
        page.statusCode !== 200 || !page.body.includes('<div id="root"')) throw new Error('新版の応答が不正です');
    // ターン終了は待たない。作成・送信などの書き込み処理だけが境界をまたがないようにする。
    while (matches(req, dir) && !c.closing()) {
      if (old.canSwitch()) {
        next.activate();
        old.retire();
        c.switchTo(next);
        // WebSocket は再接続時に最後の seq から差分を取得する。
        void old.app.close().catch(error => console.warn('[hub] 旧版の終了に失敗', error));
        console.log('[hub] セッションを維持して更新しました ' + req.to.slice(0, 7));
        return;
      }
      await sleep(100);
    }
  } finally {
    if (c.current() !== next) await next.app.close();
  }
}

export function watchDeployment(c: Controller): void {
  const dir = path.join(c.host.config.dataDir, 'nightly');
  let processing = false;
  let last = 0;
  setInterval(async () => {
    if (processing || c.closing()) return;
    const req: Request | null = read(path.join(dir, 'live-request.json'));
    if (!req || req.until === last || !Number.isSafeInteger(req.pid) || !Number.isSafeInteger(req.until)
        || req.until <= Date.now() || req.until > Date.now() + 120_000) return;
    processing = true;
    last = req.until;
    try {
      await applyDeployment(c, req, dir);
    } catch (error) {
      console.error('[hub] 更新を見送りました', error);
      if (matches(req, dir)) {
        try {
          fs.writeFileSync(path.join(dir, 'live-response.json'), JSON.stringify({ until: req.until, pid: req.pid, result: 'failed' }));
        } catch { /* 反映側の期限で処理する */ }
      }
    } finally {
      processing = false;
    }
  }, 500).unref();
}
