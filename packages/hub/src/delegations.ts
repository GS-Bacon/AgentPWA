// 依頼・審査・実行を分離。AI に許可証を返さず、Hub が保持した内容を一度だけ適用する。
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AGENT_KINDS, isAgentKind, type DriverEvent, type UserAction } from '@agentpwa/shared';
import { assistedActions } from './api.ts';
import type { AccessInfo, Delegation, FolderEntry, ProjectTarget, SessionSummary } from './api.ts';
import { restoreDelegations, saveDelegations, unfinished, usedKey, waiting } from './delegation-store.ts';
import { displayOps, projectOperationsFor, scopedOps } from './project-operations.ts';
import { commandGrants } from './command-grants.ts';
import { permission } from './delegation-permission.ts';
import { checkRequest } from './auth.ts';
import { findAllowedFolder, parseWorkspace, stableJson } from './config.ts';
import { bindOperation, updateOperation, type LoggedOperation } from './operation-log.ts';
import { catalog, fields, requestFor, sensitive, type Input } from './operation-catalog.ts';
import { archiveProject, previewProject, trashProject } from './project-lifecycle.ts';
import { targetOf, updateProject, validateWorkspace, type ProjectDeps } from './projects.ts';
import type { ServerOptions } from './server.ts';
import { HttpError } from './sessions.ts';

export interface PendingOperation {
  row: Delegation;
  requestId: string;
  digest: string;
  revision: string;
  scope?: string;
  authorized?: 'policy' | 'owner';
  user?: string;
  receipt?: string;
  folders?: string;
  result?: unknown;
  // 実行中の専用ツールだけが保持する。承認の印や再開データには含めない。
  waiters?: Set<() => void>;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const conflict = () => new HttpError(409, '依頼の状態・対象・権限が変わりました');
const invalid = () => new HttpError(400, '操作・対象・引数を確認してください');
const forbidden = () => new HttpError(403, '本人の画面で操作してください');
const resultTtl = 15 * 60_000;

function summary({ id, agent, cwd, machine, title, permissionMode, model, effort, pinned, archived, unread, laterSince, muteUntil, job }: SessionSummary) {
  return { id, agent, cwd, machine, title, permissionMode, model, effort, pinned, archived, unread, laterSince, muteUntil, job };
}

export function registerDelegations(app: FastifyInstance, opts: ServerOptions, deps: ProjectDeps,
  parseAction: (value: unknown) => UserAction, access: () => AccessInfo, notify: () => void) {
  const { manager, config, writes } = opts;
  const project = projectOperationsFor(opts);
  const commands = commandGrants(opts, deps);
  const history = opts.operationHistory;
  function audit(sessionId: string, operation: string, label: string, decision: string, status: string) {
    if (!history || writes?.retired) return;
    try {
      const s = manager.get(sessionId);
      const f = findAllowedFolder(config, s.cwd, s.agent);
      if (f) history.record(f, sessionId, operation, label, decision, status);
    } catch { console.warn('[hub] 操作履歴を一時保存できませんでした'); }
  }
  const all = () => [...manager.delegations.values()];

  // ツールログは表示だけの情報。書き込めなくても操作の結果は変えない。
  function refresh(sessionId: string) {
    try { manager.refreshToolLines(sessionId); }
    catch { console.warn('[hub] 委任した操作をツールログに反映できませんでした'); }
  }
  /** 依頼を、それを呼び出したツールの行に結び付ける */
  function link(sessionId: string, body: unknown, native: boolean): LoggedOperation {
    const operation = (body as { operation?: unknown } | null)?.operation;
    const label = operation === 'result' ? '操作の結果を確認'
      : typeof operation === 'string' && Object.hasOwn(catalog, operation) ? catalog[operation].label : 'AgentPWA の操作';
    const op: LoggedOperation = { label, status: 'applying' };
    bindOperation(manager.toolLines, sessionId, native, op);
    refresh(sessionId);
    return op;
  }
  function follow(op: LoggedOperation, { id, label, status, detail, sessionId }: Delegation) {
    Object.assign(op, { id, label, status, detail });
    refresh(sessionId);
  }
  /** 受け付ける前に断った依頼も、失敗としてツールログに残す */
  async function logged<T>(sessionId: string, op: LoggedOperation, run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (!op.id || !manager.delegations.has(op.id)) {
        Object.assign(op, { status: 'failed', detail: error instanceof HttpError ? error.message : '処理中にエラーが起きました' });
        refresh(sessionId);
      }
      throw error;
    }
  }
  const workspace = (operation: string) => operation.startsWith('workspace.');
  if (!writes?.retired && !manager.delegations.size) restoreDelegations(manager.storage, config.dataDir, manager.delegations);

  // 状態を保存してから公開・実行する。失敗時は取り下げや適用を受理したことにしない。
  function commit(item: PendingOperation, next: PendingOperation, remove?: PendingOperation) {
    const entries = new Map(manager.delegations);
    if (remove) entries.delete(remove.row.id);
    const { row } = next;
    entries.set(row.id, next);
    saveDelegations(manager.storage, config.dataDir, [...entries.values()], manager.delegations.has(row.id) ? [] : [next]);
    if (remove) manager.delegations.delete(remove.row.id);
    const decision = item.authorized ?? next.authorized;
    Object.assign(item, next);
    manager.delegations.set(row.id, item);
    updateOperation(manager.toolLines, row);
    refresh(row.sessionId);
    if (!['pending', 'applying', 'device'].includes(row.status)) item.waiters?.forEach(resolve => resolve());
    const status = row.status;
    if (!unfinished(row) || status === 'pending' || status === 'queued') {
      audit(row.sessionId, row.operation, row.label, decision === 'policy' ? '自動' : decision === 'owner' ? '本人' :
        status === 'pending' ? '要確認' : '許可なし', status);
    }
    if (row.automatic && (status === 'applying' || status === 'applied')) {
      if (status === 'applied' && catalog[row.operation].method === 'DEVICE') notify();
      return;
    }
    notify();
    // 自動で進めた操作の結果はツールログに出る。本人の確認が要るときだけ通知する。
    if (row.automatic && status !== 'pending') return;
    if (!opts.notifier || !['pending', 'queued', 'applied', 'failed', 'expired', 'conflict', 'unconfirmed'].includes(status)) return;
    const kind = status === 'pending' ? 'approval' : status === 'applied' || status === 'queued' ? 'done' : 'error';
    const title = status === 'pending' ? '権限の確認' : status === 'applied' ? '操作完了' : status === 'queued' ? '作業終了後に反映予定' : '操作結果を確認してください';
    void opts.notifier.dispatch({ kind, title, body: row.label, tag: 'delegation:' + row.id,
      sessionId: row.sessionId, url: '/#/s/' + row.sessionId }).catch(() => console.warn('[hub] 委任の通知に失敗しました'));
  }

  async function identities(f: FolderEntry, input: Input) {
    const { fs } = targetOf(deps, f.machine);
    const rows = parseWorkspace(input.workspace);
    if (typeof rows === 'string') throw invalid();
    try {
      return hash(stableJson(await Promise.all([f, ...rows].map(w => fs.projectIdentity(w.path)))));
    } catch { throw new HttpError(409, 'フォルダの実体を確認できません。リモートでは Runner の対応も確認してください'); }
  }

  function sender(req: FastifyRequest) {
    if (req.caller?.kind !== 'session') throw forbidden();
    return manager.get(req.caller.sessionId);
  }

  function owner(req: FastifyRequest) {
    if (req.caller?.kind !== 'user' || !req.headers.origin || req.headers['sec-fetch-site'] !== 'same-origin'
      || req.headers['x-agentpwa-token'] !== undefined || req.headers['x-agentpwa-session'] !== undefined) throw forbidden();
    if (req.tailscaleUser && (config.ownerLogin ? req.tailscaleUser.toLowerCase() !== config.ownerLogin.toLowerCase()
      : config.allowedUsers.length !== 1)) throw forbidden();
  }

  app.post('/api/project-operations', async req => {
    owner(req);
    fields(req.body, ['path', 'agent', 'settings', 'offset', 'query', 'revokeCommand']);
    const { path, agent, settings, offset = 0, query = '', revokeCommand } = req.body;
    if (typeof path !== 'string' || !isAgentKind(agent) || !Number.isSafeInteger(offset) || Number(offset) < 0 ||
        typeof query !== 'string' || query.length > 128) throw invalid();
    const f = findAllowedFolder(config, path, agent);
    if (!f || f.path !== path || f.archived) throw invalid();
    if (settings !== undefined) fields(settings, ['enabled', 'sources', 'revision']);
    if (revokeCommand !== undefined) {
      if (settings !== undefined || typeof revokeCommand !== 'string') throw invalid();
      commands.revoke(f, revokeCommand);
      history?.record(f, '', 'approval', 'コマンドの継続許可を解除', '本人', 'applied');
    }
    const policy = project.settings(f, settings);
    policy.commands = commands.list(f);
    if (settings !== undefined) history?.record(f, '', 'settings', '継続許可の変更', '本人', 'applied');
    return { policy, history: await history?.list(f, Number(offset), query) };
  });

  function current(s: SessionSummary) {
    const f = findAllowedFolder(config, s.cwd, s.agent);
    if (!f || s.projectClosed || s.archived) throw conflict();
    return f;
  }

  function before(s: SessionSummary, operation: string, input: Input): unknown {
    const f = current(s);
    if (workspace(operation)) return { path: f.path, agent: f.agent, machine: f.machine ?? 'local',
      mode: s.permissionMode, workspace: f.workspace ?? [] };
    if (operation === 'project.messages' && typeof input.id === 'string') {
      const { cwd, agent, machine } = manager.get(input.id);
      return { path: cwd, agent, machine: machine ?? 'local' };
    }
    if (scopedOps.includes(operation)) return { path: f.path, agent: f.agent, machine: f.machine ?? 'local' };
    if (operation === 'project.order') return config.folders.map(({ path, agent }) => ({ path, agent }));
    if (operation === 'project.restore') return config.projectTrash?.find(r => r.id === input.id)?.path;
    if (['project.update', 'project.archive', 'project.trash'].includes(operation)) {
      if (typeof input.path !== 'string' || !isAgentKind(input.agent)) throw invalid();
      const folder = findAllowedFolder(config, input.path, input.agent);
      if (!folder || folder.path !== input.path) throw invalid();
      return folder;
    }
    if (operation === 'notify.desktop') return config.desktopNotify ?? { enabled: false };
    if (operation === 'agent.defaults' && isAgentKind(input.agent)) return config.agentDefaults?.[input.agent];
    if (operation.startsWith('access.')) return access().allowedUsers;
    if (operation === 'machine.save' || operation === 'machine.delete') {
      const m = config.machines?.find(m => m.id === input.id);
      if (m) {
        const { id, name, host, os, roots, runnerCommand, claudePath, codexPath } = m;
        return { id, name, host, os, roots, runnerCommand, claudePath, codexPath };
      }
    }
    if (operation === 'device.open' && typeof input.sessionId === 'string') return summary(manager.get(input.sessionId));
    if (operation === 'session.action') {
      if (typeof input.id !== 'string') throw invalid();
      const { id, agent, cwd, machine, model, effort, permissionMode } = manager.get(input.id);
      return { id, agent, cwd, machine, model, effort, permissionMode };
    }
    if (catalog[operation].route.startsWith('/sessions/:id')) {
      if (typeof input.id !== 'string') throw invalid();
      return summary(manager.get(input.id));
    }
    return null;
  }

  // スナップショット自体（設定ファイルの鍵等）は保管しない。外部での編集も検出する。
  function revision(s: SessionSummary, operation: string, input: Input) {
    const policy = project.revision(current(s), operation, input);
    return hash(stableJson([s.id, s.agent, s.cwd, s.permissionMode, current(s), before(s, operation, input),
      config.allowedUsers, config.ownerLogin, config.personalOnly, config.machines, config.projectRoots,
      hash(readFileSync(opts.configPath, 'utf8')),
      ...(policy === undefined ? [] : [policy])]));
  }

  // 依頼時の本文に加えて add の展開結果・実体・権限・判定元も固定する。
  function scopeOf({ row, requestId, digest, revision, folders }: PendingOperation) {
    return hash(stableJson([row.id, row.sessionId, requestId, digest, row.operation, row.review?.input, row.review?.before,
      revision, folders, process.env.AGENTPWA_DELEGATION_HOOK]));
  }

  function finish(item: PendingOperation, status: Delegation['status'], detail?: string) {
    const { review, ...row } = item.row;
    commit(item, { ...item, row: { ...row, status, detail, expires: Date.now() + resultTtl },
      scope: undefined, authorized: undefined, user: undefined, receipt: undefined, folders: undefined });
  }

  function withdraw(item: PendingOperation, by: string) {
    if (!waiting(item.row)) throw conflict();
    finish(item, 'canceled', by + (item.row.status === 'queued' ? 'が予約を取り下げました' : 'が依頼を取り下げました'));
  }

  function check(item: PendingOperation) {
    const { row, user } = item;
    if (!row.review || item.scope !== scopeOf(item) || writes?.retired ||
      !checkRequest(user ? { 'tailscale-user-login': user } : { host: 'localhost' }, config).ok) throw conflict();
    const s = manager.get(row.sessionId);
    if (revision(s, row.operation, row.review.input) !== item.revision) throw conflict();
    return s;
  }

  function expireResults() {
    const now = Date.now();
    for (const item of all()) {
      const { row } = item;
      if (row.expires === undefined || now < row.expires || waiting(row)) continue;
      delete item.result;
      if (row.status === 'device') finish(item, 'unconfirmed', '端末からの結果が未着です');
    }
  }

  app.get('/api/delegations', async req => {
    const s = sender(req);
    expireResults();
    return {
      approval: '権限とホストのフックで判定。pending は通常の権限確認、ready は対象端末待ち。確認待ち・端末待ち・予約は期限なし。共有結果は完了から15分間取得できます。',
      withdraw: '本人の指示時のみ POST /api/delegations/:id/withdraw に {}。自分の pending・ready・queued のみ。',
      workspace: manager.workspaceState(s.id),
      options: {
        'session.action': ['set_permission_mode', 'set_model', 'rewind'],
        'device.assist': assistedActions,
        'device.target': ['here', 'phone', 'desktop'],
        'device.push': ['enable', 'disable', 'test'],
        'device.settings': ['general', 'projects', 'notifications', 'connection', 'keys'],
        'device.layout': ['reset', 'equalize', 'sidebar', 'workspace', 'groups', 'resizeColumn', 'focus', 'lock', 'close', 'closeOthers', 'closeViewer', 'preview', 'equalizeRows', 'resizeRow', 'move'],
      },
      operations: Object.fromEntries(Object.entries(catalog).filter(([name]) => !workspace(name) || s.agent === 'codex')
        .map(([name, { label, fields, method, read }]) => [name, { label, fields, device: method === 'DEVICE', read }])),
      requests: all().filter(x => x.row.sessionId === s.id).map(({ row: { review, ...row }, requestId, result }) => ({ ...row, requestId, result })),
    };
  });

  app.post('/api/delegations', { bodyLimit: 32768 }, async req => {
    const s = sender(req);
    const op = link(s.id, req.body, false);
    return logged(s.id, op, () => submit(s, req.body, op, req));
  });

  // Codex の専用ツールも同じ委任経路を使用する。入力側で依頼元や承認結果を選べない。
  manager.projectOperation = async (id, body) => {
    if (writes?.retired || !config.allowLocalhost || Buffer.byteLength(JSON.stringify(body)) > 32768) throw forbidden();
    const op = link(id, body, true);
    return logged(id, op, () => nativeOperation(id, body, op));
  };

  async function nativeOperation(id: string, body: unknown, op: LoggedOperation) {
    fields(body, ['operation', 'input', 'requestId']);
    const s = manager.get(id);
    current(s);
    if (typeof body.operation !== 'string' || typeof body.requestId !== 'string') throw invalid();
    if (body.operation !== 'result') {
      if (![...scopedOps, ...displayOps, 'session.list', 'workspace.add'].includes(body.operation)) throw invalid();
      if (writes) writes.count++;
      try { await submit(s, body, op); }
      finally { if (writes) writes.count--; }
    }
    expireResults();
    const item = all().find(x => x.requestId === body.requestId && x.row.sessionId === id);
    if (!item) throw invalid();
    if (!op.id) follow(op, item.row);
    // 他の仕事を終えた後だけ応答を保留。承認後は同じツール呼び出しに返し、ユーザー発言を偽造しない。
    if (body.operation === 'result' && (body.input as Input)?.wait === true &&
        ['pending', 'applying', 'ready', 'device'].includes(item.row.status)) {
      await new Promise<void>(resolve => {
        // 対象端末が閉じていても作業を止めない。操作自体は取り下げまで残す。
        const done = () => { clearTimeout(timer); item.waiters?.delete(done); resolve(); };
        const timer = ['ready', 'device'].includes(item.row.status) ? setTimeout(done, 5000) : undefined;
        (item.waiters ??= new Set()).add(done);
      });
    }
    return { status: item.row.status, detail: item.row.detail, result: item.result };
  }

  async function submit(s: SessionSummary, body: unknown, op: LoggedOperation, req?: FastifyRequest) {
    fields(body, ['operation', 'input', 'requestId']);
    const { operation, input, requestId } = body;
    if (typeof requestId !== 'string' || !/^[a-z0-9_-]{8,80}$/i.test(requestId)
      || typeof operation !== 'string' || !Object.hasOwn(catalog, operation)) throw invalid();
    const spec = catalog[operation];
    fields(input, spec.fields);
    if (sensitive(input)) throw new HttpError(400, '認証情報・制御文字を含む操作は依頼できません');
    const digest = hash(stableJson(body));
    expireResults();
    const previous = all().find(x => x.requestId === requestId && x.row.sessionId === s.id);
    if (previous) {
      if (previous.digest !== digest) throw conflict();
      follow(op, previous.row);
      return { id: previous.row.id, status: previous.row.status };
    }
    if (spec.method === 'DEVICE' && !['phone', 'desktop', 'here'].some(t => t === input.target)) throw invalid();
    if (operation === 'device.layout' || operation === 'device.shortcut') {
      if (input.target === 'phone') throw invalid();
    }
    if (operation === 'device.layout' && (input.action === 'workspace' || 'projectKey' in input)) {
      fields(input, ['target', 'action', 'projectKey', 'open']);
      if (input.action !== 'workspace' || typeof input.projectKey !== 'string' || !input.projectKey || typeof input.open !== 'boolean') throw invalid();
    }
    if (operation === 'device.assist' && (typeof input.action !== 'string' || !Object.hasOwn(assistedActions, input.action))) throw invalid();
    if (operation === 'device.open' && typeof input.sessionId !== 'string') throw invalid();
    if (operation === 'device.todo' && !opts.aidb?.info()?.links.some(l => l.path === input.path && l.db === input.db)) throw invalid();
    if (operation === 'session.action' && !['set_permission_mode', 'set_model', 'rewind'].some(t => t === input.type)) throw forbidden();
    if (operation === 'session.update' && !Object.keys(input).some(k => k !== 'id')) throw invalid();
    requestFor(operation, input);
    if (operation === 'session.action') {
      fields(input, ['id', 'type', ...(input.type === 'set_model' ? ['model', 'effort'] :
        input.type === 'set_permission_mode' ? ['mode'] : ['messageId', 'restore'])]);
      parseAction(input);
    }
    const f = current(s);
    let folders: string | undefined;
    const revisionAtRequest = revision(s, operation, input);
    let old = before(s, operation, input) ?? null;
    if (workspace(operation)) {
      if (f.agent !== 'codex' || s.permissionMode === 'full_auto') throw invalid();
      const rows = parseWorkspace(input.workspace);
      if (Array.isArray(input.workspace)) for (const row of input.workspace) fields(row, ['name', 'path', 'access']);
      if (typeof rows === 'string' || rows.length > 100 || (operation === 'workspace.add' && !rows.length)) throw invalid();
      input.workspace = operation === 'workspace.add' ? [...(f.workspace ?? []), ...rows] : rows;
      await validateWorkspace({ ...f, workspace: input.workspace as FolderEntry['workspace'] }, targetOf(deps, f.machine));
      folders = await identities(f, input);
    }
    if (operation === 'project.trash') {
      const preview = await previewProject(deps, input as ProjectTarget);
      if (preview.revision !== input.revision || preview.folderName !== input.confirm) throw conflict();
      old = preview;
    }
    if (sensitive(old) || sensitive(input) || revisionAtRequest !== revision(manager.get(s.id), operation, input)) throw conflict();
    const created = Date.now();
    let label = operation === 'device.assist' ? assistedActions[input.action as keyof typeof assistedActions] : spec.label;
    if (operation === 'project.check') {
      const kinds = { test: 'テスト', build: 'ビルド', pytest: 'pytest', chromium: 'Chromium', browserTest: 'ブラウザーテスト' };
      if (typeof input.kind === 'string' && Object.hasOwn(kinds, input.kind))
        label = '隔離環境で検証 · ' + kinds[input.kind as keyof typeof kinds];
    }
    if (operation === 'project.saveTodo')
      label = (input.collection === 'comment' ? 'コメント' : 'Todo') + (input.id === undefined ? 'を追加' : 'を編集');
    const row: Delegation = { id: randomUUID(), sessionId: s.id, operation, label, status: 'pending',
      created, review: { key: randomUUID(), before: structuredClone(old), input } };
    const item: PendingOperation = { row, requestId, digest, folders, revision: revisionAtRequest, user: req?.tailscaleUser };
    item.scope = scopeOf(item);
    const scoped = project.automatic(f, operation, input);
    const decision = await permission(config, s, row, item.scope, scoped);
    if (scoped && decision === 'allow') row.automatic = true;
    check(item);
    if (all().some(x => x.requestId === requestId && x.row.sessionId === s.id) ||
        manager.storage.cacheValue(usedKey(s.id, requestId))) throw conflict();
    if (all().filter(x => unfinished(x.row) && x.row.sessionId === s.id).length >= 5) throw new HttpError(429, '未完了の依頼が多すぎます');
    const remove = manager.delegations.size >= 200 ? all().find(x => !unfinished(x.row) && x.result === undefined) : undefined;
    if (manager.delegations.size >= 200 && !remove) throw new HttpError(429, '未完了の依頼か共有中の結果が多すぎます');
    if (decision === 'unknown' || decision === 'deny') {
      row.status = 'denied';
      row.detail = decision === 'deny' ? '実行環境の権限で拒否されました' : 'フックの判定を確認できませんでした';
      row.expires = Date.now() + resultTtl;
      delete row.review;
      delete item.scope;
      delete item.folders;
    } else if (decision === 'allow') {
      row.status = 'applying';
      item.authorized = 'policy';
    }
    op.id = row.id;
    commit(item, item, remove);
    if (item.authorized) await apply(item, req);
    return { id: row.id, status: item.row.status };
  }

  app.post<{ Params: { id: string } }>('/api/delegations/:id/withdraw', async req => {
    const s = sender(req);
    fields(req.body, []);
    const item = manager.delegations.get(req.params.id);
    if (!item || item.row.sessionId !== s.id) throw conflict();
    withdraw(item, '依頼元の会話');
    return { status: item.row.status };
  });

  app.post('/api/delegations/review', async req => {
    owner(req);
    expireResults();
    return all().map(item => item.row).reverse();
  });

  async function execute(item: PendingOperation, req?: FastifyRequest) {
    const { row } = item;
    const { operation } = row;
    const input = row.review!.input;
    const spec = catalog[operation];
    if (!item.authorized) throw forbidden();
    const s = check(item);
    const f = current(s);
    const ownSettings = operation === 'session.action' && input.id === s.id && input.type !== 'rewind';
    if ((workspace(operation) && manager.projectBusy(f)) || (ownSettings && manager.busy(s.id))) {
      commit(item, { ...item, row: { ...row, status: 'queued' } });
      return;
    }
    if (spec.method === 'DEVICE') {
      commit(item, { ...item, row: { ...row, status: 'ready' } });
      return;
    }
    if (row.status !== 'applying') commit(item, { ...item, row: { ...row, status: 'applying' } });
    const guarded = { ...deps, checkApproval: () => { check(item); } };
    if (workspace(operation)) {
      if (await identities(f, input) !== item.folders) throw conflict();
      check(item);
      const saved = await updateProject({
        ...guarded,
        changeWorkspace: (folder, save) => manager.changeProjects([folder], async () => {
          if (await identities(folder, input) !== item.folders) throw conflict();
          await save();
        }, true),
      }, { agent: f.agent, path: f.path, workspace: input.workspace });
      if (stableJson(saved.workspace ?? []) !== stableJson(input.workspace)) throw conflict();
      if (s.live && s.resumable) {
        try { await manager.resume(s.id); }
        catch { return finish(item, 'unconfirmed', '設定保存済み。再開時の権限を確認できませんでした'); }
      }
      const state = manager.workspaceState(s.id);
      return finish(item, 'applied', state.current ? '設定を保存し、再開後の権限を確認しました' : '設定保存済み。次回起動時に権限を確認します');
    }
    if (operation === 'session.action') {
      const id = String(input.id);
      if (manager.busy(id)) throw conflict();
      const action = parseAction(input);
      if (action.type !== 'set_model' && action.type !== 'set_permission_mode' && action.type !== 'rewind') throw forbidden();
      await manager.action(id, action);
      const after = manager.get(id);
      if (action.type === 'set_permission_mode' && after.permissionMode !== action.mode ||
        action.type === 'set_model' && (action.model !== undefined && after.model !== (action.model ?? config.agentDefaults?.[after.agent]?.model) ||
          action.effort !== undefined && after.effort !== (action.effort ?? config.agentDefaults?.[after.agent]?.effort)))
        return finish(item, 'unconfirmed', 'AI 側で変更を確認できませんでした');
      return finish(item, 'applied');
    }
    let result: unknown;
    switch (operation) {
      case 'project.update': await updateProject(guarded, input); break;
      case 'project.archive': await archiveProject(guarded, manager, input as ProjectTarget & { archived: boolean }); break;
      case 'project.trash': await trashProject(guarded, manager, input as ProjectTarget & { revision: string; confirm: string }); break;
      case 'projects.list':
        result = { folders: config.folders, links: opts.aidb?.info()?.links, roots: config.projectRoots, trash: config.projectTrash?.map(({ id, path, machine }) => ({ id, path, machine })) };
        break;
      case 'access.read': result = access(); break;
      case 'session.list': result = manager.list().filter(x => !x.projectClosed).map(summary); break;
      case 'settings.read':
        result = { agentDefaults: config.agentDefaults, desktop: config.desktopNotify, usage: AGENT_KINDS.map(agent => ({ agent, usage: manager.usageOf(agent) })) };
        break;
      default: {
        if (scopedOps.includes(operation)) {
          result = await project.execute(s, f, operation, input, () => check(item));
          check(item);
          break;
        }
        if (!req) throw forbidden();
        // 判定した1操作に限り、同じ接続元で既存ハンドラーを通す。
        const { method, url, payload } = requestFor(operation, input);
        if (method === 'HUB' || method === 'DEVICE') throw invalid();
        if (['session.delete', 'session.stop'].includes(operation) || (operation === 'session.update' && input.archived)) {
          if (manager.busy(String(input.id))) throw conflict();
        }
        if (operation.startsWith('machine.') && method !== 'GET' &&
          config.folders.some(x => x.machine === input.id && manager.projectBusy(x))) throw conflict();
        const res = await app.inject({ method, url, payload, headers: {
          host: req.headers.host, origin: req.headers.origin ?? 'http://' + req.headers.host, 'sec-fetch-site': 'same-origin',
          ...(item.user && { 'tailscale-user-login': item.user }), ...(payload && { 'content-type': 'application/json' }),
        } });
        if (res.statusCode >= 300) throw new HttpError(res.statusCode, '画面の API が操作を受け付けませんでした');
        if (spec.read) result = res.json();
        else if (['session.create', 'session.fork', 'todo.create', 'todo.update'].includes(operation)) {
          const { id, rev } = res.json();
          result = { id, rev };
        } else if (operation === 'session.delete' && res.json().historyError) {
          return finish(item, 'unconfirmed', 'Hub の会話は削除済み。AI 側の履歴を確認してください');
        }
      }
    }
    if (result !== undefined) {
      if (sensitive(result) || JSON.stringify(result).length > 100_000) return finish(item, 'unconfirmed', '機密項目または容量のため結果を共有できません');
      item.result = structuredClone(result);
    }
    if (operation === 'project.check' && (result as { exitCode: number }).exitCode !== 0)
      return finish(item, 'failed', '検証が失敗しました。結果を確認してください');
    finish(item, 'applied', spec.read ? '結果を依頼元の会話に共有しました' : '操作が完了しました');
  }

  // 非同期の再判定中は取り下げを優先。古い画面・並行した実行・フックの拒否で確定済みの状態を上書きしない。
  const checking = new Set<string>();
  async function recheck(item: PendingOperation, ownerApproval = false) {
    const { row } = item;
    if (checking.has(row.id)) throw conflict();
    checking.add(row.id);
    try {
      const s = check(item);
      const scoped = project.automatic(current(s), row.operation, row.review!.input);
      const decision = await permission(config, s, row, item.scope!, scoped);
      if (row !== item.row) throw conflict();
      check(item);
      if (decision === 'deny' || decision === 'unknown' ||
          (decision === 'ask' && !ownerApproval && item.authorized !== 'owner')) {
        finish(item, 'denied', '実行時に権限を確認できませんでした');
        return false;
      }
      return true;
    } catch (error) {
      if (row !== item.row) throw error;
      finish(item, 'conflict', '対象の状態が変わりました。再確認してください');
      return false;
    } finally { checking.delete(row.id); }
  }

  async function apply(item: PendingOperation, req?: FastifyRequest) {
    try { await execute(item, req); }
    catch (error) {
      const code = error instanceof HttpError ? error.status : 500;
      finish(item, code === 409 ? 'conflict' : 'failed', code === 409 ? '対象の状態が変わりました。再確認してください' : '実行できませんでした（' + (error instanceof HttpError && error.reason || code) + '）');
    }
  }

  // 継続許可は本人画面からのみ。委任操作は従来どおり一回だけ受け付ける。
  async function approve(req: FastifyRequest, sessionId: string, action: Extract<UserAction, { type: 'approve' }>) {
    owner(req);
    if (!action.requestId.startsWith('delegation:')) {
      fields(req.body, ['type', 'requestId', 'decision', 'remember']);
      const scope = req.body.remember;
      if (action.decision !== 'allow' || (scope !== 'session' && scope !== 'project')) throw invalid();
      await commands.remember(sessionId, action.requestId, scope);
      audit(sessionId, 'approval', 'コマンドの継続許可', scope === 'session' ? '会話中' : 'プロジェクト', 'applied');
      return { ok: true };
    }
    const item = all().find(x => x.row.sessionId === sessionId && x.row.status === 'pending' &&
      x.row.review && action.requestId === 'delegation:' + x.row.review.key);
    if (!item) throw conflict();
    const pending = item.row;
    if (action.decision === 'deny') {
      if (action.note && !sensitive(action.note)) item.result = { note: action.note };
      finish(item, 'denied');
    } else if (action.decision !== 'allow') throw forbidden();
    else if (await recheck(item, true)) {
      if (item.row !== pending) throw conflict();
      item.user = req.tailscaleUser;
      item.authorized = 'owner';
      await apply(item, req);
    }
    return { ok: true, status: item.row.status };
  }

  app.post<{ Params: { id: string } }>('/api/delegations/:id/cancel', async req => {
    owner(req);
    fields(req.body, ['key']);
    const item = manager.delegations.get(req.params.id);
    if (!item?.row.review || req.body.key !== item.row.review.key) throw conflict();
    withdraw(item, '本人');
    return { status: item.row.status };
  });

  // 判定済みの操作だけを、対象に合う最初の本人画面が引き受ける。
  app.post<{ Params: { id: string } }>('/api/delegations/:id/claim', async req => {
    owner(req);
    fields(req.body, ['key', 'screen']);
    const { key, screen } = req.body;
    const item = manager.delegations.get(req.params.id);
    if (!item?.authorized || item.row.status !== 'ready' || !item.row.review || item.row.review.key !== key) throw conflict();
    const { target } = item.row.review.input;
    if ((screen !== 'phone' && screen !== 'desktop') || (target !== 'here' && target !== screen) ||
        (screen !== 'desktop' && ['device.layout', 'device.shortcut'].includes(item.row.operation))) throw conflict();
    const ready = item.row;
    if (!await recheck(item) || item.row !== ready) throw conflict();
    const { review, ...entry } = item.row;
    commit(item, { ...item, user: req.tailscaleUser, receipt: randomUUID(),
      row: { ...entry, status: 'device', expires: Date.now() + resultTtl } });
    return { receipt: item.receipt, expires: item.row.expires };
  });

  app.post<{ Params: { id: string } }>('/api/delegations/:id/report', async req => {
    owner(req);
    fields(req.body, ['receipt', 'ok', 'result']);
    expireResults();
    const item = manager.delegations.get(req.params.id);
    if (!item || item.row.status !== 'device' || item.user !== req.tailscaleUser ||
      !item.receipt || item.receipt !== req.body.receipt || typeof req.body.ok !== 'boolean') throw conflict();
    if (item.row.operation === 'device.read' && req.body.ok) {
      fields(req.body.result, ['layout', 'notify', 'archivedOpen', 'shortcuts']);
      if (sensitive(req.body.result)) throw invalid();
      item.result = req.body.result;
    } else if (req.body.result !== undefined) throw invalid();
    if (item.row.operation === 'device.assist') {
      finish(item, req.body.ok ? 'applied' : 'canceled', req.body.ok ? '本人が操作完了を報告しました' : '本人が操作を取り消しました');
      return { status: item.row.status };
    }
    finish(item, req.body.ok ? 'applied' : 'failed', req.body.ok ? '端末で実行しました' : '端末の対応状況と OS の許可を確認してください');
    return { status: item.row.status };
  });

  const reportFailure = () => console.warn('[hub] 委任の状態を保存できませんでした');
  function runQueue() {
    if (writes?.retired || !manager.delegations.size) return;
    expireResults();
    for (const item of all()) {
      if (item.row.status !== 'queued' || checking.has(item.row.id)) continue;
      try {
        const s = manager.get(item.row.sessionId);
        if (workspace(item.row.operation) ? manager.projectBusy(current(s)) : manager.busy(s.id)) continue;
      } catch { finish(item, 'conflict'); continue; }
      if (writes) writes.count++;
      void recheck(item).then(ok => ok && item.row.status === 'queued' ? apply(item) : undefined).catch(reportFailure).finally(() => { if (writes) writes.count--; });
    }
  }
  const timer = setInterval(() => {
    try { runQueue(); }
    catch { reportFailure(); }
  }, 1000);
  timer.unref();
  // 承認待ちに期限を設けず、ターンや Hub が終了したら応答待ちだけを解く。
  function release(sessionId?: string) {
    for (const item of all()) {
      if (!sessionId || item.row.sessionId === sessionId) item.waiters?.forEach(done => done());
    }
  }
  const event = (ev: import('@agentpwa/shared').SessionEvent) => {
    if (ev.type === 'status' && ['idle', 'stopped', 'error'].includes(ev.status)) release(ev.sessionId);
    if (!history) return;
    if (ev.type === 'approval_resolved') {
      const names = { allow: '今回のみ', allow_session: '会話中', allow_prefix: '継続', deny: '拒否・取消' };
      audit(ev.sessionId, 'approval', '実行の承認', names[ev.decision], ev.decision === 'deny' ? 'denied' : 'applied');
    }
  };
  const tool = (sessionId: string, ev: Extract<DriverEvent, { type: 'tool' }>) => {
    if (ev.state !== 'running' && !['agentpwa_operation', 'agentpwa_title'].includes(ev.name)) {
      const name = ['commandExecution', 'fileChange', 'apply_patch', 'Bash', 'Edit', 'Read', 'Write', 'exec_command', 'webSearch'].includes(ev.name) ? ev.name : 'ツール';
      audit(sessionId, 'tool', name, '実行環境', ev.state === 'done' ? 'applied' : 'failed');
    }
  };
  manager.on('event', event);
  manager.on('tool', tool);
  manager.on('removed', release);
  const flush = setInterval(() => {
    void history?.flush().catch(() => console.warn('[hub] AIDB の操作履歴を再送待ちです'));
  }, 10_000);
  flush.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    clearInterval(flush);
    manager.off('event', event);
    manager.off('tool', tool);
    manager.off('removed', release);
    release();
  });
  return approve;
}
