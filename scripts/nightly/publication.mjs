// 検査部を Git 共通の hooks にコピーし、古い worktree や送信対象ブランチのコードを実行しない。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const dataDir = process.env.AGENTPWA_DATA_DIR || path.join(os.homedir(), '.agentpwa');
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const zero = /^0+$/;
const normalize = s => s.normalize('NFKC').toLowerCase().replaceAll('\\', '/').replace(/\/+/g, '/');
const git = (cwd, ...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});
const common = tree => git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
const rulesFile = tree => path.join(common(tree), 'agentpwa-private.json');

/**
 * 公開してはいけない語の一覧。設定ファイル（プロジェクトの名前・パス・タグ・マシン・許可したユーザー）と、
 * hub.db のセッションの題から作る。AgentPWA 自身の名前は除く
 */
export function forbiddenTerms() {
  try {
    return loadTerms();
  } catch {
    throw Error('公開検査用の設定またはセッション一覧を読み取れません');
  }
}

function loadTerms() {
  const terms = new Set();
  const add = (v) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (t.length >= 4 && !/^agentpwa/i.test(t)) terms.add(t);
  };
  const file = path.join(dataDir, 'config.json');
  const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  add(cfg.machineName);
  for (const u of cfg.allowedUsers ?? []) add(u);
  for (const f of cfg.folders ?? []) {
    add(f.name);
    add(f.path);
    for (const t of f.tags ?? []) if (typeof t?.name === 'string' && t.name.length >= 2) terms.add(t.name);
  }
  for (const m of cfg.machines ?? []) {
    add(m.name);
    add(m.host);
  }
  // Windows の制限下では userInfo() が失敗するため、保護対象のホームを直接取得する。
  add(os.homedir());
  const dbFile = path.join(dataDir, 'hub.db');
  if (fs.existsSync(dbFile)) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      for (const r of db.prepare("SELECT json_extract(data, '$.title') AS title FROM sessions").all()) {
        if (typeof r.title === 'string' && r.title.trim().length >= 6) terms.add(r.title.trim());
      }
    } finally {
      db.close();
    }
  }
  return [...terms];
}

// 照合した文字列そのものはエラーや公開ログに出さない。
function policy(tree, terms, required) {
  const file = rulesFile(tree);
  const local = (required || fs.existsSync(file)) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { terms: [], blocked: [] };
  if (!local.terms.every(t => typeof t === 'string' && t.trim()) ||
      !local.blocked.every(h => oid.test(h)) || (required && !oid.test(local.base))) throw Error('検査設定が不正です');
  const blocked = new Set(local.blocked);
  const words = [...new Set([...terms, ...local.terms].map(normalize))];
  const matches = words.map(t => {
    if (t.length >= 4) return s => s.includes(t);
    const escaped = t.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|[^a-z0-9])' + escaped + '([^a-z0-9]|$)');
    return s => re.test(s);
  });
  function check(text) {
    const s = normalize(text);
    if (matches.some(match => match(s))) return '非公開の語句またはパス';
    if (/\b(?:gh[pousr]_|github_pat_|sk-|tskey-)[a-z0-9_-]{20,}|-----begin (?:[a-z0-9 ]+ )?private key-----|x-agentpwa-token['"]?\s*[:=]\s*['"]?[a-f0-9]{24,}/.test(s)) return '認証情報の可能性';
    if (s.match(/\b[a-f0-9]{40,64}\b/g)?.some(id => blocked.has(id))) return '旧履歴への参照';
  }
  return { blocked, base: local.base, check };
}

function inspect(tree, revisions, rules) {
  // 既存ブランチへの追加だけでなく、新規ブランチ・マージの別の親もたどる。
  const log = (...args) => git(tree, 'log', '--root', '--no-renames', '--diff-merges=first-parent',
    '--no-color', '--no-textconv', '--no-ext-diff', ...args, ...revisions, '--');
  const ids = git(tree, 'rev-list', ...revisions, '--').trim().split('\n');
  if (ids.some(id => rules.blocked.has(id))) return '差し替え前の履歴';
  const names = log('--format=', '--name-only', '-z', '--diff-filter=AMT');
  if (names.split('\0').some(n => /(^|\/)(?:\.env(?:\..+)?|\.npmrc|auth\.json|config\.json|agentpwa-private\.json|id_(?:rsa|ed25519)|[^/]+\.(?:db(?:-wal|-shm)?|sqlite|pfx|key))$/i.test(n))) return '非公開ファイル';
  // 途中で追加して後から削除した行、++ で始まる行、マージ時の解決内容も検査する。
  const lines = log('--format=', '--text', '-U0', '--output-indicator-new=>').split('\n')
    .filter(line => line.startsWith('>')).map(line => line.slice(1)).join('\n');
  return rules.check(names) || rules.check(log('--format=%an <%ae>%n%cn <%ce>%n%B')) || rules.check(lines);
}

export function leaksInCommits(tree, range, terms) {
  try {
    const reason = inspect(tree, [range], policy(tree, terms, false));
    return reason ? [reason] : [];
  } catch {
    return ['設定または履歴を検査できません'];
  }
}

function prePush(input) {
  const tree = process.cwd();
  const rules = policy(tree, forbiddenTerms(), true);
  if (git(tree, 'rev-parse', '--is-shallow-repository').trim() !== 'false') return '履歴の一部が未取得です';
  for (const line of input.trim().split('\n').filter(Boolean)) {
    const [, head, ref, old] = line.split(' ');
    if (!oid.test(head) || !oid.test(old) || !ref) throw Error('不正な参照');
    if (zero.test(head)) continue;
    let reason = rules.check(ref);
    let id = head;
    while (git(tree, 'cat-file', '-t', id).trim() === 'tag') {
      const tag = git(tree, 'cat-file', 'tag', id);
      reason ||= rules.check(tag);
      id = tag.split('\n')[0].slice(7);
      if (!oid.test(id)) throw Error('タグの対象が不正です');
    }
    if (git(tree, 'cat-file', '-t', id).trim() !== 'commit') return 'コミット以外の参照';
    const revisions = [id, '^' + rules.base];
    if (!zero.test(old)) revisions.push('^' + old);
    reason ||= inspect(tree, revisions, rules);
    if (reason) return reason;
  }
}

// 既存の別フックは上書きしない。再導入時も非公開の設定は維持する。
function install() {
  const tree = process.cwd();
  const dir = path.join(common(tree), 'hooks');
  if (git(tree, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks').trim() !== dir) throw Error('別の hooksPath が設定されています');
  const hook = path.join(dir, 'pre-push');
  const entry = '#!/bin/sh\nexec node "$(dirname "$0")/agentpwa-publication.mjs" --pre-push\n';
  if (fs.existsSync(hook) && (!fs.lstatSync(hook).isFile() || fs.readFileSync(hook, 'utf8') !== entry)) throw Error('既存の pre-push を確認してください');
  const file = rulesFile(tree);
  if (!fs.existsSync(file)) {
    const base = git(tree, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}').trim();
    fs.writeFileSync(file, JSON.stringify({ base, terms: [], blocked: [] }) + '\n', { mode: 0o600, flag: 'wx' });
  }
  const rules = policy(tree, [], true);
  const known = git(tree, 'rev-list', rules.base, '--').trim().split('\n');
  if (known.some(id => rules.blocked.has(id))) throw Error('検査の基準に旧履歴が含まれています');
  fs.mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, 'agentpwa-publication.mjs');
  if (fs.existsSync(copy) && (!fs.existsSync(hook) || !fs.lstatSync(copy).isFile())) throw Error('フックのコピー先を確認してください');
  fs.copyFileSync(self, copy);
  if (!fs.existsSync(hook)) fs.writeFileSync(hook, entry, { flag: 'wx', mode: 0o755 });
  fs.chmodSync(hook, 0o755);
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === self)) {
  if (process.argv[2] === '--install') install();
  else if (process.argv[2] === '--pre-push') {
    let reason;
    try { reason = prePush(fs.readFileSync(0, 'utf8')); }
    catch { reason = '設定または履歴を検査できません'; }
    if (reason) {
      console.error('push を中止しました。' + reason + '。docs/work.md を確認してください。');
      process.exitCode = 1;
    }
  } else throw Error('使い方: node scripts/nightly/publication.mjs --install');
}
