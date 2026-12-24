#!/usr/bin/env node
// 夜の自動作業（AgentPWA）。タスクスケジューラ（\AgentPWA\night-work）から毎日 0:30 に、本番の AgentPWA-hub のものを動かす。
// 流れと決まりは docs/night-work.md。
//
//  ① ログの集計（collect-metrics.mjs）。前の夜からユーザーの発言が 0 件なら、ここで終える（報告もしない）
//  ② 同じ利用枠を使う夜間タスクがあれば、終了を待つ
//  ③ Todo の用意（todo.mjs）: GitHub の Issue（外の人が作ったもの）を Todo に移し、人が答えた判断待ち・確認待ちを todo に戻す
//  ④ 振り返り（Claude、reflect-prompt.md）: ログと昼のセッションから不具合・性能・使い勝手の Todo の案を出す → このスクリプトが Todo にする
//  ⑤ 夜の作業（Claude: night-prompt.md / Codex: codex-night-prompt.md を同時に）: night の Todo をブランチ night/<ID> に作る
//  ⑥ 取り込み（integrate.mjs）: night_mode=auto は確かめて main へ、ask・使い勝手が大きく変わるものは origin の night/<ID> へ（朝に確認）
//  ⑦ 本番への反映（deploy-hub.mjs）。起動できなければ切り戻す
//  ⑧ 朝の報告: PWA に「夜の作業 MM-DD」のセッションを作る（morning-prompt.md）
// Todo は aidb の DB agentpwa（非公開）。Todo の更新と GitHub への push はこのスクリプトだけが行い、夜の AI には書かせない。
// push の前に、コミットに公開できない語が無いかを確かめる（integrate.mjs）。
//
//   node scripts/nightly/run-night.mjs [--dry-run] [--force] [--skip-reflect] [--skip-work] [--skip-deploy] [--skip-prune] [--no-report]
//                                       [--deadline HH:MM] [--wait-task-until HH:MM]
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR,
  GH_REPO,
  HUB_URL,
  NIGHT_ROOT,
  SCRIPT_REPO,
  ensureDeps,
  findClaude,
  findCodex,
  git,
  gitTry,
  hubLag,
  localDate,
  makeLogger,
  nightDir,
  places,
  readJson,
  run,
  runUntil,
  sleep,
  writeUtf8,
} from './lib.mjs';
import { integrate } from './integrate.mjs';
import { prune, pruneSummary } from './prune-worktrees.mjs';
import { cmdImportIssues, cmdWake, createTodo, ensureServer, nightActor, nightTodos, query, retryTouch, touchTodo, updateTodo } from './todo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const dryRun = flag('dry-run');
const MAX_NEW_TODOS = 5;

const started = new Date();
const date = localDate(started);
const dir = path.join(NIGHT_ROOT, date);
const log = makeLogger(path.join(dir, 'run.log'));
const stateFile = path.join(dir, 'state.txt');
const lastRunFile = path.join(NIGHT_ROOT, 'last-run.txt');
const p = places();

/** 今より後のいちばん近い HH:MM */
function at(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d;
}
const deadline = at(opt('deadline', '07:30'));

/** 報告に書く材料（report.md） */
const R = { merged: [], review: [], blocked: [], unfinished: [], newTodos: [], highlights: [], other: [], deploy: null };

function setState(s) {
  if (!dryRun) writeUtf8(stateFile, s);
}

// ---- ① ログの集計 ----
function collect(since, until) {
  const prevDirs = fs.existsSync(NIGHT_ROOT)
    ? fs
        .readdirSync(NIGHT_ROOT)
        .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < date && fs.existsSync(path.join(NIGHT_ROOT, n, 'metrics.json')))
        .sort()
    : [];
  const args = [path.join(here, 'collect-metrics.mjs'), '--since', since.toISOString(), '--until', until.toISOString(), '--out', dir];
  if (prevDirs.length) args.push('--prev', path.join(NIGHT_ROOT, prevDirs[prevDirs.length - 1], 'metrics.json'));
  const r = run(process.execPath, args);
  if (r.code !== 0) throw new Error(`集計に失敗: ${r.err.slice(-1000)}`);
  return JSON.parse(r.out.trim().split('\n').pop());
}

// ---- ② 利用枠を共有する夜間タスクを待つ ----
async function waitOtherTask() {
  if (process.platform !== 'win32') return;
  const deadline = opt('wait-task-until', opt('wait-sw-until', '05:30'));
  const until = at(deadline);
  // パスの指定がなければ、自分以外の同名タスクが 1 件のときだけ待つ。
  const check = String.raw`
    $tasks = @(Get-ScheduledTask -TaskName 'night-work' -ErrorAction SilentlyContinue |
      Where-Object { $_.TaskPath -ne '\AgentPWA\' -and
        (!$env:AGENTPWA_WAIT_TASK_PATH -or $_.TaskPath -eq $env:AGENTPWA_WAIT_TASK_PATH) })
    if ($tasks.Count -eq 1) { $tasks[0].State }
  `;
  const running = () =>
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check]).out.trim() === 'Running';
  if (!running()) return;
  log('他の夜間タスクが実行中のため待つ');
  while (running() && Date.now() < until.getTime()) await sleep(5 * 60 * 1000);
  log(running() ? `他の夜間タスクが実行中だが、${deadline} を過ぎたので始める` : '他の夜間タスクが終わった');
}

// ---- 作業の場所 ----
function resetTree(tree) {
  gitTry(tree, 'cherry-pick', '--abort');
  gitTry(tree, 'rebase', '--abort');
  git(tree, 'reset', '-q', '--hard');
  git(tree, 'clean', '-fdq', '-e', '.night');
  git(tree, 'checkout', '-q', '--detach', 'origin/main');
  // 前の夜の night/* のローカルのブランチを消す（必要なものは origin に push 済み）
  for (const b of gitTry(tree, 'branch', '--list', 'night/*', '--format=%(refname:short)').out.split('\n').filter(Boolean)) gitTry(tree, 'branch', '-q', '-D', b);
  fs.rmSync(path.join(tree, '.night'), { recursive: true, force: true });
}

function prepareTrees() {
  // Claude: 本体のリポジトリの worktree
  git(p.hub, 'fetch', '-q', 'origin');
  if (!fs.existsSync(path.join(p.claude, '.git'))) git(p.hub, 'worktree', 'add', '-q', '--detach', p.claude, 'origin/main');
  else git(p.claude, 'fetch', '-q', 'origin');
  resetTree(p.claude);
  // Codex: .git を中に持つ別の clone（sandbox の外の .git に書けないため）
  if (!fs.existsSync(path.join(p.codex, '.git'))) {
    const url = git(p.hub, 'remote', 'get-url', 'origin');
    const r = run('git', ['clone', '-q', url, p.codex]);
    if (r.code !== 0) throw new Error(`Codex の clone を作れない: ${r.err}`);
  } else git(p.codex, 'fetch', '-q', 'origin');
  // コミットの名前は本体のリポジトリと同じにする（スクリプトが Codex の変更をコミットするため）
  for (const k of ['user.name', 'user.email']) {
    const v = gitTry(p.hub, 'config', k).out.trim();
    if (v) git(p.codex, 'config', k, v);
  }
  resetTree(p.codex);
  ensureDeps(p.claude, log);
  ensureDeps(p.codex, log);
}

// ---- 昼のセッションのまとめ（振り返りの材料。非公開） ----
function digest(since, until, file) {
  const db = new DatabaseSync(path.join(DATA_DIR, 'hub.db'), { readOnly: true });
  const sessions = db.prepare('SELECT id, data FROM sessions').all().map((r) => JSON.parse(r.data));
  const own = sessions.filter((s) => /AgentPWA/i.test(path.basename(String(s.cwd ?? ''))) || /AgentPWA/i.test(String(s.folderName ?? '')));
  const q = db.prepare(
    `SELECT type, data FROM events WHERE session_id = ? AND type IN ('message', 'error', 'status')
       AND json_extract(data, '$.at') >= ? AND json_extract(data, '$.at') < ? ORDER BY seq`,
  );
  const out = [`# AgentPWA の昼のセッション（${since.toISOString()} 〜 ${until.toISOString()}）`, '', '中身は非公開。Todo（非公開）には書いてよいが、コミット・コード（公開）には会話の文・題・パスを書かない。', ''];
  let count = 0;
  for (const s of own) {
    const ev = q.all(s.id, since.toISOString(), until.toISOString()).map((r) => JSON.parse(r.data));
    const userMsgs = ev.filter((e) => e.type === 'message' && e.role === 'user' && !/^\[AgentPWA/.test(e.text ?? ''));
    if (userMsgs.length === 0) continue;
    count++;
    out.push(`## ${s.title || '(無題)'}（${s.agent}、${s.id}）`, '');
    for (const e of ev) {
      if (e.type === 'message' && !e.parentToolId) {
        const t = String(e.text ?? '');
        if (e.role === 'user') out.push(`**ユーザー** ${e.at}: ${t.slice(0, 3000)}`, '');
        else out.push(`AI: ${t.slice(0, 400).replace(/\n+/g, ' ')}${t.length > 400 ? '…' : ''}`, '');
      } else if (e.type === 'error') out.push(`エラー: ${e.message}`, '');
      else if (e.type === 'status' && (e.status === 'error' || e.reason)) out.push(`状態: ${e.status} ${e.reason ?? ''}`, '');
    }
  }
  db.close();
  writeUtf8(file, out.join('\n'));
  return count;
}

// ---- Claude と Codex を動かす ----
function claudeArgs(prompt, name, tree) {
  return [
    '-p',
    prompt,
    '--permission-mode',
    'auto',
    '--permission-prompts',
    'none',
    '--settings',
    path.join(tree, 'scripts', 'nightly', 'night-settings.json'),
    '--output-format',
    'stream-json',
    '--verbose',
    '--name',
    name,
  ];
}

/** Hub の中のセッションと間違えないよう、Hub が子に渡す環境変数を外す */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^AGENTPWA_/i.test(k) || k === 'CLAUDECODE') delete env[k];
  return env;
}

async function reflect(metricsMd, digestFile, sessions) {
  const nd = nightDir(p.claude);
  const open = await query('todo', { status: { nin: ['done', 'canceled'] } }, { sort: 'created_at' });
  writeUtf8(
    path.join(nd, 'open-todos.json'),
    JSON.stringify(open.map((t) => ({ id: t.id, title: t.title, status: t.status, area: t.area, agent: t.agent, night: !!t.night })), null, 2),
  );
  const out = path.join(nd, 'reflect.json');
  const prompt =
    `scripts/nightly/reflect-prompt.md を読み、その指示どおりに振り返って。DATE=${date} METRICS=${metricsMd} DIGEST=${digestFile} ` +
    `OPEN_TODOS=${path.join(nd, 'open-todos.json')} OUT=${out} 昼のセッションは ${sessions} 件。`;
  const r = await runUntil(findClaude(), claudeArgs(prompt, `night-reflect-${date}`, p.claude), {
    cwd: p.claude,
    logFile: path.join(dir, 'reflect.log'),
    deadline: new Date(Math.min(deadline.getTime(), Date.now() + 45 * 60 * 1000)),
    env: cleanEnv(),
  });
  log(`reflect: exit ${r.code}${r.timedOut ? '（打ち切り）' : ''}`);
  const res = readJson(out, null);
  if (!res) R.other.push(`振り返りの結果が書かれなかった（exit ${r.code}${r.timedOut ? '、打ち切り' : ''}。ログ: ${path.join(dir, 'reflect.log')}）`);
  return res;
}

const AREAS = ['hub', 'web', 'driver-claude', 'driver-codex', 'runner', 'shared', 'nightly', 'docs', 'other'];
const KINDS = ['不具合', '改善', '作業'];

/** AI が出した Todo の案を作る（night を付けて、夜の作業の対象にする。やめるなら人が画面で外す） */
async function createTodos(list, from) {
  for (const it of list ?? []) {
    if (!it?.title || !it?.detail) continue;
    if (R.newTodos.length >= MAX_NEW_TODOS) {
      R.other.push(`Todo の案が多すぎるので作らなかった: ${it.title}`);
      continue;
    }
    const v = {
      title: String(it.title).slice(0, 200),
      detail: `${it.detail}\n\n---\n夜の自動作業（${from}、${date}）が作った Todo。${it.why ? `\n選んだ理由: ${it.why}` : ''}`,
      agent: it.agent === 'codex' ? 'codex' : 'claude',
      area: AREAS.includes(it.area) ? it.area : 'other',
      kind: KINDS.includes(it.kind) ? it.kind : '不具合',
      night: true,
      night_mode: it.mode === 'auto' ? 'auto' : 'ask',
    };
    if (dryRun) {
      R.newTodos.push({ id: '(dry-run)', ...v, from });
      continue;
    }
    try {
      const rec = await createTodo(v, `${from}:夜の作業`);
      R.newTodos.push({ id: rec.id, ...v, from });
    } catch (e) {
      R.other.push(`Todo を作れなかった: ${it.title}（${e.message.slice(0, 200)}）`);
    }
  }
}

const hhmm = (d) => d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

/** Claude: 1 回の起動で、担当の Todo を全部こなす（ブランチとコミットも Claude が作る） */
async function workClaude(mine) {
  const tree = p.claude;
  const nd = nightDir(tree);
  writeUtf8(path.join(nd, 'todos.json'), JSON.stringify(mine, null, 2));
  const prompt =
    `scripts/nightly/night-prompt.md を読み、その指示どおりに今夜の作業をして。DATE=${date} TODOS=.night/todos.json RESULTS=.night/results.json ` +
    `今夜の Todo は ${mine.length} 件。新しい Todo に手を付けてよいのは ${hhmm(new Date(deadline.getTime() - 60 * 60 * 1000))} まで。`;
  const r = await runUntil(findClaude(), claudeArgs(prompt, `night-${date}`, tree), { cwd: tree, logFile: path.join(dir, 'claude.log'), deadline, env: cleanEnv() });
  log(`work: claude exit ${r.code}${r.timedOut ? '（時間切れで打ち切り）' : ''}`);
  if (r.timedOut) R.other.push(`claude の作業を ${opt('deadline', '07:30')} で打ち切った`);
  return { agent: 'claude', tree, mine, results: readJson(path.join(nd, 'results.json'), null), code: r.code };
}

/**
 * Codex: sandbox（workspace-write）は .git に書けないので、Todo を 1 件ずつ渡してファイルの変更だけをさせ、
 * このスクリプトが night/<ID> のブランチにコミットする
 */
async function workCodex(mine) {
  const tree = p.codex;
  const items = [];
  const newTodos = [];
  const notes = [];
  for (const todo of mine) {
    if (Date.now() > deadline.getTime() - 60 * 60 * 1000) {
      notes.push(`${todo.id} は時間が無いので手を付けなかった`);
      continue;
    }
    // 前の Todo の変更を混ぜない（night/* のブランチは消さない。取り込みで使う）
    git(tree, 'reset', '-q', '--hard');
    git(tree, 'clean', '-fdq', '-e', '.night');
    git(tree, 'switch', '-q', '--detach', 'origin/main');
    const nd = nightDir(tree);
    fs.rmSync(path.join(nd, 'result.json'), { force: true });
    writeUtf8(path.join(nd, 'todo.json'), JSON.stringify(todo, null, 2));
    const resultFile = path.join(nd, 'result.json');
    const prompt =
      `scripts/nightly/codex-night-prompt.md を読み、その指示どおりに今夜の作業をして。DATE=${date} TODO=.night/todo.json RESULT=.night/result.json ` +
      `今夜の Todo は ${todo.id} の 1 件。作業は ${hhmm(new Date(deadline.getTime() - 30 * 60 * 1000))} までに終える。`;
    const r = await runUntil(
      findCodex(),
      ['exec', '-C', tree, '-s', 'workspace-write', '-c', 'approval_policy="never"', '--json', '-o', path.join(dir, `codex-${todo.id}.md`), '-'],
      { cwd: tree, logFile: path.join(dir, 'codex.log'), deadline, env: cleanEnv(), stdin: prompt },
    );
    log(`work: codex ${todo.id} exit ${r.code}${r.timedOut ? '（時間切れで打ち切り）' : ''}`);
    const res = readJson(resultFile, null);
    if (!res) {
      notes.push(`${todo.id}: 結果（.night/result.json）が無い（exit ${r.code}${r.timedOut ? '、打ち切り' : ''}）`);
      continue;
    }
    for (const n of res.newTodos ?? []) newTodos.push(n);
    if (res.notes) notes.push(`${todo.id}: ${res.notes}`);
    const entry = { ...res, id: todo.id };
    if (['done', 'partial'].includes(res.status)) {
      // 変更をブランチにコミットする（.night/ は exclude 済み）
      const branch = `night/${todo.id}`;
      git(tree, 'switch', '-q', '-c', branch);
      git(tree, 'add', '-A');
      const staged = gitTry(tree, 'diff', '--cached', '--name-only').out.trim();
      if (!staged) {
        entry.status = 'skipped';
        entry.summary = res.summary || '変更が無かった';
      } else {
        const msg = `${String(res.commitMessage || res.summary || `${todo.id} の対応`).trim()}

${todo.id}（夜の作業、Codex）`;
        const c = run('git', ['-C', tree, 'commit', '-q', '-F', '-'], { input: msg });
        if (c.code !== 0) {
          entry.status = 'blocked';
          entry.question = 'コミットできなかった';
          notes.push(`${todo.id}: git commit に失敗: ${c.err.slice(-300)}`);
        } else {
          entry.branch = branch;
          // 途中までのものは取り込まない（次の夜にまたやる）
          if (res.status === 'partial') entry.status = 'partial';
        }
      }
    }
    items.push(entry);
  }
  return { agent: 'codex', tree, mine, results: { todos: items, newTodos, notes: notes.join(' / ') }, code: 0 };
}

async function work(todos) {
  const jobs = [];
  for (const agent of ['claude', 'codex']) {
    const mine = todos.filter((t) => t.agent === agent);
    if (mine.length === 0) continue;
    log(`work: ${agent} ${mine.map((t) => t.id).join(' ')}`);
    if (dryRun) continue;
    // 手を付けたことを Todo に残す（画面で作業中に見える。打ち切られても次の夜に続きとして拾う）
    for (const t of mine) {
      await updateTodo(t.id, { status: 'doing', assignee: nightActor(agent) }, nightActor(agent)).catch((e) => log(`${t.id} を doing にできない: ${e.message}`));
    }
    jobs.push(agent === 'claude' ? workClaude(mine) : workCodex(mine));
  }
  return Promise.all(jobs);
}

/** 更新できなかった Todo（handleResults の最後にもう一度試す） */
const touchLeft = [];

/** Todo にコメントを足して項目を直す。失敗しても夜の作業は止めず、最後にもう一度試す */
async function touch(id, values, comment, agent) {
  if (dryRun) return;
  const r = await touchTodo(id, values, comment, nightActor(agent));
  if (r.ok) return;
  log(`${id} を更新できなかった（後でもう一度試す）: ${r.error}`);
  touchLeft.push(r.left);
}

/** 更新できなかった Todo をまとめて試し直す。最後まで失敗したものを報告に残す */
async function retryTouches() {
  if (!touchLeft.length) return;
  await ensureServer().catch((e) => log(`aidb を確かめられない: ${e.message}`));
  for (const left of touchLeft.splice(0)) {
    const r = await retryTouch(left);
    if (r.ok) {
      log(`${left.id} を試し直して更新した`);
      continue;
    }
    const what = [r.left.comment ? 'コメント' : '', r.left.values ? `状態（${r.left.values.status ?? '?'}）` : ''].filter(Boolean).join('と');
    R.other.push(`${left.id} の${what}を更新できなかった: ${r.error.slice(0, 300)}`);
  }
}

const fence = (t) => '```\n' + t + '\n```\n\n';

async function handleResults(done) {
  for (const { agent, tree, mine, results } of done) {
    if (!results) {
      R.other.push(`${agent} の結果（.night/results.json）が無い。ログ: ${path.join(dir, `${agent}.log`)}`);
      for (const t of mine) {
        R.unfinished.push({ ...t, why: '結果が書かれなかった' });
        await touch(t.id, { status: 'todo', assignee: null }, null, agent);
      }
      continue;
    }
    await createTodos(results.newTodos, agent);
    if (results.notes) R.other.push(`${agent}: ${String(results.notes).slice(0, 500)}`);
    const byId = new Map((results.todos ?? []).map((r) => [String(r.id), r]));
    for (const todo of mine) {
      const res = byId.get(todo.id);
      if (!res) {
        R.unfinished.push({ ...todo, why: '手を付けなかった' });
        await touch(todo.id, { status: 'todo', assignee: null }, null, agent);
        continue;
      }
      const summary = String(res.summary ?? '').trim() || '（要約なし）';
      const comment = String(res.comment ?? '').trim() || summary;
      if (res.status === 'blocked') {
        R.blocked.push({ ...todo, summary, question: res.question ?? '' });
        const q = res.question ? `**聞きたいこと**: ${res.question}\n\n` : '';
        await touch(todo.id, { status: 'waiting', assignee: null }, `夜の作業（${agent}）で進められなかった。\n\n${q}${comment}`, agent);
        continue;
      }
      if (res.status !== 'done') {
        R.unfinished.push({ ...todo, why: summary });
        await touch(todo.id, { status: 'todo', assignee: null }, `夜の作業（${agent}）: 終わらなかった（${res.status ?? '?'}）。次の夜にまたやる。\n\n${comment}`, agent);
        continue;
      }
      const toReview = todo.mode !== 'auto' || res.uxChange === true;
      if (dryRun) {
        (toReview ? R.review : R.merged).push({ ...todo, summary, commit: '(dry-run)' });
        continue;
      }
      const r = integrate({ todo: todo.id, agent, branch: res.branch || `night/${todo.id}`, source: tree, review: toReview }, log);
      if (!r.ok) {
        R.blocked.push({ ...todo, summary, question: `取り込めなかった: ${r.reason}` });
        if (r.detail) R.other.push(`${todo.id} の取り込みの詳細: ${r.detail.slice(0, 800)}`);
        const detail = r.detail ? fence(r.detail.slice(0, 1500)) : '';
        await touch(todo.id, { status: 'waiting', assignee: null }, `夜の作業（${agent}）で作ったが、取り込めなかった: ${r.reason}\n\n${detail}${comment}`, agent);
        continue;
      }
      const link = `https://github.com/${GH_REPO}/commit/${r.commit}`;
      if (toReview) {
        R.review.push({ ...todo, summary, branch: r.branch, uxChange: !!res.uxChange, files: r.files });
        const why = res.uxChange ? '使い勝手が変わるため' : 'night_mode=ask のため';
        await touch(
          todo.id,
          { status: 'review', assignee: null, branch: r.branch },
          `夜の作業（${agent}）でブランチ \`${r.branch}\` に作った（${link}）。取り込む前に確認する（${why}）。\n\n${comment}`,
          agent,
        );
      } else {
        R.merged.push({ ...todo, summary, commit: r.commit, files: r.files });
        await touch(
          todo.id,
          { status: 'done', assignee: null, done_on: date, result: summary, commit: r.commit.slice(0, 12) },
          `夜の作業（${agent}）で直して main に取り込んだ（${link}）。\n\n${comment}`,
          agent,
        );
      }
    }
  }
}

function deploy() {
  const r = run(process.execPath, [path.join(here, 'deploy-hub.mjs'), '--wait-until', opt('deploy-until', '08:30')]);
  try {
    return JSON.parse(r.out.trim().split('\n').pop());
  } catch {
    return { result: 'failed', notes: [r.err.slice(-500) || '結果が読めない'] };
  }
}

// ---- 報告 ----
function report(metrics) {
  const L = [];
  const short = (d) => d.slice(5).replace('-', '/');
  L.push(`# 夜の作業 ${short(date)}`, '');
  L.push(
    `取り込み ${R.merged.length} 件 / 確認待ち ${R.review.length} 件 / 判断待ち ${R.blocked.length} 件 / 終わらず ${R.unfinished.length} 件 / 新しい Todo ${R.newTodos.length} 件`,
    '',
  );
  const deployText = {
    none: '本番は変わらず',
    files: '本番に反映（文書・スクリプトだけ）',
    web: '本番に反映（Web を build。Hub は再起動していない）',
    reloaded: '本番に反映（セッションを維持して Hub を更新した）',
    restarted: '本番に反映（Hub を再起動した）',
    rolled_back: '**反映に失敗して前の版に戻した**',
    waiting: '**作業中のセッションがあり、Hub を再起動できなかった**（作業中のセッションが無くなれば、残した待ちが反映する）',
    superseded: '後から流した反映に任せた',
    failed: '**反映に失敗**',
  };
  if (R.deploy) L.push(`反映: ${deployText[R.deploy.result] ?? R.deploy.result}${R.deploy.notes?.length ? `（${R.deploy.notes.join(' / ')}）` : ''}`, '');
  if (R.hubLag) L.push(`**本番の Hub は main より ${R.hubLag} コミット遅れている**（作業中のセッションが無くなれば、待っている反映が入れる。急ぐなら手で再起動）`, '');
  const item = (t, extra = '') => `- ${t.id} ${t.title}${extra}`;
  if (R.merged.length) {
    L.push('## 取り込んで反映した', '');
    for (const i of R.merged) L.push(item(i, ` — ${i.summary}（${i.commit.slice(0, 7)}）`));
    L.push('');
  }
  if (R.review.length) {
    L.push('## 確認待ち（取り込んでいいか答えてほしい）', '');
    for (const i of R.review) L.push(item(i, ` — ${i.summary}（ブランチ \`${i.branch}\`、${i.uxChange ? '使い勝手が変わる' : 'night_mode=ask'}、agent: ${i.agent}）`));
    L.push('');
  }
  if (R.blocked.length) {
    L.push('## 判断待ち', '');
    for (const i of R.blocked) L.push(item(i, ` — ${i.question || i.summary}（agent: ${i.agent}）`));
    L.push('');
  }
  if (R.unfinished.length) {
    L.push('## 終わらなかった（次の夜にまたやる）', '');
    for (const i of R.unfinished) L.push(item(i, ` — ${i.why}`));
    L.push('');
  }
  if (R.newTodos.length) {
    L.push('## 新しい Todo（次の夜から夜の作業の対象。やめるなら画面で「夜にやる」を外す）', '');
    for (const t of R.newTodos) L.push(`- ${t.id} ${t.title}（${t.night_mode}、${t.agent}、${t.from}）`);
    L.push('');
  }
  L.push('## ログで目立ったこと', '');
  if (R.highlights.length) for (const h of R.highlights) L.push(`- ${h}`);
  const m = metrics;
  L.push(
    `- 発言 ${m.db?.userMessages ?? 0} 件 / API の 5xx ${m.stats?.serverErrors ?? 0} 件 / エラーのイベント ${m.db?.errorEvents?.reduce((a, e) => a + e.count, 0) ?? 0} 件 / ブラウザのエラー ${m.client?.errors?.reduce((a, e) => a + e.count, 0) ?? 0} 件 / Hub の再起動 ${m.runner?.hubRestarts?.length ?? 0} 回`,
  );
  L.push(`- 集計の全文: ${path.join(dir, 'metrics.md')}`, '');
  if (R.other.length) {
    L.push('## その他', '');
    for (const o of R.other) L.push(`- ${o}`);
    L.push('');
  }
  return L.join('\n');
}

/** PWA に朝の報告のセッションを作る（AgentPWA の Claude のプロジェクトで） */
async function morningSession(reportText) {
  const cfg = readJson(path.join(DATA_DIR, 'config.json'), {});
  const folder = (cfg.folders ?? []).find((f) => f.agent === 'claude' && !f.machine && /AgentPWA/i.test(f.name) && !/codex/i.test(f.name));
  if (!folder) throw new Error('AgentPWA の Claude のプロジェクトが設定に無い');
  const guide = path.join(p.hub, 'scripts', 'nightly', 'morning-prompt.md');
  const prompt =
    `[AgentPWA 夜の作業] ${date} の夜の作業の報告です。\n\n` +
    `${guide} を読み、その指示どおりにこの報告をユーザーに見せて、確認待ち・判断待ちを聞いてください。` +
    `夜の作業のフォルダ: ${dir}\n\n---\n\n${reportText}`;
  const r = await fetch(`${HUB_URL}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: folder.path, agent: 'claude', title: `夜の作業 ${date.slice(5).replace('-', '/')}`, prompt }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`セッションを作れない: ${r.status} ${await r.text()}`);
  return (await r.json()).id;
}

async function main() {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(path.join(NIGHT_ROOT, 'PAUSED.txt'))) {
    log('停止中（PAUSED.txt）。何もせずに終える');
    return;
  }
  log(`start ${dryRun ? '(dry-run) ' : ''}repo=${SCRIPT_REPO} deadline=${deadline.toISOString()}`);
  const lastRun = fs.existsSync(lastRunFile) ? new Date(fs.readFileSync(lastRunFile, 'utf8').trim()) : new Date(Date.now() - 24 * 60 * 60 * 1000);
  const since = Number.isNaN(lastRun.getTime()) ? new Date(Date.now() - 24 * 60 * 60 * 1000) : lastRun;
  const until = new Date();

  const sum = collect(since, until);
  log(`metrics: active=${sum.active} userMessages=${sum.userMessages}`);
  if (!sum.active && !flag('force')) {
    log('前の夜からユーザーの発言が無いので、今夜は休む');
    setState('idle');
    if (!dryRun) writeUtf8(lastRunFile, until.toISOString());
    return;
  }
  setState('running');
  const metrics = readJson(path.join(dir, 'metrics.json'), {});

  await waitOtherTask();
  let todoOk = true;
  try {
    await ensureServer();
    for (const l of await cmdImportIssues({ dryRun })) {
      log(`import: ${l}`);
      R.other.push(`GitHub の Issue を Todo に移した: ${l}`);
    }
    for (const l of await cmdWake({ dryRun })) log(`wake: ${l}`);
  } catch (e) {
    if (e.code === 'AIDB_DOWN') todoOk = false;
    log(`Todo の用意に失敗: ${e.message}`);
    R.other.push(`**Todo の用意に失敗**: ${e.message.slice(0, 300)}${todoOk ? '' : '（今夜の振り返りと作業はしなかった）'}`);
  }
  prepareTrees();

  // 取り込みが済んで使われていない作業の worktree を片付ける（prune-worktrees.mjs。--dry-run では一覧だけ）
  if (!flag('skip-prune')) {
    try {
      const pr = await prune({ apply: !dryRun, log });
      log(`prune: ${pr.result} removed=${pr.removed.length} freed=${Math.round(pr.freedBytes / 1e6)}MB kept=${pr.kept.length}${pr.errors.length ? ` errors=${pr.errors.length}` : ''}`);
      R.other.push(...pruneSummary(pr));
    } catch (e) {
      log(`prune に失敗: ${e.message}`);
      R.other.push(`worktree の片付けに失敗: ${e.message.slice(0, 300)}`);
    }
  }

  if (todoOk && !flag('skip-reflect')) {
    const digestFile = path.join(dir, 'digest.md');
    const n = digest(since, until, digestFile);
    log(`digest: ${n} セッション`);
    if (!dryRun) {
      const res = await reflect(path.join(dir, 'metrics.md'), digestFile, n);
      if (res) {
        for (const h of res.highlights ?? []) R.highlights.push(String(h).slice(0, 400));
        await createTodos(res.newTodos, 'reflect');
      }
    }
  }

  if (todoOk && !flag('skip-work')) {
    // 振り返りが作った Todo も入るよう、ここで取り直す
    const todos = await nightTodos();
    log(`todos: ${todos.map((t) => `${t.id}(${t.agent},${t.mode})`).join(' ') || 'なし'}`);
    if (todos.length) {
      // 振り返りのあいだに main が進んでいるかもしれないので、作業の場所を合わせ直す
      if (!dryRun) {
        git(p.claude, 'fetch', '-q', 'origin');
        resetTree(p.claude);
        git(p.codex, 'fetch', '-q', 'origin');
        resetTree(p.codex);
        ensureDeps(p.claude, log);
        ensureDeps(p.codex, log);
      }
      await handleResults(await work(todos));
      await retryTouches();
    }
  }

  // 今夜取り込んだものが無くても、前の反映が期限切れなどで入っていなければ流し直す
  let lag = null;
  if (!dryRun) {
    gitTry(p.hub, 'fetch', '-q', 'origin');
    lag = await hubLag(p.hub);
  }
  if (!dryRun && !flag('skip-deploy') && (R.merged.length || lag)) {
    if (!R.merged.length) log(`本番の Hub が main より ${lag} コミット遅れているので、反映を流し直す`);
    R.deploy = deploy();
    log(`deploy: ${R.deploy.result}`);
    // 期限までに再起動できなければ、この木の外で待ち続ける反映を残す（静かになったら人の操作なしで入る）
    if (R.deploy.result === 'waiting') {
      const d = run(process.execPath, [path.join(here, 'deploy-hub.mjs'), '--detach']);
      log(`deploy: 待ちを残す ${d.out.trim() || d.err.trim()}`);
    }
    gitTry(p.hub, 'fetch', '-q', 'origin');
    lag = await hubLag(p.hub);
  }
  R.hubLag = lag;

  const text = report(metrics);
  writeUtf8(path.join(dir, 'report.md'), text);
  log('report.md を書いた');
  if (!dryRun && !flag('no-report')) {
    try {
      const id = await morningSession(text);
      log(`朝の報告のセッション: ${id}`);
    } catch (e) {
      log(`朝の報告のセッションを作れない: ${e.message}`);
    }
  }
  setState(`done minutes=${Math.round((Date.now() - started.getTime()) / 60000)}`);
  if (!dryRun) writeUtf8(lastRunFile, until.toISOString());
}

main().catch(async (e) => {
  log(`ERROR: ${e.stack ?? e.message}`);
  setState(`error ${e.message}`);
  process.exitCode = 1;
  // 途中で止まっても、分かったことは報告に残し、朝に気づけるようセッションも作る
  const text = `${report({})}\n## 途中で止まった\n\n${e.message}\n\nログ: ${path.join(dir, 'run.log')}\n`;
  try {
    writeUtf8(path.join(dir, 'report.md'), text);
    if (!dryRun && !flag('no-report')) await morningSession(text);
  } catch (e2) {
    log(`止まったことの報告もできない: ${e2.message}`);
  }
});
