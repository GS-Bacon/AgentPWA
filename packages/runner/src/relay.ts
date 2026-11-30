// Hub の API の中継（docs/architecture.md の 6.4「Hub の API の中継」）。
// SSH 先の CLI から見ると 127.0.0.1 は自分のマシンなので、Runner がこのマシンの 127.0.0.1 で HTTP を受け、
// Hub へ枠（http）で送って、返事（httpres）を返す。同じマシンのほかのユーザーからも届くので、
// CLI ごとの合言葉（AGENTPWA_HUB_TOKEN）が合わないリクエストは断る。
import crypto from 'node:crypto';
import http from 'node:http';
import { sameToken } from './paths.ts';

const MAX_BODY = 2 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

export interface RelayRequest {
  ch: number;
  sessionId?: string;
  method: string;
  path: string;
  contentType?: string;
  body: string;
}

export interface RelayResponse {
  status: number;
  contentType?: string;
  body: string;
}

interface Grant {
  token: string;
  ch: number;
  sessionId?: string;
}

export class HubRelay {
  private server: http.Server | null = null;
  private port = 0;
  private grants = new Map<number, Grant>();
  private pending = new Map<number, { resolve: (r: RelayResponse) => void; timer: NodeJS.Timeout }>();
  private nextId = 0;

  constructor(private readonly forward: (id: number, req: RelayRequest) => void) {}

  async listen(): Promise<void> {
    const server = http.createServer((req, res) => void this.onRequest(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.port = (server.address() as { port: number }).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** CLI に合言葉を発行する（CLI が終わったら revoke する） */
  grant(ch: number, sessionId: string | undefined): string {
    const token = crypto.randomBytes(24).toString('hex');
    this.grants.set(ch, { token, ch, sessionId });
    return token;
  }

  revoke(ch: number): void {
    this.grants.delete(ch);
  }

  /** Hub から返事が届いた */
  respond(id: number, r: RelayResponse): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(r);
  }

  async close(): Promise<void> {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ status: 503, body: 'Runner を止めました' });
      this.pending.delete(id);
    }
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: string, contentType = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'content-type': contentType });
      res.end(body);
    };
    const given = String(req.headers['x-agentpwa-token'] ?? '');
    const grant = given ? [...this.grants.values()].find((g) => sameToken(g.token, given)) : undefined;
    if (!grant) return send(401, 'X-AgentPWA-Token が違います（環境変数 AGENTPWA_HUB_TOKEN の値を付けてください）');
    const url = req.url ?? '/';
    if (!url.startsWith('/api/')) return send(404, 'Hub の API（/api/…）だけを中継します');
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) return send(413, '本文が大きすぎます');
        chunks.push(c as Buffer);
      }
    } catch {
      return;
    }
    const id = ++this.nextId;
    const r = await new Promise<RelayResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ status: 504, body: 'Hub から返事がありません' });
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      this.forward(id, {
        ch: grant.ch,
        sessionId: grant.sessionId,
        method: req.method ?? 'GET',
        path: url,
        contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    send(r.status, r.body, r.contentType);
  }
}
