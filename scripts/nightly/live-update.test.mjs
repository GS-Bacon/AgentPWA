// 本番とは別のリポジトリ・設定・ポートで、ビルドした Hub と反映スクリプトを通す。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';
import { promisify } from 'node:util';
import { git, SCRIPT_REPO } from './lib.mjs';
import { canPreviewWeb, canReload } from './live-update.mjs';
import { rememberBuild, verifyDeployment, webCommit } from './deploy-guard.mjs';

test('常駐部・依存・共通契約の変更と未対応の Hub ではセッションを引き継がない', () => {
  const info = { liveUpdate: { version: 1, remaining: 32 } };
  assert.ok(canReload(['packages/hub/src/sessions.ts', 'packages/driver-codex/src/session.ts'], info));
  assert.ok(!canReload(['packages/hub/src/server.ts'], {}));
  for (const f of ['packages/hub/src/main.ts', 'packages/hub/src/db.ts', 'packages/runner/src/server.ts',
    'package-lock.json', 'packages/shared/src/protocol.ts']) assert.ok(!canReload([f], info));
  assert.ok(!canPreviewWeb(['packages/hub/src/api.ts']));
  assert.ok(!canPreviewWeb(['packages/shared/src/protocol.ts']));
  assert.ok(canPreviewWeb(['packages/hub/src/main.ts', 'packages/web/src/styles.css']));
});

test('作業中・質問・許可待ちのまま Hub を更新し、同じ Driver が回答を受け取る', { timeout: 120000 }, async t => {
  const root = fs.mkdtempSync(path.join(SCRIPT_REPO, 'node_modules', 'hub-test-'));
  const hub = path.join(root, 'hub'), check = path.join(root, 'check'), data = path.join(root, 'data');
  const write = (dir, name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const temp = createServer().listen(0, '127.0.0.1');
  await once(temp, 'listening');
  const port = temp.address().port;
  temp.close();
  const url = 'http://127.0.0.1:' + port;
  const env = { ...process.env, AGENTPWA_PORT: String(port), AGENTPWA_CONFIG: path.join(data, 'config.json'),
    AGENTPWA_DATA_DIR: data, AGENTPWA_NIGHT_HUB_TREE: hub, AGENTPWA_HUB_URL_NIGHT: url };
  write(data, 'config.json', JSON.stringify({ port, codex: 'fake', claudePath: path.join(root, 'missing'),
    folders: [{ name: 'test', path: root, agent: 'codex' }], allowedUsers: ['test@example.invalid'] }));
  git(root, 'init', '-q', '-b', 'main', hub);
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin');
  git(hub, 'remote', 'add', 'origin', path.join(root, 'origin'));
  git(hub, 'config', 'user.name', 'Test');
  git(hub, 'config', 'user.email', 'test@example.invalid');
  write(hub, '.gitignore', 'dist/\n');
  const status = status => ({ type: 'status', status });
  const fixture = (name, ...events) => write(hub, 'packages/hub/fixtures/codex/' + name + '.jsonl',
    events.map(e => JSON.stringify(e)).join('\n'));
  fixture('1', { type: 'approval_request', requestId: 'a', title: '確認', kind: 'command', choices: ['deny'] },
    status('waiting_approval'), status('idle'));
  fixture('2', { type: 'question', requestId: 'q', prompt: '質問' }, status('waiting_input'), status('idle'));
  fixture('3', status('running'), { type: '_sleep', ms: 30000 });
  const entry = 'packages/hub/dist/main.mjs';
  const index = 'packages/web/dist/index.html';
  const compile = async (tree, version) => {
    await build({ absWorkingDir: path.join(SCRIPT_REPO, 'packages/hub'), entryPoints: ['src/main.ts'],
      outfile: path.join(tree, entry), platform: 'node', target: 'node22', format: 'esm', bundle: true,
      external: ['fastify', '@fastify/static', '@fastify/websocket'], banner: { js: '// ' + version } });
    write(tree, index, '<div id="root">' + version + '</div>');
    write(tree, 'packages/web/dist/sw.js', '// ' + version);
  };
  await compile(hub, 1);
  git(hub, 'add', '.');
  git(hub, 'commit', '-qm', 'base');
  git(hub, 'worktree', 'add', '-q', '--detach', check);
  const first = git(hub, 'rev-parse', 'HEAD');
  await compile(check, 1);
  rememberBuild(check, first);
  child = spawn(process.execPath, [entry], { cwd: hub, env, windowsHide: true });
  let output = '';
  child.stderr.on('data', b => { output += b; });
  child.stdout.on('data', b => { output += b; });
  const api = async (route, body) => {
    const options = body ? { method: 'POST', headers: { origin: url, 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
    const res = await fetch(url + '/api/' + route, { ...options, signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    assert.ok(res.ok, text);
    return text && JSON.parse(text);
  };
  for (let i = 0; i < 100; i++) {
    if (await api('info').catch(() => null)) break;
    assert.ok(child.exitCode === null && i < 99, output);
    await sleep(100);
  }
  const sock = new WebSocket(url.replace('http:', 'ws:') + '/ws', { origin: url, handshakeTimeout: 5000 });
  await once(sock, 'open');
  const closed = once(sock, 'close');
  const start = () => api('sessions', { agent: 'codex', cwd: root, prompt: '試験' });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await start()).id);
  const states = () => Promise.all(ids.map(async id => (await api('sessions/' + id)).status));
  const expected = ['waiting_approval', 'waiting_input', 'running'];
  // 停止直前の検査でも保護する（最初の一覧取得の直後に作業が始まった場合）。
  const until = Date.now() + 8000;
  write(data, 'nightly/deploy-owner.json', JSON.stringify({ pid: process.pid }));
  write(data, 'nightly/live-request.json', JSON.stringify({ pid: process.pid, until, action: 'stop', from: first, to: first }));
  const reply = path.join(data, 'nightly/live-response.json');
  while (!fs.existsSync(reply) && Date.now() < until) await sleep(100);
  assert.equal(JSON.parse(fs.readFileSync(reply, 'utf8')).result, 'busy');
  assert.deepEqual(await states(), expected);
  write(check, 'packages/hub/src/server.ts', '2');
  write(check, 'packages/web/src/index.ts', '2');
  git(check, 'add', '.');
  git(check, 'commit', '-qm', 'update');
  git(check, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const second = git(check, 'rev-parse', 'HEAD');
  await compile(check, 2);
  rememberBuild(check, second);
  const script = path.join(SCRIPT_REPO, 'scripts/nightly/deploy-hub.mjs');
  const deploy = () => promisify(execFile)(process.execPath, [script], { cwd: hub, env, windowsHide: true, timeout: 40000 });
  const r = await deploy();
  assert.match(r.stdout, /"reloaded"/, output + r.stderr + r.stdout);
  await closed;
  assert.equal((await api('info')).hubCommit, second);
  verifyDeployment(hub, second);
  assert.match(await (await fetch(url)).text(), /2/);
  assert.deepEqual(await states(), expected);
  const action = (i, a) => api('sessions/' + ids[i] + '/action', a);
  await action(0, { type: 'approve', decision: 'deny', requestId: 'a' });
  await action(1, { type: 'answer', text: '返事', requestId: 'q' });
  await action(2, { type: 'send', text: '追記' });
  await sleep(1400);
  assert.deepEqual(await states(), ['idle', 'idle', 'running']);
  for (const [i, type] of ['approval_resolved', 'question_resolved', 'message'].entries()) {
    const events = await api('sessions/' + ids[i] + '/events');
    assert.equal(events.filter(e => e.type === type).length, 1);
    assert.deepEqual(events.map(e => e.seq), events.map((_, n) => n + 1));
    assert.ok(!events.some(e => e.status === 'stopped'));
  }
  assert.equal((await start()).status, 'waiting_approval');

  // 新版の事前確認で失敗すれば旧版のファイルと Driver がそのまま使える。
  const push = async (file, version, invalid = false) => {
    write(check, file, String(version));
    write(check, 'packages/web/src/index.ts', String(version));
    git(check, 'add', '.');
    git(check, 'commit', '-qm', 'update');
    git(check, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    const commit = git(check, 'rev-parse', 'HEAD');
    await compile(check, version);
    if (invalid) write(check, index, 'broken');
    rememberBuild(check, commit);
    return commit;
  };
  await push('packages/hub/src/server.ts', 3, true);
  const back = await deploy();
  assert.match(back.stdout, /"rolled_back"/, output + back.stderr + back.stdout);
  assert.equal((await api('info')).hubCommit, second);
  verifyDeployment(hub, second);
  assert.match(await (await fetch(url)).text(), /2/);
  await action(2, { type: 'send', text: '切り戻し後' });

  // 基盤の変更では作業中の Hub を止めず、互換な画面を先に配信する。
  write(check, 'packages/hub/src/server.ts', '2');
  const fourth = await push('packages/hub/src/main.ts', 4);
  const waiting = spawn(process.execPath, [script], { cwd: hub, env, windowsHide: true });
  const exited = once(waiting, 'exit');
  try {
    for (let i = 0; i < 100; i++) {
      const log = fs.readFileSync(path.join(data, 'nightly', 'deploy.log'), 'utf8');
      if (log.includes('先行配信した ' + fourth.slice(0, 7))) break;
      assert.ok(i < 99 && waiting.exitCode === null, 'Web の先行配信を確認できません');
      await sleep(200);
    }
    assert.equal(webCommit(hub, second), fourth);
    verifyDeployment(hub, second);
    assert.match(await (await fetch(url)).text(), /4/);
    assert.equal((await api('info')).hubCommit, second);
    await action(2, { type: 'send', text: '先行配信後' });
    write(hub, index, '手動変更');
    assert.throws(() => verifyDeployment(hub, second), /本番の配信ファイル/);
  } finally {
    fs.rmSync(path.join(data, 'nightly', 'deploy-owner.json'), { force: true });
    const timer = setTimeout(() => waiting.kill(), 10000);
    await exited;
    clearTimeout(timer);
  }
});
