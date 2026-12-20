#!/usr/bin/env node
// 本番の Hub（AgentPWA-hub の worktree）を origin/main に上げる。夜の自動作業と、朝の報告のセッションの両方から使う。
//
//   node scripts/nightly/deploy-hub.mjs [--wait-until HH:MM] [--dry-run] [--detach]
//
// --detach: このプロセスの木の外（WMI）で自分を起動し直して、すぐ戻る。セッションの中の AI が使うとき用
//   （そのセッションのターンが終わって作業中のセッションが無くなってから再起動する。結果は ~/.agentpwa/nightly/deploy.log）
//
// - 変わったのが docs・scripts・*.md だけなら、fast-forward だけ
// - Web（packages/web）だけなら、fast-forward と build だけ（Hub はリクエストのたびに dist を読む）
// - それ以外は、作業中のセッションが無い状態が 60 秒続くのを待ってから Hub を止め、fast-forward・（package-lock が変われば npm ci）・build して起動する。
//   起動して /api/info と画面が返らなければ、前の版に戻して起動し直す（切り戻し）
//   返答待ちのセッションは、今の状態になってから 30 分までは待つ。それより長く置かれたものは待たない（再起動で stopped になる）
// - 後から別の反映を流すと、待っている古い反映は降りる（result: 'superseded'。~/.agentpwa/nightly/deploy-owner.json）
// - Runner（packages/runner）が変わったときは、Runner は動かしたままにし、結果に「Runner は手で再起動」と書く（再起動すると CLI が全部止まるため）
// 結果は 1 行の JSON で標準出力に出す: { result: 'none'|'files'|'web'|'restarted'|'rolled_back'|'waiting'|'superseded'|'failed', from, to, notes[] }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSource, ensureBuildRecord, lockDeployment, verifyDeployment } from './deploy-guard.mjs';
import { DATA_DIR, DEPLOY_OWNER_FILE, HUB_URL, busySessions, claimDeploy, deployOwner, ensureDeps, git, gitTry, makeLogger, npm, places, releaseDeploy, run, runningHubCommit, sleep } from './lib.mjs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = argv.includes('--dry-run');
const hubTree = places().hub;
const log = makeLogger(path.join(DATA_DIR, 'nightly', 'deploy.log'));
const notes = [];

function waitDeadline() {
  const w = opt('wait-until');
  if (!w) return new Date(Date.now() + 60 * 60 * 1000);
  const [h, m] = w.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d;
}

async function healthy() {
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    try {
      const info = await (await fetch(`${HUB_URL}/api/info`, { signal: AbortSignal.timeout(5000) })).json();
      const page = await fetch(`${HUB_URL}/`, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(5000) });
      const html = await page.text();
      if (info?.protocolVersion && page.ok && html.includes('<div id="root"')) return true;
    } catch {
      /* 起動中 */
    }
  }
  return false;
}

function hubPid() {
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${new URL(HUB_URL).port || 80} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`]);
  const pid = Number(r.out.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function stopHub() {
  const pid = hubPid();
  if (pid) {
    log(`Hub を止める（PID ${pid}）`);
    run('taskkill', ['/PID', String(pid), '/T', '/F']);
  }
}

const HUB_TASK = 'AgentPWA Hub';

/**
 * ~/.agentpwa/start-hub.ps1 を、このプロセスの木の外で動かす。
 * ログオン時のタスク（HUB_TASK）があればそれを動かす。start-hub.ps1 は Hub が終わるまで待つので、
 * タスク スケジューラ → start-hub.ps1 → Hub と祖先が生きたままになり、Hub の親 PID が空き番号にならない。
 * 親 PID が空くと、その番号を再利用したプロセスへの Git Bash の kill（親 PID だけで子孫をたどる）に
 * Hub と CLI が巻き込まれる（2026-12-11 に実際に起きた）。タスクが無いときだけ WMI で起動する
 */
function startHub() {
  const script = path.join(DATA_DIR, 'start-hub.ps1');
  if (!fs.existsSync(script)) throw new Error(`起動用のスクリプトが無い: ${script}`);
  const task = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `if (Get-ScheduledTask -TaskName '${HUB_TASK}' -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName '${HUB_TASK}'; 'task' } else { 'none' }`,
  ]);
  if (task.code === 0 && task.out.trim() === 'task') return;
  log(`タスク「${HUB_TASK}」で起動できないので WMI で起動する（Hub の親 PID は空き番号になる）: ${(task.out + task.err).trim()}`);
  const cmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;
  const r = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd.replace(/'/g, "''")}' }; $r.ReturnValue`,
  ]);
  if (r.out.trim() !== '0') throw new Error(`Hub を起動できない: ${r.out}${r.err}`);
}

function buildAt(commit) {
  const b = npm(hubTree, ['run', 'build']);
  if (b.code !== 0) {
    notes.push(`build に失敗: ${(b.out + b.err).slice(-500)}`);
    return false;
  }
  try {
    verifyDeployment(hubTree, commit, log);
    return true;
  } catch (e) {
    notes.push(e.message);
    return false;
  }
}

/** 止めてから、to に合わせて build して起動する。動かなければ false */
async function restartAt(to, lockChanged) {
  stopHub();
  for (let i = 0; i < 20 && hubPid(); i++) await sleep(1000);
  git(hubTree, 'reset', '-q', '--hard', to);
  if (lockChanged) ensureDeps(hubTree, log);
  if (!buildAt(to)) return false;
  startHub();
  return healthy();
}

let unlock;
async function main() {
  git(hubTree, 'fetch', '-q', 'origin');
  unlock = lockDeployment(hubTree);
  const from = git(hubTree, 'rev-parse', 'HEAD');
  const to = git(hubTree, 'rev-parse', 'origin/main');
  const superseded = () => !dryRun && deployOwner(DEPLOY_OWNER_FILE) !== process.pid;
  if (superseded()) return { result: 'superseded', from, to, notes };
  if (gitTry(hubTree, 'merge-base', '--is-ancestor', from, to).code !== 0) return { result: 'failed', from, to, notes: ['origin/main が今の版の先にない（fast-forward できない）'] };
  // 動いている Hub の版（/api/info の hubCommit）。worktree は上げたが再起動していない Hub を見逃さないよう、こちらと比べる。
  // 分からない（古い Hub で hubCommit が無い・知らない版）ときは、Hub の再起動が要るものとして扱う
  const running = await runningHubCommit();
  const since = running ? (gitTry(hubTree, 'merge-base', '--is-ancestor', running, to).code === 0 ? running : null) : null;
  // 外部からの push で記録が無い場合も、Hub を止める前に照合用のビルドを済ませる。
  if (from !== to) ensureBuildRecord(hubTree, to, log);
  verifyDeployment(hubTree, from, log);
  if (from === to && since === to) return { result: 'none', from, to, notes };

  // Web だけを反映しても実行中の Hub の版は進まない。Web の変更が後に取り消された場合も含めて判定する。
  const changed = (base) => git(hubTree, 'diff', '--name-only', `${base}..${to}`).split('\n').filter(Boolean);
  const files = since ? [...new Set([...changed(from), ...changed(since).filter(f => !f.startsWith('packages/web/'))])] : ['packages/hub/（動いている版が分からない）'];
  const onlyFiles = files.every((f) => /^(docs\/|scripts\/)|\.md$/.test(f));
  const webOnly = files.every((f) => /^(docs\/|scripts\/)|\.md$/.test(f) || f.startsWith('packages/web/'));
  const lockChanged = files.includes('package-lock.json');
  if (files.some((f) => f.startsWith('packages/runner/'))) notes.push('Runner（packages/runner）が変わった。Runner の再起動は CLI を全部止めるので、使っていないときに手で（~/.agentpwa/start-runner.ps1）');
  log(`deploy ${since ? since.slice(0, 7) : '?'} → ${to.slice(0, 7)}（${files.length} ファイル、${onlyFiles ? 'ファイルだけ' : webOnly ? 'Web だけ' : 'Hub の再起動が要る'}）`);
  if (dryRun) return { result: 'dry-run', from, to, notes: [...notes, files.join(', ')] };
  if (superseded()) return { result: 'superseded', from, to, notes };

  if (onlyFiles) {
    git(hubTree, 'merge', '-q', '--ff-only', to);
    verifyDeployment(hubTree, to, log);
    return { result: 'files', from, to, notes };
  }
  if (webOnly && !lockChanged) {
    git(hubTree, 'merge', '-q', '--ff-only', to);
    if (buildAt(to)) return { result: 'web', from, to, notes };
    // build に失敗したら、前の版に戻して build し直す（dist を壊れたままにしない）
    checkSource(hubTree, to);
    git(hubTree, 'reset', '-q', '--hard', from);
    return { result: buildAt(from) ? 'rolled_back' : 'failed', from, to, notes };
  }

  // Hub の再起動: 作業中のセッションが無い状態が 60 秒続くのを待つ（返答待ちのまま長く置かれたものは数えない。lib.mjs の blockingSessions）
  unlock();
  unlock = undefined;
  const deadline = waitDeadline();
  let quietSince = null;
  while (true) {
    // 後から流した反映が持ち主になったら、そちらに任せて降りる（古い版で再起動して新しい版を戻さないため）
    if (deployOwner(DEPLOY_OWNER_FILE) !== process.pid) return { result: 'superseded', from, to, notes: [...notes, '後から流した反映に任せた'] };
    if (Date.now() > deadline.getTime()) return { result: 'waiting', from, to, notes: [...notes, `作業中のセッションがあり、${deadline.toLocaleTimeString()} までに再起動できなかった`] };
    let busy = [];
    try {
      busy = await busySessions();
    } catch {
      busy = [];
    }
    if (busy.length === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 60_000) break;
    } else {
      quietSince = null;
    }
    await sleep(10_000);
  }

  unlock = lockDeployment(hubTree);
  if (superseded()) return { result: 'superseded', from, to, notes };
  verifyDeployment(hubTree, from, log);
  if (superseded()) return { result: 'superseded', from, to, notes };
  if (await restartAt(to, lockChanged)) {
    log('再起動した');
    return { result: 'restarted', from, to, notes };
  }
  log('新しい版で起動できない。前の版に戻す');
  const back = await restartAt(from, lockChanged);
  notes.push(back ? `新しい版（${to.slice(0, 7)}）で起動できなかったので、前の版（${from.slice(0, 7)}）に戻した。ログ: ~/.agentpwa/hub-codex.stderr.log・logs/hub-*.log` : '前の版に戻しても起動できない。朝に手で直す必要がある');
  return { result: back ? 'rolled_back' : 'failed', from, to, notes };
}

/** WMI で自分を起動し直す（呼んだセッションが終わるのを待てるように） */
function detach() {
  const node = process.execPath;
  const self = fileURLToPath(import.meta.url);
  const rest = argv.filter((a) => a !== '--detach');
  if (!rest.includes('--wait-until')) {
    // 長めに待つ（期限で諦めると、静かになっても反映されないまま残る）。新しい反映が来れば、この待ちは降りる
    const d = new Date(Date.now() + 12 * 60 * 60 * 1000);
    rest.push('--wait-until', `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`);
  }
  const cmd = `"${node}" "${self}" ${rest.join(' ')}`;
  const r = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd.replace(/'/g, "''")}'; CurrentDirectory = '${hubTree.replace(/'/g, "''")}' }; $r.ReturnValue`,
  ]);
  const ok = r.out.trim() === '0';
  log(`deploy: detach ${ok ? 'started' : 'failed ' + r.out + r.err}`);
  process.stdout.write(JSON.stringify({ result: ok ? 'scheduled' : 'failed', notes: ok ? ['作業中のセッションが無くなってから反映する。結果は ~/.agentpwa/nightly/deploy.log'] : [r.out + r.err] }) + '\n');
}

if (argv.includes('--detach')) detach();
else {
  // 最後に流したものが持ち主（待っている古い反映は降りる）
  if (!dryRun) claimDeploy(DEPLOY_OWNER_FILE, { pid: process.pid });
  main()
    .then((r) => {
      log(`deploy: ${r.result}${r.notes.length ? ` / ${r.notes.join(' / ')}` : ''}`);
      process.stdout.write(JSON.stringify(r) + '\n');
    })
    .catch((e) => {
      log(`deploy ERROR: ${e.message}`);
      process.stdout.write(JSON.stringify({ result: 'failed', notes: [...notes, e.message] }) + '\n');
      process.exitCode = 1;
    })
    .finally(() => {
      unlock?.();
      if (!dryRun) releaseDeploy(DEPLOY_OWNER_FILE, process.pid);
    });
}

