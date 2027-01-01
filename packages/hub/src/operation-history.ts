// プロジェクトの Git 管理下には置かない。本文・コマンド・引数・パス・認証情報を履歴に渡さない。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AidbRecord, FolderEntry } from './api.ts';
import type { Store } from './db.ts';
import type { cli } from './aidb-setup.ts';

export type Project = Pick<FolderEntry, 'path' | 'machine' | 'agent'>;
export function projectKey(f: Project) {
  return createHash('sha256').update(JSON.stringify([f.machine ?? '', f.agent, f.path])).digest('hex');
}

const schema = {
  name: 'operation', label: '操作履歴', prefix: 'OP', unique: [['event']],
  fields: Object.fromEntries(Object.entries({
    title: '操作', time: '日時', decision: '判定', outcome: '結果', agent: 'AI', session: '会話ID',
    operation: '種別', project: 'プロジェクト識別子', event: '記録ID',
  }).map(([k, label]) => [k, { type: 'text', label, ai: 'rw', human: 'r' }])),
};
type Entry = Record<string, string>;

export class OperationHistory {
  private ready = false;
  private preparing?: Promise<void>;
  private active?: Promise<void>;
  private root: string;
  private db: string;
  constructor(private store: Store, dir: string, private run: typeof cli,
    private writes?: { retired: boolean; count: number }) {
    this.root = path.resolve(dir, 'operations');
    this.db = 'agentpwa-ops-' + createHash('sha256').update(this.root).digest('hex').slice(0, 12);
  }
  record(f: Project, session: string, operation: string, title: string, decision: string, outcome: string) {
    this.store.enqueueOperation({ event: randomUUID(), time: new Date().toISOString(), project: projectKey(f), agent: f.agent,
      session, operation, title, decision, outcome });
  }
  private prepare() {
    return this.preparing ??= this.ensureDatabase().finally(() => { this.preparing = undefined; });
  }
  private async ensureDatabase() {
    fs.mkdirSync(this.root, { mode: 0o700, recursive: true });
    if (fs.lstatSync(this.root).isSymbolicLink()) throw new Error('履歴の保存先を確認してください');
    const dest = path.join(this.root, '.aidb');
    if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('履歴の DB を確認してください');
    const { dbs } = await this.run(['dbs']) as { dbs: Record<string,string> };
    if (!dbs[this.db]) {
      const result = await this.run(['init', '--dir', this.root, '--name', this.db, '--template=', '--agent-doc', 'no']) as { name: string };
      if (result.name !== this.db) throw new Error('履歴の DB 名が一致しません');
    } else if (path.resolve(dbs[this.db]) !== dest) throw new Error('履歴の DB が一致しません');
    if (!this.ready) {
      const { collections } = await this.run(['--db', this.db, 'describe']) as { collections: { name: string }[] };
      if (!collections.some(c => c.name === schema.name))
        await this.run(['--db', this.db, 'schema', 'put', schema.name, '-'], JSON.stringify(schema));
      this.ready = true;
    }
  }
  // 書き込みに失敗した分は Hub に残す。書き込み直後の再起動でも同じ記録を重複させない。
  async flush() {
    if (this.active) return this.active;
    if (this.writes?.retired) return Promise.resolve();
    const rows = this.store.pendingOperations();
    if (!rows.length) return Promise.resolve();
    if (this.writes) this.writes.count++;
    this.active = this.write(rows).finally(() => {
      this.active = undefined;
      if (this.writes) this.writes.count--;
    });
    return this.active;
  }
  private async write(rows: Entry[]) {
    await this.prepare();
    const args = ['--db', this.db, '--actor', 'agentpwa:history'];
    const { items } = await this.run([...args, 'ls', schema.name, '--filter', JSON.stringify({ event: { in: rows.map(r => r.event) } }),
      '--fields', 'event', '--limit', '50']) as { items: Entry[] };
    const ops = rows.filter(r => !items.some(i => i.event === r.event)).map(values => ({ op: 'create', collection: schema.name, values }));
    if (ops.length) await this.run([...args, 'batch', '-'], JSON.stringify(ops));
    this.store.acknowledgeOperations(rows.map(r => r.event));
  }
  async list(f: Project, offset: number, query: string) {
    const project = projectKey(f);
    try {
      await this.flush();
      await this.prepare();
      const result = await this.run(['--db', this.db, 'ls', schema.name, '--where', 'project=' + project,
        '--sort', '-time', '--limit', '100', '--offset', String(offset), ...(query ? ['--q', query] : [])]) as {items: AidbRecord[]; total: number};
      return { ...result, pending: this.store.pendingCount(project) };
    } catch {
      return { items: [], total: 0, unavailable: true, pending: this.store.pendingCount(project) };
    }
  }
}
