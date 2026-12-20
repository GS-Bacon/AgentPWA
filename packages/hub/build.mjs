// 作業ツリー内の TypeScript だけをまとめる。外部パッケージは Node で通常どおり解決する。
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.mjs',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  external: Object.keys(pkg.dependencies).filter((name) => !name.startsWith('@agentpwa/')),
});
