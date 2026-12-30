// 外部の Git・Node・npm・aidb がない状態で、配布先の実体を隔離した設定から起動する。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const root = path.resolve(process.argv[2]);
const win = process.platform === 'win32';
const node = path.join(root, 'runtime', win ? 'node.exe' : 'node');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'AgentPWA test ')));
const project = path.join(tmp, '試験 project');
const config = path.join(tmp, 'config.json');
const home = path.join(tmp, '.aidb');
const env = {
  ...(win ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, USERPROFILE: tmp, APPDATA: tmp, LOCALAPPDATA: tmp } : {}),
  HOME: tmp, PATH: win ? path.join(process.env.SystemRoot, 'System32') : tmp,
  TEMP: tmp, TMP: tmp, AGENTPWA_CONFIG: config, AIDB_HOME: home,
};
const options = { cwd: root, env, encoding: 'utf8', timeout: 30000 };
async function unusedPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
const port = await unusedPort();
let dbPort;
do { dbPort = await unusedPort(); } while (port === dbPort);
const base = 'http://127.0.0.1:' + port;
const aidb = (...args) => JSON.parse(execFileSync(node, ['aidb/bin/aidb.js', ...args], options));
fs.mkdirSync(home);
fs.mkdirSync(project);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: dbPort }));
fs.writeFileSync(config, JSON.stringify({ port, projectRoots: [tmp], folders: [{ path: project, name: 'test', agent: 'codex' }],
  aidb: { url: 'http://127.0.0.1:' + dbPort, dbTokens: { existing: 'sample' } } }));
// AI が未導入でもビルドや npm を呼ばず、既存設定を壊さずに再試行を案内する。
const before = fs.readFileSync(config, 'utf8');
const setup = spawnSync(node, ['packages/hub/dist/setup.mjs', '--ai=claude'], { ...options, input: '' });
assert.equal(setup.status, 1);
assert.match(setup.stdout, /setup-windows\.cmd/);
assert.doesNotMatch(setup.stdout, /npm run|npm link/);
assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')).folders, JSON.parse(before).folders);
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'version.json')));
assert.equal(manifest.platform, process.platform);
assert.equal(manifest.node, execFileSync(node, ['--version'], options).trim());
// 配布先のランタイムだけで画像変換用のネイティブ依存を読み込めること。
execFileSync(node, ['-e', "require('sharp')({create:{width:4,height:4,channels:3,background:'red'}}).webp().toBuffer()"], options);
assert.equal(manifest.aidb.version, aidb('--version').version);
if (win) assert.equal(JSON.parse(execFileSync(env.ComSpec, ['/d', '/c', 'bin\\aidb.cmd --version'], options)).version, manifest.aidb.version);

async function check(restart) {
  const proc = spawn(node, ['packages/hub/dist/main.mjs'], { ...options, timeout: 0, stdio: ['ignore', 'ignore', 'inherit'] });
  const closed = once(proc, 'close');
  let browser;
  try {
    for (let i = 0; i < 150; i++) {
      assert.equal(proc.exitCode, null, 'Hub 起動失敗');
      if (await fetch(base + '/api/info').then(r => r.ok, () => false)) break;
      await delay(100);
    }
    const info = await (await fetch(base + '/api/info')).json();
    assert.equal(typeof info.protocolVersion, 'number');
    browser = await chromium.launch(win ? { channel: 'msedge' } : { executablePath: chromium.executablePath() });
    const page = await browser.newPage({ viewport: { width: restart ? 390 : 1280, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.waitForSelector('#root > *', { timeout: 15000 });
    assert.deepEqual(errors, []);
    if (!restart) {
      const file = path.join(home, 'config.json');
      const previous = fs.readFileSync(file);
      fs.writeFileSync(file, JSON.stringify({ host: '0.0.0.0', port: dbPort }));
      const rejected = await page.evaluate(async dir => (await fetch('/api/projects/aidb', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: dir, template: 'basic' }),
      })).status, project);
      fs.writeFileSync(file, previous);
      assert.equal(rejected, 409);
      assert.ok(!fs.existsSync(path.join(project, '.aidb')));
    }
    const result = await page.evaluate(async dir => {
      const r = await fetch('/api/projects/aidb', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: dir, template: 'basic' }) });
      if (!r.ok) throw new Error('管理表の準備失敗 ' + r.status + ' ' + await r.text());
      return (await r.json()).db;
    }, project);
    assert.ok(result);
    if (!restart) aidb('--db', result, 'add', 'todo', '--json', '{"title":"test-item"}', '--actor', 'test');
    assert.equal(aidb('--db', result, 'ls', 'todo').items[0].title, 'test-item');
    return result;
  } finally {
    await browser?.close();
    if (proc.exitCode === null) proc.kill();
    await closed;
  }
}
try {
  const db = await check(false);
  const data = fs.readFileSync(config, 'utf8');
  aidb('stop');
  assert.equal(await check(true), db);
  assert.equal(fs.readFileSync(config, 'utf8'), data);
  console.log('Hub・Web・AIDB 起動、再起動後の設定と管理表の保持を確認');
} finally {
  aidb('stop');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
