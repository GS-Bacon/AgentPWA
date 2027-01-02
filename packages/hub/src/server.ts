import { registerDelegations } from './delegations.ts';
import { operationGuide } from './hub-guide.ts';
import { readRules } from './notice-rules.ts';
import { collectOutputs } from './outputs.ts';
import { archiveProject, previewProject, trashProject, restoreProject } from './project-lifecycle.ts';
// HTTP / WebSocket サーバー（Fastify）。
import { promisify } from 'node:util';
import { gzip, gzipSync } from 'node:zlib';
import { preview, trafficMode } from './bandwidth.ts';
import { thumbnail } from './thumbnail.ts';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { AGENT_KINDS, agentRecord, isAgentKind, EFFORT_LEVELS, PERMISSION_MODES, PROTOCOL_VERSION, type AgentKind, type Attachment, type EffortLevel, type ModelInfo, type PermissionMode, type SessionEvent, type SlashCommand, type UserAction } from '@agentpwa/shared';
import type { AidbChange, AidbDbStatus, AidbRefSession, AidbViewPrefs, ClientMessage, CreateProjectRequest, ReorderProjectsRequest, CreateSessionRequest, FileInfo, HubInfo, LocalRunnerStatus, Notice, ViewerStoreValue, ViewResponse, MentionItem, ServerMessage, SessionSummary, UpdateSessionRequest, UsageInfo } from './api.ts';
import { phoneConnection, tailscaleStatus } from './tailscale.ts';
import { prepareDb } from './aidb-setup.ts';
import { AccessRequests, accessInfo, enablePersonal, allowUser, deniedPage, dismissUser, revokeUser, type AccessDeps } from './access.ts';
import { checkOrigin, checkRequest, classifyCaller, restrictedMayCall, withFrameAncestors, RESTRICTED_PROJECT_KEYS, type Caller } from './auth.ts';
import { effectiveEvents } from './state.ts';
import { findAllowedFolder, findMachine, normalizeNoticeKinds, NOTICE_KINDS, type HubConfig } from './config.ts';
import { downloadDisposition, extraViewerRoots, fileHeaders, resolveProjectFile, toInfo } from './files.ts';
import { readViewerValue, writeViewerValue, MAX_VIEWER_VALUE } from './viewer-store.ts';
import { filterMentions, listMentions } from './mentions.ts';
import { acpId, parseAcpProfiles, preset, presets } from './acp-config.ts';
import { editConfig, createProject, listDirs, validateWorkspace, workspaceRepositories, reorderProjects, targetOf, updateAgentDefaults, updateDesktopNotify, updateProject, type ProjectDeps } from './projects.ts';
import { deleteMachine, saveMachine, type MachineConfigDeps } from './machine-config.ts';
import type { MachineFs } from './machine-fs.ts';
import type { MachineManager } from './machines.ts';
import { HttpError, type SessionManager } from './sessions.ts';
import { aidbPathShape, type HubLog } from './hub-log.ts';
import type { AidbHub } from './aidb.ts';
import type { AidbRefs } from './aidb-refs.ts';
import { checkSubscription, type PushService } from './push.ts';
import type { DesktopNotifier } from './desktop-notify.ts';
import { isLocalClient, type Notifier, type Presence } from './notifier.ts';
import { createWebBuildReader } from './web-build.ts';
import { writeSocket, WsBroadcaster } from './ws-broadcast.ts';
import { resolveRevealPath, revealKind, revealWithFileManager, type RevealFn } from './reveal.ts';
import { markWork } from './stall-watch.ts';

const compress = promisify(gzip);
function acceptsGzip(value = '') {
  return value.split(',').some(part => /^\s*gzip\s*(?:;\s*q\s*=\s*(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?\s*$/i.test(part));
}

declare module 'fastify' {
  interface FastifyRequest {
    tailscaleUser?: string;
    /** 呼び出し元の種類（auth.ts の classifyCaller。docs/architecture.md の 6.8・7） */
    caller?: Caller;
  }
}

export interface ServerOptions {
  operationHistory?: import('./operation-history.ts').OperationHistory;
  manager: SessionManager;
  config: HubConfig;
  configPath: string;
  /** ビルド済みの Web（packages/web/dist）。あれば静的に配信する */
  webDist?: string;
  /** 'fake' にした agent */
  fakeAgents: AgentKind[];
  /** 許可待ちのユーザー（省略時は新しく作る） */
  accessRequests?: AccessRequests;
  /** SSH のマシン（省略時はこのPCだけ） */
  machines?: MachineManager;
  /** このPCの Runner の接続状態（設定ファイルの localRunner が true のときだけ。/api/info の localRunner） */
  localRunner?: () => LocalRunnerStatus;
  /** Hub が起動したときのリポジトリのコミット（/api/info の hubCommit） */
  hubCommit?: string;
  liveUpdate?: { version: number; remaining: () => number };
  writes?: { count: number; retired: boolean };
  /** 常設ログ（応答時間の集計と、ブラウザからのログ）。省略時は数えない */
  log?: HubLog;
  /** aidb の Todo（docs/architecture.md の 5.2）。省略時は使わない */
  aidb?: AidbHub;
  /** aidb のレコードの参照（入力欄の @ID。docs/architecture.md の 5.2）。省略時は使わない */
  refs?: AidbRefs;
  /** Web Push（docs/architecture.md の 5.3）。省略時は使わない */
  push?: PushService;
  /** 通知を配る（docs/architecture.md の 5.3）。省略時は notice を送らない */
  notifier?: Notifier;
  /** 画面を見ているか（WebSocket の presence）。省略時は覚えない */
  presence?: Presence;
  /** Hub のPCに直接出すデスクトップ通知。省略時は出せない */
  desktop?: DesktopNotifier;
  /** ファイルマネージャーを開く（POST /api/sessions/:id/reveal）。省略時はこのPCのエクスプローラー・Finder（テスト用） */
  reveal?: RevealFn;
  /** WebSocket の ping の間隔（ミリ秒）。次の ping までに pong が無い接続は切る。省略時は 25 秒（テスト用） */
  wsPingMs?: number;
  /** 発話の断片をためて送る間隔（テスト用。既定は ws-broadcast.ts の DELTA_FLUSH_MS） */
  wsDeltaFlushMs?: number;
  logger?: boolean;
}

function header(v: string | string[] | undefined): string | undefined {
  return (Array.isArray(v) ? v[0] : v) || undefined;
}

/** Web の配信で毎回確かめさせるファイル（版が変わっても名前が変わらないもの） */
const NO_CACHE_FILES = new Set(['index.html', 'sw.js', 'registerSW.js', 'push-sw.js', 'manifest.webmanifest']);

function isMode(v: unknown): v is PermissionMode {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
}

function isEffort(v: unknown): v is EffortLevel {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v);
}

/** 添付ファイルの上限（1回の送信あたり） */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** 送信の本文の上限（添付ファイルの base64 を含む） */
const ACTION_BODY_LIMIT = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 1_000_000;

function parseAttachments(v: unknown): Attachment[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_ATTACHMENTS) throw new HttpError(400, `添付できるファイルは ${MAX_ATTACHMENTS} 件までです`);
  let total = 0;
  const out: Attachment[] = [];
  for (const a of v as Record<string, unknown>[]) {
    if (typeof a?.name !== 'string' || !a.name.trim() || a.name.length > 255) throw new HttpError(400, '添付ファイルの名前が正しくありません');
    if (typeof a.mimeType !== 'string' || a.mimeType.length > 200) throw new HttpError(400, '添付ファイルの種類が正しくありません');
    if (typeof a.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.data)) throw new HttpError(400, '添付ファイルの中身が正しくありません');
    total += Math.floor((a.data.length * 3) / 4);
    out.push({ name: a.name.trim(), mimeType: a.mimeType || 'application/octet-stream', data: a.data });
  }
  if (total > MAX_ATTACHMENT_BYTES) throw new HttpError(413, `添付ファイルは合計 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB までです`);
  return out.length > 0 ? out : undefined;
}

/** 合言葉を確かめたセッションの AI が呼んだときの、呼び出し元のセッション（X-AgentPWA-Session） */
function callerSession(req: FastifyRequest): string | undefined {
  return req.caller?.kind === 'session' ? req.caller.sessionId : undefined;
}

/** 呼び出し元が、ユーザー（Tailscale のユーザー・このPCのブラウザ）でない（セッションの AI か、名乗らないこのPCのプログラム） */
function isRestricted(req: FastifyRequest): boolean {
  return req.caller?.kind !== 'user';
}

/** ビュワーで開かせる URL の上限（文字数） */
const MAX_VIEW_URL = 4096;

/** POST /api/sessions/:id/view の url: http(s) だけ。ユーザー名・パスワード付きは受け付けない */
export function parseViewUrl(raw: string): string {
  const t = raw.trim();
  if (!t || t.length > MAX_VIEW_URL) throw new HttpError(400, `url は ${MAX_VIEW_URL} 文字までの http(s) の URL にしてください`);
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new HttpError(400, 'url を読めません');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'url は http か https にしてください');
  if (u.username || u.password) throw new HttpError(400, 'url にユーザー名・パスワードは入れられません');
  return u.href;
}

function parseAction(body: unknown): UserAction {
  const b = (body ?? {}) as Record<string, unknown>;
  switch (b.type) {
    case 'send': {
      if (typeof b.text !== 'string') break;
      const attachments = parseAttachments(b.attachments);
      if (!b.text.trim() && !attachments) break;
      return attachments ? { type: 'send', text: b.text, attachments } : { type: 'send', text: b.text };
    }
    case 'approve':
      if (typeof b.requestId !== 'string' || (b.decision !== 'allow' && b.decision !== 'allow_session' && b.decision !== 'allow_prefix' && b.decision !== 'deny')) break;
      return { type: 'approve', requestId: b.requestId, decision: b.decision, note: typeof b.note === 'string' ? b.note : undefined };
    case 'answer':
      if (typeof b.requestId !== 'string' || typeof b.text !== 'string') break;
      if (b.answers !== undefined) {
        if (!Array.isArray(b.answers) || !b.answers.every((a) => typeof a === 'string')) break;
        return { type: 'answer', requestId: b.requestId, text: b.text, answers: b.answers as string[] };
      }
      return { type: 'answer', requestId: b.requestId, text: b.text };
    case 'interrupt':
      return { type: 'interrupt' };
    case 'set_permission_mode':
      if (!isMode(b.mode)) break;
      return { type: 'set_permission_mode', mode: b.mode };
    case 'set_model': {
      // 省略は「変えない」、null は「既定に戻す」。形の確認だけここで行い、値の確認は SessionManager が行う
      if (b.model !== undefined && b.model !== null && typeof b.model !== 'string') break;
      if (b.effort !== undefined && b.effort !== null && !isEffort(b.effort)) break;
      if (b.model === undefined && b.effort === undefined) break;
      const a: UserAction = { type: 'set_model' };
      if (b.model !== undefined) a.model = b.model as string | null;
      if (b.effort !== undefined) a.effort = b.effort as EffortLevel | null;
      return a;
    }
    case 'rewind':
      if (typeof b.messageId !== 'string' || !b.messageId || !['conversation', 'code', 'both'].includes(String(b.restore))) break;
      return { type: 'rewind', messageId: b.messageId, restore: b.restore as 'conversation' | 'code' | 'both' };
  }
  throw new HttpError(400, '操作の形が正しくありません');
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { manager, config } = opts;
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1_000_000 });
  const writes = opts.writes;
  if (writes) {
    // クライアントが途中で切断しても、書き込みのハンドラーが戻るまでは切り替えない。
    app.addHook('onRoute', route => {
      const handler = route.handler;
      if (![route.method].flat().some(m => m !== 'GET' && m !== 'HEAD')) return;
      route.handler = async function (req, reply) {
        if (writes.retired) return reply.code(503).send({ error: 'Hub を更新しました。もう一度送信してください' });
        writes.count++;
        try { return await handler.call(this, req, reply); }
        finally { writes.count--; }
      };
    });
  }
  const accessDeps: AccessDeps = {
    config,
    configPath: opts.configPath,
    requests: opts.accessRequests ?? new AccessRequests(),
    onChanged: () => manager.notifyConfigChanged(),
  };

  // すべてのリクエスト（静的ファイルと WebSocket を含む）で利用者を確認する
  app.addHook('onRequest', async (req, reply) => {
    // イベントループの止まりの見張りに、どの要求の処理が始まったかを残す（route はパターン。ID は入らない）
    markWork(`HTTP ${req.method} ${req.routeOptions?.url ?? '(不明)'}`);
    const r = checkRequest(req.headers, config);
    if (!r.ok) {
      // 許可されていない Tailscale ユーザーは「許可待ち」として覚え、許可された端末の設定タブに出す
      const login = header(req.headers['tailscale-user-login']);
      if (r.status === 403 && login && accessDeps.requests.record(login, header(req.headers['tailscale-user-name']))) {
        console.log(`[hub] 許可されていないユーザーからのアクセス: ${login}（設定 → アクセス で許可できます）`);
        accessDeps.onChanged();
      }
      // ブラウザで直接開いたとき（PWA を入れる前など）は、理由と次にやることを書いたページを見せる
      if (req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')) {
        reply.code(r.status).type('text/html; charset=utf-8').header('cache-control', 'no-store').send(deniedPage(r.status, r.reason, login));
        return reply;
      }
      reply.code(r.status).type('text/plain; charset=utf-8').send(r.reason);
      return reply;
    }
    req.tailscaleUser = r.user;
    // 書き込み系の API と WebSocket は、PWA 自身のページからだけ受け付ける
    // （ファイルビュワーで開いた HTML の中のスクリプトなどから操作されないため。docs/architecture.md の 7）
    const o = checkOrigin(req.method, req.url, req.headers);
    if (!o.ok) {
      reply.code(403).type('text/plain; charset=utf-8').send(o.reason);
      return reply;
    }
    // 呼び出し元を分け、セッションの AI と名乗らないこのPCのプログラムは、許可された操作だけにする
    // （AI がヘッダーを外したり別のセッションを名乗ったりして、許可の承認や設定の変更をしないように。docs/architecture.md の 6.8・7）
    const c = classifyCaller(req.headers, (id, token) => manager.verifySessionToken(id, token));
    if (!c.ok) {
      reply.code(403).type('text/plain; charset=utf-8').send(c.reason);
      return reply;
    }
    // ブラウザの同一オリジン内の読み取りには Origin が省略されることがある。
    // セッションの認証情報があれば常にそちらの制限を優先する。
    const browserRead = c.caller.kind === 'local' && (req.method === 'GET' || req.method === 'HEAD')
      && req.routeOptions?.url !== '/ws' && !req.headers.origin && req.headers['sec-fetch-site'] === 'same-origin';
    req.caller = browserRead ? { kind: 'user' } : c.caller;
    if (isRestricted(req) && !restrictedMayCall(req.method, req.routeOptions?.url, callerSession(req), (req.params as {id?: string})?.id)) {
      const who = c.caller.kind === 'session' ? 'セッションの中の AI' : 'このPCのプログラム（Tailscale のユーザーでも、この画面でもないもの）';
      const msg = req.routeOptions?.url === '/ws'
        ? 'WebSocket は AgentPWA の画面からだけつなげます'
        : `${who}からは、この操作はできません（AI が使えるのは Hub の説明にある操作だけです。AgentPWA の画面から操作してください）`;
      reply.code(403).type('text/plain; charset=utf-8').send(msg);
      return reply;
    }
  });

  // 上の onRequest で断った WebSocket の接続は、応答を送ったあと閉じる
  // （@fastify/websocket が閉じるのは、自分の onRequest まで進んだ接続だけ。残すとつながったままになり、Hub も終われない）
  app.addHook('onResponse', async (req) => {
    if (req.headers.upgrade && !req.ws) req.raw.socket?.destroy();
  });

  // HTML の応答は、ほかのサイトの iframe に入れさせない（クリックジャッキング対策。docs/architecture.md の 7）。
  // ビュワーで開くプロジェクトのファイル（/files/・/aidb-files/）は除く: 画面の操作は入っておらず、
  // サンドボックスの HTML（オリジンが null）の中の iframe で別のファイルを開いたときに、frame-ancestors 'self' では表示できなくなるため
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/')) {
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'private, no-store');
      reply.header('x-content-type-options', 'nosniff');
      if (reply.statusCode === 200 && typeof payload === 'string' &&
          ['/api/sessions/:id/events', '/api/sessions/:id/tools/:seq', '/api/sessions'].includes(req.routeOptions.url ?? '')) {
        reply.header('vary', 'Accept-Encoding');
        if (payload.length >= 1024 && acceptsGzip(req.headers['accept-encoding'])) {
          const data = await compress(payload, { level: 4 });
          reply.header('content-encoding', 'gzip').header('content-length', data.length);
          return data;
        }
      }
    }
    if (!String(reply.getHeader('content-type') ?? '').startsWith('text/html')) return payload;
    if (/^\/(files|aidb-files)\//.test(req.url)) return payload;
    const csp = reply.getHeader('content-security-policy');
    reply.header('content-security-policy', withFrameAncestors(Array.isArray(csp) ? csp.join('; ') : csp === undefined ? undefined : String(csp)));
    reply.header('x-frame-options', 'SAMEORIGIN');
    return payload;
  });

  // 本文のある API は JSON だけを受け付ける（text/plain の本文は、別のオリジンのフォームなどから送れてしまうため）
  app.removeContentTypeParser('text/plain');

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      reply.code(err.status).send({ error: err.message });
      return;
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    // 5xx は Hub の不具合の手がかりなので、常設ログ（console を写す）に残す
    if (status >= 500) console.error(`[hub] ${status} ${req.method} ${req.routeOptions?.url ?? '?'}: ${(err as Error).stack ?? String(err)}`);
    reply.code(status).send({ error: (err as Error).message });
  });

  // 応答時間を数える（WebSocket はつながっているあいだずっとなので数えない。route はパターンで、ID は残さない）
  const hubLog = opts.log;
  if (hubLog) {
    app.addHook('onResponse', async (req, reply) => {
      const route = req.routeOptions?.url;
      if (!route || route === '/ws') return;
      // aidb の中継は、どの操作が遅いか分かるよう DB 名を除いた形（c/<collection> など）を添える
      const detail = route === '/api/aidb/:db/*' ? aidbPathShape((req.params as { '*'?: string })['*'] ?? '') : undefined;
      hubLog.record(req.method, route, reply.statusCode, reply.elapsedTime, detail);
    });
  }

  async function info(req: FastifyRequest): Promise<HubInfo> {
    // 画面の表示用なので、期限切れでも前の結果をすぐ返す（裏で取り直す）
    const kinds = [...AGENT_KINDS, ...(config.acpAgents ?? []).map(acpId)];
    const auths = await Promise.all(kinds.map((a) => manager.checkAuth(a, false, undefined, { allowStale: true })));
    return {
      projectScopes: true,
      delegations: true,
      machine: config.machineName,
      user: req.tailscaleUser,
      folders: config.folders,
      projectTrash: config.projectTrash?.map(({ id, path, machine, deletedAt }) => ({ id, path, machine, deletedAt })),
      acpPresets: req.tailscaleUser ? undefined : Object.keys(presets),
      agents: Object.fromEntries(kinds.map((a, i) => [a, { auth: auths[i], fake: opts.fakeAgents.includes(a), ...manager.features(a) }])) as HubInfo['agents'],
      usage: Object.fromEntries(kinds.map(a => [a, manager.usageOf(a)])) as HubInfo['usage'],
      configPath: opts.configPath,
      protocolVersion: PROTOCOL_VERSION,
      projectRoots: config.projectRoots,
      access: accessInfo(accessDeps),
      agentDefaults: config.agentDefaults ?? agentRecord(() => ({})),
      machines: opts.machines?.status() ?? [],
      ...(opts.localRunner ? { localRunner: opts.localRunner() } : {}),
      ...(opts.liveUpdate ? { liveUpdate: { version: opts.liveUpdate.version, remaining: opts.liveUpdate.remaining() } } : {}),
      ...(opts.hubCommit ? { hubCommit: opts.hubCommit } : {}),
      ...(webBuild() ? { webBuild: webBuild() } : {}),
      ...(opts.aidb?.info() ? { aidb: opts.aidb.info() } : {}),
      ...(revealKind() ? { reveal: revealKind() } : {}),
      notify: { desktopAvailable: !!opts.desktop?.available, desktop: config.desktopNotify ?? { enabled: false, events: [...NOTICE_KINDS] } },
    };
  }

  /** SSH のマシンのファイル操作（つながっていなければ 503） */
  function machineFs(id: string): MachineFs {
    const m = findMachine(config, id);
    if (!m) throw new HttpError(404, `マシンがありません: ${id}`);
    const mfs = opts.machines?.fsFor(id);
    if (!mfs) throw new HttpError(503, `マシン「${m.name}」は使えません（Runner のパッケージが無いか、まだ準備中です）`);
    if (!opts.machines?.ready(id)) throw new HttpError(503, `マシン「${m.name}」の Runner にまだつながっていません`);
    return mfs;
  }

  /** AI が開かせたページ・ファイル（POST /api/sessions/:id/view）を、つながっている画面へ配る */
  const views = new EventEmitter();
  /** view を受け取る画面ごとの Web のビルドの印（WebSocket の接続の ?build=。古い版は送ってこないので undefined） */
  const viewBuilds = new Map<(m: ServerMessage) => void, string | undefined>();
  const webBuild = createWebBuildReader(opts.webDist);
  views.setMaxListeners(0);

  /**
   * セッションのプロジェクトのファイルを探す（SSH のマシンなら、そのマシンで。Google ドライブなどこのPCのフォルダは使わない）。
   * プロジェクトの外でも、画像・HTML・Markdown など一般的な種類のファイルは開ける（files.ts の outsideAllowed）
   */
  async function sessionFile(s: SessionSummary, p: string) {
    if (s.projectClosed === 'removed') throw new HttpError(409, '登録がないプロジェクトです');
    const folder = findAllowedFolder(config, s.cwd, s.agent);
    const machine = folder?.machine;
    const t = targetOf(projectDeps, machine);
    if (folder?.workspace?.length) await validateWorkspace(folder, t);
    return resolveProjectFile(s.cwd, p, machine ? [] : extraViewerRoots(config), t.fs,
      { outside: true, workspace: folder?.workspace?.map(w => w.path) });
  }

  const projectDeps: ProjectDeps = {
    config,
    configPath: opts.configPath,
    agentAvailable: async (a, machine) => {
      if (!machine) return (await manager.checkAuth(a)).ok;
      const d = opts.machines?.driverFor(machine, a);
      return d ? (await d.checkAuth().catch(() => ({ ok: false }))).ok : false;
    },
    targetFor: (id) => {
      const m = findMachine(config, id);
      if (!m) throw new HttpError(404, `マシンがありません: ${id}`);
      return { fs: machineFs(id), roots: m.roots ?? [], machine: id };
    },
    changeWorkspace: (folder, save) => manager.changeProjects([folder], save, true),
    onChanged: () => manager.notifyConfigChanged(),
  };
  manager.workspaceTarget = projectDeps.targetFor;
  const machineDeps: MachineConfigDeps = {
    config,
    configPath: opts.configPath,
    onChanged: () => {
      opts.machines?.sync();
      manager.notifyConfigChanged();
    },
  };

  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  // 検索語を URL に残さない。会話単位で読み、巻き戻しを反映してから絞る。
  app.post<{ Params: { id: string }; Body: { q?: string; kind?: string; since?: number; archived?: boolean } }>(
    '/api/sessions/:id/search', async req => {
      const s = manager.get(req.params.id);
      const b = req.body;
      if (!findAllowedFolder(config, s.cwd, s.agent)) throw new HttpError(403, '登録外のプロジェクトです');
      if (typeof b?.q !== 'string' || !b.q.trim() || b.q.length > 128) throw new HttpError(400, '検索語は1〜128文字です');
      if (s.archived && b.archived !== true) return [];
      const needle = b.q.trim().normalize('NFKC').toLowerCase();
      const hits: { at: string; seq: number; path?: string; preview: string }[] = [];
      const paths = new Set<string>();
      for (const e of effectiveEvents(manager.storage.searchable(s.id)).reverse()) {
        if (b.since && Date.parse(e.at) < b.since) continue;
        if (e.type === 'message' && b.kind !== 'file' && !e.parentToolId) {
          const i = e.text.normalize('NFKC').toLowerCase().indexOf(needle);
          if (i >= 0) hits.push({ at: e.at, seq: e.seq, preview: e.text.slice(Math.max(0, i - 48), i + 160) });
        } else if (e.type === 'tool' && b.kind !== 'message') {
          for (const path of e.paths ?? []) {
            if (!paths.has(path) && path.normalize('NFKC').toLowerCase().includes(needle)) {
              paths.add(path);
              hits.push({ at: e.at, seq: e.seq, path, preview: path });
              if (hits.length >= 31) break;
            }
          }
        }
        if (hits.length >= 31) break;
      }
      return hits;
    },
  );

  app.get('/api/phone-connection', async req => {
    if (req.caller?.kind !== 'user') throw new HttpError(403, '画面から確認してください');
    return phoneConnection(config.port);
  });
  app.get('/api/info', async (req) => {
    if (!isRestricted(req)) return info(req);
    // 配信確認に必要な項目だけ返す。AI には現在のプロジェクトの編集対象も添える。
    const id = callerSession(req);
    const own = id && manager.get(id);
    return {
      hubCommit: opts.hubCommit, protocolVersion: PROTOCOL_VERSION, webBuild: webBuild(),
      liveUpdate: opts.liveUpdate && { version: opts.liveUpdate.version, remaining: opts.liveUpdate.remaining() },
      folders: own ? config.folders.filter(f => f.path === own.cwd && f.agent === own.agent)
        .map(({ path, agent, tags, viewerUrl }) => ({ path, agent, tags, viewerUrl })) : [],
    };
  });
  // ブラウザで起きたエラーと表示の速さ（packages/web/src/lib/clientLog.ts）。夜の自動作業が集計する
  app.post('/api/client-log', async (req, reply) => {
    const accepted = hubLog?.client(req.body, header(req.headers['user-agent'])) ?? false;
    return reply.code(accepted ? 204 : 202).send();
  });
  app.get('/api/guide', async (_req, reply) => reply.type('text/plain; charset=utf-8').send(operationGuide()));
  // brief=1 は、AI がメッセージの宛先を探すための短い一覧（アーカイブしていないものだけ。hub-guide.ts）
  app.get<{ Querystring: { brief?: string; here?: string; active?: string; id?: string; limit?: string } }>('/api/sessions', async (req) => {
    const list = manager.list();
    if (req.caller?.kind === 'local') {
      // 更新待ち判定と作業ツリーの保護に使用する。
      return list.map(({ status, cwd }) => ({ status, cwd }));
    }
    if (!req.query.brief) return isRestricted(req) ? [manager.get(callerSession(req)!)] : list;
    const { here, active, id, limit } = req.query;
    const me = callerSession(req);
    if ((here !== undefined && here !== '1') || (active !== undefined && active !== '1')) throw new HttpError(400, 'here と active は 1 を指定してください');
    if (here && !me) throw new HttpError(403, 'here はセッションからのみ指定できます');
    const self = me ? manager.get(me) : undefined;
    const machine = self && findAllowedFolder(config, self.cwd, self.agent)?.machine;
    if (limit !== undefined && !/^(?:[1-9]\d?|100)$/.test(limit)) throw new HttpError(400, 'limit は1〜100です');
    return list
      .filter((s) => !s.archived)
      .filter(s => (!self || (!s.projectClosed && s.id !== self.id &&
        (!here || (s.cwd === self.cwd && findAllowedFolder(config, s.cwd, s.agent)?.machine === machine)))) && (!id || s.id === id) &&
        (!active || ['starting', 'running', 'waiting_input', 'waiting_approval'].includes(s.status)))
      .slice(0, limit ? Number(limit) : undefined)
      .map((s) => ({ id: s.id, title: s.title, agent: s.agent, project: s.folderName, cwd: s.cwd, status: s.status }));
  });

  // プロジェクトの作成（ルートフォルダ projectRoots の下だけ。作ったものは設定ファイルの folders に書き足す）
  app.get<{ Querystring: { path?: string; machine?: string } }>('/api/fs/dirs', async (req) =>
    listDirs(config, req.query.path || undefined, targetOf(projectDeps, req.query.machine)),
  );
  // SSH のマシン（docs/architecture.md の 6.2）。一覧と接続状態、追加・変更（同じ id なら置き換え）、削除
  app.get('/api/machines', async () => opts.machines?.status() ?? []);
  app.post('/api/machines', async (req) => saveMachine(machineDeps, req.body));
  app.delete<{ Params: { id: string } }>('/api/machines/:id', async (req) => {
    await deleteMachine(machineDeps, req.params.id);
    return { ok: true };
  });
  app.post('/api/projects/aidb', async req => {
    if (req.tailscaleUser && !config.personalOnly) throw new HttpError(403, '従来の共有設定では PC 本体から AIDB を準備してください');
    const result = await prepareDb(config, opts.configPath, (req.body ?? {}) as {path?: string; template?: string});
    opts.aidb?.sync();
    manager.notifyConfigChanged();
    return result;
  });
  // セッションとローカルプログラムからは全て不可（auth.ts の許可リスト外）。
  app.post<{ Body: Parameters<typeof archiveProject>[2] }>('/api/projects/archive', (req) => archiveProject(projectDeps, manager, req.body));
  app.post<{ Body: Parameters<typeof previewProject>[1] }>('/api/projects/delete-preview', (req) => previewProject(projectDeps, req.body));
  app.post<{ Body: Parameters<typeof trashProject>[2] }>('/api/projects/trash', (req) => trashProject(projectDeps, manager, req.body));
  app.post<{ Body: { id: string } }>('/api/projects/restore', (req) => restoreProject(projectDeps, req.body?.id));
  app.post('/api/projects', async (req) => createProject(projectDeps, (req.body ?? {}) as Partial<CreateProjectRequest>));
  // プロジェクトの並び順（設定ファイルの folders の順）。登録済みのプロジェクトをすべて、新しい順で受け取る
  app.put('/api/projects/order', async (req) => reorderProjects(projectDeps, (req.body as Partial<ReorderProjectsRequest> | undefined)?.projects));
  // プロジェクトの設定の変更（UpdateProjectRequest）
  // セッションの AI・このPCのプログラムは、# の候補（tags）とビュワーの URL（viewerUrl）だけ（hub-guide.ts）
  app.patch('/api/projects', async (req) => {
    if (isRestricted(req) && req.body && typeof req.body === 'object') {
      const extra = Object.keys(req.body).filter((k) => !RESTRICTED_PROJECT_KEYS.has(k));
      if (extra.length > 0) throw new HttpError(403, `AI からは tags と viewerUrl だけを変えられます（${extra.join(', ')} は画面から変えてください）`);
    }
    if (req.body && typeof req.body === 'object' && 'workspace' in req.body && req.caller?.kind !== 'user') {
      throw new HttpError(403, '追加フォルダは設定画面で変更してください');
    }
    return updateProject(projectDeps, req.body);
  });
  // AI ごとの既定のモデルとエフォート（設定ファイルの agentDefaults。UpdateAgentDefaultsRequest）
  app.patch('/api/agent-defaults', async (req) => updateAgentDefaults(projectDeps, req.body));
  // Hub のPCに直接出すデスクトップ通知（設定ファイルの desktopNotify。UpdateNotifyRequest）と、その試し
  app.get<{ Querystring: { path: string } }>('/api/workspace-repositories', async req => {
    if (isRestricted(req)) throw new HttpError(403, '画面から確認してください');
    const { path } = req.query;
    const folder = typeof path === 'string' && findAllowedFolder(config, path, 'codex');
    if (!folder || !folder.workspace?.length) throw new HttpError(404, 'ワークスペースが見つかりません');
    return workspaceRepositories(folder, targetOf(projectDeps, folder.machine));
  });
  app.get<{ Querystring: {path: string; agent: string} }>('/api/project-scope', async req => {
    const { path, agent } = req.query;
    if (isRestricted(req) || typeof path !== 'string' || !isAgentKind(agent)) throw new HttpError(403, '画面から確認してください');
    const folder = findAllowedFolder(config, path, agent);
    if (!folder || folder.archived) throw new HttpError(404, 'プロジェクトが見つかりません');
    return { scope: await manager.projectScope(folder) };
  });
  // プロジェクトの指示は指定のファイルだけを、既存のファイル境界内で表示する。
  app.get<{ Querystring: {path: string; agent: string} }>('/api/project-notes', async req => {
    const {path,agent} = req.query;
    if (isRestricted(req) || typeof path !== 'string' || !isAgentKind(agent)) throw new HttpError(403,'画面から確認してください');
    const folder = findAllowedFolder(config,path,agent);
    if (!folder || folder.archived) throw new HttpError(404,'プロジェクトが見つかりません');
    const notes: {name:string; text:string; truncated:boolean}[] = [];
    for (const name of ['AGENTS.md','CLAUDE.md']) {
      try {
        const f = await resolveProjectFile(folder.path,name,[],folder.machine ? machineFs(folder.machine) : undefined);
        const text = f.size ? (await f.fs.read(f.real,0,Math.min(f.size,65536)-1)).toString('utf8') : '';
        notes.push({name,text,truncated:f.size > 65536});
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
    }
    return notes;
  });

  app.patch('/api/notify', async (req) => ({ desktop: await updateDesktopNotify(projectDeps, req.body) }));
  app.post('/api/notify/test-desktop', async () => {
    if (!opts.desktop?.available || !opts.notifier) throw new HttpError(503, 'このPCではデスクトップ通知を出せません（Hub が Windows で動いているときだけ使えます）');
    const ok = await opts.desktop.show({ title: 'AgentPWA の通知の試し', body: 'Hub のPCに Windows の通知が届きます', url: opts.notifier.toastUrl('/'), tag: 'agentpwa-test' });
    if (!ok) throw new HttpError(502, 'Windows の通知を出せませんでした（Hub のログを見てください）');
    return { ok: true };
  });

  // 画面から登録できるのは固定のコマンドのみ。独自プログラムは PC の設定で明示する。
  app.post('/api/agents/acp', async req => {
    if (req.tailscaleUser || req.caller?.kind !== 'user' || req.headers['sec-fetch-site'] !== 'same-origin') {
      throw new HttpError(403, 'この PC の画面から操作してください');
    }
    const selected = preset((req.body as { name?: unknown } | undefined)?.name);
    if (!selected) throw new HttpError(400, 'ACP の候補を選んでください');
    let updated: typeof config.acpAgents;
    await editConfig(opts.configPath, raw => {
      const profiles = parseAcpProfiles(raw.acpAgents);
      if (profiles.some(p => p.name.toLowerCase() === selected.name.toLowerCase())) throw new HttpError(409, '登録済みです');
      if (profiles.length >= 32) throw new HttpError(400, '登録数の上限です');
      raw.acpAgents = [...((raw.acpAgents ?? []) as unknown[]), selected.name];
      updated = [...profiles, selected];
      return true;
    });
    config.acpAgents = updated;
    manager.notifyConfigChanged();
    return { agent: acpId(selected) };
  });

  // アクセスの許可（設定ファイルの allowedUsers）。許可待ちは、許可されていないユーザーが開こうとしたときに覚える
  app.post('/api/access/personal', async req => {
    if (req.tailscaleUser || isRestricted(req)) throw new HttpError(403, 'この PC の画面から操作してください');
    const ts = await tailscaleStatus();
    if (!ts?.running || !ts.login) throw new HttpError(409, 'この PC の Tailscale ログインを確認できません');
    return enablePersonal(accessDeps, req.body, ts.login);
  });
  app.post('/api/access/allow', async (req) => allowUser(accessDeps, req.body));
  app.post('/api/access/revoke', async (req) => revokeUser(accessDeps, req.body, req.tailscaleUser));
  app.post('/api/access/dismiss', async (req) => dismissUser(accessDeps, req.body));

  app.post('/api/sessions', async (req) => {
    const b = (req.body ?? {}) as Partial<CreateSessionRequest>;
    // AI がセッションの中から作るときは、作成元のセッションを X-AgentPWA-Session（と合言葉）で渡す（docs/architecture.md の 6.8）
    const parent = callerSession(req);
    if (b.agent !== undefined && !isAgentKind(b.agent)) throw new HttpError(400, 'agent が正しくありません');
    if (typeof b.cwd !== 'string' && !(parent && b.cwd === undefined)) throw new HttpError(400, 'フォルダを指定してください');
    // 省略時はプロジェクトの既定のモード。full_auto の可否は SessionManager が確かめる
    if (b.permissionMode !== undefined && !isMode(b.permissionMode)) throw new HttpError(400, '権限モードが正しくありません');
    if (b.effort !== undefined && !isEffort(b.effort)) throw new HttpError(400, 'エフォートが正しくありません');
    let job: string | undefined;
    if (b.job !== undefined) {
      if (isRestricted(req)) throw new HttpError(400, '案件を確認してください');
      job = await manager.resolveJob(b.cwd!, b.agent, b.job);
    }
    return manager.create({
      job,
      background: !isRestricted(req) && b.background === true,
      agent: b.agent,
      cwd: b.cwd ?? '',
      model: typeof b.model === 'string' ? b.model : undefined,
      effort: b.effort,
      permissionMode: b.permissionMode,
      prompt: typeof b.prompt === 'string' ? b.prompt : undefined,
      title: typeof b.title === 'string' ? b.title : undefined,
    }, parent, { localProgram: req.caller?.kind === 'local' });
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req) => manager.get(req.params.id));

  // 空のセッション（何も書き込まれていない）なら消す。Web がペインを閉じたとき・別のセッションに切り替えたときに呼ぶ
  app.post<{ Params: { id: string } }>('/api/sessions/:id/discard', async (req) => ({ removed: await manager.discardIfEmpty(req.params.id) }));

  // 名前の変更、アーカイブ・解除、ピン止め、未読・既読、あとで返信（アーカイブするときは、動いているセッションを先に止める）
  app.patch<{ Params: { id: string }; Body: UpdateSessionRequest }>('/api/sessions/:id', async (req) => {
    const b = req.body ?? {};
    return manager.update(req.params.id, {
      title: typeof b.title === 'string' ? b.title : undefined,
      archived: typeof b.archived === 'boolean' ? b.archived : undefined,
      scopeDismissed: !isRestricted(req) ? b.scopeDismissed : undefined,
      muteUntil: typeof b.muteUntil === 'number' && Number.isSafeInteger(b.muteUntil) && b.muteUntil >= 0 ? b.muteUntil : undefined,
      pinned: typeof b.pinned === 'boolean' ? b.pinned : undefined,
      unread: typeof b.unread === 'boolean' ? b.unread : undefined,
      later: typeof b.later === 'boolean' ? b.later : undefined,
    });
  });

  // 削除は1件ずつ（一括削除は作らない）。エージェント側の履歴を消せなかったときは historyError を返す
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req) => manager.remove(req.params.id));

  // 1回に返すのは limit 件（省略時と上限は EVENTS_PAGE = 5000）まで。limit 件ちょうど返ったら、最後の seq を after にして続きを取る
  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string; before?: string; preview?: string } }>('/api/sessions/:id/events', async (req) => {
    const events = manager.events(req.params.id, Number(req.query.after ?? 0) || 0, req.query.limit === undefined ? undefined : Number(req.query.limit),
      req.query.before === undefined ? undefined : Number(req.query.before));
    return req.query.preview === '1' ? events.map(preview) : events;
  });

  app.get<{ Params: { id: string; seq: string } }>('/api/sessions/:id/tools/:seq', async (req) => {
    const seq = Number(req.params.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new HttpError(400, '履歴の位置が不正です');
    const [ev] = manager.events(req.params.id, seq - 1, 1);
    if (ev?.seq !== seq || ev.type !== 'tool') throw new HttpError(404, 'ツールの履歴がありません');
    return { summary: ev.summary, output: ev.output };
  });

  // 履歴の JSON に本体を載せず、画面内の画像だけを遅延読み込みする。
  app.get<{ Params: { id: string; imageId: string }; Querystring: { thumb?: string } }>('/api/sessions/:id/images/:imageId', async (req, reply) => {
    // この PC の img 要素からの GET には Origin が付かない。
    if (req.caller?.kind !== 'user' && !(req.caller?.kind === 'local' && req.headers['sec-fetch-site'] === 'same-origin')) {
      throw new HttpError(403, '画面から確認してください');
    }
    const read = () => manager.storage.chatImage(req.params.id, req.params.imageId);
    reply.header('cache-control', 'private, no-store')
      .header('cross-origin-resource-policy', 'same-origin').header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    if (req.query.thumb === '1') {
      const data = await thumbnail(read);
      return data ? reply.type('image/webp').send(data) : reply.code(204).send();
    }
    const image = read();
    if (!image) throw new HttpError(404, '添付画像がありません');
    return reply.type(image.mime).send(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength));
  });

  // 成果物は一覧を開いたときだけ履歴から復元する。読み取りやプレビューの権限は通常のファイルと同じ。
  // メニューを開くたびに長い履歴を読み直さない。紐づけと DB の設定は常に最新を使う。
  const outputCache = new Map<string, {seq: number; db?: string; roots: string; items: ReturnType<typeof collectOutputs>}>();
  async function outputs(s: SessionSummary, db = opts.refs?.dbOf(s.cwd)) {
    let entry = outputCache.get(s.id);
    const roots = findAllowedFolder(config, s.cwd, s.agent)?.workspace?.map(w => w.path) ?? [];
    const key = JSON.stringify(roots);
    if (!entry || entry.seq !== s.lastSeq || entry.db !== db || entry.roots !== key) {
      entry = {seq: s.lastSeq, db, roots: key, items: collectOutputs(s.cwd, manager.storage.searchable(s.id), db, roots)};
      outputCache.set(s.id, entry);
      if (outputCache.size > 64) outputCache.delete(outputCache.keys().next().value!);
    }
    if (!db || !opts.refs) return entry.items;
    const schema = entry.items.some(o => o.todo) ? await opts.refs.describe(db).catch(() => null) : null;
    const prefixes = new Set(schema?.collections.filter(c => c.workflow || c.name === 'todo').map(c => c.prefix));
    const links = manager.storage.outputLinks(s.id, db);
    return entry.items.map(o => {
      const inferred = o.todo && prefixes.has(o.todo.split('-')[0]) ? o.todo : undefined;
      return {...o, todo: (links.get(o.path) ?? inferred) || undefined};
    });
  }
  app.get<{ Params: { id: string } }>('/api/sessions/:id/outputs', async req => outputs(manager.get(req.params.id)));
  app.post<{ Params: { id: string }; Body: { path: string; todo: string; db: string } }>('/api/sessions/:id/outputs', async req => {
    const s = manager.get(req.params.id);
    const { path: file, todo, db } = req.body ?? {};
    if (!opts.aidb || !opts.refs || !db || opts.refs.dbOf(s.cwd) !== db || s.projectClosed ||
        typeof todo !== 'string' || (todo && !/^[a-z0-9]+-[a-z0-9]+$/i.test(todo)) || !file) throw new HttpError(400, '成果物の登録先を確認してください');
    if (todo) {
      const schema = await opts.refs.describe(db);
      const coll = schema?.collections.find(c => c.prefix === todo.split('-')[0]);
      if (!coll || (!coll.workflow && coll.name !== 'todo') || (await opts.aidb.call(db,'GET','r/' + todo)).status !== 200)
        throw new HttpError(400, '指定されたTodoが見つかりません');
    }
    const output = (await outputs(manager.get(s.id), db)).find(o => o.path === file);
    if (!output) throw new HttpError(404, '成果物が見つかりません');
    manager.storage.linkOutput(s.id, db, file, todo);
    opts.refs.emit('refs', db, [todo, output.todo ?? ''].filter(Boolean));
    return {ok: true};
  });
  app.get<{ Params: { id: string; token: string } }>('/api/sessions/:id/receipt/:token', async req => {
    manager.get(req.params.id);
    return { state: manager.storage.receipt(req.params.id, req.params.token) };
  });

  app.post<{ Params: { id: string; token: string } }>('/api/sessions/:id/receipt/:token/cancel', async req => {
    if (isRestricted(req)) throw new HttpError(403, '送信の取り消しは画面から操作してください');
    const { id, token } = req.params;
    if (!/^[a-z0-9-]{20,64}$/i.test(token)) throw new HttpError(400, '送信IDが不正です');
    manager.get(id);
    return { state: manager.storage.cancelDelivery(id, token) };
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/jobs', async (req) => {
    const s = manager.get(req.params.id);
    return manager.projectJobs(s.cwd, s.agent);
  });

  app.post<{ Params: { id: string }; Body: { job?: unknown } }>('/api/sessions/:id/job', { bodyLimit: 1024 }, async (req) => {
    if (isRestricted(req) && callerSession(req) !== req.params.id) throw new HttpError(403, '自分の会話にだけ案件を設定できます');
    return manager.registerJob(req.params.id, req.body?.job);
  });

  app.post<{ Params: { id: string }; Body: { title?: unknown } }>('/api/sessions/:id/auto-title', { bodyLimit: 1024 }, async (req) => {
    if (callerSession(req) !== req.params.id) throw new HttpError(403, '自分のセッションにだけタイトルを登録できます');
    return { registered: await manager.registerTitle(req.params.id, req.body?.title) };
  });
  app.post<{ Params: { id: string } }>('/api/sessions/:id/resume', async (req) => manager.resume(req.params.id));
  app.post<{ Params: { id: string } }>('/api/sessions/:id/stop', async (req) => manager.stop(req.params.id));
  app.post<{ Params: { id: string }; Body: { seq?: number } }>('/api/sessions/:id/read', async (req) =>
    manager.read(req.params.id, typeof req.body?.seq === 'number' ? req.body.seq : undefined),
  );
  // 添付ファイル（base64）を含められるよう、この API だけ本文の上限を上げる
  app.post<{ Params: { id: string } }>('/api/sessions/:id/action', { bodyLimit: ACTION_BODY_LIMIT }, async (req) => {
    // AI が別のセッションから送ったときは、送り元を X-AgentPWA-Session で渡す（セッション間のメッセージ、v13）。
    // セッションの AI と名乗らないこのPCのプログラムは send だけ（許可の承認・権限モードの変更などはユーザーだけ）
    const body = req.body as { type?: unknown; text?: unknown; topic?: unknown; attachments?: unknown };
    if (body?.type === 'handoff') {
      const sender = callerSession(req);
      if (!sender) throw new HttpError(403, '申し送りはセッションからだけ受け付けます');
      if (body.attachments !== undefined || typeof body.topic !== 'string' || typeof body.text !== 'string') {
        throw new HttpError(400, '添付なしで話題は1行40字、本文は2行200字以内で指定してください');
      }
      manager.handoff(req.params.id, sender, body.topic, body.text);
      return { ok: true, queued: true };
    }
    const action = parseAction(req.body);
    if (isRestricted(req) && action.type !== 'send') throw new HttpError(403, 'AI・このPCのプログラムからは send だけを送れます（承認・回答・権限モードの変更などは AgentPWA の画面から）');
    if (action.type === 'approve' && action.decision === 'allow_prefix' &&
        !manager.get(req.params.id).pendingApprovals.some(a => a.requestId === action.requestId && a.prefixRule?.length && a.choices.includes('allow_prefix'))) {
      throw new HttpError(400, 'この要求には継続許可の候補がありません');
    }
    if (action.type === 'approve' && (action.requestId.startsWith('delegation:') || 'remember' in body)) {
      return approveDelegation(req, req.params.id, action);
    }
    const token = (req.body as {sendId?: unknown}).sendId;
    if (token !== undefined && !isRestricted(req) && action.type === 'send') {
      if (typeof token !== 'string' || !/^[a-z0-9-]{20,64}$/i.test(token)) throw new HttpError(400,'送信IDが不正です');
      const id = req.params.id;
      manager.get(id);
      const state = await manager.storage.deliverOnce(id, token, beginDispatch => manager.action(id, action, undefined, { beginDispatch }));
      return {ok: state === 'accepted', state};
    }
    await manager.action(req.params.id, action, callerSession(req), { localProgram: req.caller?.kind === 'local' });
    return { ok: true };
  });
  // フォーク（v11）: messageId（ユーザーの発言）のターンの終わりまでを引き継ぐ新しいセッションを作る
  app.post<{ Params: { id: string } }>('/api/sessions/:id/fork', async (req) => {
    const messageId = (req.body as { messageId?: unknown } | undefined)?.messageId;
    if (typeof messageId !== 'string' || !messageId) throw new HttpError(400, 'messageId を指定してください');
    return manager.fork(req.params.id, messageId);
  });
  // AI で選べるモデルの一覧（v17）。Driver が対応していなければ null（Web は固定の一覧を出す）
  app.get<{ Params: { agent: string } }>('/api/agents/:agent/models', async (req): Promise<ModelInfo[] | null> => {
    const agent = req.params.agent as AgentKind;
    if (!isAgentKind(agent)) throw new HttpError(404, `AI ${req.params.agent} はありません`);
    return manager.models(agent);
  });
  // 入力欄のスラッシュコマンドの補完
  app.get<{ Params: { id: string } }>('/api/sessions/:id/commands', async (req): Promise<SlashCommand[]> => manager.commands(req.params.id));
  // 入力欄の @ の候補（プロジェクトに結び付いた aidb の DB のレコードと、作業フォルダの下のファイルとフォルダ）
  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/sessions/:id/mentions', async (req): Promise<MentionItem[]> => {
    const s = manager.get(req.params.id);
    if (s.projectClosed) return [];
    const q = String(req.query.q ?? '');
    // パスの形（/ を含む）で打っているときは、レコードは出さない
    const records = opts.refs && !/[\\/]/.test(q) ? opts.refs.mentions(s.cwd, q) : Promise.resolve([] as MentionItem[]);
    // SSH のマシンのプロジェクトでは、いまはファイルの候補を出さない
    const folder = findAllowedFolder(config, s.cwd, s.agent);
    const files = (async () => {
      if (folder?.machine) return [];
      if (!folder?.workspace?.length) return filterMentions(await listMentions(s.cwd), q);
      await validateWorkspace(folder, targetOf(projectDeps, folder.machine));
      const groups = await Promise.all([folder, ...folder.workspace].map(async root => {
        const prefix = root === folder ? '' : root.path.replace(/\\/g, '/') + '/';
        const items = await listMentions(root.path);
        const query = q.startsWith(prefix) ? q.slice(prefix.length) : q;
        return filterMentions(items, query).map(it => ({ ...it, path: prefix + it.path }));
      }));
      // 先頭のフォルダだけで候補が埋まらないよう順に取り出す。
      const result: MentionItem[] = [];
      for (let i = 0; i < 50 && result.length < 50; i++) {
        for (const group of groups) if (group[i]) result.push(group[i]);
      }
      return result.slice(0, 50);
    })();
    const [r, f] = await Promise.all([records, files]);
    return [...r, ...f];
  });

  // ファイルビュワー（docs/architecture.md の 5.1、6.7）。プロジェクトのフォルダと、Google ドライブなど追加のフォルダの下のファイルだけ
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/sessions/:id/file-info', async (req): Promise<FileInfo> => {
    const s = manager.get(req.params.id);
    return toInfo(await sessionFile(s, req.query.path ?? ''));
  });

  // ファイルのリンクの「エクスプローラーで表示」（docs/architecture.md の 5.1）。Hub の PC のファイルマネージャーで、そのファイルを選んで開く。
  // SSH 先のマシンのプロジェクトは扱わない。プロジェクトの外のファイル・フォルダも開ける（中身は返さない）
  app.post<{ Params: { id: string } }>('/api/sessions/:id/reveal', async (req) => {
    const s = manager.get(req.params.id);
    if (s.projectClosed === 'removed') throw new HttpError(409, '登録がないプロジェクトです');
    if (findAllowedFolder(config, s.cwd, s.agent)?.machine) throw new HttpError(400, 'SSH 先のマシンのファイルは、エクスプローラーで開けません');
    if (!opts.reveal && !revealKind()) throw new HttpError(501, 'この PC ではファイルマネージャーを開けません');
    const b = (req.body ?? {}) as { path?: unknown };
    const r = await resolveRevealPath(s.cwd, typeof b.path === 'string' ? b.path : '');
    (opts.reveal ?? revealWithFileManager)(r.real, r.dir);
    return { ok: true };
  });

  // AI がセッションのビュワーのペインに URL・ファイルを開かせる（docs/architecture.md の 5.1「URL を開く」）。
  // つながっている画面へ WebSocket の view で配る（iPad / Web はペインで開き、iPhone はそのセッションを見ているときだけ開く）
  app.post<{ Params: { id: string } }>('/api/sessions/:id/view', async (req): Promise<ViewResponse> => {
    const s = manager.get(req.params.id);
    if (s.archived) throw new HttpError(409, 'アーカイブしたセッションには開けません');
    const b = (req.body ?? {}) as { url?: unknown; path?: unknown };
    let m: ServerMessage;
    if (typeof b.url === 'string' && b.path === undefined) {
      m = { type: 'view', sessionId: s.id, url: parseViewUrl(b.url) };
    } else if (typeof b.path === 'string' && b.url === undefined) {
      // ビュワーで開けるファイルか、ここで確かめる（無い・プロジェクトの外なら 404 / 403）
      m = { type: 'view', sessionId: s.id, path: toInfo(await sessionFile(s, b.path)).path };
    } else {
      throw new HttpError(400, 'url（http(s) の URL）か path（プロジェクトのファイル）のどちらか1つを指定してください');
    }
    views.emit('view', m);
    const current = webBuild();
    const outdated = current ? [...viewBuilds.values()].filter((b) => b !== current).length : 0;
    return { ok: true, screens: views.listenerCount('view'), outdated };
  });

  // ビュワーで開いた HTML が残すデータ（docs/architecture.md の 5.1「HTML の保存」）。HTML のファイルごとに、セッションをまたいで残す
  app.get<{ Params: { id: string }; Querystring: { path?: string; key?: string } }>('/api/sessions/:id/viewer-store', async (req): Promise<ViewerStoreValue> => {
    const s = manager.get(req.params.id);
    const f = await sessionFile(s, req.query.path ?? '');
    return readViewerValue(manager.storage, f, req.query.key);
  });
  app.put<{ Params: { id: string }; Body: { path?: unknown; key?: unknown; value?: unknown } }>(
    '/api/sessions/:id/viewer-store',
    { bodyLimit: MAX_VIEWER_VALUE * 4 + 100_000 },
    async (req): Promise<ViewerStoreValue> => {
      const s = manager.get(req.params.id);
      const b = req.body ?? {};
      const f = await sessionFile(s, typeof b.path === 'string' ? b.path : '');
      return writeViewerValue(manager.storage, f, b.key, b.value === undefined ? null : b.value);
    },
  );

  // aidb の Todo のペインで開くプロジェクトの HTML（docs/architecture.md の 5.2「プロジェクトの HTML」）。
  // DB を結び付けたプロジェクトのフォルダ（と Google ドライブなど追加のフォルダ）の下だけ。ビュワーと同じく sandbox の CSP を付ける
  app.get<{ Params: { db: string; '*': string } }>('/aidb-files/:db/*', async (req, reply) => {
    const base = opts.aidb?.linkPath(req.params.db);
    if (!base) throw new HttpError(404, 'プロジェクトに結び付いた DB ではありません');
    const f = await resolveProjectFile(base, req.params['*'] ?? '', extraViewerRoots(config));
    reply.headers(fileHeaders(f));
    reply.header('content-length', f.size);
    return reply.send(f.fs.stream(f.real, f.size));
  });

  // HTML の中の相対パス（img/a.png など）がそのまま解決できるように、クエリではなくパスで指定する
  // ?download=1 を付けると、元のファイルを元のファイル名のまま保存させる（ビュワーの「ダウンロード」）
  app.get<{ Params: { id: string; '*': string }; Querystring: { download?: string } }>('/files/:id/*', async (req, reply) => {
    const s = manager.get(req.params.id);
    const f = await sessionFile(s, req.params['*'] ?? '');
    reply.headers(fileHeaders(f));
    if (req.query.download !== undefined) reply.header('content-disposition', downloadDisposition(f));
    reply.header('accept-ranges', 'bytes');
    // iPhone / iPad の Safari は、動画を Range で読めないと再生しない
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && f.size > 0 && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : f.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : f.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, f.size - 1);
      if (start > end) {
        reply.code(416).header('content-range', `bytes */${f.size}`);
        return reply.send();
      }
      reply.code(206).header('content-range', `bytes ${start}-${end}/${f.size}`).header('content-length', end - start + 1);
      return reply.send(f.fs.stream(f.real, f.size, start, end));
    }
    reply.header('content-length', f.size);
    return reply.send(f.fs.stream(f.real, f.size));
  });

  // aidb の Todo（docs/architecture.md の 5.2）。プロジェクトに結び付いた DB の、決まったパスだけを aidb サーバーへ中継する。
  // トークンは Hub が付ける（ブラウザには出さない）。書けるかどうかは aidb が判定する。応答は aidb のものをそのまま返す
  for (const method of ['GET', 'POST', 'PATCH'] as const) {
    app.route<{ Params: { db: string; '*': string }; Querystring: Record<string, unknown> }>({
      method,
      url: '/api/aidb/:db/*',
      handler: async (req, reply) => {
        if (!opts.aidb) return reply.code(503).send({ error: { code: 'aidb_disabled', message: 'aidb の Todo は使えません' } });
        const sub = req.params['*'] ?? '';
        const r = await opts.aidb.relay(req.params.db, method, sub, req.query ?? {}, req.body);
        // どの形の要求が多いか・どれが 4xx になるかを数える（ID・フィルターの値は入れない）
        hubLog?.count(`aidb ${method} ${aidbPathShape(sub)} ${r.status}`);
        return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
      },
    });
  }

  // Web Push（docs/architecture.md の 5.3）。公開鍵とこの端末が登録済みか、登録・解除、試しの通知
  const pushOff = () => new HttpError(503, 'Web Push は使えません');
  app.get<{ Querystring: { endpoint?: string } }>('/api/push', async (req) => {
    if (!opts.push) throw pushOff();
    return { publicKey: opts.push.publicKey, subscribed: req.query.endpoint ? opts.push.has(req.query.endpoint) : false, devices: opts.push.list().length };
  });
  app.post<{ Body: { subscription?: unknown; rules?: unknown; events?: unknown } }>('/api/push/subscribe', async (req) => {
    if (!opts.push) throw pushOff();
    const sub = checkSubscription(req.body?.subscription);
    if (typeof sub === 'string') throw new HttpError(400, sub);
    const events = req.body?.events === undefined ? undefined : normalizeNoticeKinds(req.body.events, 'events');
    if (typeof events === 'string') throw new HttpError(400, events);
    // VAPID の sub には PWA のオリジンを使う（メールアドレスは送らない）
    const host = header(req.headers['x-forwarded-host']) ?? header(req.headers.host) ?? '127.0.0.1';
    const origin = header(req.headers.origin) ?? `https://${host}`;
    const ua = header(req.headers['user-agent']) ?? '';
    const label = /iPhone/.test(ua) ? 'iPhone' : /iPad|Macintosh.*Mobile/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'ブラウザ';
    opts.push.subscribe({ subscription: sub, rules: readRules(req.body.rules), origin: /^https:\/\//.test(origin) ? origin : `https://${host}`, user: req.tailscaleUser, label, createdAt: new Date().toISOString(), ...(events ? { events } : {}) });
    return { ok: true };
  });
  // この端末に届ける通知の種類を変える
  app.post<{ Body: { endpoint?: unknown; rules?: unknown; events?: unknown } }>('/api/push/events', async (req) => {
    if (!opts.push) throw pushOff();
    if (typeof req.body?.endpoint !== 'string') throw new HttpError(400, 'endpoint を指定してください');
    const events = normalizeNoticeKinds(req.body.events, 'events');
    if (typeof events === 'string') throw new HttpError(400, events);
    if (!opts.push.setEvents(req.body.endpoint, events, req.body.rules === undefined ? undefined : readRules(req.body.rules))) throw new HttpError(404, 'この端末は通知に登録されていません');
    return { ok: true };
  });
  app.post<{ Body: { endpoint?: unknown } }>('/api/push/unsubscribe', async (req) => {
    if (!opts.push) throw pushOff();
    if (typeof req.body?.endpoint !== 'string') throw new HttpError(400, 'endpoint を指定してください');
    return { ok: opts.push.unsubscribe(req.body.endpoint) };
  });
  app.post<{ Body: { endpoint?: unknown } }>('/api/push/test', async (req) => {
    if (!opts.push) throw pushOff();
    const rec = opts.push.list().find((s) => s.subscription.endpoint === req.body?.endpoint);
    if (!rec) throw new HttpError(404, 'この端末は通知に登録されていません');
    const r = await opts.push.sendTo(rec, { title: 'AgentPWA の通知の試し', body: 'この端末に通知が届きます', url: '/', tag: 'agentpwa-test' }, { ttl: 60 });
    if (!r.ok) throw new HttpError(502, `通知を送れませんでした（${r.status || '接続できません'}）`);
    return { ok: true };
  });

  // aidb のレコードを入力欄の @ID で参照したセッション（Todo の詳細の「セッション」の欄）。消したセッションは出さない
  app.get<{ Params: { db: string; id: string } }>('/api/aidb-refs/:db/:id', async (req, reply) => {
    if (!opts.aidb || !opts.refs) return reply.code(503).send({ error: { code: 'aidb_disabled', message: 'aidb の Todo は使えません' } });
    if (!opts.aidb.isLinked(req.params.db)) return reply.code(404).send({ error: { code: 'db_not_linked', message: `プロジェクトに結び付いた DB ではありません: ${req.params.db}` } });
    const out: AidbRefSession[] = [];
    for (const r of opts.refs.sessionsOf(req.params.db, req.params.id)) {
      try {
        out.push({ session: manager.get(r.sessionId), first: r.first, at: r.at });
      } catch {
        // 消えたセッション
      }
    }
    const extra = manager.storage.linkedSessions(req.params.db, req.params.id);
    for (const sid of extra) {
      if (out.some(r => r.session.id === sid)) continue;
      const session = manager.get(sid);
      out.push({ session, first: false, at: session.updatedAt });
    }
    for (const row of out) {
      if (opts.refs.dbOf(row.session.cwd) !== req.params.db) continue;
      const linked = (await outputs(row.session, req.params.db)).filter(o => o.todo === req.params.id);
      if (linked.length) row.outputs = linked;
    }
    return { sessions: out };
  });

  // aidb の Todo の見た目の好み（列の並び・隠す列・まとめ方）。DB とコレクションごとに Hub に残し、全端末で共有する
  app.get<{ Params: { db: string; collection: string } }>('/api/aidb-prefs/:db/:collection', async (req, reply) => {
    if (!opts.aidb) return reply.code(503).send({ error: { code: 'aidb_disabled', message: 'aidb の Todo は使えません' } });
    const r = opts.aidb.readPrefs(manager.storage, req.params.db, req.params.collection);
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  });
  app.put<{ Params: { db: string; collection: string }; Body: { prefs?: unknown } }>('/api/aidb-prefs/:db/:collection', async (req, reply) => {
    if (!opts.aidb) return reply.code(503).send({ error: { code: 'aidb_disabled', message: 'aidb の Todo は使えません' } });
    const r = opts.aidb.writePrefs(manager.storage, req.params.db, req.params.collection, req.body?.prefs ?? null);
    return reply.code(r.status).send(r.body);
  });

  // WebSocket: 接続時に一覧を送り、以後はセッションの変化とイベントを流す。
  // 再接続した Web は、表示中のセッションについて /events?after=<最後の seq> で差分を取り直す。
  // セッションの変化・イベント・使用量は全部の接続へ同じものを送るので、WsBroadcaster が JSON を1回だけ作って配る
  const broadcaster = new WsBroadcaster(opts.wsDeltaFlushMs);
  const approveDelegation = registerDelegations(app, opts, projectDeps, parseAction, () => accessInfo(accessDeps),
    () => broadcaster.broadcast({ type: 'delegations_changed' }));
  const onSession = (session: SessionSummary, cause?: SessionEvent) => broadcaster.broadcast({ type: 'session', session }, cause);
  const onRemoved = (sessionId: string) => broadcaster.removed(sessionId);
  const onEvent = (event: SessionEvent) => broadcaster.event(event);
  const onUsage = (agent: AgentKind, usage: UsageInfo[]) => broadcaster.broadcast({ type: 'usage', agent, usage });
  manager.on('session', onSession);
  manager.on('removed', onRemoved);
  manager.on('event', onEvent);
  manager.on('usage', onUsage);
  app.addHook('onClose', async () => {
    manager.off('session', onSession);
    manager.off('removed', onRemoved);
    manager.off('event', onEvent);
    manager.off('usage', onUsage);
    broadcaster.close();
  });

  app.get('/ws', { websocket: true }, async (socket, req) => {
    const send = (m: ServerMessage) => {
      writeSocket(socket, JSON.stringify(m));
    };
    // サイズ制限や通信エラーは接続ごとに処理し、ほかの端末への配信を続ける。
    socket.on('error', () => socket.terminate());
    // 設定の読み直しが続いたとき（Hub 自身の書き込みと、その監視など）は、info を1回にまとめて送る
    let infoTimer: NodeJS.Timeout | null = null;
    const onConfig = () => {
      if (!checkRequest(req.headers, config).ok) {
        broadcaster.remove(socket);
        socket.close(1008, 'access revoked');
        return;
      }
      if (infoTimer) return;
      infoTimer = setTimeout(() => {
        infoTimer = null;
        void info(req).then((i) => send({ type: 'info', info: i }));
      }, 30);
    };
    manager.on('config', onConfig);
    const onAidbStatus = (dbs: AidbDbStatus[]) => send({ type: 'aidb_status', dbs });
    const onAidbChange = (db: string, change: AidbChange) => send({ type: 'aidb_change', db, change });
    const onAidbReset = (db: string) => send({ type: 'aidb_reset', db });
    const onAidbPrefs = (db: string, collection: string, prefs: AidbViewPrefs | null) => send({ type: 'aidb_prefs', db, collection, prefs });
    opts.aidb?.on('prefs', onAidbPrefs);
    opts.aidb?.on('status', onAidbStatus);
    opts.aidb?.on('change', onAidbChange);
    opts.aidb?.on('reset', onAidbReset);
    const onAidbRefs = (db: string, ids: string[]) => send({ type: 'aidb_refs', db, ids });
    opts.refs?.on('refs', onAidbRefs);
    const onNotice = (notice: Notice) => send({ type: 'notice', notice });
    opts.notifier?.on('notice', onNotice);
    views.on('view', send);
    const q = (req.query ?? {}) as { build?: unknown; traffic?: unknown; cursor?: unknown; gzip?: unknown };
    viewBuilds.set(send, typeof q.build === 'string' ? q.build.slice(0, 200) : undefined);
    // この画面を見ているか（presence）。このPCのブラウザなら、デスクトップ通知を押したときに開くオリジンも覚える
    const local = isLocalClient(header(req.headers['x-forwarded-for']), req.socket.remoteAddress);
    const wsOrigin = header(req.headers.origin);
    if (local && opts.presence && wsOrigin?.startsWith('http')) opts.presence.localOrigin = wsOrigin;
    // 応答の無い接続（スタンバイ・回線の切り替えで相手が消えたもの）は close が来ないまま残り、リスナーが溜まる。
    // ping を送り、次の ping までに pong が無ければ切る（terminate で close が走り、下でリスナーを外す）
    let alive = true;
    socket.on('pong', () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, opts.wsPingMs ?? 25_000);
    socket.on('close', () => {
      clearInterval(ping);
      if (infoTimer) clearTimeout(infoTimer);
      broadcaster.remove(socket);
      manager.off('config', onConfig);
      opts.aidb?.off('status', onAidbStatus);
      opts.aidb?.off('change', onAidbChange);
      opts.aidb?.off('reset', onAidbReset);
      opts.aidb?.off('prefs', onAidbPrefs);
      opts.refs?.off('refs', onAidbRefs);
      opts.notifier?.off('notice', onNotice);
      views.off('view', send);
      viewBuilds.delete(send);
      opts.presence?.delete(socket);
    });
    // Web からの送信は REST で受ける。WebSocket で受けるのは presence と stream だけ
    socket.on('message', (data: Buffer) => {
      markWork('WebSocket の受信');
      if (!checkRequest(req.headers, config).ok) return socket.close(1008, 'access revoked');
      let m: ClientMessage;
      try {
        m = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        return;
      }
      if (m?.type === 'stream') {
        const added = broadcaster.setStream(socket,
          Array.isArray(m.sessions) ? m.sessions.filter((s): s is string => typeof s === 'string') : [], m.details === true, m.hidden === true);
        if (added.length) {
          const latest = Object.fromEntries(added.map(id => [id, manager.lastSeq(id) ?? 0]));
          send({ type: 'stream_ready', latest });
        }
        return;
      }
      if (m?.type !== 'presence' || !opts.presence) return;
      const sessions = Array.isArray(m.sessions) ? m.sessions.filter((s): s is string => typeof s === 'string').slice(0, 100) : [];
      opts.presence.set(socket, { active: m.active === true, sessions, endpoint: typeof m.endpoint === 'string' ? m.endpoint : undefined, local });
    });
    const initial = await info(req);
    if (socket.readyState !== socket.OPEN || !checkRequest(req.headers, config).ok) return socket.close();
    // info の待ち時間中の更新も初回一覧に含める。購読開始と一覧の取得の間には await を挟まない。
    const mode = trafficMode(q.traffic, local);
    const list = manager.list();
    broadcaster.add(socket, mode, list);
    if (mode === 'normal') return send({ type: 'hello', sessions: list, info: initial, ...(q.traffic ? { mode } : {}) });
    const hello: ServerMessage = { type: 'hello', mode, info: initial, ...broadcaster.cursor.snapshot(list, q.cursor) };
    const raw = JSON.stringify(hello);
    // 初回の大きい一覧だけ独立した gzip にし、常時圧縮用の辞書は持たない。
    if (q.gzip === '1' && raw.length >= 8192 && raw.length <= 2_000_000) socket.send(gzipSync(raw, { level: 1 }));
    else writeSocket(socket, raw);
  });

  if (opts.webDist && fs.existsSync(path.join(opts.webDist, 'index.html'))) {
    // wildcard: true でリクエストのたびにファイルを探す。false だと起動時にあったファイルにしかルートができず、
    // Hub を動かしたまま Web をビルドし直すと新しい assets/*.js が index.html で返されて画面が真っ白になる。
    // 見つからないファイルは下の NotFound ハンドラーに回る。
    await app.register(fastifyStatic, { root: opts.webDist, wildcard: true, index: ['index.html'] });
    // index.html と Service Worker は毎回確かめさせる（古い版の画面を読み込み直しても古い版のままにならないように）。
    // assets/ はファイル名に中身の印が入るので、@fastify/static の既定のままでよい
    app.addHook('onSend', async (req, reply, payload) => {
      const p = req.url.split('?')[0];
      if (/^\/(api|ws|files|aidb-files)(\/|$)/.test(p)) return payload;
      const html = String(reply.getHeader('content-type') ?? '').startsWith('text/html');
      if (html || NO_CACHE_FILES.has(path.posix.basename(p))) reply.header('cache-control', 'no-cache');
      return payload;
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws') && !req.url.startsWith('/files/')) {
        reply.type('text/html').sendFile('index.html');
        return;
      }
      reply.code(404).send({ error: 'not found' });
    });
  }

  return app;
}
