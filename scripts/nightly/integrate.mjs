#!/usr/bin/env node
// 夜に作ったブランチを main に取り込む（または確認用のブランチとして push する）。
// 夜の自動作業（run-night.mjs）と、朝の報告のセッション（morning-prompt.md）の両方から使う。
//
//   node scripts/nightly/integrate.mjs --todo <ID> --agent claude|codex --branch <ブランチ> [--source <パス>|origin] [--review] [--allow-shared]
//
// 取り込み（既定）: 取り込み用の worktree（AgentPWA-night-merge）で origin/main の上に cherry-pick し、
//   担当範囲・公開してはいけない語・typecheck・test・build を確かめてから origin main に push する。
// --review: 同じ確かめをして、origin の night/<ID> に push する（main には入れない。朝に確認してもらう）。
// --allow-shared: packages/shared の変更も取り込む（ユーザーが確認したときだけ）。
// 結果は 1 行の JSON: { ok, commit?, branch?, files, reason?, detail? }。reason は公開してよい短い文、detail は非公開のログ向け
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shipDirectory, withShipLock } from './ship-queue.mjs';
import { CODEX_PATHS, DATA_DIR, SHARED_PATHS, changedFiles, checkTree, ensureDeps, forbiddenTerms, git, gitTry, leaksInCommits, makeLogger, places } from './lib.mjs';

export function prepareMergeTree(log) {
  const p = places();
  if (!fs.existsSync(path.join(p.merge, '.git'))) {
    git(p.hub, 'fetch', '-q', 'origin');
    git(p.hub, 'worktree', 'add', '-q', '--detach', p.merge, 'origin/main');
    log?.(`worktree を作った: ${p.merge}`);
  }
  return p.merge;
}

/** @returns {{ ok: boolean, commit?: string, branch?: string, files: string[], reason?: string, detail?: string }} */
export function integrate(options, log = () => {}) {
  return withShipLock(shipDirectory(places().hub), () => integrateLocked(options, log), log);
}

function integrateLocked({ todo, agent, branch, source = 'origin', review = false, allowShared = false }, log) {
  const tree = prepareMergeTree(log);
  const fail = (reason, detail = '', files = []) => {
    gitTry(tree, 'cherry-pick', '--abort');
    gitTry(tree, 'reset', '-q', '--hard');
    return { ok: false, reason, detail, files };
  };

  git(tree, 'fetch', '-q', 'origin');
  gitTry(tree, 'cherry-pick', '--abort');
  git(tree, 'reset', '-q', '--hard');
  git(tree, 'clean', '-fdq');
  git(tree, 'checkout', '-q', '--detach', 'origin/main');

  const f = gitTry(tree, 'fetch', '-q', source === 'origin' ? 'origin' : source, branch);
  if (f.code !== 0) return fail(`ブランチ ${branch} を取れなかった`, f.err);
  const tip = git(tree, 'rev-parse', 'FETCH_HEAD');
  const base = git(tree, 'merge-base', tip, 'origin/main');
  const range = `${base}..${tip}`;
  const commits = gitTry(tree, 'rev-list', '--reverse', range).out.split('\n').filter(Boolean);
  if (commits.length === 0) return fail('コミットが無い（もう取り込み済みか、何も変えていない）');

  const files = changedFiles(tree, range);
  // 担当範囲（CLAUDE.md・AGENTS.md の担当表）
  const isCodex = (file) => CODEX_PATHS.some((re) => re.test(file));
  const outside = agent === 'codex' ? files.filter((x) => !isCodex(x)) : files.filter(isCodex);
  if (outside.length) return fail(`${agent} の担当範囲の外のファイルを変えている`, outside.join(', '), files);
  if (!allowShared && !review && files.some((x) => SHARED_PATHS.some((re) => re.test(x)))) {
    return fail('packages/shared（共同管理）を変えているので、自動では取り込まない', '', files);
  }
  if (files.includes('scripts/nightly/night-settings.json')) return fail('夜の権限の設定は夜の作業では変えない', '', files);

  const leaks = leaksInCommits(tree, range, forbiddenTerms());
  if (leaks.length) return fail('公開リポジトリに書いてはいけない語が入っている', `語: ${leaks.join(' / ')}`, files);

  const pick = gitTry(tree, 'cherry-pick', '--allow-empty', ...commits);
  if (pick.code !== 0) return fail('main と衝突して取り込めない', pick.err.slice(-1500), files);

  ensureDeps(tree, log);
  const check = checkTree(tree, log);
  if (!check.ok) return fail(`確かめに失敗（${check.step}）`, check.tail, files);

  const head = git(tree, 'rev-parse', 'HEAD');
  // 試すとき用: push せずに、確かめまでで終える
  if (process.env.NIGHT_NO_PUSH === '1') {
    log(`no-push: ${todo}（${head.slice(0, 7)}）`);
    return { ok: true, commit: head, branch: review ? `night/${todo}` : undefined, files, dryRun: true };
  }
  if (review) {
    const name = `night/${todo}`;
    // night/* は夜の作業だけが使うので、作り直しのときは上書きする
    const push = gitTry(tree, 'push', '-q', 'origin', `+${head}:refs/heads/${name}`);
    if (push.code !== 0) return fail(`${name} を push できない`, push.err, files);
    log(`review: ${todo} → ${name}（${head.slice(0, 7)}）`);
    return { ok: true, commit: head, branch: name, files };
  }
  const push = gitTry(tree, 'push', '-q', 'origin', `${head}:refs/heads/main`);
  if (push.code !== 0) return fail('origin main に push できない（main が先に進んだかもしれない）', push.err, files);
  log(`merged: ${todo}（${head.slice(0, 7)}）`);
  return { ok: true, commit: head, files };
}

// コマンドとして動かしたとき
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const todo = opt('todo');
  const agent = opt('agent') ?? 'claude';
  const branch = opt('branch') ?? `night/${todo}`;
  if (!todo || !/^[A-Z]+-[A-Z0-9]+$/.test(todo) || !['claude', 'codex'].includes(agent)) {
    console.error('使い方: integrate.mjs --todo <ID> --agent claude|codex [--branch <ブランチ>] [--source <パス>|origin] [--review] [--allow-shared]');
    process.exit(2);
  }
  const log = makeLogger(path.join(DATA_DIR, 'nightly', 'integrate.log'));
  try {
    const r = integrate({ todo, agent, branch, source: opt('source') ?? 'origin', review: argv.includes('--review'), allowShared: argv.includes('--allow-shared') }, log);
    process.stdout.write(JSON.stringify(r) + '\n');
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, reason: '取り込みの途中で失敗', detail: e.message, files: [] }) + '\n');
    process.exitCode = 1;
  }
}
