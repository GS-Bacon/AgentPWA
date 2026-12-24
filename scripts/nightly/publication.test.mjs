// 実ネットワークを使わず、通常 push と同じフック呼び出しを検査する。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { leaksInCommits } from './publication.mjs';

const script = fileURLToPath(new URL('./publication.mjs', import.meta.url));

test('送信直前に履歴・ファイル・参照を検査する。別 worktree にも効き、拒否した内容を表示しない', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'origin');
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const env = { ...process.env, AGENTPWA_DATA_DIR: data, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig') };
  function run(cwd, command, args, ok = true) {
    const r = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
    if (ok) assert.equal(r.status, 0, r.stderr);
    else {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /push を中止/);
      assert.doesNotMatch(r.stderr, /PrivateSample|HiddenFolder/i);
    }
    return r.stdout.trim();
  }
  const git = (...args) => run(repo, 'git', args);
  const reject = (...args) => run(repo, 'git', ['push', 'origin', ...args], false);
  const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
  const commit = (msg = 'change') => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  run(root, 'git', ['init', '-q', '-b', 'main', repo]);
  git('init', '-q', '--bare', '-b', 'main', remote);
  git('config', 'user.name', 'Demo');
  git('config', 'user.email', 'demo@example.invalid');
  git('remote', 'add', 'origin', remote);
  const base = commit('base');
  git('push', '-q', 'origin', 'main');
  const stale = commit('archived');
  git('switch', '-q', '--detach', base);
  const install = () => run(repo, process.execPath, [script, '--install']);
  install();
  const rules = path.join(repo, '.git', 'agentpwa-private.json');
  fs.writeFileSync(rules, JSON.stringify({ base, terms: ['PrivateSample', 'Q17'], blocked: [stale] }));
  install();
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ folders: [{ name: 'HiddenFolder' }] }));
  reject(stale + ':refs/heads/old');
  git('merge', '-q', '--no-ff', '-m', 'merge', stale);
  reject('HEAD:refs/heads/revive');
  git('switch', '-q', '--detach', base);
  write('sample.txt', '++PrivateSample\n');
  commit();
  write('sample.txt', 'ok\n');
  const cleaned = commit();
  assert.deepEqual(leaksInCommits(repo, base + '..' + cleaned, []), ['非公開の語句またはパス']);
  reject('HEAD:refs/heads/main');
  git('switch', '-q', '--detach', base);
  write('sample.txt', 'ok\n');
  const good = commit();
  git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  git('tag', '-a', 'note', '-m', 'PrivateSample');
  reject('refs/tags/note');
  reject('HEAD:refs/heads/Ｑ１７');
  git('tag', '-a', 'valid', '-m', 'safe');
  git('push', '-q', 'origin', 'valid');
  for (const [name, content, msg] of [
    ['example', 'ok', 'HiddenFolder'],
    ['PrivateSample.txt', 'ok'],
    ['.env', 'test'],
    ['test.md', 'sk-' + 'z'.repeat(36)],
    ['test.md', 'Ｑ１７'],
  ]) {
    git('switch', '-q', '--detach', good);
    write(name, content);
    commit(msg);
    reject('HEAD:refs/heads/main');
  }
  const other = path.join(root, 'other');
  git('worktree', 'add', '-q', '--detach', other, 'HEAD');
  run(other, 'git', ['push', 'origin', 'HEAD:refs/heads/other'], false);
  assert.equal(run(remote, 'git', ['rev-parse', 'main']), good);
  git('push', '-q', 'origin', ':refs/tags/valid');
  fs.writeFileSync(rules, '{}');
  reject(good + ':refs/heads/invalid');
});
