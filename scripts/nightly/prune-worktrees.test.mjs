import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIN_AGE_MS, decide, findUnregistered, hasRegularFiles, pruneSummary, removeEmptyTree } from './prune-worktrees.mjs';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prune-test-'));
}

/** リンク（Windows はジャンクション）を作る */
function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

const now = Date.now();
const clean = (p) => ({ path: p, head: 'abc', branch: null, locked: false, bare: false, exists: true, merged: true, trackedDirty: false, untracked: 0, lastTouched: now - MIN_AGE_MS - 1 });

test('元のリポジトリの直下の .work-* も片付けの候補になる', () => {
  const parent = path.join(os.tmpdir(), 'p');
  const root = path.join(parent, 'AgentPWA');
  const ctx = { parent, root, protectedPaths: [root], sessionCwds: [], now };
  assert.deepEqual(decide(clean(path.join(root, '.work-fix-a')), ctx), { remove: true });
  assert.deepEqual(decide(clean(path.join(parent, 'AgentPWA-fix-b')), ctx), { remove: true });
  // 場所違い（リポジトリと同じ階層の .work-*、ほかのフォルダの中の .work-*）は対象外
  assert.equal(decide(clean(path.join(parent, '.work-x')), ctx).reason, '対象外の場所');
  assert.equal(decide(clean(path.join(root, 'packages', '.work-x')), ctx).reason, '対象外の場所');
  // ほかの条件はそのまま
  assert.equal(decide({ ...clean(path.join(root, '.work-c')), merged: false }, ctx).remove, false);
  assert.equal(decide(clean(path.join(root, '.work-d')), { ...ctx, sessionCwds: [path.join(root, '.work-d', 'packages')] }).reason, 'セッションの作業フォルダ');
});

test('リンクだけが入ったフォルダは消え、リンクの先は残る', () => {
  const dir = tmp();
  try {
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
    const left = path.join(dir, 'AgentPWA-old');
    link(target, path.join(left, 'node_modules', '@agentpwa', 'hub'));
    // 先が無いリンク（消した worktree の packages を指していたもの）
    link(path.join(dir, 'gone'), path.join(left, 'node_modules', '@agentpwa', 'web'));
    assert.equal(hasRegularFiles(left), false);
    assert.equal(removeEmptyTree(left), true);
    assert.equal(fs.existsSync(left), false);
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('通常のファイルがあるフォルダは消さない', () => {
  const dir = tmp();
  try {
    const backup = path.join(dir, 'AgentPWA-backup');
    fs.mkdirSync(path.join(backup, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(backup, 'a', 'b', 'file.txt'), 'x');
    assert.equal(hasRegularFiles(backup), true);
    assert.equal(removeEmptyTree(backup), false);
    assert.equal(fs.existsSync(path.join(backup, 'a', 'b', 'file.txt')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('登録されていない AgentPWA-* / .work-* を探し、固定・登録済み・セッションのものは除く', () => {
  const parent = tmp();
  try {
    const root = path.join(parent, 'AgentPWA');
    for (const d of ['AgentPWA/.work-old', 'AgentPWA/.work-live', 'AgentPWA/packages', 'AgentPWA-old', 'AgentPWA-hub', 'AgentPWA-reg', 'AgentPWA-busy', 'Other', '.work-outside']) {
      fs.mkdirSync(path.join(parent, d), { recursive: true });
    }
    const ctx = { parent, root, protectedPaths: [root], sessionCwds: [path.join(parent, 'AgentPWA-busy')], now };
    const found = findUnregistered(ctx, [root, path.join(parent, 'AgentPWA-reg'), path.join(root, '.work-live')]).map((p) => path.relative(parent, p).replace(/\\/g, '/')).sort();
    assert.deepEqual(found, ['AgentPWA-old', 'AgentPWA/.work-old']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('朝の報告に空の残りの数を出す', () => {
  const lines = pruneSummary({ result: 'pruned', removed: [], kept: [], leftovers: ['AgentPWA-a', '.work-b'], freedBytes: 0, errors: [] });
  assert.deepEqual(lines, ['worktree を消した後の空のフォルダを 2 個片付けた']);
});
