// 夜の自動作業（scripts/nightly）の共通の部品。決まりは docs/night-work.md。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));

/** このスクリプトがあるリポジトリ（タスクスケジューラからは本番の AgentPWA-hub のものを動かす） */
export const SCRIPT_REPO = path.resolve(here, '../..');
export const DATA_DIR = process.env.AGENTPWA_DATA_DIR || path.join(os.homedir(), '.agentpwa');
export const NIGHT_ROOT = path.join(DATA_DIR, 'nightly');
export const HUB_URL = process.env.AGENTPWA_HUB_URL_NIGHT || 'http://127.0.0.1:8787';
export const GH_REPO = 'GS-Bacon/AgentPWA';

/** 作業の場所。既定は SCRIPT_REPO と同じフォルダに並べる */
export function places(base = path.dirname(SCRIPT_REPO)) {
  return {
    /** 本番の Hub が動いている worktree（main） */
    hub: process.env.AGENTPWA_NIGHT_HUB_TREE || path.join(base, 'AgentPWA-hub'),
    /** Claude の夜の作業の worktree */
    claude: path.join(base, 'AgentPWA-night'),
    /** Codex の夜の作業の clone（sandbox の中で commit できるよう、.git を中に持つ別の clone） */
    codex: path.join(base, 'AgentPWA-night-codex'),
    /** 取り込み（cherry-pick と確かめ）の worktree */
    merge: path.join(base, 'AgentPWA-night-merge'),
  };
}

export const LABELS = {
  night: { color: '5319e7', description: '夜の自動作業でこなす' },
  'night-auto': { color: '0e8a16', description: '夜: 確かめて自動で本番に取り込んでよい（内部の処理・小さい不具合・UI の調整）' },
  'night-ask': { color: 'fbca04', description: '夜: 作るまで。取り込む前にユーザーに確認する（使い勝手が大きく変わる）' },
  'night-review': { color: 'c5def5', description: '夜に作ったブランチの確認待ち（朝の報告のセッションで答える）' },
  'night-blocked': { color: 'b60205', description: '夜に進められなかった。判断が要る' },
  'agent:claude': { color: 'd4c5f9', description: 'Claude の担当範囲' },
  'agent:codex': { color: 'bfdadc', description: 'Codex の担当範囲（driver-codex・web/src/agents/codex・AGENTS.md）' },
};

/** Codex の担当範囲（CLAUDE.md・AGENTS.md の担当表） */
export const CODEX_PATHS = [/^packages\/driver-codex\//, /^packages\/web\/src\/agents\/codex\//, /^AGENTS\.md$/];
/** 共同管理（夜は自動で取り込まない。変えるなら night-ask） */
export const SHARED_PATHS = [/^packages\/shared\//];

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function writeUtf8(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 1 行のログ（run.log と標準出力） */
export function makeLogger(file) {
  return (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line + '\n');
    } catch {
      /* ログが書けなくても続ける */
    }
  };
}

/** コマンドを同期で動かす。失敗しても投げず、{ code, out, err } を返す */
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, shell: false, ...opts });
  return { code: r.status ?? (r.error ? -1 : 0), out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error) : '') };
}

/** 失敗したら投げる */
export function must(cmd, args, opts = {}) {
  const r = run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} が失敗（${r.code}）: ${(r.err || r.out).slice(-2000)}`);
  return r.out;
}

export const git = (cwd, ...args) => must('git', ['-C', cwd, ...args]).trim();
export const gitTry = (cwd, ...args) => run('git', ['-C', cwd, ...args]);

/** npm（Windows では npm.cmd を cmd 経由で） */
export function npm(cwd, args, opts = {}) {
  if (process.platform === 'win32') return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm ${args.join(' ')}`], { cwd, ...opts });
  return run('npm', args, { cwd, ...opts });
}

/** package-lock.json が前回と違えば npm ci する（node_modules を worktree ごとに持つ） */
export function ensureDeps(tree, log) {
  const lock = path.join(tree, 'package-lock.json');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(lock)).digest('hex');
  const mark = path.join(tree, 'node_modules', '.night-lock-hash');
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === hash) return;
  log?.(`npm ci: ${tree}`);
  const r = npm(tree, ['ci', '--no-audit', '--no-fund']);
  if (r.code !== 0) throw new Error(`npm ci が失敗: ${tree}\n${(r.err || r.out).slice(-2000)}`);
  fs.writeFileSync(mark, hash);
}

/** 確かめ（typecheck・test・build）。失敗した段と出力の末尾を返す */
export function checkTree(tree, log) {
  for (const step of [['run', 'typecheck'], ['test'], ['run', 'build']]) {
    log?.(`check: npm ${step.join(' ')}（${path.basename(tree)}）`);
    const r = npm(tree, step, { timeout: 20 * 60 * 1000 });
    if (r.code !== 0) return { ok: false, step: `npm ${step.join(' ')}`, tail: (r.out + r.err).slice(-3000) };
  }
  return { ok: true };
}

// ---- 実行ファイル ----

export function findClaude() {
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (fs.existsSync(local)) return local;
  const w = run(process.platform === 'win32' ? 'where' : 'which', ['claude']);
  const first = w.out.split(/\r?\n/).find((l) => l.trim());
  if (w.code === 0 && first) return first.trim();
  throw new Error('claude が見つからない');
}

/** Codex アプリ（MSIX）のいまの版の codex.exe。アプリの更新でフォルダが変わるので、毎回探す（packages/hub/src/codex-path.ts と同じ） */
export function findCodex() {
  const w = run(process.platform === 'win32' ? 'where' : 'which', ['codex']);
  const first = w.out.split(/\r?\n/).find((l) => l.trim());
  if (w.code === 0 && first && fs.existsSync(first.trim())) return first.trim();
  if (process.platform === 'win32') {
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation']);
    const loc = r.out.trim().split(/\r?\n/).pop()?.trim();
    const exe = loc ? path.join(loc, 'app', 'resources', 'codex.exe') : '';
    if (exe && fs.existsSync(exe)) return exe;
  }
  throw new Error('codex が見つからない');
}

/**
 * 子プロセスを動かし、deadline（Date）で打ち切る。出力は logFile に足す。
 * 打ち切ったら木ごと止める。{ code, timedOut } を返す
 */
export function runUntil(cmd, args, { cwd, logFile, deadline, env, stdin }) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const out = fs.openSync(logFile, 'a');
    const p = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: [stdin === undefined ? 'ignore' : 'pipe', out, out], windowsHide: true });
    if (stdin !== undefined) {
      p.stdin.end(stdin);
    }
    let timedOut = false;
    const ms = Math.max(60_000, deadline.getTime() - Date.now());
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') run('taskkill', ['/T', '/F', '/PID', String(p.pid)]);
      else p.kill('SIGKILL');
    }, ms);
    p.on('error', (e) => {
      fs.appendFileSync(logFile, `\n[night] 起動に失敗: ${e.message}\n`);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      fs.closeSync(out);
      resolve({ code: code ?? -1, timedOut });
    });
  });
}

// ---- GitHub（夜の作業で GitHub に書くのはこのスクリプトだけ。AI には書かせない） ----

export function gh(args, opts = {}) {
  return run('gh', args, opts);
}

export function ghJson(args) {
  const r = gh(args);
  if (r.code !== 0) throw new Error(`gh ${args.join(' ')} が失敗: ${r.err.slice(-1000)}`);
  return JSON.parse(r.out || 'null');
}

export function ensureLabels(log) {
  const have = new Set(ghJson(['label', 'list', '--repo', GH_REPO, '--limit', '200', '--json', 'name']).map((l) => l.name));
  for (const [name, l] of Object.entries(LABELS)) {
    if (have.has(name)) continue;
    const r = gh(['label', 'create', name, '--repo', GH_REPO, '--color', l.color, '--description', l.description]);
    log?.(`label ${name}: ${r.code === 0 ? '作った' : r.err.trim()}`);
  }
}

/** 本文を一時ファイルに書いて渡す（長い本文と改行のため） */
function withBodyFile(body, fn) {
  const f = path.join(os.tmpdir(), `agentpwa-night-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(f, body, 'utf8');
  try {
    return fn(f);
  } finally {
    fs.rmSync(f, { force: true });
  }
}

export function ghComment(number, body) {
  return withBodyFile(body, (f) => gh(['issue', 'comment', String(number), '--repo', GH_REPO, '--body-file', f]));
}

export function ghCreateIssue(title, body, labels) {
  return withBodyFile(body, (f) => gh(['issue', 'create', '--repo', GH_REPO, '--title', title, '--body-file', f, ...labels.flatMap((l) => ['--label', l])]));
}

export function ghEditLabels(number, add = [], remove = []) {
  const args = ['issue', 'edit', String(number), '--repo', GH_REPO];
  for (const l of add) args.push('--add-label', l);
  for (const l of remove) args.push('--remove-label', l);
  return gh(args);
}

// ---- 公開リポジトリへの漏れの確かめ ----

/**
 * 公開してはいけない語の一覧。設定ファイル（プロジェクトの名前・パス・タグ・マシン・許可したユーザー）と、
 * hub.db のセッションの題から作る。AgentPWA 自身の名前は除く
 */
export function forbiddenTerms() {
  const terms = new Set();
  const add = (v) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (t.length >= 4 && !/^agentpwa/i.test(t)) terms.add(t);
  };
  const cfg = readJson(path.join(DATA_DIR, 'config.json'), {});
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
  add(os.userInfo().username.length >= 4 ? os.homedir() : undefined);
  try {
    const db = new DatabaseSync(path.join(DATA_DIR, 'hub.db'), { readOnly: true });
    for (const r of db.prepare("SELECT json_extract(data, '$.title') AS title FROM sessions").all()) {
      if (typeof r.title === 'string' && r.title.trim().length >= 6) terms.add(r.title.trim());
    }
    db.close();
  } catch {
    /* DB が読めなくても、設定ファイルの分で確かめる */
  }
  return [...terms];
}

/** text に一覧の語が入っていれば、その語（の頭）を返す。タグのような短い語は前後が英数字でないときだけ */
export function findLeaks(text, terms) {
  const hits = [];
  const lower = text.toLowerCase();
  for (const t of terms) {
    if (t.length < 4) {
      const re = new RegExp(`(^|[^A-Za-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i');
      if (re.test(text)) hits.push(t);
    } else if (lower.includes(t.toLowerCase())) {
      hits.push(t.length > 20 ? `${t.slice(0, 20)}…` : t);
    }
  }
  return hits;
}

/** コミットの範囲（base..head）のメッセージと、足した行に漏れが無いか */
export function leaksInCommits(tree, range, terms) {
  const msgs = gitTry(tree, 'log', '--format=%B', range).out;
  const diff = gitTry(tree, 'diff', range.replace('..', '...'), '--unified=0').out;
  const added = diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .join('\n');
  return findLeaks(`${msgs}\n${added}`, terms);
}

/** 変えたファイルの一覧（base..head） */
export function changedFiles(tree, range) {
  return gitTry(tree, 'diff', '--name-only', range.replace('..', '...'))
    .out.split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

// ---- Hub ----

export async function hubGet(p) {
  const r = await fetch(`${HUB_URL}${p}`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${p}: ${r.status}`);
  return r.json();
}

/** 作業中（返事待ちを含む）のセッションがあるか */
export async function busySessions() {
  const list = await hubGet('/api/sessions');
  return list.filter((s) => !s.archived && ['running', 'starting', 'waiting_approval', 'waiting_input'].includes(s.status));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** git の作業ツリーで、ID の付いた一時ファイルを置く場所（.night/。git には入れない） */
export function nightDir(tree) {
  const d = path.join(tree, '.night');
  fs.mkdirSync(d, { recursive: true });
  // .git/info/exclude に足して、git status に出さない
  const common = gitTry(tree, 'rev-parse', '--git-common-dir').out.trim();
  if (common) {
    const ex = path.resolve(tree, common, 'info', 'exclude');
    const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes('.night/')) {
      fs.mkdirSync(path.dirname(ex), { recursive: true });
      fs.appendFileSync(ex, `${cur.endsWith('\n') || !cur ? '' : '\n'}.night/\n`);
    }
  }
  return d;
}

export function execQuiet(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}
