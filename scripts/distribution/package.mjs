// 空のディレクトリに配布対象だけを組み立てる。開発用の設定・DB・作業ツリーを丸ごとコピーしない。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const [, , version, aidbRepo, output] = process.argv;
if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version) || !aidbRepo || !output) throw new Error('版、AIDB リポジトリ、出力先を指定してください');
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 以上が必要です');
const aidbCommit = 'a4fadd73d0bdb32c24dc026d5dbd25cc353fd2b5';
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const root = path.resolve(output);
fs.mkdirSync(root);
const dest = name => path.join(root, name);
const copy = (src, name = src) => fs.cpSync(src, dest(name), { recursive: true });
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const cmd = (name, lines) => fs.writeFileSync(dest(name + '.cmd'), [
  '@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul', ...lines, '',
].join('\r\n'));

copy('LICENSE');
copy('scripts/brief.mjs');
copy('scripts/optional-rg.mjs');
for (const entry of ['index.html', 'licenses.txt', 'preview-licenses.txt', 'sw.js']) {
  fs.accessSync('packages/web/dist/' + entry);
}
copy('packages/web/dist');
copy('packages/hub/fixtures/codex');
const win = process.platform === 'win32';
copy(process.execPath, win ? 'runtime/node.exe' : 'runtime/node');
copy(win ? path.join(path.dirname(process.execPath), 'LICENSE') : '/usr/share/doc/nodejs/LICENSE', 'runtime/LICENSE');

// Hub と初期設定は同じビルド条件でまとめ、Node が実行時に解決する依存だけを配置する。
const deps = Object.keys(json('packages/hub/package.json').dependencies).filter(name => !name.startsWith('@agentpwa/'));
const options = { platform: 'node', target: 'node24', format: 'esm', bundle: true };
await build({
  ...options, entryPoints: ['packages/hub/src/main.ts', 'packages/hub/src/setup.ts'],
  define: { __AGENTPWA_BUNDLE__: 'true' }, external: deps, outdir: dest('packages/hub/dist'),
  outExtension: { '.js': '.mjs' },
});
const installed = new Set();
const lock = json('package-lock.json').packages;
function include(name, parent = '') {
  let dir = path.posix.join(parent, 'node_modules', name);
  if (!lock[dir]) dir = 'node_modules/' + name;
  if (installed.has(dir)) return;
  const pkg = lock[dir];
  if (!pkg?.integrity || pkg.version !== json(dir + '/package.json').version) throw new Error('依存を確認してください: ' + dir);
  installed.add(dir);
  fs.cpSync(dir, dest(dir), {
    recursive: true,
    filter(src) {
      if (/\.(map|log|pem|key|pfx)$/i.test(src)) return false;
      if (path.basename(src) === 'node_modules') return false;
      if (fs.lstatSync(src).isSymbolicLink()) throw new Error('リンクは同梱できません: ' + src);
      return !/^(?:test|tests|benchmarks?|examples?|docs|\.github|\.env.*)$/i.test(path.basename(src));
    },
  });
  for (const dep of Object.keys(pkg.dependencies ?? {})) include(dep, dir);
}
deps.forEach(dep => include(dep));
// sharp のネイティブ部分は OS 別の optionalDependencies に入っている。
const platform = process.platform + '-' + process.arch;
include('@img/sharp-' + platform);
if (!win) include('@img/sharp-libvips-' + platform);

// AIDB は公開済みコミットのソースだけを読み、作業中の変更や利用データを含めない。
const source = fs.mkdtempSync(path.join(path.dirname(root), 'aidb-build-'));
try {
  const archive = execFileSync('git', ['-C', aidbRepo, 'archive', aidbCommit, 'src', 'bin/aidb.js', 'LICENSE', 'package.json'], { maxBuffer: 8_000_000 });
  execFileSync('tar', ['-xf', '-', '-C', source], { input: archive });
  for (const file of ['LICENSE', 'package.json', 'bin/aidb.js']) copy(path.join(source, file), 'aidb/' + file);
  await build({ ...options, entryPoints: [path.join(source, 'src/cli.ts')], outfile: dest('aidb/dist/cli.js') });
} finally {
  fs.rmSync(source, { recursive: true, force: true });
}
fs.mkdirSync(dest('bin'));
cmd('bin/aidb', ['"%~dp0..\\runtime\\node.exe" "%~dp0..\\aidb\\bin\\aidb.js" %*', 'exit /b %errorlevel%']);
cmd('setup-windows', ['cd /d "%~dp0" || exit /b 1', 'runtime\\node.exe packages\\hub\\dist\\setup.mjs',
  'set "result=%errorlevel%"', 'pause', 'exit /b %result%']);
cmd('start-windows', ['cd /d "%~dp0" || exit /b 1', 'runtime\\node.exe packages\\hub\\dist\\main.mjs',
  'if not errorlevel 1 exit /b 0', 'pause', 'exit /b 1']);
fs.writeFileSync(dest('version.json'), JSON.stringify({
  version, commit, platform: process.platform, arch: process.arch, node: process.version,
  aidb: { version: json(dest('aidb/package.json')).version, commit: aidbCommit },
  dependencies: Object.fromEntries([...installed].sort().map(dir => [dir, lock[dir].version])),
}, null, 2) + '\n');
