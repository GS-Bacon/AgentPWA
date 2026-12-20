#!/usr/bin/env node
// node scripts/nightly/ship.mjs [--dry-run]
// 昼の取り込みを同じリポジトリで直列化し、同時に届いた変更はまとめて確かめる。
// 呼び出し元の worktree は変更しない。標準出力は依頼ごとに従来どおり結果の JSON を1行。
import { enqueue, shipDirectory, withShipLock } from './ship-queue.mjs';
import { checkSource, lockDeployment, rememberBuild, verifyDeployment } from './deploy-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { checkTree, ensureDeps, forbiddenTerms, git, gitTry, hubTree, leaksInCommits, run } from './lib.mjs';
import { recordShipped } from './prune-worktrees.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const log = (msg) => process.stderr.write(`[ship] ${msg}\n`);

function schedule(tree, from, to) {
  const hub = hubTree(tree);
  const deploy = hub ? path.join(hub, 'scripts', 'nightly', 'deploy-hub.mjs') : undefined;
  if (!deploy || !fs.existsSync(deploy)) return { result: 'shipped', from, to, notes: ['本番の Hub の worktree が見つからないので、反映は予約していない'] };
  const d = run(process.execPath, [deploy, '--detach'], { cwd: hub });
  const line = d.out.trim().split(/\r?\n/).pop() ?? '';
  let scheduled;
  try {
    scheduled = JSON.parse(line);
  } catch {
    scheduled = { result: 'failed', notes: [(d.err || d.out).slice(-500)] };
  }
  return { result: 'shipped', from, to, notes: [`反映: ${scheduled.result}`, ...(scheduled.notes ?? [])] };
}

function checkLeaks(tree, range, terms) {
  const leaks = leaksInCommits(tree, range, terms);
  if (leaks.length) throw new Error(`公開できない語がコミットに入っている: ${leaks.join(', ')}`);
}

// 元のハッシュを維持する。衝突したときに作業中のファイルやインデックスを残さない。
function combine(tree, base, head) {
  if (gitTry(tree, 'merge-base', '--is-ancestor', base, head).code === 0) return head;
  if (gitTry(tree, 'merge-base', '--is-ancestor', head, base).code === 0) return base;
  const merge = gitTry(tree, 'merge-tree', '--write-tree', base, head);
  if (merge.code !== 0) {
    throw new Error('自動統合できません。最新の origin/main と競合を確認してください。' + (merge.out || merge.err).slice(-800));
  }
  const object = merge.out.split(/\r?\n/)[0];
  return git(tree, 'commit-tree', object, '-p', base, '-p', head, '-m', '並行して検証を依頼された変更を取り込む');
}

function verifyCheckout(check, to) {
  if (git(check, 'rev-parse', 'HEAD') !== to || git(check, 'status', '--porcelain')) {
    throw new Error('検査用 worktree に変更があります。内容を確認してください');
  }
}

function batch(tree, dir, jobs, finish, active, retry = true) {
  git(tree, 'fetch', '-q', 'origin', 'main');
  const from = git(tree, 'rev-parse', 'origin/main');
  const terms = forbiddenTerms();
  let to = from;
  const accepted = [];
  for (const job of jobs) {
    try {
      if (!active(job)) continue;
      checkSource(job.tree, job.head);
      if (gitTry(tree, 'merge-base', '--is-ancestor', job.head, from).code === 0) {
        finish(job, { result: 'none', from, to: from, notes: ['すでに origin/main に取り込み済み'] });
        continue;
      }
      checkLeaks(tree, `${from}..${job.head}`, terms);
      to = combine(tree, to, job.head);
      accepted.push(job);
    } catch (e) {
      finish(job, { result: 'failed', from, notes: [e.message] });
    }
  }
  if (!accepted.length) return;

  const range = `${from}..${to}`;
  checkLeaks(tree, range, terms);
  const check = path.join(dir, 'check');
  if (!fs.existsSync(path.join(check, '.git'))) {
    git(tree, 'worktree', 'add', '-q', '--detach', check, to);
  } else {
    if (git(check, 'status', '--porcelain')) throw new Error('検査用 worktree に未保存の変更があります');
    git(check, 'checkout', '-q', '--detach', to);
  }
  log(`${accepted.length}件を検証 ${from.slice(0, 7)} → ${to.slice(0, 7)}`);
  ensureDeps(check, log);
  verifyCheckout(check, to);
  const result = checkTree(check, log);
  if (!result.ok) {
    if (accepted.length > 1) {
      log('検査失敗。半分ずつ分けて原因を切り分けます');
      const mid = Math.ceil(accepted.length / 2);
      for (const part of [accepted.slice(0, mid), accepted.slice(mid)]) {
        batch(tree, dir, part, finish, active, retry);
      }
    } else {
      finish(accepted[0], { result: 'failed', from, to, notes: [`${result.step} が通らない`, result.tail.slice(-1500)] });
    }
    return;
  }
  verifyCheckout(check, to);
  const hub = hubTree(tree);
  if (hub && fs.existsSync(path.join(hub, 'scripts', 'nightly', 'deploy-hub.mjs'))) {
    rememberBuild(check, to);
    const unlock = lockDeployment(hub);
    try {
      verifyDeployment(hub, git(hub, 'rev-parse', 'HEAD'), log);
    } finally {
      unlock();
    }
  }
  if (dryRun) {
    finish(accepted[0], { result: 'dry-run', from, to, notes: [git(tree, 'log', '--oneline', range)] });
    return;
  }
  // 検査中の取消・変更があれば、その変更を外した版で再検査する。
  const live = accepted.filter((job) => {
    if (!active(job)) return false;
    try {
      checkSource(job.tree, job.head);
      return true;
    } catch (e) {
      finish(job, { result: 'failed', from, notes: [e.message] });
      return false;
    }
  });
  if (live.length !== accepted.length) {
    if (live.length) batch(tree, dir, live, finish, active, retry);
    return;
  }

  const push = gitTry(tree, 'push', 'origin', `${to}:refs/heads/main`);
  if (push.code !== 0) {
    if (retry && /non-fast-forward|fetch first/.test(push.err)) {
      log('外部から main が更新されたため、最新の版で一度だけ再検査します');
      return batch(tree, dir, live, finish, active, false);
    }
    throw new Error(`git push に失敗: ${(push.err || push.out).slice(-1000)}`);
  }

  log(`origin/main を ${from.slice(0, 7)} → ${to.slice(0, 7)} に上げた`);
  const shipped = schedule(tree, from, to);
  for (const job of live) {
    try {
      recordShipped(job.tree, job.head);
    } catch (e) {
      log(`片付けの候補に記録できない: ${e.message}`);
    }
    finish(job, shipped);
  }
}

function main() {
  if (argv.some((arg) => arg !== '--dry-run')) throw new Error('使い方: node scripts/nightly/ship.mjs [--dry-run]');
  const tree = git(process.cwd(), 'rev-parse', '--show-toplevel');
  const head = git(tree, 'rev-parse', 'HEAD');
  checkSource(tree, head);
  // 最新の main と既に衝突している依頼は検査枠を待たせない。受付後にも必ず再判定する。
  if (!dryRun) {
    git(tree, 'fetch', '-q', 'origin', 'main');
    const base = git(tree, 'rev-parse', 'origin/main');
    if (gitTry(tree, 'merge-base', '--is-ancestor', base, head).code !== 0) {
      const preview = gitTry(tree, 'merge-tree', '--write-tree', base, head);
      if (preview.code === 1) return { result: 'failed', from: base, source: head,
        notes: ['受付前に競合を検出。自動統合できません。' + preview.out.slice(-800)] };
    }
  }
  const dir = shipDirectory(tree);
  const runBatch = (jobs, finish, active) => batch(tree, dir, jobs, finish, active);
  if (!dryRun) return enqueue(dir, tree, head, runBatch, log);

  // 試行で本番の依頼を引き受けたり、他の依頼に試行のコミットを混ぜたりしない。
  let result;
  withShipLock(dir, () => runBatch([{ tree, head }], (_, r) => { result = r; }, () => true), log);
  return result;
}

let r;
try {
  r = main();
} catch (e) {
  r = { result: 'failed', notes: [e.message] };
}
process.stdout.write(JSON.stringify(r) + '\n');
if (r.result === 'failed') process.exitCode = 1;
