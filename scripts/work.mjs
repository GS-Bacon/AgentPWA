#!/usr/bin/env node
// 昼の共通手順。利用例と結果の読み方は docs/work.md。
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withJobMemory } from './job-memory.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { DEPLOY_OWNER_FILE, HUB_URL, NIGHT_ROOT, ensureDeps, git, gitTry, hubTree, must, readJson, run, runningHubCommit } from './nightly/lib.mjs';
import { verifyDeployment, webCommit } from './nightly/deploy-guard.mjs';

export function workPath(root, name) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/i.test(name ?? '')) throw new Error('作業名は英数字・ハイフンで48文字以内');
  const tree = path.join(root, '.work-' + name);
  if (fs.existsSync(tree)) throw new Error('既存の作業は上書きできません: ' + tree);
  return tree;
}

// Git や依存の準備中に取得する。失敗しても作業場所と再確認の案内は返す。
async function primeTodo() {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/c', 'aidb --db agentpwa prime']]
    : ['aidb', ['--db', 'agentpwa', 'prime']];
  try {
    const { stdout } = await promisify(execFile)(cmd, args, { timeout: 15000, windowsHide: true, maxBuffer: 64 * 1024 ** 2 });
    return stdout.trim().slice(0, 2400);
  } catch {
    return 'aidb prime を取得できません';
  }
}

// 一致行をすべて渡さず、定義候補、テスト、参照の順にファイルごとに代表行を選ぶ。
export function findMatches(tree, term, paths = []) {
  if (!term?.trim() || /[\r\n]/.test(term)) throw new Error('検索語は空でない1行で指定してください');
  const r = gitTry(tree, '--literal-pathspecs', 'grep', '-InzF', '-e', term, '--',
    ...(paths.length ? paths : ['packages', 'scripts', 'docs']));
  if (r.code !== 0 && r.code !== 1) throw new Error(r.err || 'git grep に失敗しました');
  const groups = new Map();
  let count = 0;
  for (const [, file, number, text] of r.out.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
    count++;
    const test = /\/test\/|\.test\./.test(file);
    const declaration = text.match(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\s+([\w$]+)/);
    const rank = file.startsWith('docs/') ? 3 : test ? 1 : declaration?.[1] === term ? 0 : 2;
    const entry = groups.get(file);
    if (entry && entry.rank <= rank) continue;
    const start = Math.max(0, text.indexOf(term) - 32);
    const excerpt = text.slice(start, start + 100).trim().replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
    groups.set(file, { rank, line: number + ' ' + excerpt });
  }
  const files = [...groups.keys()].sort((a, b) => groups.get(a).rank - groups.get(b).rank);
  // テストが多いときも実装の候補を残す。
  const selected = new Set();
  for (const rank of [0, 1, 2]) {
    for (const file of files.filter(f => groups.get(f).rank === rank).slice(0, 3)) selected.add(file);
  }
  for (const file of files) {
    if (selected.size >= 10) break;
    selected.add(file);
  }
  const hits = files.filter(f => selected.has(f)).map(file => file + ':' + groups.get(file).line);
  return { count, fileCount: files.length, files: files.slice(0, 40), hits };
}

async function context(tree, term, todo = primeTodo()) {
  const read = (file) => fs.readFileSync(path.join(tree, file), 'utf8');
  const result = {
    tree, head: git(tree, 'rev-parse', 'HEAD'), main: git(tree, 'rev-parse', 'origin/main'),
    changes: git(tree, 'status', '--short', '--untracked-files=normal').split('\n').filter(Boolean).slice(0, 30),
    owners: read('docs/architecture.md').match(/^## 2\..*?(?=^###? )/ms)?.[0]?.trim(),
    protocol: read('docs/protocol.md').split(/\r?\n/).filter(l => /^## /.test(l)),
    types: read('packages/shared/src/protocol.ts').split(/\r?\n/).flatMap((l, i) =>
      /^export (type|interface) /.test(l) ? [(i + 1) + ' ' + l.split(/[={]/)[0].trim()] : []),
  };
  if (term) Object.assign(result, findMatches(tree, term));
  return { ...result, todo: await todo };
}

async function start(root, name, term) {
  const tree = workPath(root, name);
  const todo = primeTodo();
  git(root, 'fetch', '-q', 'origin', 'main');
  // 既存ディレクトリと同名の場合、空でも使わない。
  fs.mkdirSync(tree);
  git(root, 'worktree', 'add', '-q', '--detach', tree, 'origin/main');
  console.error('調査可能: ' + tree);
  const ready = new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { tree } });
    worker.on('error', reject);
    worker.on('exit', code => code ? reject(new Error('依存の準備に失敗')) : resolve());
  });
  const [info] = await Promise.all([context(tree, term, todo), ready]);
  // 通常の開始時はパスと担当・型名と行番号に絞る。詳しい表は context に残す。
  const owners = info.owners?.split('\n').flatMap(line => {
    const cells = line.split('|').map(s => s.trim());
    return cells.length === 5 && cells[1].startsWith('`') ? [cells[1] + ' ' + cells[3]] : [];
  });
  if (owners?.length) info.owners = owners.join('\n');
  info.types = info.types.map(t => t.replace(/ export (type|interface) /, ' '));
  return { ...info, dependencies: 'ready' };
}

export function testPlan(tree, files) {
  if (!files.length) throw new Error('テストファイルを指定してください');
  const groups = new Map();
  for (const file of files) {
    const full = fs.realpathSync(path.resolve(tree, file));
    const rel = path.relative(fs.realpathSync(tree), full).replaceAll('\\', '/');
    const pkg = /^packages\/([\w-]+)\/(?:.+\/)?[\w.-]+\.test\.tsx?$/.exec(rel);
    const dir = pkg ? 'packages/' + pkg[1] : '.';
    if (!pkg && !/^scripts\/(?:[\w-]+\/)*[\w.-]+\.test\.mjs$/.test(rel)) throw new Error('テスト対象外: ' + file);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(pkg ? rel.slice(dir.length + 1) : rel);
  }
  return groups;
}

function check(tree, files) {
  const done = [];
  for (const [dir, tests] of testPlan(tree, files)) {
    const r = withJobMemory('check', workers => {
      const args = dir === '.' ? ['--test', '--test-concurrency=' + workers]
        : [path.join(tree, 'node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=' + workers, '--minWorkers=1'];
      return run(process.execPath, [...args, ...tests], { cwd: path.join(tree, dir) });
    });
    if (r.code !== 0) throw new Error(dir + '\n' + r.out.slice(-2500) + r.err.slice(-2500));
    done.push({ dir, tests });
  }
  return { passed: done };
}

export function localUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password) throw new Error('ローカルのプレビューURLを指定してください');
  return url.href;
}

export async function preview(input) {
  const url = localUrl(input);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch({ channel: 'msedge' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-preview-'));
  try {
    const screens = [];
    for (const [name, width, height] of [['pc', 1440, 900], ['tablet', 1024, 768], ['phone', 390, 844]]) {
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: name !== 'pc', isMobile: name !== 'pc' });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      const response = await page.goto(url, { waitUntil: 'load' });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // モバイルの自動縮小で innerWidth が内容幅まで広がっても、指定した画面幅を基準にする。
      const overflow = await page.evaluate(w => Math.max(0, document.documentElement.scrollWidth - w), width);
      const file = path.join(dir, name + '.png');
      await page.screenshot({ path: file, animations: 'disabled' });
      screens.push({ name, file, status: response?.status(), overflow, errors: errors.slice(0, 5),
        ok: !!response?.ok() && !overflow && !errors.length });
      await page.close();
    }
    return { screens, ok: screens.every(s => s.ok) };
  } finally { await browser.close(); }
}

// 予約は担当プロセスが生きており、その開始以降のログで対象を確認できる場合だけ。
function pendingTarget(tree) {
  const owner = readJson(DEPLOY_OWNER_FILE);
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !Date.parse(owner.at)) return;
  try {
    process.kill(owner.pid, 0);
    const lines = fs.readFileSync(path.join(NIGHT_ROOT, 'deploy.log'), 'utf8').trim().split(/\r?\n/);
    const line = lines.findLast(l => l.slice(0, 24) >= owner.at && / deploy [\da-f?]+ → [\da-f]+（/.test(l));
    if (line && readJson(DEPLOY_OWNER_FILE)?.pid === owner.pid) {
      return git(tree, 'rev-parse', '--verify', line.match(/→ ([\da-f]+)（/)[1] + '^{commit}');
    }
  } catch { /* 予約を確認できないときは不明にする */ }
}

export async function status(root, ref) {
  if (!/^[a-f0-9]{7,64}$/i.test(ref ?? '')) throw new Error('コミットのハッシュを指定してください');
  const tree = hubTree(root);
  if (!tree) throw new Error('本番の worktree が見つかりません');
  const target = git(tree, 'rev-parse', '--verify', ref + '^{commit}');
  const main = git(tree, 'rev-parse', 'origin/main');
  const head = git(tree, 'rev-parse', 'HEAD');
  const includes = (base, tip) => !!tip && gitTry(tree, 'merge-base', '--is-ancestor', base, tip).code === 0;
  const [running, page] = await Promise.all([runningHubCommit(),
    fetch(HUB_URL + '/', { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(5000) })
      .then(r => r.ok ? r.text() : null).catch(() => null)]);
  const pending = pendingTarget(tree);
  const web = webCommit(tree, head);
  const info = { target, main, head, running, pending, web, inMain: includes(target, main) };
  if (web !== head) {
    verifyDeployment(tree, head, undefined, { readOnly: true });
    if (page !== fs.readFileSync(path.join(tree, 'packages/web/dist/index.html'), 'utf8')) return { ...info, state: 'page-mismatch' };
    if (running && includes(target, web) && !includes(target, head)) return { ...info, state: 'web-deployed' };
  }
  if (!includes(target, head)) return { ...info, state: includes(target, pending) ? 'scheduled' : 'unconfirmed' };
  if (!running || !/^[a-f0-9]{40,64}$/i.test(running) || !page?.includes('<div id="root"')) return { ...info, state: 'unhealthy' };
  if (!includes(running, head)) return { ...info, state: 'unconfirmed' };
  const restart = git(tree, 'diff', '--name-only', running, head).split('\n').some(f => f && !/^(docs\/|scripts\/|packages\/web\/)|\.md$/.test(f));
  if (restart) return { ...info, state: includes(target, pending) ? 'scheduled' : 'restart-required' };
  verifyDeployment(tree, head, undefined, { readOnly: true });
  if (page !== fs.readFileSync(path.join(tree, 'packages/web/dist/index.html'), 'utf8')) return { ...info, state: 'page-mismatch' };
  return { ...info, state: 'deployed' };
}

async function main([action, ...args]) {
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
  if (action === 'start' && args.length <= 2) return start(root, ...args);
  if (action === 'context' && args.length <= 1) return context(root, ...args);
  if (action === 'find') {
    const { count, fileCount, hits } = findMatches(root, args[0], args.slice(1));
    return { count, fileCount, hits };
  }
  if (action === 'check') return check(root, args);
  if (action === 'preview' && args.length === 1) return preview(args[0]);
  if (action === 'status' && args.length === 1) return status(root, args[0]);
  throw new Error('使い方: node scripts/work.mjs start|context|find|check|preview|status（docs/work.md）');
}

if (!isMainThread && workerData?.tree) {
  ensureDeps(workerData.tree);
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false || (result.state && !['deployed', 'scheduled'].includes(result.state))) process.exitCode = 1;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
