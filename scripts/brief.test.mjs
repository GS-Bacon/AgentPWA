import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

function brief(input) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./brief.mjs', import.meta.url))], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('短い出力は改行も変えない', () => {
  const text = '検索結果\r\nabc\n';
  assert.equal(brief(text), text);
});

test('長い出力でも冒頭と末尾、中間のエラーを残す', () => {
  const out = brief('冒頭' + '行\n'.repeat(50000) + 'error TS123: 不一致\n'.repeat(20) + '終'.repeat(5000) + '末尾');
  assert.ok(out.length <= 3000);
  assert.ok(out.startsWith('冒頭') && out.endsWith('末尾'));
  assert.equal(out.match(/TS123/g)?.length, 1);
  assert.match(out, /抜粋/);
});
