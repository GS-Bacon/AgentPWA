#!/usr/bin/env node
// Linux で Hub と Runner を systemd --user で常駐させるユニットを作る（docs/architecture.md の 6.5「Linux に置くとき」）。
//
//   node scripts/linux/install-services.mjs [--tree <Hub の worktree>] [--print] [--start]
//
// --tree   Hub を動かす worktree（既定はこのスクリプトがあるリポジトリ）
// --print  ユニットの中身を表示するだけで書かない
// --start  書いたあと、両方を有効にして起動する（既定は daemon-reload まで）
//
// ・Runner（agentpwa-runner.service）は Hub と別のユニットにする（Hub のユニットを止めたときに Runner まで一緒に止めない）。
// ・Hub は止まるとき 0 で終わる（反映のための停止）。Restart=on-failure なので、反映の途中で systemd が古い版を起動し直さない。
// ・PATH は、このスクリプトを動かしたシェルのものを書き込む（claude・codex・git・aidb を Hub と Runner から探せるように）。
//   CLI を入れ直して場所が変わったら、もう一度流す。
// ・ログアウトしても動かし続けるには `loginctl enable-linger` が要る（このスクリプトはしない）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (process.platform !== 'linux') {
  console.error('Linux 用です');
  process.exit(1);
}

const tree = path.resolve(opt('tree') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const node = process.execPath;
const dataDir = process.env.AGENTPWA_DATA_DIR || path.join(os.homedir(), '.agentpwa');
const unitDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
// systemd のユニットでは % と空白を含む値を引用する
const q = (s) => `"${String(s).replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// WorkingDirectory= と StandardOutput= は引用を受け付けない（行の残りがそのままパスになる）ので、% だけを逃がす
const p = (s) => String(s).replace(/%/g, '%%');
const envLines = [
  `Environment=${q(`PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`)}`,
  ...Object.entries(process.env)
    .filter(([k]) => /^AGENTPWA_/.test(k) && !/TOKEN|SECRET/i.test(k))
    .map(([k, v]) => `Environment=${q(`${k}=${v}`)}`),
  'Environment=LANG=C.UTF-8',
];

for (const f of [path.join(tree, 'packages', 'hub', 'dist', 'main.mjs'), path.join(tree, 'packages', 'runner', 'bin', 'agentpwa-runner.mjs')]) {
  if (!fs.existsSync(f)) {
    console.error(`見つかりません: ${f}（npm ci と npm run build を先に）`);
    process.exit(1);
  }
}

const units = {
  'agentpwa-runner.service': `# scripts/linux/install-services.mjs が作った（手で直さず、スクリプトを流し直す）
[Unit]
Description=AgentPWA Runner（CLI を起動・中継する）

[Service]
Type=simple
WorkingDirectory=${p(path.join(tree, 'packages', 'runner'))}
ExecStart=${q(node)} bin/agentpwa-runner.mjs serve
${envLines.join('\n')}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`,
  'agentpwa-hub.service': `# scripts/linux/install-services.mjs が作った（手で直さず、スクリプトを流し直す）
[Unit]
Description=AgentPWA Hub（127.0.0.1 で待ち受け、tailscale serve で公開する）
Wants=agentpwa-runner.service network-online.target
After=agentpwa-runner.service network-online.target

[Service]
Type=simple
WorkingDirectory=${p(path.join(tree, 'packages', 'hub'))}
ExecStart=${q(node)} dist/main.mjs
${envLines.join('\n')}
StandardOutput=append:${p(path.join(dataDir, 'hub-codex.stdout.log'))}
StandardError=append:${p(path.join(dataDir, 'hub-codex.stderr.log'))}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`,
};

if (argv.includes('--print')) {
  for (const [name, text] of Object.entries(units)) process.stdout.write(`### ${name}\n${text}\n`);
  process.exit(0);
}

fs.mkdirSync(unitDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
for (const [name, text] of Object.entries(units)) {
  fs.writeFileSync(path.join(unitDir, name), text);
  console.log(`書いた: ${path.join(unitDir, name)}`);
}
const sc = (...args) => {
  const r = spawnSync('systemctl', ['--user', ...args], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
sc('daemon-reload');
if (argv.includes('--start')) {
  sc('enable', '--now', 'agentpwa-runner.service');
  sc('enable', '--now', 'agentpwa-hub.service');
  console.log('起動した。状態: systemctl --user status agentpwa-hub agentpwa-runner');
} else {
  console.log('起動するには: systemctl --user enable --now agentpwa-runner agentpwa-hub');
}
