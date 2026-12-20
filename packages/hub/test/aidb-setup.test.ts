import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { prepareDb } from '../src/aidb-setup.ts';

it('新規だけテンプレートを使い、同じ場所は DB と専用の鍵を再利用する', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-setup-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ folders: ['claude','codex'].map(agent => ({agent, path: dir, name: agent})) }));
    const config = loadConfig(file).config;
    const calls: string[][] = [];
    const root = path.join(dir, '.aidb');
    const run = async (args: string[]) => {
      calls.push(args);
      if (args[3] === 'get') return { name: 'todo', fields: { title: { type: 'text' } } };
      if (args[0] === 'dbs') return { dbs: fs.existsSync(root) ? { test: root } : {} };
      if (args[0] === 'init') { fs.mkdirSync(root); return { name: 'test' }; }
      return { token: 'marker' };
    };
    for (const template of ['design','basic']) expect(await prepareDb(config, file, {path:dir, template}, run)).toEqual({db:'test'});
    expect(calls.filter(a => a[0] === 'init')).toEqual([['init','--dir',dir,'--template','todo,decision','--agent-doc','no']]);
    expect(calls.filter(a => a[0] === 'token').map(a => a.slice(-4))).toEqual([['--role','human','--db','test']]);
    expect(calls.filter(a => a[3] === 'put')).toHaveLength(1);
    expect(config.aidb?.dbTokens).toEqual({test:'marker'});
    await expect(prepareDb(config, file, { path: dir, template: 'unknown' }, run)).rejects.toThrow('用途');
    await expect(prepareDb(config, file, { path: dir + '/other', template: 'basic' }, run)).rejects.toThrow('登録済み');
  } finally { fs.rmSync(dir,{ recursive:true, force:true }); }
});
