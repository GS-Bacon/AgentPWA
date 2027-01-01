import { createHash, randomUUID } from 'node:crypto';
import { projectOperations, type FolderEntry, type OperationSettings, type SessionSummary } from './api.ts';
import { cli } from './aidb-setup.ts';
import { projectKey } from './operation-history.ts';
import { AIDB_DB_NAME, findAllowedFolder, stableJson } from './config.ts';
import { object, sensitive, type Input } from './operation-catalog.ts';
import { HttpError } from './sessions.ts';
import { effectiveEvents } from './state.ts';
import type { ServerOptions } from './server.ts';
import { checkInput, runCheck } from './project-check.ts';

const invalid = () => new HttpError(400, 'プロジェクト操作の引数を確認してください');
const conflict = () => new HttpError(409, '操作の許可範囲が変わりました。再確認してください');
const key = (f: FolderEntry) => 'operations.settings.' + projectKey(f);
const hash = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
export const displayOps = ['device.read', 'device.open', 'device.settings', 'device.archive', 'device.todo', 'device.layout'];
const conversationOps = ['project.sessions', 'project.messages', 'session.list', 'session.search'];
export const scopedOps = ['project.info', 'project.sessions', 'project.messages', 'project.todo', 'project.saveTodo', 'project.check', 'session.handoff', 'session.send'];

export function projectOperationsFor(opts: ServerOptions) {
  const { manager, config } = opts;
  const dbFor = (f: FolderEntry) => !f.machine ? opts.aidb?.dbForPath(f.path) : undefined;
  function saved(f: FolderEntry): { enabled: string[]; revision: string } {
    const raw = manager.storage.cacheValue(key(f));
    return raw ? JSON.parse(raw) : { enabled: [...projectOperations], revision: 'initial' };
  }
  function settings(f: FolderEntry, next?: Input): OperationSettings {
    const old = saved(f);
    const revision = hash([old.revision, f.workspace, dbFor(f)]);
    if (next) {
      if (next.revision !== revision) throw conflict();
      if (!Array.isArray(next.enabled) || next.enabled.some(k => !projectOperations.includes(k))) throw invalid();
      manager.storage.setCacheValue(key(f), JSON.stringify({ revision: randomUUID(), enabled: next.enabled }));
      return settings(f);
    }
    // 更新前の画面でも開けるよう、廃止した参照先ごとの設定は空で返す。
    return { enabled: projectOperations.filter(k => old.enabled.includes(k)), revision, sources: [], targets: [] };
  }
  function target(id: unknown) {
    if (typeof id !== 'string') throw invalid();
    const s = manager.get(id);
    const f = findAllowedFolder(config, s.cwd, s.agent);
    if (!f || s.projectClosed || f.archived) throw conflict();
    return f;
  }
  function revision(f: FolderEntry, op: string, input: Input) {
    if (!scopedOps.includes(op) && !conversationOps.includes(op) && !displayOps.includes(op)) return undefined;
    const byId = ['project.messages', 'session.search', 'session.handoff', 'session.send'].includes(op);
    return [saved(f).revision, dbFor(f), byId ? projectKey(target(input.id)) : null];
  }
  function automatic(f: FolderEntry, op: string, input: Input): boolean | undefined {
    const policy = saved(f);
    if (conversationOps.includes(op)) return policy.enabled.includes('conversations');
    if (displayOps.includes(op)) return policy.enabled.includes('layout');
    switch (op) {
      case 'session.update': return input.archived === undefined ? true : undefined;
      case 'session.read':
      case 'session.job':
      case 'session.handoff':
      case 'session.send':
      case 'project.info': return true;
      case 'project.todo':
      case 'project.saveTodo':
        if (!dbFor(f)) throw new HttpError(409, 'このプロジェクトの Todo DB が未接続です');
        return policy.enabled.includes('todo');
      case 'project.check':
        checkInput(f, input);
        return policy.enabled.includes('checks');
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
        if (input.all !== undefined && typeof input.all !== 'boolean') throw invalid();
        return manager.list().filter(x => !x.projectClosed && (input.all || (x.cwd === f.path &&
          findAllowedFolder(config, x.cwd, x.agent)?.machine === f.machine)))
          .slice(start, start + 50).map(({ id, title, status, agent, folderName }) => ({ id, title, status, agent, project: folderName }));
      }
      case 'session.handoff':
      case 'session.send': {
        if (typeof input.id !== 'string' || typeof input.text !== 'string' || !input.text.trim()) throw invalid();
        check();
        if (op === 'session.handoff') {
          if (typeof input.topic !== 'string') throw invalid();
          manager.handoff(input.id, s.id, input.topic, input.text);
        } else {
          await manager.action(input.id, { type: 'send', text: input.text }, s.id);
        }
        return { id: input.id };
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
