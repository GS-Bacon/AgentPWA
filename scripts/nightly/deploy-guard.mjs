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
  // 検査済みの出力を本番の外で用意する。古い検査結果はハッシュだけ残す。
  const dir = path.join(shipDirectory(tree), 'releases');
  fs.mkdirSync(dir, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dir, 'stage-'));
  for (const pkg of ['web', 'hub']) {
    const name = 'packages/' + pkg + '/dist';
    fs.cpSync(path.join(tree, name), path.join(stage, name), { recursive: true });
  }
  const release = path.join(dir, commit);
  if (!fs.existsSync(release)) fs.renameSync(stage, release);
  else fs.rmSync(stage, { recursive: true, force: true });
  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{40,64}$/.test(name) || name === commit) continue;
    const old = path.join(dir, name);
    if (Date.now() - fs.statSync(old).mtimeMs > 86400000) fs.rmSync(old, { recursive: true, force: true });
  }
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
    // 保存期限を過ぎた配信物を再作成するときも、既存の検査記録は正解として保持する。
    const file = record(tree, commit);
    if (fs.existsSync(file)) verifyFiles(copy, JSON.parse(fs.readFileSync(file, 'utf8')));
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

function aheadFile(tree) {
  return path.join(git(tree, 'rev-parse', '--absolute-git-dir'), 'agentpwa-web.json');
}

export function webCommit(tree, head) {
  const file = aheadFile(tree);
  if (!fs.existsSync(file)) return head;
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (info.base !== head || !/^[a-f0-9]{40,64}$/.test(info.web)) throw new Error('先行配信の記録と本番の版が一致しません');
  return info.web;
}

export function setWebCommit(tree, base, web) {
  const file = aheadFile(tree);
  if (base === web) fs.rmSync(file, { force: true });
  else {
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ base, web }));
    fs.renameSync(tmp, file);
  }
}

export function verifyDeployment(tree, commit, log, { readOnly = false } = {}) {
  checkSource(tree, commit);
  const web = webCommit(tree, commit);
  // 状態の問い合わせでは検査用 worktree の作成や再ビルドを行わない。
  const load = id => readOnly
    ? JSON.parse(fs.readFileSync(path.join(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'agentpwa-ship', 'builds', id + '.json'), 'utf8'))
    : ensureBuildRecord(tree, id, log);
  const expected = load(commit);
  if (web !== commit) {
    for (const name of Object.keys(expected)) if (name.startsWith('packages/web/')) delete expected[name];
    for (const [name, hash] of Object.entries(load(web))) if (name.startsWith('packages/web/')) expected[name] = hash;
  }
  verifyFiles(tree, expected);
  checkSource(tree, commit);
}

function verifyFiles(tree, expected) {
  const actual = artifacts(tree);
  const changed = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter(name => expected[name] !== actual[name]);
  if (changed.length) {
    throw new Error(`本番の配信ファイルが Git の検査用ビルドと異なります（${changed.length} 件）: ${changed.slice(0, 5).join(', ')}。本番の差分を退避し、変更元を確認してください`);
  }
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

// 本番の dist を空にしてビルドする時間をなくす。検査記録と照合したディレクトリを入れ替え、
// Hub の切り替えが確認できるまでは、取り消し用の旧版を同じボリュームに残す。
export function stageRelease(tree, commit, packages, log) {
  const dir = path.join(shipDirectory(tree), 'releases', commit);
  if (!fs.existsSync(dir)) reproduce(tree, commit, log);
  const tmp = fs.mkdtempSync(path.join(shipDirectory(tree), 'switch-'));
  const undo = [];
  const finish = (restore = false) => {
    if (restore) for (const op of undo.reverse()) op();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    fs.cpSync(dir, tmp, { recursive: true });
    verifyFiles(tmp, ensureBuildRecord(tree, commit, log));
    return {
      install() {
        for (const pkg of packages) {
          const name = 'packages/' + pkg + '/dist';
          const dest = path.join(tree, name);
          const backup = path.join(tmp, 'old-' + pkg);
          const candidate = path.join(tmp, name);
          fs.renameSync(dest, backup);
          undo.push(() => fs.renameSync(backup, dest));
          fs.renameSync(candidate, dest);
          undo.push(() => fs.renameSync(dest, candidate));
        }
      },
      finish,
    };
  } catch (e) {
    finish();
    throw e;
  }
}
