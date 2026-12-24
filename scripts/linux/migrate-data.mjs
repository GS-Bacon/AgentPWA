#!/usr/bin/env node
// Hub のデータ（設定ファイル・hub.db のセッション・claude CLI の会話の記録のフォルダ・codex のスレッドの記録）を、別の PC・OS のパスに読み替える
// （docs/architecture.md の 6.5「Linux に置くとき」）。新しい PC にデータフォルダを写したあと、Hub を起動する前に一度流す。
//
//   node scripts/linux/migrate-data.mjs --map '<元のパス>=<新しいパス>' [--map …]
//        [--keep '<元のパス>' --keep-machine <マシンの id>] [--machine-name <名前>] [--url '<元>=<新>'] [--dry-run]
//
// --map           元のパスの先頭をこの形に読み替える（例: Windows のホームフォルダ → Linux のホームフォルダ）。区切りは新しい側の形にそろえる
// --keep          この下のプロジェクトとセッションは読み替えず、--keep-machine のマシン（SSH 先の元の PC）のものにする
// --machine-name  設定ファイルの machineName（このPCの表示名）
// --url           プロジェクトの viewerUrl の先頭を読み替える
// --dry-run       変える内容を表示するだけ
//
// 写した時点で動いていたセッションは止まったものにする（元の PC の Hub で続いているので、新しい Hub で自動で再開させない）。
// 書き換える前に config.json・hub.db・codex の state_5.sqlite を <名前>.bak-migrate-<時刻> に写す。データフォルダは AGENTPWA_DATA_DIR
// （既定 ~/.agentpwa）、claude の設定フォルダは CLAUDE_CONFIG_DIR（既定 ~/.claude）、codex は CODEX_HOME（既定 ~/.codex）。
// Hub（と codex の app-server）を止めた状態で流すこと。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
const all = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
const one = (name) => all(name)[0];
const dryRun = argv.includes('--dry-run');

const pairs = (name) =>
  all(name).map((s) => {
    const i = s.indexOf('=');
    if (i <= 0) throw new Error(`--${name} は「元=新」の形で: ${s}`);
    return [s.slice(0, i), s.slice(i + 1)];
  });
const maps = pairs('map');
const urls = pairs('url');
const keeps = all('keep');
const keepMachine = one('keep-machine');
const machineName = one('machine-name');
if (maps.length === 0) {
  console.error('--map を1つ以上指定してください');
  process.exit(1);
}
if (keeps.length > 0 && !keepMachine) {
  console.error('--keep には --keep-machine が要ります');
  process.exit(1);
}

const isWin = (p) => /^[A-Za-z]:[\\/]|^\\\\/.test(p);
/** 比べるための形（Windows のパスは区切りを / にして小文字に） */
const norm = (p) => (isWin(p) ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '');
const under = (root, p) => {
  const r = norm(root);
  const c = norm(p);
  return c === r || c.startsWith(r + '/');
};
const kept = (p) => typeof p === 'string' && keeps.some((k) => under(k, p));

/** 読み替えた先（どの --map にも当たらなければ undefined） */
function mapPath(p) {
  if (typeof p !== 'string') return undefined;
  // codex は作業フォルダを \\?\C:\… の形で持つことがある
  p = p.replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
  for (const [from, to] of maps) {
    if (!under(from, p)) continue;
    const rest = p.slice(from.replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '');
    const sep = isWin(to) ? '\\' : '/';
    const parts = rest ? rest.split(/[\\/]+/) : [];
    return [to.replace(/[\\/]+$/, ''), ...parts].join(sep);
  }
  return undefined;
}

/** claude CLI が会話の記録を置くフォルダ名（packages/driver-claude の projectDirName と同じ） */
const projectDirName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
/** 動いている状態（packages/hub の state.ts の ACTIVE と同じ） */
const ACTIVE = ['starting', 'running', 'waiting_approval', 'waiting_input'];

const dataDir = process.env.AGENTPWA_DATA_DIR || path.join(os.homedir(), '.agentpwa');
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const changes = [];
/** claude の会話の記録のフォルダの読み替え（元のフォルダ名 → 新しいフォルダ名） */
const claudeDirs = new Map();

// ---- 設定ファイル ----
const configPath = path.join(dataDir, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
for (const key of ['projectRoots', 'viewerRoots']) {
  if (!Array.isArray(config[key])) continue;
  config[key] = config[key].map((p) => {
    const m = kept(p) ? undefined : mapPath(p);
    if (m) changes.push(`config.${key}: ${p} → ${m}`);
    return m ?? p;
  });
}
if (typeof config.claudePath === 'string' && isWin(config.claudePath) && !maps.some(([, to]) => isWin(to))) {
  changes.push(`config.claudePath: ${config.claudePath} → （消す。PATH から探す）`);
  delete config.claudePath;
}
if (machineName && config.machineName !== machineName) {
  changes.push(`config.machineName: ${config.machineName} → ${machineName}`);
  config.machineName = machineName;
}
if (keepMachine && !(config.machines ?? []).some((m) => m.id === keepMachine)) {
  console.error(`設定ファイルの machines に ${keepMachine} がありません。先にマシンを足してください`);
  process.exit(1);
}
for (const f of config.folders ?? []) {
  if (f.machine) continue;
  if (kept(f.path)) {
    changes.push(`folder ${f.agent} ${f.path}: マシン ${keepMachine} のものにする`);
    f.machine = keepMachine;
  } else {
    const m = mapPath(f.path);
    if (m) {
      changes.push(`folder ${f.agent}: ${f.path} → ${m}`);
      if (f.agent === 'claude') claudeDirs.set(projectDirName(f.path), projectDirName(m));
      f.path = m;
    }
  }
  if (typeof f.viewerUrl === 'string') {
    for (const [from, to] of urls) {
      if (f.viewerUrl.startsWith(from)) {
        const u = to + f.viewerUrl.slice(from.length);
        changes.push(`folder viewerUrl: ${f.viewerUrl} → ${u}`);
        f.viewerUrl = u;
        break;
      }
    }
  }
}

// ---- hub.db のセッション ----
const dbPath = path.join(dataDir, 'hub.db');
const db = fs.existsSync(dbPath) ? new DatabaseSync(dbPath) : null;
const updates = [];
if (db) {
  let moved = 0;
  let halted = 0;
  for (const row of db.prepare('SELECT id, data FROM sessions').all()) {
    const rec = JSON.parse(row.data);
    let changed = false;
    // 写した時点で動いていたセッションは、元の PC の Hub で続いている。新しい Hub が起動したときに
    // 自動で再開すると同じ作業が二重に走るので、止まったものにして自動の再開の印も外す
    if (ACTIVE.includes(rec.status) || rec.autoResume) {
      if (ACTIVE.includes(rec.status)) {
        rec.status = 'stopped';
        rec.statusReason = '元の PC の Hub から写したときに動いていました。続けるには返信してください';
      }
      delete rec.autoResume;
      halted++;
      changed = true;
    }
    const m = kept(rec.cwd) ? undefined : mapPath(rec.cwd);
    if (m) {
      if (rec.agent === 'claude') claudeDirs.set(projectDirName(rec.cwd), projectDirName(m));
      rec.cwd = m;
      moved++;
      changed = true;
    }
    if (changed) updates.push([row.id, JSON.stringify(rec)]);
  }
  changes.push(`hub.db: セッション ${moved} 件の作業フォルダを読み替える`);
  if (halted) changes.push(`hub.db: 動いていたセッション ${halted} 件を止まったものにする（自動では再開しない）`);
}

// ---- claude の会話の記録のフォルダ ----
const projectsDir = path.join(claudeDir, 'projects');
// プロジェクトにないフォルダ（worktree など）の記録も、フォルダ名の先頭で読み替える（区切りも '-' になるので先頭がそのまま対応する）
const enc = (p) => projectDirName(p.replace(/[\\/]+$/, ''));
const keptDir = (name) => keeps.some((k) => name === enc(k) || name.startsWith(enc(k) + '-'));
for (const name of fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir) : []) {
  if (claudeDirs.has(name) || keptDir(name)) continue;
  const hit = maps.find(([from]) => name === enc(from) || name.startsWith(enc(from) + '-'));
  if (hit) claudeDirs.set(name, enc(hit[1]) + name.slice(enc(hit[0]).length));
}
const moves = [...claudeDirs].filter(([from, to]) => from !== to && fs.existsSync(path.join(projectsDir, from)));
for (const [from, to] of moves) changes.push(`claude projects: ${from} → ${to}${fs.existsSync(path.join(projectsDir, to)) ? '（中身を足す）' : ''}`);

// ---- codex のスレッドの記録 ----
// state_5.sqlite の threads は記録のファイル（rollout_path）と作業フォルダ（cwd）を絶対パスで持つ。
// 元の OS のパスのままだと、過去の会話の再開（thread/resume）が失敗する
const codexDir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const codexDbPath = path.join(codexDir, 'state_5.sqlite');
const codexDb = fs.existsSync(codexDbPath) ? new DatabaseSync(codexDbPath) : null;
const codexUpdates = [];
if (codexDb) {
  const cols = (t) => new Set(codexDb.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name));
  const tc = cols('threads');
  if (['id', 'rollout_path', 'cwd'].every((c) => tc.has(c))) {
    let n = 0;
    for (const r of codexDb.prepare('SELECT id, rollout_path, cwd FROM threads').all()) {
      if (kept(r.cwd)) continue;
      const rp = mapPath(r.rollout_path) ?? r.rollout_path;
      const cwd = mapPath(r.cwd) ?? r.cwd;
      if (rp === r.rollout_path && cwd === r.cwd) continue;
      codexUpdates.push(['UPDATE threads SET rollout_path = ?, cwd = ? WHERE id = ?', rp, cwd, r.id]);
      n++;
    }
    changes.push(`codex threads: ${n} 件の記録のパスと作業フォルダを読み替える`);
  }
  if (cols('project_roots').has('path')) {
    let n = 0;
    for (const r of codexDb.prepare('SELECT path FROM project_roots').all()) {
      const m = kept(r.path) ? undefined : mapPath(r.path);
      if (!m || m === r.path) continue;
      codexUpdates.push(['UPDATE project_roots SET path = ? WHERE path = ?', m, r.path]);
      n++;
    }
    if (n) changes.push(`codex project_roots: ${n} 件を読み替える`);
  }
}

for (const c of changes) console.log(c);
if (dryRun) {
  console.log('（--dry-run なので書き換えていない）');
  process.exit(0);
}

fs.copyFileSync(configPath, `${configPath}.bak-migrate-${stamp}`);
fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
if (db) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(dbPath, `${dbPath}.bak-migrate-${stamp}`);
  const st = db.prepare('UPDATE sessions SET data = ? WHERE id = ?');
  db.exec('BEGIN');
  for (const [id, data] of updates) st.run(data, id);
  db.exec('COMMIT');
  db.close();
}
if (codexDb) {
  if (codexUpdates.length) {
    codexDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(codexDbPath, `${codexDbPath}.bak-migrate-${stamp}`);
    codexDb.exec('BEGIN');
    for (const [sql, ...params] of codexUpdates) codexDb.prepare(sql).run(...params);
    codexDb.exec('COMMIT');
  }
  codexDb.close();
}
/** フォルダを移す。行き先があれば、無いものだけ移す（同じ名前のファイルは行き先を残す） */
function merge(from, to) {
  if (!fs.existsSync(to)) {
    fs.renameSync(from, to);
    return;
  }
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name);
    const b = path.join(to, name);
    if (!fs.existsSync(b)) fs.renameSync(a, b);
    else if (fs.statSync(a).isDirectory() && fs.statSync(b).isDirectory()) merge(a, b);
  }
}
for (const [from, to] of moves) merge(path.join(projectsDir, from), path.join(projectsDir, to));
console.log(`書き換えた（控え: *.bak-migrate-${stamp}）`);
