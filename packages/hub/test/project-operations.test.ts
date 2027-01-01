import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/db.ts';
import { OperationHistory, projectKey } from '../src/operation-history.ts';
import { projectTodo } from '../src/project-operations.ts';
import { checkInput } from '../src/project-check.ts';

const session = { id: 'test', agent: 'codex' } as const;

describe('プロジェクト専用操作', () => {
  it('指定 DB の AI として Todo だけを編集し、更新直前にも権限を再確認する', async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      if (args.includes('describe')) return { collections: [{ name: 'todo', prefix: 'T' }] };
      return { id: 'T-1', rev: 3, memo: '人の欄' };
    };
    const check = vi.fn();
    const save = (input: object) => projectTodo('demo', session, 'project.saveTodo', { ...input }, check, run);
    const data = { id: 'T-1', rev: 2, values: { title: '変更' } };
    await expect(save(data)).resolves.toEqual({ id: 'T-1', rev: 3 });
    expect(calls.at(-1)).toEqual(['--as', 'ai', '--db', 'demo', '--actor', 'codex:test',
      'set', 'T-1', '--if-rev', '2', '--json', JSON.stringify(data.values)]);
    for (const invalid of [{ rev: undefined }, { id: 'X-1' }, { collection: 'operation' },
      { values: { memo: '変更' } }, { values: { answer: '変更' } }]) {
      await expect(save({ ...data, ...invalid })).rejects.toThrow();
    }
    check.mockImplementation(() => { throw new Error('失効'); });
    await expect(save(data)).rejects.toThrow('失効');
    expect(calls.filter(args => !args.includes('describe'))).toHaveLength(1);
  });

  it('任意のコマンド、別フォルダや外部サイトを検査先に指定できない', () => {
    const f = { ...session, name: 'test', path: process.cwd() };
    for (const input of [{ kind: 'shell' }, { kind: 'test', file: 'script.js' }, { kind: 'browserTest', file: '../outside.js' },
      { kind: 'chromium', file: '/page.html' }, { kind: 'chromium', file: 'https://example.org/page.html' }]) {
      expect(() => checkInput(f, input)).toThrow();
    }
    expect(() => checkInput({ ...f, machine: 'remote' }, { kind: 'build' })).toThrow();
  });

  it('AIDB の応答が途切れても再起動後に重複登録せず、保存待ち件数をプロジェクト別に返す', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-history-'));
    const file = path.join(dir, 'hub.db');
    let store = new Store(file);
    const f = { ...session, path: dir };
    const rows: Record<string, string>[] = [];
    const run = async (args: string[], data?: string) => {
      if (args[0] === 'dbs') return { dbs: {} };
      if (args[0] === 'init') return { name: args[args.indexOf('--name') + 1] };
      if (args.includes('describe')) return { collections: [{ name: 'operation' }] };
      if (args.includes('batch')) {
        rows.push(...JSON.parse(data!).map((op: { values: object }) => op.values));
        throw new Error('応答なし');
      }
      if (args.includes('--filter')) return { items: rows };
      expect(args).toContain('project=' + projectKey(f));
      const items = rows.filter(r => r.project === projectKey(f));
      return { items, total: items.length };
    };
    try {
      const history = new OperationHistory(store, dir, run);
      history.record(f, 'test', 'project.todo', '参照', '自動', 'applied');
      history.record({ ...f, path: dir + '-other' }, 'test', 'project.todo', '参照', '自動', 'applied');
      expect(await history.list(f, 0, '')).toMatchObject({ unavailable: true, pending: 1 });
      store.close();
      store = new Store(file);
      const restored = new OperationHistory(store, dir, run);
      expect(await restored.list(f, 0, '')).toMatchObject({ total: 1, pending: 0 });
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toContain(dir);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
