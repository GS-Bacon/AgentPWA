import { bundled } from './distribution.ts';
// 初回セットアップ（npm run setup）。対話しながら、できるところは自動で設定する。
//   1. 必要なもの（Node.js、選んだ CLI とログイン、Tailscale）を確かめる
//   2. 設定ファイルを作り、Tailscale のユーザーとホームフォルダを自動で入れる
//   3. Web をビルドする
//   4. tailscale serve で tailnet の中に公開する（確認してから）
//   5. ログオン時に Hub を自動で起動する（Windows。確認してから）
// 何度実行してもよい（済んでいる手順は飛ばす）。--yes で、確認にすべて「はい」と答える。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createClaudeDriver } from '@agentpwa/driver-claude';
import { withCodexPath } from './codex-path.ts';
import { diagnoseAgents, enableCodex, setupSelection } from './setup-agents.ts';
import { autoFillConfig } from './autoconfig.ts';
import { loadConfig } from './config.ts';
import { findTailscale, tailscaleStatus, phoneConnection } from './tailscale.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const yes = process.argv.includes('--yes') || process.argv.includes('-y');
const setupCommand = bundled ? 'setup-windows.cmd' : 'npm run setup';
const interactive = process.stdin.isTTY && !yes;

const ok = (s: string) => console.log(`  ✓ ${s}`);
const warn = (s: string) => console.log(`  ! ${s}`);
const info = (s: string) => console.log(`    ${s}`);
const step = (n: number, s: string) => console.log(`\n[${n}/5] ${s}`);

let rl: ReturnType<typeof createInterface> | undefined;
/** はい・いいえで聞く。--yes なら「はい」。対話できないときは「いいえ」（公開や自動起動を勝手に行わない） */
async function confirm(q: string, def: boolean): Promise<boolean> {
  if (yes) return true;
  if (!interactive) {
    info(`${q} → 対話できないので飛ばします`);
    return false;
  }
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`  ? ${q} ${def ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  return a === '' ? def : a === 'y' || a === 'yes' || a === 'はい';
}

/** コマンドを、出力をそのまま見せながら実行する */
function run(cmd: string, args: string[], cwd = repoRoot): Promise<number> {
  return new Promise((resolve) => {
    // Windows の npm は npm.cmd なので shell を通す（引数は固定の値だけなので、つないで1つのコマンドにする）
    const p =
      process.platform === 'win32' && cmd === 'npm'
        ? spawn([cmd, ...args].join(' '), { cwd, stdio: 'inherit', shell: true })
        : spawn(cmd, args, { cwd, stdio: 'inherit' });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code ?? -1));
  });
}

function nodeVersionOk(): boolean {
  // node:sqlite をフラグなしで使えるのは 22.13 から
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.platform === 'win32') return major >= 24;
  return major > 22 || (major === 22 && minor >= 13);
}

/** Hub がもう動いているか（このPCから直接たずねる） */
async function hubRunning(port: number): Promise<'ready' | 'busy' | 'offline'> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/info`, { signal: AbortSignal.timeout(3000) });
    const body = await res.json().catch(() => null) as { protocolVersion?: unknown } | null;
    return res.ok && typeof body?.protocolVersion === 'number' ? 'ready' : 'busy';
  } catch (e) {
    return (e as {cause?: {code?: string}}).cause?.code === 'ECONNREFUSED' ? 'offline' : 'busy';
  }
}

/** Windows のスタートアップフォルダに置く、Hub を起動するスクリプト */
function startupScriptPath(): string | undefined {
  if (process.platform !== 'win32' || !process.env.APPDATA) return undefined;
  return path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AgentPWA Hub.cmd');
}

function startupScript(repo: string, log: string): string {
  if (bundled) {
    const dir = repo.replaceAll('%', '%%');
    return ['@echo off', 'chcp 65001 >nul', 'setlocal DisableDelayedExpansion', `cd /d "${dir}" || exit /b 1`,
      'start "AgentPWA Hub" /min "runtime\\node.exe" packages\\hub\\dist\\main.mjs', ''].join('\r\n');
  }
  // 最小化したウィンドウで npm start を動かす（ウィンドウを閉じると Hub が止まる）。出力はログファイルへ
  return ['@echo off', 'rem AgentPWA の Hub をログオン時に起動する（npm run setup が作成）', `cd /d "${repo}"`, `start "AgentPWA Hub" /min cmd /c "npm start >> "${log}" 2>&1"`, ''].join('\r\n');
}

async function main(): Promise<void> {
  console.log('AgentPWA のセットアップ');
  let problems = 0;

  // ---- 1. 必要なもの ----
  step(1, '必要なものを確かめます');
  if (nodeVersionOk()) ok(`Node.js ${process.versions.node}`);
  else {
    throw new Error(`Node.js ${process.platform === 'win32' ? '24' : '22.13'} 以上が必要です。Install Node.js from https://nodejs.org/`);
  }

  const loaded = loadConfig();
  let explicit = process.argv.find(a => a.startsWith('--ai='))?.slice(5);
  if (!explicit && interactive) {
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    const def = setupSelection(undefined, loaded.config.codex === 'driver');
    explicit = (await rl.question(`  ? 使う AI / Choose AI (claude / codex / both) [${def}] `)).trim().toLowerCase();
  }
  const choice = setupSelection(explicit, loaded.config.codex === 'driver');
  const checks = await diagnoseAgents(choice, async agent => {
    if (agent === 'claude') return createClaudeDriver({ claudePath: loaded.config.claudePath }).checkAuth();
    const { createCodexDriver } = await import('@agentpwa/driver-codex');
    const driver = createCodexDriver({ codexPath: loaded.config.codexPath });
    return (loaded.config.codexPath ? driver : withCodexPath(driver)).checkAuth();
  });
  for (const [name, auth] of Object.entries(checks)) {
    if (auth.ok) ok(name + ' CLI ログイン済み / Signed in');
    else {
      problems++;
      warn(name + ' CLI を使えません / Unavailable: ' + (auth.detail ?? '認証を確認してください'));
      info(name === 'codex' ? 'Codex CLI を導入し codex login で ChatGPT を選択してください。' : 'Claude Code を導入し claude でログインしてください。');
      info('API キー設定とログイン先を確認してから再実行してください。 / Check API keys and sign in, then retry setup.');
    }
  }
  if (explicit && checks.codex?.ok && loaded.config.codex !== 'driver') {
    await enableCodex(loaded.path, checks.codex);
    ok('Codex を有効にしました。起動済みの場合は作業終了後に Hub を再起動してください。');
  }

  const tsBin = findTailscale();
  const ts = await tailscaleStatus(tsBin);
  if (ts?.running) ok(`Tailscale（${ts.login ?? 'ユーザー不明'} · ${ts.dnsName ?? '名前不明'}）`);
  else if (ts) {
    warn('Tailscale が tailnet につながっていません。Tailscale を起動してログインしてください。');
    info('このPCだけならそのまま利用できます。');
  } else {
    warn('Tailscale が見つかりません。iPhone などから開くには、このPCと端末に Tailscale を入れて同じ tailnet にログインしてください: https://tailscale.com/download');
    info('このPCのブラウザだけで使うなら、Tailscale は無くてもかまいません（http://127.0.0.1:8787）。');
  }

  // ---- 2. 設定ファイル ----
  step(2, '設定ファイルを用意します');
  if (loaded.created) ok(`作りました: ${loaded.path}`);
  else ok(`あります: ${loaded.path}`);
  const filled = await autoFillConfig(loaded.path, { created: loaded.created, tailscale: async () => ts });
  for (const c of filled.changes) ok(c);
  const { config } = loadConfig(loaded.path);
  info(`マシン名: ${config.machineName}`);
  info(`許可するユーザー（allowedUsers）: ${config.allowedUsers.join(', ') || '（なし）'}`);
  info(`プロジェクトを作れる場所（projectRoots）: ${config.projectRoots.join(', ') || '（なし）'}`);
  if (config.allowedUsers.length === 0) {
    info('スマホは PC と同じ Tailscale ユーザーでログインし、セットアップを再実行してください。');
  }

  // ---- 3. ビルド ----
  step(3, bundled ? '配布ファイルを確認します' : 'Web をビルドします');
  if (bundled) {
    for (const file of ['packages/web/dist/index.html', 'packages/hub/dist/main.mjs', 'aidb/dist/cli.js']) {
      if (!fs.existsSync(path.join(repoRoot, file))) throw new Error(file + ' がありません。再インストールしてください');
    }
  } else if ((await run('npm', ['run', 'build'])) === 0) ok('ビルドしました');
  else {
    warn('ビルドに失敗しました。上のエラーを確かめてください。');
    problems++;
  }

  // ---- 4. tailscale serve ----
  step(4, 'tailnet の中に公開します（tailscale serve）');
  let url: string | undefined;
  const state = await hubRunning(config.port);
  if (state === 'busy') {
    warn('別のサービスを公開しないよう HTTPS の設定を飛ばします。');
  } else if (!ts?.running) {
    info(`スマホを使う場合は Tailscale にログイン後、${setupCommand} を再実行してください。`);
  } else {
    url = (await phoneConnection(config.port, ts)).url;
    if (url) ok(`公開済みです: ${url ?? ''}`);
    else {
      info(`このPCの Hub（127.0.0.1:${config.port}）を、tailnet の中の端末からだけ HTTPS で開けるようにします（インターネットには公開しません）。`);
      if (await confirm('tailscale serve を設定しますか？ / Enable HTTPS?', false)) {
        info('HTTPS 証明書が有効になっていないと、有効にするための URL が出ます。ブラウザで開いて有効にすると続きます。');
        if ((await run(tsBin, ['serve', '--bg', String(config.port)])) === 0) {
          const result = await phoneConnection(config.port, ts);
          url = result.url;
          if (url) ok('公開しました ' + url);
          else { warn(result.message); problems++; }
        }
        else {
          warn('tailscale serve に失敗しました。Tailscale の管理画面で MagicDNS と HTTPS 証明書を有効にしてから、もう一度実行してください。');
          problems++;
        }
      } else info(`あとで設定するときは: tailscale serve --bg ${config.port}`);
    }
  }

  // ---- 5. 自動起動 ----
  step(5, 'ログオン時に Hub を自動で起動します');
  const startup = startupScriptPath();
  if (!startup) {
    info('Windows 以外では自動では設定しません。launchd（macOS）や systemd（Linux）で、このフォルダの npm start を起動してください。');
  } else if (fs.existsSync(startup)) {
    ok(`設定済みです: ${startup}`);
  } else if (await confirm('ログオン時に Hub を自動で起動しますか？ / Start at login?', false)) {
    const log = path.join(config.dataDir, 'hub.log');
    fs.writeFileSync(startup, startupScript(repoRoot, log));
    ok(`登録しました: ${startup}`);
    info(`ログ: ${log}（やめるときはこのファイルを消します）`);
  }

  // ---- 起動 ----
  if (!bundled) info('管理表は Node.js 24 以上で aidb の npm link を済ませ、プロジェクトの AIDB で選びます。');
  info('スマホ用 QR は PC の「設定 → Hub」で確認できます。');
  if (state === 'busy') {
    warn('ポートが使用中か Hub が応答しません。別のサービスと設定の port を確認してください。 / Check port ' + config.port);
    problems++;
  } else if (state === 'ready') {
    ok(`Hub は動いています（http://127.0.0.1:${config.port}）。設定の変更は自動で読み直されます。`);
  } else if (!bundled && startup && fs.existsSync(startup) && (await confirm('いま Hub を起動しますか？', true))) {
    await run('cmd', ['/c', startup]);
    ok('起動しました（最小化したウィンドウ「AgentPWA Hub」）。');
  } else {
    info(`Hub は未起動です。${bundled ? 'start-windows.cmd' : 'start-windows.cmd または npm start'} で起動してください。 / Hub offline.`);
  }

  console.log('');
  if (problems > 0) console.log(`! ${problems} 件の問題があります。上の「!」の行を直してから、もう一度 ${setupCommand} を実行してください。`);
  else console.log('セットアップが終わりました。');
  console.log(`  このPCから:     http://127.0.0.1:${config.port}/`);
  if (url) {
    console.log(`  iPhone / iPad: ${url}`);
    console.log('    （Tailscale を入れた端末の Safari で開き、共有メニューの「ホーム画面に追加」でアプリとして使えます）');
  }
  if (problems) process.exitCode = 1;
  rl?.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  rl?.close();
  process.exit(1);
});
