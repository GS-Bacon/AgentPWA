// リクエストの利用者確認。
//
// Hub は 127.0.0.1 でだけ待ち受け、外からは `tailscale serve` が中継する。
// serve は tailnet のユーザーの端末からのリクエストに Tailscale-User-Login を付けるので、
// それが許可リスト（allowedUsers）に入っているかを確かめる。
// ヘッダーが無いリクエストは、Host が localhost / 127.0.0.1 のときだけ「このPCから直接」とみなす
// （serve 経由なら Host は *.ts.net になるので、タグ付き端末などヘッダーの無い serve 経由のアクセスは拒否される。
//  DNS リバインディングで別の Host 名を使った攻撃も、ここで拒否される）。

export interface AuthSettings {
  allowedUsers: string[];
  personalOnly?: boolean;
  ownerLogin?: string;
  allowLocalhost: boolean;
}

export type AuthResult = { ok: true; user?: string } | { ok: false; status: 401 | 403; reason: string };

type Headers = Record<string, string | string[] | undefined>;

function header(h: Headers, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function hostnameOf(host: string | undefined): string {
  if (!host) return '';
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1).toLowerCase();
  return host.split(':')[0].toLowerCase();
}

export function checkRequest(headers: Headers, s: AuthSettings): AuthResult {
  const login = header(headers, 'tailscale-user-login');
  if (login) {
    const ok = (!s.personalOnly || s.ownerLogin?.toLowerCase() === login.toLowerCase()) && s.allowedUsers.some((u) => u.toLowerCase() === login.toLowerCase());
    return ok ? { ok: true, user: login } : { ok: false, status: 403, reason: `${login} は許可されていません` };
  }
  const host = hostnameOf(header(headers, 'host'));
  if (s.allowLocalhost && LOCAL_HOSTS.has(host) && !header(headers, 'x-forwarded-for')) {
    return { ok: true };
  }
  return { ok: false, status: 401, reason: 'Tailscale のユーザーを確認できません（tailscale serve 経由で開いてください）' };
}

/**
 * 書き込み系の API（/api/ の GET・HEAD 以外）と WebSocket（/ws）は、PWA 自身のオリジンからだけ受け付ける。
 * Tailscale のヘッダーは端末ごとに付くので、ファイルビュワーで開いた HTML（サンドボックスで Origin は null）や
 * 別のサイトのページから Hub を操作されないよう、Origin を Host と比べる。
 * Origin の無いリクエスト（curl などブラウザ以外）は通す。ブラウザは POST などと WebSocket には必ず Origin を付ける。
 */
export function checkOrigin(method: string, url: string, headers: Headers): { ok: true } | { ok: false; reason: string } {
  const isWs = url === '/ws' || url.startsWith('/ws?') || url.startsWith('/ws/');
  const isWrite = url.startsWith('/api/') && method !== 'GET' && method !== 'HEAD';
  if (!isWs && !isWrite) return { ok: true };
  const origin = header(headers, 'origin');
  if (origin === undefined) return { ok: true };
  return originMatchesHost(headers) ? { ok: true } : { ok: false, reason: `このページからは操作できません（Origin: ${origin}）` };
}

/** Origin が付いていて、それが Host と同じオリジン（PWA 自身のページ）か */
function originMatchesHost(headers: Headers): boolean {
  const origin = header(headers, 'origin');
  if (origin === undefined) return false;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false; // 'null'（サンドボックスの iframe など）
  }
  // tailscale serve と開発時の Vite の中継は Host をそのまま渡すので、ページのオリジンと Host は一致する
  return host === (header(headers, 'host') ?? '').toLowerCase();
}

/**
 * 呼び出し元の種類（docs/architecture.md の 6.8・7「呼び出し元の区別」）。checkRequest と checkOrigin を通ったリクエストについて決める。
 * - user: Tailscale のユーザー（tailscale serve 経由）か、このPCのブラウザ（Origin が PWA 自身）。すべての操作ができる
 * - session: セッションの中の AI（X-AgentPWA-Session と、そのセッションの合言葉 X-AgentPWA-Token。SSH 先は Runner の中継が付ける）
 * - local: 名乗らないこのPCのプログラム（Tailscale のヘッダーも X-AgentPWA-Session も Origin も無い。curl や夜の自動作業のスクリプト）。
 *   セッションの中の AI がヘッダーを外して呼んだときもこれになるので、session と同じ範囲に絞る
 */
export type Caller = { kind: 'user' } | { kind: 'session'; sessionId: string } | { kind: 'local' };

export function classifyCaller(
  headers: Headers,
  verifyToken: (sessionId: string, token: string | undefined) => boolean,
): { ok: true; caller: Caller } | { ok: false; reason: string } {
  const sessionId = header(headers, 'x-agentpwa-session')?.trim();
  if (sessionId) {
    if (!verifyToken(sessionId, header(headers, 'x-agentpwa-token'))) {
      return {
        ok: false,
        reason:
          'X-AgentPWA-Token が無いか、このセッションの合言葉と合いません。X-AgentPWA-Session には、このセッションの説明（システムプロンプトの「# AgentPWA」）にある ID と合言葉の組を付けてください（古い説明のまま動いているセッションは、止めて再開すると新しい説明が届きます）',
      };
    }
    return { ok: true, caller: { kind: 'session', sessionId } };
  }
  if (header(headers, 'tailscale-user-login')) return { ok: true, caller: { kind: 'user' } };
  return { ok: true, caller: originMatchesHost(headers) ? { kind: 'user' } : { kind: 'local' } };
}

/**
 * session・local の呼び出し元が使える書き込み系の API（method と Fastify のルートの形）。Hub の説明（hub-guide.ts）にあるものだけ。
 * 読み取りは公開情報と自分のセッションの一部に限る。ここに無いもの（許可の承認・権限モードの変更・プロジェクトや Hub の設定・アクセス・マシンなど）は 403
 */
const RESTRICTED_WRITES = new Set([
  'POST /api/sessions/:id/job', // 自分の未指定の案件だけ（server.ts）
  'POST /api/sessions/:id/auto-title', // 合言葉を確認した本人の初回登録だけ（server.ts）
  'POST /api/sessions', // セッションの作成（「すべて自動」は作成元が「すべて自動」のときだけ。sessions.ts）
  'POST /api/sessions/:id/action', // 添付なしの send と、認証済みセッションからの handoff
  'POST /api/sessions/:id/view', // ビュワーのペインにページ・ファイルを開く
  'PATCH /api/projects', // # の候補（tags）とビュワーの URL（viewerUrl）だけ。server.ts で本文を確かめる
]);

/** セッション本人の詳細と履歴だけを読み取り対象に含める。 */
const SELF_READS = new Set([
  '/api/sessions/:id', '/api/sessions/:id/events', '/api/sessions/:id/jobs',
  '/api/sessions/:id/outputs', '/api/sessions/:id/commands',
]);

export function restrictedMayCall(method: string, route: string | undefined, session?: string, target?: string): boolean {
  if (session && method === 'POST' && route === '/api/delegations/:id/withdraw') return true;
  if (session && route === '/api/delegations' && (method === 'GET' || method === 'POST')) return true;
  if (method === 'GET' || method === 'HEAD') {
    if (route === '/api/guide' || route === '/api/info' || route === '/api/sessions') return true;
    if (!route || route === '/*' || route === '/') return true; // 静的配信と未登録のパス
    return !!session && session === target && SELF_READS.has(route);
  }
  if (route === undefined) return true; // 404 になる
  return RESTRICTED_WRITES.has(`${method} ${route}`);
}

/** session・local の呼び出し元が PATCH /api/projects で変えられる項目（path と agent はプロジェクトを選ぶもの） */
export const RESTRICTED_PROJECT_KEYS: ReadonlySet<string> = new Set(['path', 'agent', 'tags', 'viewerUrl']);

/**
 * HTML の応答に付ける、ほかのサイトの iframe に入れさせない指定（クリックジャッキング対策。docs/architecture.md の 7）。
 * すでに Content-Security-Policy があれば frame-ancestors を足す（frame-ancestors があればそのまま）
 */
export function withFrameAncestors(csp: string | undefined): string {
  const fa = "frame-ancestors 'self'";
  if (!csp?.trim()) return fa;
  if (/(^|;)\s*frame-ancestors\b/i.test(csp)) return csp;
  return `${csp.trim().replace(/;\s*$/, '')}; ${fa}`;
}
