// 本番の dist は Git の管理外。検査用のビルドから作った記録と照合し、手作業で配信した変更を上書きしない。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDeps, git, npm } from './lib.mjs';
import { shipDirectory } from './ship-queue.mjs';

function artifacts(tree) {
  const files = {};
  function visit(name) {
    const file = path.join(tree, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) visit(name + '/' + entry);
    } else if (stat.isFile()) {
      files[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } else {
      throw new Error(`配信先に通常のファイル以外がある: ${name}`);
    }
  }
  for (const pkg of ['web', 'hub']) {
    const dir = `packages/${pkg}/dist`;
    if (fs.existsSync(path.join(tree, dir))) visit(dir);
  }
  return files;
}

function record(tree, commit) {
  return path.join(shipDirectory(tree), 'builds', commit + '.json');
}

export function checkSource(tree, commit) {
  if (git(tree, 'rev-parse', 'HEAD') !== commit) throw new Error('検査中に HEAD が変わりました');
  const dirty = git(tree, 'status', '--porcelain', '--untracked-files=normal');
  if (dirty) throw new Error(`未コミットまたは未追跡の変更があります: ${dirty.slice(0, 300)}`);
}

// 昼・夜ともに、検査済みの別 worktree からだけ呼ぶ。本番のファイルを正解として登録しない。
export function rememberBuild(tree, commit) {
  checkSource(tree, commit);
  const files = artifacts(tree);
  for (const entry of ['web/dist/index.html', 'web/dist/sw.js', 'hub/dist/main.mjs']) {
    if (!files['packages/' + entry]) throw new Error(`検査用ビルドに ${entry} がありません`);
  }
  const file = record(tree, commit);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(files));
  fs.renameSync(tmp, file);
}

// 導入前のコミットや別のリポジトリからの push では記録が無い。配信先に触れず Git から再現する。
function reproduce(tree, commit, log) {
  log?.(`照合用に ${commit.slice(0, 7)} を別の worktree でビルド`);
  const copy = path.join(shipDirectory(tree), 'verify-' + randomUUID());
  git(tree, 'worktree', 'add', '-q', '--detach', copy, commit);
  try {
    ensureDeps(copy, log);
    const b = npm(copy, ['run', 'build']);
    if (b.code !== 0) throw new Error('照合用のビルドに失敗: ' + (b.out + b.err).slice(-500));
    rememberBuild(copy, commit);
  } finally {
    git(tree, 'worktree', 'remove', copy);
  }
}

export function ensureBuildRecord(tree, commit, log) {
  const file = record(tree, commit);
  if (!fs.existsSync(file)) reproduce(tree, commit, log);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function verifyDeployment(tree, commit, log, { readOnly = false } = {}) {
  checkSource(tree, commit);
  // 状態の問い合わせでは検査用 worktree の作成や再ビルドを行わない。
  const expected = readOnly
    ? JSON.parse(fs.readFileSync(path.join(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'agentpwa-ship', 'builds', commit + '.json'), 'utf8'))
    : ensureBuildRecord(tree, commit, log);
  const actual = artifacts(tree);
  const changed = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter(name => expected[name] !== actual[name]);
  if (changed.length) {
    throw new Error(`本番の配信ファイルが Git ${commit.slice(0, 7)} のビルドと異なります（${changed.length} 件）: ${changed.slice(0, 5).join(', ')}。本番の差分を退避し、変更元を確認してください`);
  }
  checkSource(tree, commit);
}

// 再起動を待つ間は持たない。実際の反映中だけ、次の予約・反映が途中の dist を読まないようにする。
export function lockDeployment(tree) {
  const db = new DatabaseSync(path.join(shipDirectory(tree), 'deploy.db'));
  try {
    db.exec('PRAGMA busy_timeout=300000; BEGIN IMMEDIATE');
    return () => db.close();
  } catch (e) {
    db.close();
    throw e;
  }
}
