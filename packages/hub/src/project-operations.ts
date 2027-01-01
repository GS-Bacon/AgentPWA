import { createHash, randomUUID } from 'node:crypto';
import { projectOperations, type FolderEntry, type OperationSettings, type SessionSummary } from './api.ts';
import { cli } from './aidb-setup.ts';
import { projectKey } from './operation-history.ts';
import { AIDB_DB_NAME, findAllowedFolder, stableJson } from './config.ts';
import { object, sensitive, type Input } from './operation-catalog.ts';
import { HttpError } from './sessions.ts';
import { effectiveEvents } from './state.ts';
import type { ServerOptions } from './server.ts';
import { targetOf, type ProjectDeps } from './projects.ts';
import { checkInput, runCheck } from './project-check.ts';

const invalid = () => new HttpError(400, 'プロジェクト操作の引数を確認してください');
const conflict = () => new HttpError(409, '操作の許可範囲が変わりました。再確認してください');
const key = (f: FolderEntry) => 'operations.settings.' + projectKey(f);
const hash = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
const automaticLayouts = ['equalize', 'equalizeRows', 'sidebar', 'workspace', 'groups', 'resizeColumn', 'resizeRow', 'focus', 'move'];
export const scopedOps = ['project.info', 'project.sessions', 'project.messages', 'project.todo', 'project.saveTodo', 'project.check'];

export function projectOperationsFor(opts: ServerOptions, deps: ProjectDeps) {
  const { manager, config } = opts;
  const dbFor = (f: FolderEntry) => !f.machine ? opts.aidb?.dbForPath(f.path) : undefined;
  function saved(f: FolderEntry): { enabled: string[]; sources: Record<string,string>; revision: string } {
    const raw = manager.storage.cacheValue(key(f));
    return raw ? JSON.parse(raw) : { enabled: [...projectOperations], sources: {}, revision: 'initial' };
  }
  async function identity(f: FolderEntry) {
    return hash([projectKey(f), await targetOf(deps, f.machine).fs.projectIdentity(f.path)]);
  }
  async function settings(f: FolderEntry, next?: Input): Promise<OperationSettings> {
    const available = config.folders.filter(t => !t.archived && t.path !== f.path && t.machine === f.machine);
    const targets = available.map(t => ({ key: projectKey(t), name: t.name, path: t.path, agent: t.agent }));
    const old = saved(f);
    const revision = hash([old.revision, targets, f.workspace, dbFor(f)]);
    const ids: Record<string,string> = {};
    const requested = next ? next.sources : Object.keys(old.sources);
    if (!Array.isArray(requested) || (next && requested.some(k => !targets.some(t => t.key === k)))) throw invalid();
    for (const t of available.filter(t => requested.includes(projectKey(t)))) {
      try { ids[projectKey(t)] = hash([await identity(f), await identity(t)]); }
      catch { if (next) throw conflict(); }
    }
    if (next) {
      if (next.revision !== revision || saved(f).revision !== old.revision) throw conflict();
      if (!Array.isArray(next.enabled) || next.enabled.some(k => !projectOperations.includes(k))) throw invalid();
      manager.storage.setCacheValue(key(f), JSON.stringify({ revision: randomUUID(), enabled: next.enabled, sources: ids }));
      return settings(f);
    }
    return { enabled: projectOperations.filter(k => old.enabled.includes(k)), targets, revision,
      sources: Object.keys(ids).filter(k => ids[k] === old.sources[k]) };
  }
  function target(id: unknown) {
    if (typeof id !== 'string') throw invalid();
    const s = manager.get(id);
    const f = findAllowedFolder(config, s.cwd, s.agent);
    if (!f || s.projectClosed || f.archived) throw conflict();
    return f;
  }
  function revision(f: FolderEntry, op: string, input: Input) {
    if (!scopedOps.includes(op) && op !== 'device.layout') return undefined;
    return [saved(f).revision, dbFor(f), op === 'project.messages' ? projectKey(target(input.id)) : null];
  }
  // ルールが一致しても権限モード・ホストのフックで拒否できる。別プロジェクトには片方向の参照だけを許可。
  async function automatic(f: FolderEntry, op: string, input: Input): Promise<boolean | undefined> {
    const policy = saved(f);
    switch (op) {
      case 'project.info': return true;
      case 'project.sessions': return policy.enabled.includes('conversations');
      case 'project.messages': {
        const dest = target(input.id);
        if (dest.path === f.path && f.machine === dest.machine) return policy.enabled.includes('conversations');
        const grant = policy.sources[projectKey(dest)];
        return !!grant && f.machine === dest.machine && grant === hash([await identity(f), await identity(dest)]);
      }
      case 'project.todo':
      case 'project.saveTodo':
        if (!dbFor(f)) throw new HttpError(409, 'このプロジェクトの Todo DB が未接続です');
        return policy.enabled.includes('todo');
      case 'project.check':
        checkInput(f, input);
        return policy.enabled.includes('checks');
      case 'device.layout':
        return typeof input.action === 'string' && automaticLayouts.includes(input.action) && policy.enabled.includes('layout');
      default: return undefined;
    }
  }
  function page(offset: unknown) {
    if (offset === undefined) return 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw invalid();
    return offset;
  }
  async function execute(s: SessionSummary, f: FolderEntry, op: string, input: Input, check: () => void) {
    switch (op) {
      case 'project.info':
        return { name: f.name, agent: f.agent, workspace: f.workspace, mode: s.permissionMode,
          enabled: saved(f).enabled, todo: !!dbFor(f), machine: f.machine ?? 'local' };
      case 'project.sessions': {
        const start = page(input.offset);
        return manager.list().filter(x => !x.projectClosed && x.cwd === f.path &&
          findAllowedFolder(config, x.cwd, x.agent)?.machine === f.machine)
          .slice(start, start + 50).map(({ id, title, status, agent }) => ({ id, title, status, agent }));
      }
      case 'project.messages': {
        target(input.id);
        const q = input.q ?? '';
        if (typeof q !== 'string' || q.length > 128) throw invalid();
        const before = page(input.before);
        const items = [];
        for (const e of effectiveEvents(manager.storage.searchable(String(input.id))).reverse()) {
          if (e.type !== 'message' || e.parentToolId || (before && e.seq >= before) || e.phase === 'progress') continue;
          const i = e.text.toLowerCase().indexOf(q.toLowerCase());
          if (i < 0 || sensitive(e.text)) continue;
          items.push({ seq: e.seq, at: e.at, role: e.role, text: e.text.slice(Math.max(0, i - 200), i + 2000) });
          if (items.length === 20) break;
        }
        return items;
      }
      case 'project.todo':
      case 'project.saveTodo': {
        const db = dbFor(f);
        if (!db || !AIDB_DB_NAME.test(db)) throw conflict();
        return projectTodo(db, s, op, input, check);
      }
      case 'project.check': return runCheck(f, input, check);
      default: throw invalid();
    }
  }
  return { settings, revision, automatic, execute };
}

// 画面の人用トークンを使わず、連携 DB の Todo とコメントだけを AI 権限で扱う。
export async function projectTodo(db: string, s: Pick<SessionSummary,'agent'|'id'>, op: string, input: Input,
  check: () => void, run = cli) {
  const coll = input.collection ?? 'todo';
  if (coll !== 'todo' && coll !== 'comment') throw invalid();
  const args = ['--as', 'ai', '--db', db, '--actor', s.agent + ':' + s.id];
  const { collections } = await run([...args, 'describe']) as { collections: {name: string; prefix: string}[] };
  const schema = collections.find(c => c.name === coll);
  const { id, rev, values, offset = 0 } = input;
  if (!schema || (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id) ||
      id.split('-')[0] !== schema.prefix))) throw invalid();
  check();
  if (op === 'project.todo') {
    if (typeof id === 'string') return run([...args, 'get', id]);
    if (!Number.isSafeInteger(offset) || Number(offset) < 0 || (input.filter !== undefined && !object(input.filter))) throw invalid();
    return run([...args, 'ls', coll, '--limit', '25', '--offset', String(offset), '--filter', JSON.stringify(input.filter ?? {})]);
  }
  if (op !== 'project.saveTodo' || !object(values) || !Object.keys(values).length || 'answer' in values || 'memo' in values ||
      (id === undefined ? rev !== undefined : !Number.isSafeInteger(rev) || Number(rev) < 1)) throw invalid();
  const action = typeof id === 'string' ? ['set', id, '--if-rev', String(rev)] : ['add', coll];
  const result = await run([...args, ...action, '--json', JSON.stringify(values)]) as { id: string; rev: number };
  return { id: result.id, rev: result.rev };
}
