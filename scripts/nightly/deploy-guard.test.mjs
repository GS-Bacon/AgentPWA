// node --test scripts/nightly/deploy-guard.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, run } from './lib.mjs';
import { rememberBuild, verifyDeployment } from './deploy-guard.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const hub = path.join(root, 'hub');
  const check = path.join(root, 'check');
  const origin = path.join(root, 'remote');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', hub);
  git(hub, 'config', 'user.name', 'Test');
  git(hub, 'config', 'user.email', 'test@example.invalid');
  git(hub, 'remote', 'add', 'origin', origin);
  const write = (tree, name, text) => {
    const file = path.join(tree, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const files = {
    'packages/web/dist/index.html': 'index',
    'packages/web/dist/sw.js': 'sw',
    'packages/web/dist/assets/sidebar.js': 'from git',
    'packages/hub/dist/main.mjs': 'hub',
  };
  write(hub, '.gitignore', 'dist/\nnode_modules/\n');
  write(hub, 'package.json', JSON.stringify({ name: 'example', version: '1.0.0', scripts: { build: 'node build.cjs' } }));
  write(hub, 'package-lock.json', JSON.stringify({ name: 'example', version: '1.0.0', lockfileVersion: 3,
    packages: { '': { name: 'example', version: '1.0.0' } } }));
  write(hub, 'build.cjs', `const fs = require('node:fs'), path = require('node:path');
    for (const [name, text] of Object.entries(${JSON.stringify(files)})) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, text);
    }`);
  git(hub, 'add', '.');
  git(hub, 'commit', '-qm', 'base');
  git(hub, 'push', '-q', 'origin', 'main');
  const head = git(hub, 'rev-parse', 'HEAD');
  git(hub, 'worktree', 'add', '-q', '--detach', check, head);
  for (const [name, text] of Object.entries(files)) {
    write(hub, name, text);
    write(check, name, text);
  }
  return { root, hub, head, check, write };
}

test('別の検査用ビルドと比較し、同名の書き換え・欠落・追加・ソースの変更を検出する', (t) => {
  const { hub, head, check, write } = setup(t);
  rememberBuild(check, head);
  verifyDeployment(hub, head);
  for (const file of ['packages/web/dist/sw.js', 'packages/web/dist/assets/sidebar.js', 'packages/hub/dist/main.mjs']) {
    write(hub, file, 'modified');
    assert.throws(() => verifyDeployment(hub, head), /本番の配信ファイル/);
    fs.unlinkSync(path.join(hub, file));
    assert.throws(() => verifyDeployment(hub, head), /本番の配信ファイル/);
    fs.copyFileSync(path.join(check, file), path.join(hub, file));
  }
  write(hub, 'packages/web/dist/extra.js', 'extra');
  assert.throws(() => verifyDeployment(hub, head), /extra.js/);
  write(hub, 'packages/web/new.ts', 'untracked');
  assert.throws(() => verifyDeployment(hub, head), /未追跡/);
});

test('初回も配信中の内容を正解にしない。手で差し替えた画面を残して反映前に停止する', (t) => {
  const { root, hub, head, write } = setup(t);
  const file = 'packages/web/dist/assets/sidebar.js';
  write(hub, file, 'manual');
  const script = fileURLToPath(new URL('./deploy-hub.mjs', import.meta.url));
  const result = run(process.execPath, [script, '--dry-run'], { cwd: hub, env: {
    ...process.env, AGENTPWA_DATA_DIR: root, AGENTPWA_NIGHT_HUB_TREE: hub,
    AGENTPWA_HUB_URL_NIGHT: 'http://127.0.0.1:1', npm_config_offline: 'true',
  } });
  assert.equal(result.code, 1, result.out + result.err);
  assert.match(result.out, /sidebar.js/);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(hub, file), 'utf8'), 'manual');
  assert.doesNotMatch(git(hub, 'worktree', 'list'), /agentpwa-ship\/verify-/);
  write(hub, file, 'from git');
  verifyDeployment(hub, head);
});

test('Hub を再起動せずに Web だけ更新した後、その変更を取り消すと Web の再ビルドが必要になる', (t) => {
  const { root, hub, head, check, write } = setup(t);
  rememberBuild(check, head);
  write(hub, 'packages/web/src/sidebar.ts', 'update');
  git(hub, 'add', '.');
  git(hub, 'commit', '-qm', 'update');
  const current = git(hub, 'rev-parse', 'HEAD');
  git(check, 'checkout', '-q', '--detach', current);
  rememberBuild(check, current);
  git(check, 'revert', '--no-edit', current);
  rememberBuild(check, git(check, 'rev-parse', 'HEAD'));
  git(check, 'push', '-q', 'origin', 'HEAD:main');
  const script = fileURLToPath(new URL('./deploy-hub.mjs', import.meta.url));
  const mock = `globalThis.fetch = async () => Response.json({hubCommit: '${head}'})`;
  const result = run(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), script, '--dry-run'], {
    cwd: hub, env: { ...process.env, AGENTPWA_DATA_DIR: root, AGENTPWA_NIGHT_HUB_TREE: hub },
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /Web だけ/);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), current);
});
