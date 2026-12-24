// node --test scripts/nightly/ship-queue.test.mjs
// 実際の Git と別々の Node プロセスで試す。送信先は一時フォルダ内の bare リポジトリ。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { git } from './lib.mjs';
import { shipDirectory } from './ship-queue.mjs';

test('同時受付、競合の分離、検査失敗の切り分け、試行と二重送信', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'origin');
  const log = path.join(root, 'checks');
  const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'remote', 'add', 'origin', remote);
  write('package.json', JSON.stringify({ name: 'example', version: '1.0.0', scripts: {
    typecheck: 'node verify.cjs', test: 'node verify.cjs', build: 'node verify.cjs',
  } }));
  write('package-lock.json', JSON.stringify({ name: 'example', version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: 'example', version: '1.0.0' },
  } }));
  write('.gitignore', 'node_modules/\n');
  write('verify.cjs', `
    const fs = require('node:fs');
    const step = process.env.npm_lifecycle_event;
    fs.appendFileSync(process.env.CHECK_LOG, step + '\\n');
    if (step === 'test' && (fs.existsSync('broken') || !/^[123]$/.test(process.env.VITEST_MAX_FORKS))) process.exit(1);
  `);
  write('common', 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'push', '-q', 'origin', 'main');
  const base = git(repo, 'rev-parse', 'HEAD');
  const current = () => git(remote, 'rev-parse', 'main');
  const dir = shipDirectory(repo);
  function change(name, file, value = name) {
    const tree = path.join(root, name);
    git(repo, 'worktree', 'add', '-q', '--detach', tree, base);
    fs.writeFileSync(path.join(tree, file), value + '\n');
    git(tree, 'add', '.');
    git(tree, 'commit', '-qm', name);
    return tree;
  }
  function start(cwd, ...flags) {
    const script = fileURLToPath(new URL('./ship.mjs', import.meta.url));
    const child = spawn(process.execPath, [script, ...flags], {
      cwd, windowsHide: true, env: { ...process.env, AGENTPWA_DATA_DIR: root, CHECK_LOG: log,
        AGENTPWA_JOB_CACHE: path.join(root, 'jobs'), AGENTPWA_BUILD_SLOTS: path.join(root, 'slots'),
        AGENTPWA_NIGHT_HUB_TREE: path.join(root, 'missing'), VITEST_MAX_FORKS: '10', npm_config_offline: 'true' },
    });
    let output = '', err = '';
    child.stdout.on('data', (s) => { output += s; });
    child.stderr.on('data', (s) => { err += s; });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          const result = JSON.parse(output);
          assert.equal(code, result.result === 'failed' ? 1 : 0, err);
          resolve(result);
        } catch (e) { reject(new Error(err + output, { cause: e })); }
      });
    });
  }
  async function together(trees) {
    // 先に検査枠を押さえ、Windows の起動時間に左右されず全員を同じ組に入れる。
    const lock = new DatabaseSync(path.join(dir, 'lock.db'));
    lock.exec('BEGIN IMMEDIATE');
    const jobs = [];
    try {
      for (const tree of trees) {
        jobs.push(start(tree));
        const until = Date.now() + 30000;
        for (;;) {
          const db = new DatabaseSync(path.join(dir, 'queue.db'));
          try {
            db.exec('PRAGMA busy_timeout=5000');
            if (db.prepare("SELECT name FROM sqlite_master WHERE name='jobs'").get() &&
                db.prepare('SELECT count(*) AS n FROM jobs').get().n === jobs.length) break;
          } finally { db.close(); }
          assert.ok(Date.now() < until, '受付待ちが長すぎます');
          await delay(100);
        }
      }
    } finally { lock.close(); }
    return Promise.all(jobs);
  }

  const a = change('first', 'common'), b = change('second', 'b'), conflict = change('third', 'common');
  const [one, two, three] = await together([a, b, conflict]);
  assert.equal(one.result, 'shipped', JSON.stringify(one));
  assert.equal(two.result, 'shipped', JSON.stringify(two));
  assert.equal(three.result, 'failed');
  assert.match(three.notes.join(' '), /自動統合/);
  assert.equal(one.to, two.to);
  assert.equal(one.to, current());
  for (const tree of [a, b]) git(repo, 'merge-base', '--is-ancestor', git(tree, 'rev-parse', 'HEAD'), current());
  assert.equal(fs.readFileSync(log, 'utf8'), 'typecheck\ntest\nbuild\n');
  assert.equal((await start(b)).result, 'none');
  const early = await start(conflict);
  assert.equal(early.result, 'failed');
  assert.match(early.notes[0], /受付前に競合/);
  assert.equal(early.source, git(conflict, 'rev-parse', 'HEAD'));

  const good = change('good', 'ok'), bad = change('bad', 'broken');
  assert.equal((await start(good, '--dry-run')).result, 'dry-run');
  assert.equal(current(), one.to);
  const [fail, pass] = await together([bad, good]);
  assert.equal(fail.result, 'failed');
  assert.match(fail.notes[0], /npm test/);
  assert.equal(pass.result, 'shipped', JSON.stringify(pass));
  assert.equal(git(remote, 'show', 'main:ok'), 'good');
  assert.equal(git(remote, 'ls-tree', 'main', 'broken'), '');
  assert.equal(git(good, 'rev-parse', 'HEAD'), pass.source);
  fs.writeFileSync(path.join(good, 'forgotten.ts'), 'untracked');
  assert.match((await start(good)).notes[0], /未追跡/);
  fs.unlinkSync(path.join(good, 'forgotten.ts'));
  fs.writeFileSync(path.join(good, 'ok'), 'dirty');
  assert.equal((await start(good)).result, 'failed');
});
