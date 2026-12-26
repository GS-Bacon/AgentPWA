import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { findMatches, localUrl, preview, testPlan, workPath } from './work.mjs';
import { git, must, verificationSteps } from './nightly/lib.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('別の作業や外部ディレクトリを再利用しない', () => {
  assert.throws(() => workPath(root, '..'));
  assert.throws(() => workPath(root, 'x/y'));
  assert.throws(() => workPath(root, undefined));
  assert.throws(() => testPlan(root, ['package.json']));
  assert.throws(() => testPlan(root, []));
  assert.deepEqual([...testPlan(root, ['scripts/work.test.mjs', 'packages/web/test/workDetails.test.tsx'])],
    [['.', ['scripts/work.test.mjs']], ['packages/web', ['test/workDetails.test.tsx']]]);
});

test('小さいマシンと旧版の手順も保つ。通常のビルドには型検査が残る', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).scripts;
  assert.deepEqual(verificationSteps(scripts, true), [['run', 'verify:parallel'], ['run', 'build:checked']]);
  assert.deepEqual(verificationSteps(scripts, false), [['run', 'typecheck'], ['test'], ['run', 'build:checked']]);
  assert.deepEqual(verificationSteps({}, true), [['run', 'typecheck'], ['test'], ['run', 'build']]);
  assert.match(scripts.typecheck, /tsc -p packages\/web/);
  assert.match(JSON.parse(fs.readFileSync(path.join(root, 'packages/web/package.json'))).scripts.build, /tsc -p/);
});

test('一時リポジトリの最新の版から作業を準備して、依存・文脈・重複拒否を確かめる', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(dir, 'repo');
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  for (const f of ['docs/architecture.md', 'docs/protocol.md', 'packages/shared/src/protocol.ts']) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), '## 2. sample\n### section\n');
  }
  fs.writeFileSync(path.join(repo, 'docs/architecture.md'), '## 2. Paths\n| `sample/` | description | Shared |\n### section\n');
  fs.writeFileSync(path.join(repo, 'packages/shared/src/protocol.ts'), 'export type sample = string;\n');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"sample","version":"1.0.0"}');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'sample');
  git(repo, 'remote', 'add', 'origin', repo);
  const tree = workPath(repo, 'demo-2');
  const data = JSON.parse(must(process.execPath, [path.join(root, 'scripts/work.mjs'), 'start', 'demo-2', 'sample'],
    { cwd: repo, env: { ...process.env, npm_config_offline: 'true', AIDB_HOME: path.join(dir, 'empty') } }));
  assert.equal(data.head, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(data.tree, tree);
  assert.equal(data.owners, '`sample/` Shared');
  assert.deepEqual(data.types, ['1 sample']);
  assert.ok(data.files.includes('docs/protocol.md'));
  assert.equal(data.count, 3);
  assert.ok(data.hits.some(line => line.startsWith('docs/protocol.md:1 ')));
  assert.ok(fs.existsSync(path.join(tree, 'node_modules', '.night-lock-hash')));
  assert.throws(() => workPath(repo, 'demo-2'), /既存/);
});

test('検索は定義とテストを優先し、件数・範囲・該当なし・実行エラーを区別する', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-find-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => findMatches(dir, 'sample'));
  git(dir, 'init', '-q');
  fs.mkdirSync(path.join(dir, 'packages/test'), { recursive: true });
  for (let i = 0; i < 15; i++) fs.writeFileSync(path.join(dir, 'packages/test', i + '.ts'), 'sample()\n');
  fs.writeFileSync(path.join(dir, 'packages/定義.ts'), '// sample\nexport async function sample() {}\n');
  fs.writeFileSync(path.join(dir, 'packages/other.ts'), 'sample(); // --[x]\n');
  git(dir, 'add', '.');
  const result = findMatches(dir, 'sample');
  assert.equal(result.count, 18);
  assert.equal(result.fileCount, 17);
  assert.equal(result.hits.length, 10);
  assert.match(result.hits[0], /定義.ts:2 export/);
  assert.match(result.hits[1], /packages\/test\//);
  assert.ok(result.hits.some(line => line.includes('other.ts')));
  assert.equal(findMatches(dir, '--[x]').count, 1);
  assert.equal(findMatches(dir, 'sample', ['packages/test']).count, 15);
  assert.deepEqual(findMatches(dir, 'absent').hits, []);
  assert.throws(() => findMatches(dir, ''));
});

test('プレビュー対象をローカルの HTTP(S) に限る', () => {
  for (const bad of ['file:///data', 'https://localhost.example.org', 'http://user@localhost/', 'http://localhost@outside.invalid/']) {
    assert.throws(() => localUrl(bad));
  }
  assert.equal(localUrl('http://127.0.0.1:1234'), 'http://127.0.0.1:1234/');
});

test('3画面で横にはみ出した要素とコンソールエラーを検出する', { skip: !process.env.WORK_BROWSER_TEST }, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<meta name="viewport" content="width=device-width"><div style="width:600px">sample</div><script>console.error("example")</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await preview('http://127.0.0.1:' + server.address().port);
  t.after(() => {
    for (const s of result.screens) fs.unlinkSync(s.file);
    fs.rmdirSync(path.dirname(result.screens[0].file));
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.screens.map(s => s.overflow > 0), [false, false, true]);
  for (const screen of result.screens) {
    assert.ok(screen.errors.includes('example'));
    assert.ok(fs.statSync(screen.file).size > 100);
  }
});
