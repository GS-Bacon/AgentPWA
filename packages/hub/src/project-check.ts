// 検査用の子プロセスに Hub の環境変数・ホーム・通信・書き込み先を渡さない。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { projectIdentity } from '@agentpwa/runner';
import type { FolderEntry } from './api.ts';
import type { Input } from './operation-catalog.ts';
import { HttpError } from './sessions.ts';
import { safeDiagnostic } from './redact.ts';

const actions = ['test', 'build', 'pytest', 'chromium', 'browserTest'];
export function checkInput(f: FolderEntry, input: Input) {
  if (f.machine || process.platform !== 'linux' || !fs.existsSync('/usr/bin/bwrap'))
    throw new HttpError(409, 'この実行先に隔離検証環境がありません');
  const { kind, file } = input;
  const needsFile = kind === 'browserTest' || kind === 'chromium';
  if (typeof kind !== 'string' || !actions.includes(kind) || (needsFile
    ? typeof file !== 'string' || !/^[\p{L}\p{M}\p{N}_.\-\/ ]{1,220}$/u.test(file) || file.startsWith('/') || file.split('/').some(s => !s || s.startsWith('.')) ||
      !(kind === 'chromium' ? /\.html?$/i : /\.[cm]?js$/i).test(file)
    : file !== undefined)) throw new HttpError(400, '検査の種類と対象ファイルを確認してください');
  projectIdentity(f.path);
}

const preview = `
const { chromium } = require('/opt/playwright');
(async () => {
 const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true });
 try {
   const page = await browser.newPage();
   const errors = [];
   page.on('pageerror', e => errors.push(e.message));
   await page.goto(require('node:url').pathToFileURL(process.argv[1]).href);
   const title = await page.title();
   const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
   console.log(JSON.stringify({ title, overflow, errors }));
   if (errors.length || overflow) process.exitCode = 1;
 } finally { await browser.close(); }
})().catch(e => { console.error(e.message); process.exitCode = 1 });`;

let checking = false;
export async function runCheck(f: FolderEntry, input: Input, check: () => void) {
  checkInput(f, input);
  if (checking) throw new HttpError(409, '別の検証が実行中です');
  const args = ['--unshare-all', '--unshare-net', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
    '--size', '536870912', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--setenv', 'HOME', '/tmp/home', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'CI', 'true', '--setenv', 'npm_config_offline', 'true',
    '--overlay-src', f.path, '--tmp-overlay', '/work', '--chdir', '/work'];
  // 資格情報や履歴は検査に使わない。制限を実現できない場合はホスト上で再実行しない。
  for (const name of fs.readdirSync(f.path)) {
    if (!['.git', '.aidb', '.aws', '.ssh', '.codex', '.npmrc'].includes(name) && !name.startsWith('.env')) continue;
    const stat = fs.lstatSync(path.join(f.path, name));
    if (stat.isSymbolicLink()) throw new HttpError(409, '検査対象に管理用のリンクがあります');
    if (stat.isDirectory()) args.push('--tmpfs', '/work/' + name);
    else args.push('--ro-bind', '/dev/null', '/work/' + name);
  }
  let command: string[];
  if (input.kind === 'chromium' || input.kind === 'browserTest') {
    const cache = path.join(os.homedir(), '.cache/ms-playwright');
    const roots = fs.readdirSync(cache).filter(n => /^chromium-\d+$/.test(n)).sort((a,b) => b.localeCompare(a,'en',{numeric:true}));
    const root = roots.map(n => path.join(cache, n, 'chrome-linux64')).find(p => fs.existsSync(path.join(p, 'chrome')));
    if (!root) throw new HttpError(409, '検証用 Chromium が見つかりません');
    const library = path.dirname(createRequire(import.meta.url).resolve('playwright-core'));
    args.push('--ro-bind', '/etc/fonts', '/etc/fonts', '--ro-bind', root, '/opt/chrome',
      '--ro-bind', library, '/opt/playwright', '--setenv', 'CHROME', '/opt/chrome/chrome',
      '--dir', '/node_modules', '--symlink', '/opt/playwright', '/node_modules/playwright-core');
    command = ['/usr/bin/node', ...(input.kind === 'chromium' ? ['-e', preview] : []), '/work/' + input.file];
  } else if (input.kind === 'pytest') {
    const python = path.join(f.path, '.venv/bin/python');
    const venv = fs.existsSync(python);
    if (venv) {
      // uv の仮想環境で使う処理系だけを読み取り専用で追加する。
      const target = fs.realpathSync(python);
      const base = path.join(os.homedir(), '.local/share/uv/python');
      const relative = path.relative(base, target);
      if (/^cpython-[\w.-]+\/bin\/python3\.\d+$/.test(relative)) {
        const runtime = path.dirname(path.dirname(target));
        args.push('--ro-bind', runtime, runtime);
      }
    }
    command = [venv ? '/work/.venv/bin/python' : '/usr/bin/python3', '-m', 'pytest', '-q'];
  } else command = ['/usr/bin/npm', ...(input.kind === 'build' ? ['run','build'] : ['test'])];
  check();
  checking = true;
  try {
    return await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      execFile('/usr/bin/bwrap', [...args, '--', '/usr/bin/prlimit', '--nproc=256', '--cpu=120', '--fsize=134217728', '--', ...command],
        { env: {}, timeout: 150_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err && typeof err.code !== 'number') return reject(new HttpError(503, '検査を完了できませんでした'));
          resolve({ exitCode: Number(err?.code ?? 0), output: safeDiagnostic((stdout + '\n' + stderr).trim().slice(-6000)) });
        }).stdin?.end();
    });
  } finally { checking = false; }
}
