// 配布用ビルドだけで有効。作業フォルダや環境変数で実行対象を差し替えない。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

declare const __AGENTPWA_BUNDLE__: boolean;
export const bundled = typeof __AGENTPWA_BUNDLE__ !== 'undefined' && __AGENTPWA_BUNDLE__;
const root = fileURLToPath(new URL('../../../', import.meta.url));
export const bundledAidb = path.join(root, 'aidb', 'bin', 'aidb.js');

// AI が呼ぶ aidb も同じ版にする。システムの PATH や Node.js は変更しない。
if (bundled) process.env.PATH = path.join(root, 'bin') + path.delimiter + (process.env.PATH ?? '');

export async function checkBundledAidb(url?: string) {
  const file = path.join(process.env.AIDB_HOME || path.join(os.homedir(), '.aidb'), 'config.json');
  let config;
  try {
    config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
  } catch {
    throw new Error('AIDB の設定を読み取れません。PC の設定を確認してください');
  }
  const { host = '127.0.0.1', port = 7621 } = config;
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      (url ?? 'http://127.0.0.1:7621') !== `http://127.0.0.1:${port}`) {
    throw new Error('AIDB の接続先が一致しません。PC の設定を確認してください');
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    const data = await res.json() as { ok?: boolean; version?: string };
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'aidb', 'package.json'), 'utf8'));
    if (res.ok && data.ok && data.version === pkg.version) return;
  } catch (e) {
    if ((e as {cause?: NodeJS.ErrnoException}).cause?.code === 'ECONNREFUSED') return;
  }
  throw new Error('AIDB のポートが使用中か、同梱版と異なります。既存のサーバーを確認してください');
}
