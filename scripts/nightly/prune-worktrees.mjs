// 作業の worktree（AgentPWA-* と .work-*）のうち、取り込みが済んで使われていないものを片付ける。
// CLAUDE.md の決まりで作業ごとに worktree を作るが、取り込み（ship.mjs）の後に消す仕組みが無く、溜まっていた。
//
//   node scripts/nightly/prune-worktrees.mjs [--apply] [--repo <フォルダ>]
//
// 既定は一覧だけ（何も消さない）。--apply で消す。夜の作業（run-night.mjs）が始めに --apply で流す。
// 消すのは、次を全部満たす worktree だけ:
// - リポジトリと同じフォルダに並ぶ AgentPWA-* か、元のリポジトリの直下の .work-*（scripts/work.mjs start が作る）で、
//   固定の worktree（FIXED_NAMES）・元のリポジトリ・このスクリプトの worktree でない
// - ロックされていない
// - HEAD が origin/main に取り込み済み（merge-base --is-ancestor）
// - 追跡しているファイルに未コミットの変更が無く、未追跡のファイルも無い（.gitignore のもの（node_modules など）は消える）
// - Hub のどのセッションの作業フォルダでもない（/api/sessions の cwd。Hub に届かなければ何も消さない）
// - HEAD が最後に動いてから（コミット・切り替え）MIN_AGE_MS 以上たっている。ship.mjs が取り込んだ版のままなら SHIPPED_MIN_AGE_MS
//   （作ったばかりの worktree は、取り込み済み・未変更に見えるため）
// 消したら、その worktree のブランチも、origin/main に取り込み済みなら消す（main と night/* は残す）。最後に git worktree prune。
// git worktree remove の後に、node_modules のリンク（Windows のジャンクション）だけが入ったフォルダが残るので、
// 通常のファイルが 1 つも無ければ（リンクはたどらない）消す。登録されていない AgentPWA-* / .work-* の空の残りも同じく消す。
// 結果は 1 行の JSON: { result: 'dry-run'|'pruned'|'failed', removed[], kept[], leftovers[], freedBytes, errors[] }
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NIGHT_ROOT, SCRIPT_REPO, gitTry, hubGet, readJson, run, writeUtf8 } from './lib.mjs';

/** 消さない worktree（フォルダの名前） */
export const FIXED_NAMES = ['AgentPWA', 'AgentPWA-hub', 'AgentPWA-night', 'AgentPWA-night-merge', 'AgentPWA-night-codex'];
export const MIN_AGE_MS = 6 * 60 * 60 * 1000;
export const SHIPPED_MIN_AGE_MS = 60 * 60 * 1000;
/** ship.mjs が取り込んだ worktree の記録（片付けの候補） */
export const CANDIDATES_FILE = path.join(NIGHT_ROOT, 'prune-candidates.json');

/** git worktree list --porcelain を読む */
export function parseWorktrees(text) {
  const list = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length).trim(), head: null, branch: null, locked: false, prunable: false, bare: false };
      list.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
    else if (line === 'bare') cur.bare = true;
  }
  return list;
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
/** child が dir そのものか、その中か（Windows の大文字小文字と区切りの違いを無視） */
export function isInside(child, dir) {
  const c = norm(child);
  const d = norm(dir);
  return c === d || c.startsWith(`${d}/`);
}

/**
 * 1 つの worktree を消してよいか。wt は parseWorktrees の 1 件に、調べた結果を足したもの:
 *   exists, merged, trackedDirty, untracked（数）, lastTouched（ms）, shippedCommit（ship.mjs の記録。無ければ undefined）
 * ctx: { parent, protectedPaths[], sessionCwds[], now }
 * 返り値: { remove: true } か { remove: false, reason }
 */
/** 片付けの対象になる場所と名前か（リポジトリと同じフォルダの AgentPWA-*、元のリポジトリの直下の .work-*） */
export function isWorkPlace(p, ctx) {
  const name = path.basename(p);
  const dir = norm(path.dirname(p));
  return (dir === norm(ctx.parent) && name.startsWith('AgentPWA-')) || (!!ctx.root && dir === norm(ctx.root) && name.startsWith('.work-'));
}

export function decide(wt, ctx) {
  const name = path.basename(wt.path);
  if (!isWorkPlace(wt.path, ctx)) return { remove: false, reason: '対象外の場所' };
  if (FIXED_NAMES.includes(name) || ctx.protectedPaths.some((p) => norm(p) === norm(wt.path))) return { remove: false, reason: '固定の worktree' };
  if (wt.bare) return { remove: false, reason: 'bare' };
  if (wt.locked) return { remove: false, reason: 'ロックされている' };
  if (!wt.exists) return { remove: false, reason: 'フォルダが無い（git worktree prune で消える）' };
  if (!wt.merged) return { remove: false, reason: '未取り込みのコミットがある', unmerged: true };
  if (wt.trackedDirty) return { remove: false, reason: '未コミットの変更がある' };
  if (wt.untracked > 0) return { remove: false, reason: `未追跡のファイルが ${wt.untracked} 個ある` };
  if (ctx.sessionCwds.some((c) => isInside(c, wt.path))) return { remove: false, reason: 'セッションの作業フォルダ' };
  const minAge = wt.shippedCommit && wt.shippedCommit === wt.head ? SHIPPED_MIN_AGE_MS : MIN_AGE_MS;
  if (!Number.isFinite(wt.lastTouched) || ctx.now - wt.lastTouched < minAge) return { remove: false, reason: '最近使われた' };
  return { remove: true };
}

/** フォルダの大きさ（バイト）。リンクはたどらない */
export function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          total += fs.lstatSync(p).size;
        } catch {
          /* 読めないものは数えない */
        }
      }
    }
  }
  return total;
}

/** フォルダの中に通常のファイルが 1 つでもあるか。リンク（シンボリックリンク・ジャンクション）はたどらず、数えない。読めなければ「ある」とする */
export function hasRegularFiles(dir) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let names;
    try {
      names = fs.readdirSync(d);
    } catch {
      return true;
    }
    for (const n of names) {
      const p = path.join(d, n);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        return true;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(p);
      else return true;
    }
  }
  return false;
}

/**
 * 通常のファイルが無いフォルダを消す。リンクはリンクそのものだけを消し、先はたどらない
 * （fs.rmSync の recursive に任せず、ジャンクションの先を消さないように 1 つずつ消す）。
 * 返り値: 消せたら true。通常のファイルがある・消せないものがあれば false（途中で見つけたら何も消さない）
 */
export function removeEmptyTree(dir) {
  if (!fs.existsSync(dir) || hasRegularFiles(dir)) return false;
  const rm = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        try {
          fs.unlinkSync(p);
        } catch {
          // Windows のジャンクション・ディレクトリへのリンクは rmdir で消す（先は消えない）
          fs.rmdirSync(p);
        }
      } else if (st.isDirectory()) rm(p);
      else throw new Error(`通常のファイルがある: ${p}`);
    }
    fs.rmdirSync(d);
  };
  try {
    rm(dir);
    return true;
  } catch {
    return false;
  }
}

/** 登録されていない AgentPWA-* / .work-* のフォルダ（worktree を消した後の残りなど）を探す */
export function findUnregistered(ctx, registered) {
  const reg = new Set(registered.map(norm));
  const out = [];
  for (const [dir, prefix] of [[ctx.parent, 'AgentPWA-'], [ctx.root, '.work-']]) {
    if (!dir) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith(prefix)) continue;
      const p = path.join(dir, e.name);
      if (reg.has(norm(p)) || FIXED_NAMES.includes(e.name) || ctx.protectedPaths.some((q) => norm(q) === norm(p))) continue;
      if (ctx.sessionCwds.some((c) => isInside(c, p))) continue;
      out.push(p);
    }
  }
  return out;
}

/**
 * worktree の HEAD が最後に動いた時刻（.git/worktrees/<名前> の HEAD と logs/HEAD。コミット・切り替え・作ったとき）。
 * index は見ない（git status をほかから流しただけで書き直され、時刻が今になる）。
 * 作業中の変更は、未コミットの変更・未追跡のファイルとして別に見ている
 */
function lastTouched(tree) {
  const gitDir = gitTry(tree, 'rev-parse', '--absolute-git-dir').out.trim();
  if (!gitDir) return NaN;
  let t = NaN;
  for (const f of ['HEAD', path.join('logs', 'HEAD')]) {
    try {
      const m = fs.statSync(path.join(gitDir, f)).mtimeMs;
      if (!(t >= m)) t = m;
    } catch {
      /* 無いものは見ない */
    }
  }
  return t;
}

function inspect(wt) {
  const exists = fs.existsSync(wt.path);
  if (!exists || wt.bare) return { ...wt, exists };
  // status は --no-optional-locks で、ほかの worktree の index を書き直させない
  const touched = lastTouched(wt.path);
  const merged = !!wt.head && gitTry(wt.path, 'merge-base', '--is-ancestor', wt.head, 'origin/main').code === 0;
  const tracked = gitTry(wt.path, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=no');
  const all = gitTry(wt.path, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal');
  const untracked = all.out.split(/\r?\n/).filter((l) => l.startsWith('??')).length;
  // status が失敗したときは、変更があるものとして扱う
  return { ...wt, exists, merged, trackedDirty: tracked.code !== 0 || !!tracked.out.trim(), untracked: all.code !== 0 ? 1 : untracked, lastTouched: touched };
}

export async function prune({ apply = false, repo = SCRIPT_REPO, now = Date.now(), log = () => {} } = {}) {
  const errors = [];
  if (gitTry(repo, 'fetch', '-q', 'origin').code !== 0) errors.push('git fetch に失敗（手元の origin/main で判定した）');
  const list = parseWorktrees(gitTry(repo, 'worktree', 'list', '--porcelain').out);
  if (!list.length) return { result: 'failed', removed: [], kept: [], leftovers: [], freedBytes: 0, errors: ['git worktree list が読めない'] };
  let sessionCwds;
  try {
    sessionCwds = (await hubGet('/api/sessions')).map((s) => s.cwd).filter((c) => typeof c === 'string');
  } catch (e) {
    return { result: 'failed', removed: [], kept: [], leftovers: [], freedBytes: 0, errors: [`Hub に届かないので、使われていないか確かめられない: ${e.message}`] };
  }
  const candidates = readJson(CANDIDATES_FILE, []);
  const shipped = new Map((Array.isArray(candidates) ? candidates : []).filter((c) => c?.tree && c?.commit).map((c) => [norm(c.tree), c.commit]));
  const ctx = {
    parent: path.dirname(list[0].path),
    root: list[0].path,
    // 元のリポジトリ（一覧の先頭）と、このスクリプトを動かしている worktree
    protectedPaths: [list[0].path, repo],
    sessionCwds,
    now,
  };
  const removed = [];
  const kept = [];
  for (const raw of list) {
    const wt = inspect({ ...raw, shippedCommit: shipped.get(norm(raw.path)) });
    const d = decide(wt, ctx);
    if (!d.remove) {
      if (d.reason !== '対象外の場所' && d.reason !== '固定の worktree') kept.push({ name: path.basename(wt.path), branch: wt.branch, reason: d.reason, unmerged: !!d.unmerged });
      continue;
    }
    const bytes = dirSize(wt.path);
    const item = { name: path.basename(wt.path), branch: wt.branch, bytes };
    if (!apply) {
      removed.push(item);
      continue;
    }
    // --force は付けない（未追跡・変更があれば git が断る）
    const r = run('git', ['-C', repo, 'worktree', 'remove', wt.path]);
    if (r.code !== 0) {
      errors.push(`${item.name} を消せない: ${(r.err || r.out).trim().slice(0, 300)}`);
      continue;
    }
    log(`worktree を消した: ${item.name}（${Math.round(bytes / 1e6)}MB）`);
    // node_modules のリンクだけが入ったフォルダが残ることがある（Windows）
    if (fs.existsSync(wt.path) && !removeEmptyTree(wt.path)) errors.push(`${item.name} のフォルダが残った（通常のファイルがあるか、消せないものがある）`);
    if (wt.branch && wt.branch !== 'main' && !wt.branch.startsWith('night/') && gitTry(repo, 'merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, 'origin/main').code === 0) {
      const b = run('git', ['-C', repo, 'branch', '-D', wt.branch]);
      if (b.code === 0) item.branchDeleted = true;
      else errors.push(`ブランチ ${wt.branch} を消せない: ${(b.err || b.out).trim().slice(0, 200)}`);
    }
    removed.push(item);
  }
  // 登録されていない空の残り（前に消した worktree のフォルダなど）
  const leftovers = [];
  for (const p of findUnregistered(ctx, list.map((w) => w.path))) {
    if (hasRegularFiles(p)) continue;
    if (apply && !removeEmptyTree(p)) {
      errors.push(`${path.basename(p)}（空の残り）を消せない`);
      continue;
    }
    leftovers.push(path.basename(p));
  }
  if (leftovers.length) log(`空の残りのフォルダを${apply ? '消した' : '消せる'}: ${leftovers.join(', ')}`);
  if (apply) {
    gitTry(repo, 'worktree', 'prune');
    // 候補の記録から、もう無い worktree を外す
    const left = (Array.isArray(candidates) ? candidates : []).filter((c) => c?.tree && fs.existsSync(c.tree));
    writeUtf8(CANDIDATES_FILE, JSON.stringify(left));
  }
  return { result: apply ? 'pruned' : 'dry-run', removed, kept, leftovers, freedBytes: removed.reduce((n, i) => n + i.bytes, 0), errors };
}

/** ship.mjs が取り込んだ worktree を候補として記録する（その場では消さない。作業中のセッション自身の作業フォルダなので） */
export function recordShipped(tree, commit, file = CANDIDATES_FILE) {
  const list = readJson(file, []);
  const next = (Array.isArray(list) ? list : []).filter((c) => c?.tree && norm(c.tree) !== norm(tree));
  next.push({ tree, commit, at: new Date().toISOString() });
  writeUtf8(file, JSON.stringify(next.slice(-200)));
}

/** 朝の報告に載せる 1〜2 行 */
export function pruneSummary(r) {
  const gb = (n) => `${(n / 1e9).toFixed(1)}GB`;
  const lines = [];
  if (r.result === 'failed') return [`worktree の片付けに失敗: ${r.errors.join(' / ').slice(0, 300)}`];
  const verb = r.result === 'pruned' ? '片付けた' : '片付けられる';
  if (r.removed.length) lines.push(`作業の worktree を ${r.removed.length} 個${verb}（${gb(r.freedBytes)}）`);
  if (r.leftovers?.length) lines.push(`worktree を消した後の空のフォルダを ${r.leftovers.length} 個${verb}`);
  const unmerged = r.kept.filter((k) => k.unmerged);
  if (unmerged.length) lines.push(`未取り込みのコミットがある worktree が ${unmerged.length} 個（消していない）: ${unmerged.map((k) => k.branch ?? k.name).join(', ').slice(0, 300)}`);
  if (r.errors.length) lines.push(`worktree の片付けで: ${r.errors.join(' / ').slice(0, 300)}`);
  return lines;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--repo');
  const repo = i >= 0 ? path.resolve(argv[i + 1]) : SCRIPT_REPO;
  prune({ apply: argv.includes('--apply'), repo, log: (m) => process.stderr.write(`[prune] ${m}\n`) })
    .then((r) => {
      process.stdout.write(JSON.stringify(r) + '\n');
      if (r.result === 'failed') process.exitCode = 1;
    })
    .catch((e) => {
      process.stdout.write(JSON.stringify({ result: 'failed', removed: [], kept: [], leftovers: [], freedBytes: 0, errors: [e.message] }) + '\n');
      process.exitCode = 1;
    });
}
