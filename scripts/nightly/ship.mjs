#!/usr/bin/env node
// 昼のセッションで頼まれた直し・機能を、main に取り込んで本番の Hub に反映する（CLAUDE.md の共通ルール）。
// リポジトリの .claude/settings.json は、反映のためにこのスクリプトだけを許可している（git push 全部は許可しない）。
//
//   node scripts/nightly/ship.mjs [--dry-run]
//
// 今の worktree の HEAD について、次の順に行う。どこかで止まったら、何もプッシュしない。
// 1. 追跡しているファイルに、コミットしていない変更が無いこと（確かめた版とプッシュする版を同じにする）
// 2. origin/main の先にあること（fast-forward だけ。force push はしない。遅れていれば rebase してから流し直す）
// 3. 足したコミットのメッセージと行に、公開できない語（プロジェクトの名前・パス・セッションの題など）が無いこと
// 4. typecheck・test・build が通ること
// 5. git push origin HEAD:main
// 6. 本番の Hub の worktree の deploy-hub.mjs --detach で反映を予約する（作業中のセッションが無くなってから再起動する）
// プッシュしたら、この worktree を片付けの候補に記録する（夜に prune-worktrees.mjs が消す）
// --dry-run は 1〜4 だけ。結果は 1 行の JSON で標準出力に出す: { result: 'shipped'|'none'|'dry-run'|'failed', from, to, notes[] }
import fs from 'node:fs';
import path from 'node:path';
import { checkTree, forbiddenTerms, git, gitTry, leaksInCommits, run } from './lib.mjs';
import { recordShipped } from './prune-worktrees.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const log = (msg) => process.stderr.write(`[ship] ${msg}\n`);

/** 本番の Hub が動いている worktree（同じリポジトリの worktree のうち AgentPWA-hub。環境変数で変えられる） */
function hubTree(tree) {
  if (process.env.AGENTPWA_NIGHT_HUB_TREE) return process.env.AGENTPWA_NIGHT_HUB_TREE;
  const list = gitTry(tree, 'worktree', 'list', '--porcelain').out;
  for (const line of list.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const p = line.slice('worktree '.length).trim();
    if (path.basename(p) === 'AgentPWA-hub') return p;
  }
  return undefined;
}

function main() {
  const tree = git(process.cwd(), 'rev-parse', '--show-toplevel');
  const dirty = gitTry(tree, 'status', '--porcelain', '--untracked-files=no').out.trim();
  if (dirty) return { result: 'failed', notes: [`コミットしていない変更がある（自分の変更をコミットしてから流す）: ${dirty.slice(0, 300)}`] };

  git(tree, 'fetch', '-q', 'origin', 'main');
  const from = git(tree, 'rev-parse', 'origin/main');
  const to = git(tree, 'rev-parse', 'HEAD');
  if (from === to) return { result: 'none', from, to, notes: ['HEAD は origin/main と同じ（プッシュするものが無い）'] };
  if (gitTry(tree, 'merge-base', '--is-ancestor', from, to).code !== 0) {
    return { result: 'failed', from, to, notes: ['HEAD が origin/main の先にない。git rebase origin/main してから流し直す'] };
  }

  const range = `${from}..${to}`;
  const leaks = leaksInCommits(tree, range, forbiddenTerms());
  if (leaks.length) return { result: 'failed', from, to, notes: [`公開できない語がコミットに入っている: ${leaks.join(', ')}`] };

  const check = checkTree(tree, log);
  if (!check.ok) return { result: 'failed', from, to, notes: [`${check.step} が通らない`, check.tail.slice(-1500)] };
  if (dryRun) return { result: 'dry-run', from, to, notes: [gitTry(tree, 'log', '--oneline', range).out.trim()] };

  const push = run('git', ['-C', tree, 'push', 'origin', 'HEAD:main']);
  if (push.code !== 0) return { result: 'failed', from, to, notes: [`git push に失敗: ${(push.err || push.out).slice(-1000)}`] };
  log(`origin/main を ${from.slice(0, 7)} → ${to.slice(0, 7)} に上げた`);
  // この worktree を片付けの候補にする（作業中のセッション自身の作業フォルダなので、ここでは消さない。夜に prune-worktrees.mjs が消す）
  try {
    recordShipped(tree, to);
  } catch (e) {
    log(`片付けの候補に記録できない: ${e.message}`);
  }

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

let r;
try {
  r = main();
} catch (e) {
  r = { result: 'failed', notes: [e.message] };
}
process.stdout.write(JSON.stringify(r) + '\n');
if (r.result === 'failed') process.exitCode = 1;
