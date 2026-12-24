// node --test scripts/nightly/deploy-guard.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, run } from './lib.mjs';
import { restartRelease } from './restart-release.mjs';
import { rememberBuild, setWebCommit, verifyDeployment, webCommit } from './deploy-guard.mjs';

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

function restartFixture(t) {
  const { hub, head: from, check, write } = setup(t);
  rememberBuild(check, from);
  write(check, 'packages/hub/src/main.ts', 'new');
  git(check, 'add', '.');
  git(check, 'commit', '-qm', 'update');
  const to = git(check, 'rev-parse', 'HEAD');
  write(check, 'packages/web/dist/index.html', 'new web');
  write(check, 'packages/hub/dist/main.mjs', 'new hub');
  rememberBuild(check, to);
  const calls = [];
  const options = {
    from, to, log() {}, notes: [],
    stop() { calls.push('stop'); return true; },
    start(commit) { calls.push(commit); verifyDeployment(hub, commit); return true; },
    stopCandidate() { calls.push('stop candidate'); return true; },
  };
  return { hub, from, to, calls, options, write };
}

test('新版の配信物が検査記録と違うときは Hub に停止を依頼しない', async t => {
  const { hub, from, to, calls, options, write } = restartFixture(t);
  write(hub, '.git/agentpwa-ship/releases/' + to + '/packages/web/dist/index.html', 'modified');
  await assert.rejects(restartRelease(hub, options), /index.html/);
  assert.deepEqual(calls, []);
  verifyDeployment(hub, from);
});

test('停止を拒否されたら配信先を変えず、次の試行で検査済みの新版を起動する', async t => {
  const { hub, from, to, calls, options } = restartFixture(t);
  assert.equal(await restartRelease(hub, { ...options, stop: () => false }), undefined);
  verifyDeployment(hub, from);
  assert.equal(await restartRelease(hub, options), 'restarted');
  assert.deepEqual(calls, ['stop', to]);
  assert.equal(fs.readFileSync(path.join(hub, 'packages/hub/dist/main.mjs'), 'utf8'), 'new hub');
});

test('新版が起動できなければ先行配信中の Web も含め停止前の状態で再起動する', async t => {
  const { hub, from, to, calls, options, write } = restartFixture(t);
  write(hub, 'packages/web/dist/index.html', 'new web');
  setWebCommit(hub, from, to);
  const result = await restartRelease(hub, {
    ...options, start(commit) { options.start(commit); return commit === from; },
  });
  assert.equal(result, 'rolled_back');
  assert.deepEqual(calls, ['stop', to, 'stop candidate', from]);
  assert.equal(webCommit(hub, from), to);
  verifyDeployment(hub, from);
});

test('停止後の配信ファイルの照合失敗でも旧版を再ビルドせず起動する', async t => {
  const { hub, from, calls, options, write } = restartFixture(t);
  const result = await restartRelease(hub, {
    ...options,
    stop() {
      const dir = '.git/agentpwa-ship/';
      const stage = fs.readdirSync(path.join(hub, dir)).find(name => name.startsWith('switch-'));
      write(hub, dir + stage + '/packages/web/dist/index.html', 'invalid');
      return true;
    },
  });
  assert.equal(result, 'rolled_back');
  assert.match(options.notes[0], /index.html/);
  assert.deepEqual(calls, [from]);
  verifyDeployment(hub, from);
});

test('新版が使用中なら切り戻しのために配信ファイルを変更しない', async t => {
  const { hub, to, options } = restartFixture(t);
  const result = await restartRelease(hub, { ...options, start: () => false, stopCandidate: () => false });
  assert.equal(result, 'failed');
  verifyDeployment(hub, to);
});

test('保存期限後の再ビルドが異なるときは検査記録を変えず停止前に中断する', async t => {
  const { hub, from, to, calls, options } = restartFixture(t);
  const dir = path.join(hub, '.git/agentpwa-ship');
  const record = path.join(dir, 'builds', to + '.json');
  const before = fs.readFileSync(record);
  fs.rmSync(path.join(dir, 'releases', to), { recursive: true });
  await assert.rejects(restartRelease(hub, options), /index.html/);
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readFileSync(record), before);
  verifyDeployment(hub, from);
});

test('Windows の改行設定でも Web の配信元は LF で取り出し、画像は変えない', t => {
  const { root, hub, write } = setup(t);
  git(hub, 'config', 'core.autocrlf', 'true');
  write(hub, '.gitattributes', fs.readFileSync(new URL('../../.gitattributes', import.meta.url)));
  const files = ['packages/web/index.html', 'packages/web/public/icon.svg', 'packages/web/public/push-sw.js'];
  for (const file of files) write(hub, file, 'line\r\n');
  const png = 'packages/web/public/icon.png';
  const binary = Buffer.from([0, 13, 10, 255]);
  write(hub, png, binary);
  git(hub, 'add', '.');
  const out = path.join(root, 'out');
  git(hub, 'checkout-index', '-a', '--prefix=' + out.replaceAll('\\', '/') + '/');
  for (const file of files) assert.equal(fs.readFileSync(path.join(out, file), 'utf8'), 'line\n');
  assert.deepEqual(fs.readFileSync(path.join(out, png)), binary);
});
