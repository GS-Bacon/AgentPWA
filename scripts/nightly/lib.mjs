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

/** 共通の開発箇所はどちらも担当できる。専用の Driver・表示・作業ガイドは各担当に限る。 */
export function canEditNightFile(agent, file) {
  if (agent !== 'claude' && agent !== 'codex') return false;
  if (file === 'AGENTS.md') return agent === 'codex';
  if (file === 'CLAUDE.md' || file.startsWith('.claude/')) return agent === 'claude';
  const owner = /^(?:packages\/driver-|packages\/web\/src\/agents\/)([^/]+)\//.exec(file);
  if (owner) return owner[1] === agent;
  return /^(?:packages|scripts|docs)\//.test(file) || /^(?:README\.md|package(?:-lock)?\.json|tsconfig\.base\.json)$/.test(file);
}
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
  // 依存パッケージが空のとき npm ci は node_modules を作らない。
  writeUtf8(mark, hash);
}

/** npm の後続の警告で失敗箇所が末尾から消える場合も、個別に再検証できるようにする。 */
export function checkFailure(out, err) {
  const text = (out + '\n' + err).replace(/\x1b\[[0-9;]*m/g, '');
  const tail = text.slice(-3000);
  const details = text.split(/\r?\n/).filter((line) =>
    /^\s*FAIL\s|Test timed out in \d+ms|error TS\d+:|^\s*(?:AssertionError|Error):/.test(line));
  const missing = [...new Set(details)].filter((line) => !tail.slice(-1500).includes(line));
  return missing.length ? tail.slice(-2100) + '\n' + missing.slice(0, 6).map((line) => line.slice(0, 240)).join('\n').slice(0, 890) : tail;
}

/** 型検査とテストだけを並行する。古い版・小さいマシンでは直列のまま。 */
export function verificationSteps(scripts, parallel = os.availableParallelism() >= 4 && os.freemem() >= 4 * 1024 ** 3) {
  const checks = parallel && scripts['verify:parallel'] ? [['run', 'verify:parallel']] : [['run', 'typecheck'], ['test']];
  return [...checks, ['run', scripts['build:checked'] ? 'build:checked' : 'build']];
}

export function checkTree(tree, log) {
  const scripts = readJson(path.join(tree, 'package.json'))?.scripts ?? {};
  for (const step of verificationSteps(scripts)) {
    const started = Date.now();
    log?.(`check: npm ${step.join(' ')}（${path.basename(tree)}）`);
    const env = { ...process.env };
    if (step[0] === 'test' || step[1] === 'verify:parallel') {
      // Vitest の子プロセスがほかの作業を圧迫しないようにする。より小さい指定は残す。
      for (const pool of ['FORKS', 'THREADS']) {
        const key = 'VITEST_MAX_' + pool;
        env[key] = String(Math.min(3, Number(env[key]) || 3));
        env['VITEST_MIN_' + pool] = '1';
      }
    }
    const r = npm(tree, step, { timeout: 20 * 60 * 1000, env });
    log?.('check: npm ' + step.join(' ') + ' ' + (Date.now() - started) + 'ms');
    if (r.code !== 0) {
      const failed = step[1] === 'verify:parallel' && /\[tests\].*exited with code [1-9]/.test(r.out) ? 'test' : step.join(' ');
      return { ok: false, step: 'npm ' + failed, tail: checkFailure(r.out.replace(/^\[(types|tests)\] /gm, ''), r.err) };
    }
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
  // Windows の制限下では userInfo() が失敗するため、保護対象のホームを直接取得する。
  add(os.homedir());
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
  const msgs = must('git', ['-C', tree, 'log', '--format=%B', range]);
  const diff = must('git', ['-C', tree, 'diff', range.replace('..', '...'), '--unified=0']);
  const added = diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .join('\n');
  return findLeaks(`${msgs}\n${added}`, terms);
}

/** 変えたファイルの一覧（base..head） */
export function changedFiles(tree, range) {
  // 改名でも移動前の担当を確認する。日本語や空白を含むパスもそのまま扱う。
  return must('git', ['-C', tree, 'diff', '--name-only', '--no-renames', '-z', range.replace('..', '...')])
    .split('\0')
    .filter(Boolean);
}

// ---- Hub ----

export function hubTree(tree) {
  if (process.env.AGENTPWA_NIGHT_HUB_TREE) return process.env.AGENTPWA_NIGHT_HUB_TREE;
  return git(tree, 'worktree', 'list', '--porcelain', '-z').split('\0')
    .find((s) => s.startsWith('worktree ') && path.basename(s.slice(9)) === 'AgentPWA-hub')?.slice(9);
}

export async function hubGet(p) {
  const r = await fetch(`${HUB_URL}${p}`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${p}: ${r.status}`);
  return r.json();
}

/**
 * 返答待ち（waiting_input・waiting_approval）のまま、これより長く状態が変わっていないセッションは、
 * 置かれたままとみなして Hub の再起動を待たない（2026-12 に、32 時間置かれた返答待ちで反映が 2 日止まった）。
 * 再起動すると、そのセッションは stopped になり、待っていた問い・承認は取り消される（返信すれば続けられる）
 */
export const STALE_WAIT_MS = 30 * 60 * 1000;

/**
 * Hub の再起動を待つべきセッション。running・starting は常に、返答待ちは今の状態になってから staleMs 以内のものだけ。
 * 時刻が読めない返答待ちは、待つ側に倒す
 */
export function blockingSessions(list, now = Date.now(), staleMs = STALE_WAIT_MS) {
  return list.filter((s) => {
    if (s.archived) return false;
    if (s.status === 'running' || s.status === 'starting') return true;
    if (s.status !== 'waiting_approval' && s.status !== 'waiting_input') return false;
    const since = Date.parse(s.statusSince ?? s.updatedAt ?? '');
    return !Number.isFinite(since) || now - since < staleMs;
  });
}

/** Hub の再起動を待つべきセッション（blockingSessions） */
export async function busySessions() {
  return blockingSessions(await hubGet('/api/sessions'));
}

/** 動いている Hub の版（/api/info の hubCommit）。分からなければ undefined */
export async function runningHubCommit() {
  try {
    const info = await hubGet('/api/info');
    return typeof info?.hubCommit === 'string' ? info.hubCommit : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 動いている Hub が origin/main より何コミット遅れているか（tree は本番の Hub の worktree。fetch は済んでいるものとする）。
 * 版が分からない・origin/main の祖先でないときは null
 */
export async function hubLag(tree) {
  const running = await runningHubCommit();
  if (!running) return null;
  if (gitTry(tree, 'merge-base', '--is-ancestor', running, 'origin/main').code !== 0) return null;
  const n = Number(gitTry(tree, 'rev-list', '--count', `${running}..origin/main`).out.trim());
  return Number.isInteger(n) ? n : null;
}

/**
 * 反映の待ちの持ち主（deploy-hub.mjs）。新しく流した反映が書き、古い待ちは持ち主が自分でなくなったら降りる。
 * 古い待ちが後から古い版で再起動して、新しい版を戻してしまうのを防ぐ
 */
export const DEPLOY_OWNER_FILE = path.join(NIGHT_ROOT, 'deploy-owner.json');

export function claimDeploy(file, info) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...info, at: new Date().toISOString() }));
}

/** 持ち主の pid（ファイルが無い・読めなければ null） */
export function deployOwner(file) {
  try {
    const pid = JSON.parse(fs.readFileSync(file, 'utf8'))?.pid;
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** 自分が持ち主のときだけ消す */
export function releaseDeploy(file, pid) {
  if (deployOwner(file) === pid) fs.rmSync(file, { force: true });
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
