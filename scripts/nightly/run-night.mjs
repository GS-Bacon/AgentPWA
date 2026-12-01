#!/usr/bin/env node
// 夜の自動作業（AgentPWA）。タスクスケジューラ（\AgentPWA\night-work）から毎日 0:30 に、本番の AgentPWA-hub のものを動かす。
// 流れと決まりは docs/night-work.md。
//
//  ① ログの集計（collect-metrics.mjs）。前の夜からユーザーの発言が 0 件なら、ここで終える（報告もしない）
//  ② SolidWorks MCP の夜の作業（\SwMcp\night-work）が動いていれば、終わるまで待つ（同じ Claude の利用枠を使うため）
//  ③ 振り返り（Claude、reflect-prompt.md）: ログと昼のセッションから不具合・性能・使い勝手の Issue の案を出す → このスクリプトが Issue にする
//  ④ 夜の作業（Claude: night-prompt.md / Codex: codex-night-prompt.md を同時に）: ラベル night の Issue をブランチ night/<番号> に作る
//  ⑤ 取り込み（integrate.mjs）: night-auto は確かめて main へ、night-ask・使い勝手が大きく変わるものは origin の night/<番号> へ（朝に確認）
//  ⑥ 本番への反映（deploy-hub.mjs）。起動できなければ切り戻す
//  ⑦ 朝の報告: PWA に「夜の作業 MM-DD」のセッションを作る（morning-prompt.md）
// GitHub に書く（Issue・コメント・ラベル・push）のはこのスクリプトだけ。AI には書かせない（公開リポジトリなので、書く前に漏れを確かめる）。
//
//   node scripts/nightly/run-night.mjs [--dry-run] [--force] [--skip-reflect] [--skip-work] [--skip-deploy] [--no-report]
//                                       [--deadline HH:MM] [--wait-sw-until HH:MM]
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
  ensureLabels,
  findClaude,
  findCodex,
  findLeaks,
  forbiddenTerms,
  ghComment,
  ghCreateIssue,
  ghEditLabels,
  ghJson,
  git,
  gitTry,
  gh,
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

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const dryRun = flag('dry-run');
const MAX_NEW_ISSUES = 5;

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
const R = { merged: [], review: [], blocked: [], unfinished: [], newIssues: [], highlights: [], other: [], deploy: null };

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

// ---- ② SolidWorks MCP の夜の作業を待つ ----
async function waitSolidworksNight() {
  const until = at(opt('wait-sw-until', '05:30'));
  const running = () =>
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-ScheduledTask -TaskPath '\\SwMcp\\' -TaskName 'night-work' -ErrorAction SilentlyContinue).State"]).out.trim() === 'Running';
  if (!running()) return;
  log('SolidWorks MCP の夜の作業が動いているので待つ');
  while (running() && Date.now() < until.getTime()) await sleep(5 * 60 * 1000);
  log(running() ? `SolidWorks MCP の夜の作業がまだ動いているが、${opt('wait-sw-until', '05:30')} を過ぎたので始める` : 'SolidWorks MCP の夜の作業が終わった');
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
  const out = [`# AgentPWA の昼のセッション（${since.toISOString()} 〜 ${until.toISOString()}）`, '', '中身は非公開。Issue に写すときは、会話の文・題・パスを書かずに、技術的な症状だけにする。', ''];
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
  const open = ghJson(['issue', 'list', '--repo', GH_REPO, '--state', 'open', '--limit', '100', '--json', 'number,title,labels']);
  writeUtf8(path.join(nd, 'open-issues.json'), JSON.stringify(open, null, 2));
  const out = path.join(nd, 'reflect.json');
  const prompt =
    `scripts/nightly/reflect-prompt.md を読み、その指示どおりに振り返って。DATE=${date} METRICS=${metricsMd} DIGEST=${digestFile} ` +
    `OPEN_ISSUES=${path.join(nd, 'open-issues.json')} OUT=${out} 昼のセッションは ${sessions} 件。`;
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

/** AI が出した Issue の案を、漏れを確かめてから作る */
function createIssues(list, from, terms) {
  for (const it of list ?? []) {
    if (R.newIssues.length >= MAX_NEW_ISSUES) {
      R.other.push(`Issue の案が多すぎるので作らなかった: ${it.title}`);
      continue;
    }
    if (!it?.title || !it?.body) continue;
    const agent = it.agent === 'codex' ? 'codex' : 'claude';
    const kind = it.kind === 'auto' ? 'night-auto' : 'night-ask';
    const leaks = findLeaks(`${it.title}\n${it.body}`, terms);
    if (leaks.length) {
      R.other.push(`Issue の案に公開できない語（${leaks.join(' / ')}）が入っていたので作らなかった: ${it.title}`);
      continue;
    }
    if (dryRun) {
      R.newIssues.push({ title: it.title, url: '(dry-run)', kind, agent, from });
      continue;
    }
    const body = `${it.body}\n\n---\n夜の自動作業（${from}、${date}）が作った Issue。`;
    const r = ghCreateIssue(it.title, body, ['night', kind, `agent:${agent}`]);
    if (r.code === 0) R.newIssues.push({ title: it.title, url: r.out.trim(), kind, agent, from });
    else R.other.push(`Issue を作れなかった: ${it.title}（${r.err.trim().slice(0, 200)}）`);
  }
}

function nightIssues() {
  const list = ghJson(['issue', 'list', '--repo', GH_REPO, '--state', 'open', '--label', 'night', '--limit', '50', '--json', 'number,title,body,labels,createdAt,comments,url']);
  return list
    .map((i) => {
      const labels = i.labels.map((l) => l.name);
      return {
        number: i.number,
        title: i.title,
        url: i.url,
        body: i.body,
        createdAt: i.createdAt,
        comments: (i.comments ?? []).map((c) => ({ author: c.author?.login, body: c.body, createdAt: c.createdAt })),
        agent: labels.includes('agent:codex') ? 'codex' : 'claude',
        kind: labels.includes('night-auto') ? 'auto' : 'ask',
        labels,
      };
    })
    .filter((i) => !i.labels.includes('night-review') && !i.labels.includes('night-blocked'))
    .sort((a, b) => a.number - b.number);
}

const hhmm = (d) => d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

/** Claude: 1 回の起動で、担当の Issue を全部こなす（ブランチとコミットも Claude が作る） */
async function workClaude(mine) {
  const tree = p.claude;
  const nd = nightDir(tree);
  writeUtf8(path.join(nd, 'issues.json'), JSON.stringify(mine, null, 2));
  const prompt =
    `scripts/nightly/night-prompt.md を読み、その指示どおりに今夜の作業をして。DATE=${date} ISSUES=.night/issues.json RESULTS=.night/results.json ` +
    `今夜の Issue は ${mine.length} 件。新しい Issue に手を付けてよいのは ${hhmm(new Date(deadline.getTime() - 60 * 60 * 1000))} まで。`;
  const r = await runUntil(findClaude(), claudeArgs(prompt, `night-${date}`, tree), { cwd: tree, logFile: path.join(dir, 'claude.log'), deadline, env: cleanEnv() });
  log(`work: claude exit ${r.code}${r.timedOut ? '（時間切れで打ち切り）' : ''}`);
  if (r.timedOut) R.other.push(`claude の作業を ${opt('deadline', '07:30')} で打ち切った`);
  return { agent: 'claude', tree, mine, results: readJson(path.join(nd, 'results.json'), null), code: r.code };
}

/**
 * Codex: sandbox（workspace-write）は .git に書けないので、Issue を 1 件ずつ渡してファイルの変更だけをさせ、
 * このスクリプトが night/<番号> のブランチにコミットする
 */
async function workCodex(mine) {
  const tree = p.codex;
  const issues = [];
  const newIssues = [];
  const notes = [];
  for (const issue of mine) {
    if (Date.now() > deadline.getTime() - 60 * 60 * 1000) {
      notes.push(`#${issue.number} は時間が無いので手を付けなかった`);
      continue;
    }
    // 前の Issue の変更を混ぜない（night/* のブランチは消さない。取り込みで使う）
    git(tree, 'reset', '-q', '--hard');
    git(tree, 'clean', '-fdq', '-e', '.night');
    git(tree, 'switch', '-q', '--detach', 'origin/main');
    const nd = nightDir(tree);
    fs.rmSync(path.join(nd, 'result.json'), { force: true });
    writeUtf8(path.join(nd, 'issue.json'), JSON.stringify(issue, null, 2));
    const resultFile = path.join(nd, 'result.json');
    const prompt =
      `scripts/nightly/codex-night-prompt.md を読み、その指示どおりに今夜の作業をして。DATE=${date} ISSUE=.night/issue.json RESULT=.night/result.json ` +
      `今夜の Issue は #${issue.number} の 1 件。作業は ${hhmm(new Date(deadline.getTime() - 30 * 60 * 1000))} までに終える。`;
    const r = await runUntil(
      findCodex(),
      ['exec', '-C', tree, '-s', 'workspace-write', '-c', 'approval_policy="never"', '--json', '-o', path.join(dir, `codex-${issue.number}.md`), '-'],
      { cwd: tree, logFile: path.join(dir, 'codex.log'), deadline, env: cleanEnv(), stdin: prompt },
    );
    log(`work: codex #${issue.number} exit ${r.code}${r.timedOut ? '（時間切れで打ち切り）' : ''}`);
    const res = readJson(resultFile, null);
    if (!res) {
      notes.push(`#${issue.number}: 結果（.night/result.json）が無い（exit ${r.code}${r.timedOut ? '、打ち切り' : ''}）`);
      continue;
    }
    for (const n of res.newIssues ?? []) newIssues.push(n);
    if (res.notes) notes.push(`#${issue.number}: ${res.notes}`);
    const entry = { ...res, number: issue.number };
    if (['done', 'partial'].includes(res.status)) {
      // 変更をブランチにコミットする（.night/ は exclude 済み）
      const branch = `night/${issue.number}`;
      git(tree, 'switch', '-q', '-c', branch);
      git(tree, 'add', '-A');
      const staged = gitTry(tree, 'diff', '--cached', '--name-only').out.trim();
      if (!staged) {
        entry.status = 'skipped';
        entry.summary = res.summary || '変更が無かった';
      } else {
        const msg = `${String(res.commitMessage || res.summary || `#${issue.number} の対応`).trim()}

#${issue.number}（夜の作業、Codex）`;
        const c = run('git', ['-C', tree, 'commit', '-q', '-F', '-'], { input: msg });
        if (c.code !== 0) {
          entry.status = 'blocked';
          entry.question = 'コミットできなかった';
          notes.push(`#${issue.number}: git commit に失敗: ${c.err.slice(-300)}`);
        } else {
          entry.branch = branch;
          // 途中までのものは取り込まない（次の夜にまたやる）
          if (res.status === 'partial') entry.status = 'partial';
        }
      }
    }
    issues.push(entry);
  }
  return { agent: 'codex', tree, mine, results: { issues, newIssues, notes: notes.join(' / ') }, code: 0 };
}

async function work(issues) {
  const jobs = [];
  for (const agent of ['claude', 'codex']) {
    const mine = issues.filter((i) => i.agent === agent);
    if (mine.length === 0) continue;
    log(`work: ${agent} ${mine.map((i) => `#${i.number}`).join(' ')}`);
    if (dryRun) continue;
    jobs.push(agent === 'claude' ? workClaude(mine) : workCodex(mine));
  }
  return Promise.all(jobs);
}

/** 公開してよいか確かめた文（だめなら差し替える） */
function safeText(text, terms, fallback) {
  const t = String(text ?? '').trim();
  if (!t) return fallback;
  return findLeaks(t, terms).length ? fallback : t;
}

function handleResults(done, terms) {
  for (const { agent, tree, mine, results } of done) {
    if (!results) {
      R.other.push(`${agent} の結果（.night/results.json）が無い。ログ: ${path.join(dir, `${agent}.log`)}`);
      for (const i of mine) R.unfinished.push({ ...i, why: '結果が書かれなかった' });
      continue;
    }
    createIssues(results.newIssues, agent, terms);
    if (results.notes) R.other.push(`${agent}: ${String(results.notes).slice(0, 500)}`);
    const byNumber = new Map((results.issues ?? []).map((r) => [Number(r.number), r]));
    for (const issue of mine) {
      const res = byNumber.get(issue.number);
      if (!res) {
        R.unfinished.push({ ...issue, why: '手を付けなかった' });
        continue;
      }
      const summary = safeText(res.summary, terms, '（要約に公開できない語があったので省いた）');
      const comment = safeText(res.comment, terms, summary);
      if (res.status === 'blocked') {
        R.blocked.push({ ...issue, summary, question: res.question ?? '' });
        if (!dryRun) {
          ghComment(issue.number, `夜の作業（${agent}）で進められなかった。\n\n${comment}`);
          ghEditLabels(issue.number, ['night-blocked'], ['night']);
        }
        continue;
      }
      if (res.status !== 'done') {
        R.unfinished.push({ ...issue, why: summary });
        continue;
      }
      const toReview = issue.kind === 'ask' || res.uxChange === true;
      if (dryRun) {
        (toReview ? R.review : R.merged).push({ ...issue, summary, commit: '(dry-run)' });
        continue;
      }
      const r = integrate({ issue: issue.number, agent, branch: res.branch || `night/${issue.number}`, source: tree, review: toReview }, log);
      if (!r.ok) {
        R.blocked.push({ ...issue, summary, question: `取り込めなかった: ${r.reason}` });
        if (r.detail) R.other.push(`#${issue.number} の取り込みの詳細: ${r.detail.slice(0, 800)}`);
        ghComment(issue.number, `夜の作業（${agent}）で作ったが、取り込めなかった: ${r.reason}\n\n${comment}`);
        ghEditLabels(issue.number, ['night-blocked'], ['night']);
        continue;
      }
      const link = `https://github.com/${GH_REPO}/commit/${r.commit}`;
      if (toReview) {
        R.review.push({ ...issue, summary, branch: r.branch, uxChange: !!res.uxChange, files: r.files });
        ghComment(issue.number, `夜の作業（${agent}）でブランチ \`${r.branch}\` に作った（${link}）。取り込む前に確認する（${res.uxChange ? '使い勝手が変わるため' : 'night-ask のため'}）。\n\n${comment}`);
        ghEditLabels(issue.number, ['night-review'], ['night']);
      } else {
        R.merged.push({ ...issue, summary, commit: r.commit, files: r.files });
        ghComment(issue.number, `夜の作業（${agent}）で直して main に取り込んだ（${link}）。\n\n${comment}`);
        gh(['issue', 'close', String(issue.number), '--repo', GH_REPO]);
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
    `取り込み ${R.merged.length} 件 / 確認待ち ${R.review.length} 件 / 判断待ち ${R.blocked.length} 件 / 終わらず ${R.unfinished.length} 件 / 新しい Issue ${R.newIssues.length} 件`,
    '',
  );
  const deployText = {
    none: '本番は変わらず',
    files: '本番に反映（文書・スクリプトだけ）',
    web: '本番に反映（Web を build。Hub は再起動していない）',
    restarted: '本番に反映（Hub を再起動した）',
    rolled_back: '**反映に失敗して前の版に戻した**',
    waiting: '**作業中のセッションがあり、Hub を再起動できなかった**（朝に反映が要る）',
    failed: '**反映に失敗**',
  };
  if (R.deploy) L.push(`反映: ${deployText[R.deploy.result] ?? R.deploy.result}${R.deploy.notes?.length ? `（${R.deploy.notes.join(' / ')}）` : ''}`, '');
  const item = (i, extra = '') => `- [#${i.number}](${i.url}) ${i.title}${extra}`;
  if (R.merged.length) {
    L.push('## 取り込んで反映した', '');
    for (const i of R.merged) L.push(item(i, ` — ${i.summary}（${i.commit.slice(0, 7)}）`));
    L.push('');
  }
  if (R.review.length) {
    L.push('## 確認待ち（取り込んでいいか答えてほしい）', '');
    for (const i of R.review) L.push(item(i, ` — ${i.summary}（ブランチ \`${i.branch}\`、${i.uxChange ? '使い勝手が変わる' : 'night-ask'}、agent: ${i.agent}）`));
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
  if (R.newIssues.length) {
    L.push('## 新しい Issue（今夜から夜の作業の対象）', '');
    for (const i of R.newIssues) L.push(`- ${i.url} ${i.title}（${i.kind}、${i.agent}、${i.from}）`);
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

  await waitSolidworksNight();
  if (!dryRun) ensureLabels(log);
  prepareTrees();
  const terms = forbiddenTerms();

  if (!flag('skip-reflect')) {
    const digestFile = path.join(dir, 'digest.md');
    const n = digest(since, until, digestFile);
    log(`digest: ${n} セッション`);
    if (!dryRun) {
      const res = await reflect(path.join(dir, 'metrics.md'), digestFile, n);
      if (res) {
        for (const h of res.highlights ?? []) R.highlights.push(String(h).slice(0, 400));
        createIssues(res.newIssues, 'reflect', terms);
      }
    }
  }

  if (!flag('skip-work')) {
    // 振り返りが作った Issue も入るよう、ここで取り直す
    const issues = nightIssues();
    log(`issues: ${issues.map((i) => `#${i.number}(${i.agent},${i.kind})`).join(' ') || 'なし'}`);
    if (issues.length) {
      // 振り返りのあいだに main が進んでいるかもしれないので、作業の場所を合わせ直す
      if (!dryRun) {
        git(p.claude, 'fetch', '-q', 'origin');
        resetTree(p.claude);
        git(p.codex, 'fetch', '-q', 'origin');
        resetTree(p.codex);
        ensureDeps(p.claude, log);
        ensureDeps(p.codex, log);
      }
      handleResults(await work(issues), terms);
    }
  }

  if (!dryRun && !flag('skip-deploy') && R.merged.length) {
    R.deploy = deploy();
    log(`deploy: ${R.deploy.result}`);
  }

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
