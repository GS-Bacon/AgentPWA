import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const file = fileURLToPath(import.meta.url);
const script = fileURLToPath(new URL('./optional-rg.mjs', import.meta.url));
const run = (args, env) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });

test('任意検索で rg が見つからなければ失敗を伝える', () => {
  const result = run(['example', file], { PATH: file });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /rg/);
});

test('出力は一致行だけ。該当なしと読込・構文エラーを分ける', {
  skip: spawnSync('rg', ['--version']).status !== 0,
}, () => {
  const match = run(['-F', 'const script =', file]);
  assert.equal(match.status, 0);
  assert.match(match.stdout, /^const script =/);
  const absent = run(['^NEVER-MATCH$', file]);
  assert.equal(absent.status, 0);
  assert.equal(absent.stdout, '');
  for (const args of [['[', file], ['query', file + '.missing']]) {
    const failure = run(args);
    assert.equal(failure.status, 2);
    assert.ok(failure.stderr);
  }
});
