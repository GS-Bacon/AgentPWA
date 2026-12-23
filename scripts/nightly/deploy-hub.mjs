#!/usr/bin/env node
// 本番の Hub（AgentPWA-hub の worktree）を origin/main に上げる。夜の自動作業と、朝の報告のセッションの両方から使う。
//
//   node scripts/nightly/deploy-hub.mjs [--wait-until HH:MM] [--dry-run] [--detach]
//
// --detach: このプロセスの木の外（Windows は WMI、Linux は systemd-run --user）で自分を起動し直して、すぐ戻る。セッションの中の AI が使うとき用
// 結果は ~/.agentpwa/nightly/deploy.log。互換更新はセッションを保ったまま、基盤更新だけ停止を待つ。
// 新しい予約が入ると古い待ちは降りる。Runner のプロセスは更新しない。
import { canPreviewWeb, canReload, passive, requestSwitch, webOnly } from './live-update.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSource, ensureBuildRecord, lockDeployment, verifyDeployment, setWebCommit, stageRelease, webCommit } from './deploy-guard.mjs';
import { DATA_DIR, DEPLOY_OWNER_FILE, HUB_URL, busySessions, claimDeploy, deployOwner, ensureDeps, git, gitTry, makeLogger, npm, places, releaseDeploy, run, hubGet, runningHubCommit, sleep } from './lib.mjs';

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

async function healthy(to) {
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    try {
      const info = await (await fetch(`${HUB_URL}/api/info`, { signal: AbortSignal.timeout(5000) })).json();
      const page = await fetch(`${HUB_URL}/`, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(5000) });
      const html = await page.text();
      if (info?.hubCommit === to && info.protocolVersion && page.ok && html.includes('<div id="root"')) return true;
    } catch {
      /* 起動中 */
    }
  }
  return false;
}

const WIN = process.platform === 'win32';
/** Linux で Hub を常駐させる systemd --user のユニット（scripts/linux/install-services.mjs が作る） */
const HUB_UNIT = 'agentpwa-hub.service';
const hasHubUnit = () => !WIN && run('systemctl', ['--user', 'cat', HUB_UNIT]).code === 0;

function hubPid() {
  const port = new URL(HUB_URL).port || 80;
  if (!WIN) {
    // 自分のユーザーのプロセスなら、ss が待ち受けているプロセスの PID を出す
    const m = /pid=(\d+)/.exec(run('ss', ['-Hltnp', `sport = :${port}`]).out);
    return m ? Number(m[1]) : null;
  }
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`]);
  const pid = Number(r.out.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function stopHub() {
  const pid = hubPid();
  if (pid) {
    log(`Hub を止める（PID ${pid}）`);
    if (WIN) run('taskkill', ['/PID', String(pid), '/T', '/F']);
    else if (hasHubUnit()) run('systemctl', ['--user', 'stop', HUB_UNIT]);
    else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* もう止まっている */
      }
    }
  }
}

/**
 * Linux: systemd --user のユニットがあればそれで起動する（Hub は止まるとき 0 で終わり、ユニットは
 * Restart=on-failure なので、止めている間に systemd が古い版を起動し直すことはない）。
 * ユニットが無ければ、セッションから切り離して直接起動する
 */
function startHubLinux() {
  if (hasHubUnit()) {
    const r = run('systemctl', ['--user', 'start', HUB_UNIT]);
    if (r.code !== 0) throw new Error(`Hub を起動できない: ${r.out}${r.err}`);
    return;
  }
  const dir = path.join(hubTree, 'packages', 'hub');
  const out = fs.openSync(path.join(DATA_DIR, 'hub-codex.stdout.log'), 'a');
  const err = fs.openSync(path.join(DATA_DIR, 'hub-codex.stderr.log'), 'a');
  spawn(process.execPath, ['dist/main.mjs'], { cwd: dir, detached: true, stdio: ['ignore', out, err] }).unref();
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
  if (!WIN) return startHubLinux();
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
  for (let i = 0; i < 20 && hubPid(); i++) await sleep(1000);
  if (hubPid()) throw new Error('前の Hub の停止を確認できません');
  git(hubTree, 'reset', '-q', '--hard', to);
  setWebCommit(hubTree, to, to);
  try {
    if (lockChanged) ensureDeps(hubTree, log);
    if (!buildAt(to)) return false;
    startHub();
    return healthy(to);
  } catch (e) {
    notes.push(e.message);
    return false;
  }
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
  const info = await hubGet('/api/info').catch(() => null);
  const running = /^[0-9a-f]{40,64}$/.test(info?.hubCommit) ? info.hubCommit : null;
  const web = webCommit(hubTree, from);
  const since = running ? (gitTry(hubTree, 'merge-base', '--is-ancestor', running, to).code === 0 ? running : null) : null;
  // 外部からの push で記録が無い場合も、Hub を止める前に照合用のビルドを済ませる。
  if (from !== to) ensureBuildRecord(hubTree, to, log);
  verifyDeployment(hubTree, from, log);
  if (from === to && since === to && web === to) return { result: 'none', from, to, notes };

  // Web だけを反映しても実行中の Hub の版は進まない。Web の変更が後に取り消された場合も含めて判定する。
  const changed = (base) => git(hubTree, 'diff', '--name-only', `${base}..${to}`).split('\n').filter(Boolean);
  const files = since ? [...new Set([...changed(from), ...(web === from ? [] : changed(web).filter(f => f.startsWith('packages/web/'))), ...changed(since).filter(f => !f.startsWith('packages/web/'))])] : ['packages/hub/（動いている版が分からない）'];
  const onlyFiles = files.every(passive) && web === from;
  const justWeb = files.every(webOnly);
  const live = canReload(files, info);
  const lockChanged = !since || files.includes('package-lock.json');
  if (files.some((f) => f.startsWith('packages/runner/'))) notes.push('Runner（packages/runner）が変わった。Runner の再起動は CLI を全部止めるので、使っていないときに手で（' + (WIN ? '~/.agentpwa/start-runner.ps1' : 'systemctl --user restart agentpwa-runner') + '）');
  log(`deploy ${since ? since.slice(0, 7) : '?'} → ${to.slice(0, 7)}（${files.length} ファイル、${onlyFiles ? 'ファイルだけ' : justWeb ? 'Web だけ' : live ? 'セッションを保って更新' : 'Hub の再起動が要る'}）`);
  if (dryRun) return { result: 'dry-run', from, to, notes: [...notes, files.join(', ')] };
  if (superseded()) return { result: 'superseded', from, to, notes };

  if (onlyFiles) {
    git(hubTree, 'merge', '-q', '--ff-only', to);
    verifyDeployment(hubTree, to, log);
    return { result: 'files', from, to, notes };
  }
  // Web と Hub を別々の検査記録で照合する。先行配信中でも次の予約で手動変更を見逃さない。
  const preview = !justWeb && !live;
  const showWeb = !preview || (since && canPreviewWeb(files) && changed(web).some(f => f.startsWith('packages/web/')));
  if (showWeb) {
    const stage = stageRelease(hubTree, to, justWeb || preview ? ['web'] : ['hub', 'web'], log);
    const base = preview ? from : to;
    let installed = false;
    try {
      verifyDeployment(hubTree, from, log);
      if (superseded()) return { result: 'superseded', from, to, notes };
      if (!preview) git(hubTree, 'merge', '-q', '--ff-only', to);
      installed = true;
      stage.install();
      setWebCommit(hubTree, base, to);
      verifyDeployment(hubTree, base, log);
      if (!justWeb && live) {
        const hash = ensureBuildRecord(hubTree, to, log)['packages/hub/dist/main.mjs'];
        if (!await requestSwitch('reload', since, to, hash)) throw new Error('新版の稼働を確認できません');
      }
      installed = false;
    } catch (e) {
      if (installed) {
        // 確認中に通信が切れた場合、既に切り替わった Hub を旧版のファイルで上書きしない。
        if (!preview && !justWeb && await runningHubCommit() !== since) {
          installed = false;
          throw e;
        }
        checkSource(hubTree, base);
        if (!preview) git(hubTree, 'reset', '-q', '--hard', from);
        setWebCommit(hubTree, from, web);
      }
      notes.push(e.message);
      return { result: installed ? 'rolled_back' : 'failed', from, to, notes };
    } finally {
      stage.finish(installed);
      if (installed) verifyDeployment(hubTree, from, log);
    }
    if (!preview) return { result: justWeb ? 'web' : 'reloaded', from, to, notes };
    log('互換性のある Web を先行配信した ' + to.slice(0, 7));
    notes.push('Web は先行配信済み');
  }

  // 基盤の更新だけがここへ来る。待つ間はロックを解放し、新しい画面も取り込めるようにする。
  unlock();
  unlock = undefined;
  const deadline = waitDeadline();
  while (true) {
    if (superseded()) return { result: 'superseded', from, to, notes };
    if (Date.now() > deadline.getTime()) return { result: 'waiting', from, to, notes: [...notes, '再起動待ち'] };
    const busy = await busySessions().catch(() => null);
    if (busy?.length === 0) {
      unlock = lockDeployment(hubTree);
      if (superseded()) return { result: 'superseded', from, to, notes };
      verifyDeployment(hubTree, from, log);
      const now = await hubGet('/api/info').catch(() => null);
      if (now && now.hubCommit !== running) return { result: 'failed', from, to, notes: [...notes, '待機中に稼働版が変わりました。再予約してください'] };
      if (now && !superseded()) {
        if (now.liveUpdate?.version === 1) {
          if (await requestSwitch('stop', running, to, '')) break;
        } else if ((await busySessions()).length === 0 && !superseded()) {
          // 導入前の Hub に限る。
          stopHub();
          break;
        }
      }
      unlock();
      unlock = undefined;
    }
    await sleep(3000);
  }
  if (await restartAt(to, lockChanged)) {
    log('再起動した');
    return { result: 'restarted', from, to, notes };
  }
  log('新しい版で起動できない。前の版に戻す');
  if (hubPid()) {
    // 検査中に新しい作業を受け付けていたら切り戻しのために止めない。
    const current = await hubGet('/api/info');
    if (current?.hubCommit !== to || current?.liveUpdate?.version !== 1 ||
        !await requestSwitch('stop', to, from, '')) return { result: 'failed', from, to, notes: [...notes, '使用中のため切り戻しを保留'] };
  }
  checkSource(hubTree, to);
  const back = await restartAt(from, lockChanged);
  notes.push(back ? `新しい版（${to.slice(0, 7)}）で起動できなかったので、前の版（${from.slice(0, 7)}）に戻した。ログ: ~/.agentpwa/hub-codex.stderr.log・logs/hub-*.log` : '前の版に戻しても起動できない。朝に手で直す必要がある');
  return { result: back ? 'rolled_back' : 'failed', from, to, notes };
}

/** WMI（Linux は systemd-run）で自分を起動し直す（呼んだセッションが終わるのを待てるように） */
function detach() {
  const node = process.execPath;
  const self = fileURLToPath(import.meta.url);
  const rest = argv.filter((a) => a !== '--detach');
  if (!rest.includes('--wait-until')) {
    // 長めに待つ（期限で諦めると、静かになっても反映されないまま残る）。新しい反映が来れば、この待ちは降りる
    const d = new Date(Date.now() + 12 * 60 * 60 * 1000);
    rest.push('--wait-until', `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`);
  }
  if (!WIN) return detachLinux(node, self, rest);
  const cmd = `"${node}" "${self}" ${rest.join(' ')}`;
  const r = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd.replace(/'/g, "''")}'; CurrentDirectory = '${hubTree.replace(/'/g, "''")}' }; $r.ReturnValue`,
  ]);
  const ok = r.out.trim() === '0';
  log(`deploy: detach ${ok ? 'started' : 'failed ' + r.out + r.err}`);
  process.stdout.write(JSON.stringify({ result: ok ? 'scheduled' : 'failed', notes: ok ? ['互換更新は作業中でも反映する。結果は ~/.agentpwa/nightly/deploy.log'] : [r.out + r.err] }) + '\n');
}

/**
 * Linux: systemd-run --user で別のユニットとして起動する（Hub のユニットを止めても巻き込まれない）。
 * systemd が使えなければ、セッションから切り離した子プロセスにする
 */
function detachLinux(node, self, rest) {
  const env = Object.entries(process.env).filter(([k]) => k === 'PATH' || k.startsWith('AGENTPWA_')).map(([k, v]) => `--setenv=${k}=${v}`);
  const r = run('systemd-run', ['--user', '--collect', '--quiet', `--working-directory=${hubTree}`, ...env, node, self, ...rest]);
  let ok = r.code === 0;
  if (!ok) {
    log(`deploy: systemd-run を使えない（${(r.out + r.err).trim()}）。切り離した子プロセスで起動する`);
    try {
      spawn(node, [self, ...rest], { cwd: hubTree, detached: true, stdio: 'ignore' }).unref();
      ok = true;
    } catch (e) {
      r.err += String(e);
    }
  }
  log(`deploy: detach ${ok ? 'started' : 'failed ' + r.out + r.err}`);
  process.stdout.write(JSON.stringify({ result: ok ? 'scheduled' : 'failed', notes: ok ? ['互換更新は作業中でも反映する。結果は ~/.agentpwa/nightly/deploy.log'] : [r.out + r.err] }) + '\n');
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

