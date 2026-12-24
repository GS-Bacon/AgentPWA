import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobPlan, trySlots } from './job-memory.mjs';

test('残量と前回の負荷に応じて開始待ち、排他、並列数を決める', () => {
  assert.deepEqual(jobPlan(600, 500, true), { wait: true, exclusive: true, workers: 1 });
  assert.deepEqual(jobPlan(1200, 500, true), { wait: false, exclusive: true, workers: 2 });
  assert.equal(jobPlan(1700, 1400, true).workers, 1);
  assert.equal(jobPlan(1700, 1400, true).exclusive, true);
  assert.deepEqual(jobPlan(2200, 500, true), { wait: false, exclusive: false, workers: 3 });
});

test('2 件の通常処理と排他処理が同じロックを共有し、途中取得の失敗でも解放する', { skip: process.platform !== 'linux' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = trySlots(dir, false);
  const b = trySlots(dir, false);
  assert.equal(trySlots(dir, false), null);
  a();
  assert.equal(trySlots(dir, true), null);
  const c = trySlots(dir, false);
  c();
  b();
  const both = trySlots(dir, true);
  assert.equal(trySlots(dir, false), null);
  both();
});
