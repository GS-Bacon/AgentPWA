import { bundled } from './distribution.ts';
// Hub の起動。127.0.0.1 でだけ待ち受ける（外への公開は tailscale serve に任せる）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { autoFillConfig } from './autoconfig.ts';
import { loadConfig, watchConfig } from './config.ts';
import { Store } from './db.ts';
import { HubLog } from './hub-log.ts';
import { setupLocalRunner } from './local-runner.ts';
import { MachineManager } from './machines.ts';
import { AccessRequests } from './access.ts';
import { prepare, type Generation } from './generation.ts';
import { serve, watchDeployment } from './live-update.ts';
import { startStallWatch } from './stall-watch.ts';

export { prepare };
const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));

/** 起動したときのリポジトリのコミット（夜の反映が、動いている版と origin/main を比べるのに使う） */
function gitCommit(): string | undefined {
  if (bundled) return undefined;
  try {
    return execFileSync('git', ['-C', here, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const first = loadConfig();
  const configPath = first.path;
  if (first.created) console.log(`[hub] 設定ファイルを作りました: ${configPath}`);
  // 空の項目を分かる範囲で埋める（Tailscale のユーザー、ホームフォルダ）。失敗しても起動は続ける
  const filled = await autoFillConfig(configPath, { created: first.created }).catch((e: Error) => {
    console.warn(`[hub] 設定の自動設定に失敗しました: ${e.message}`);
    return { changes: [] };
  });
  for (const c of filled.changes) console.log(`[hub] 自動設定: ${c}`);
  const { config } = filled.changes.length > 0 ? loadConfig(configPath) : first;
  if (config.folders.length === 0) console.log('[hub] プロジェクトはまだありません。画面の「新しいプロジェクト」から作れます');
  if (config.allowedUsers.length === 0) {
    console.warn('[hub] allowedUsers が空です。tailscale serve 経由で開こうとした人は、このPCのブラウザの「設定 → アクセス」から許可できます');
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  const dbPath = path.join(config.dataDir, 'hub.db');
  // 常設ログ（dataDir/logs）。ここから後の console の出力はファイルにも残る。夜の自動作業が集計する（scripts/nightly）
  const fileSize = (p: string) => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  let sessionCounts: () => Record<string, number> = () => ({});
  const hubLog = new HubLog(path.join(config.dataDir, 'logs'), {
    extra: () => ({ dbMb: Math.round((fileSize(dbPath) + fileSize(`${dbPath}-wal`)) / 1048576), sessions: sessionCounts() }),
  }).start();
  // イベントループの止まりを見張り、止まったら原因の手がかりを WARN に残す（AP-1G11）
  const stopStallWatch = startStallWatch();
  const store = new Store(dbPath);

  // セッションの中の AI が Hub の API を呼べるよう、子プロセスに URL を伝える（driver-claude の hub-guide.ts）
  process.env.AGENTPWA_HUB_URL = `http://${HOST}:${config.port}`;

  // このPCの Runner を通すのは、設定で選んだときだけ（既定は今までどおり Hub が直接起動する）
  const localRunner = config.localRunner
    ? await setupLocalRunner().catch((e: Error) => {
        console.warn(`[hub] Runner を使えないため、CLI を直接起動します: ${e.message}`);
        return null;
      })
    : null;
  let active: Generation;
  const machines = new MachineManager(config, {
    hubUrl: process.env.AGENTPWA_HUB_URL,
    machineOfSession: id => active?.manager.machineOfSession(id),
    sessionToken: id => active.manager.sessionToken(id),
    onChange: () => active?.manager.emit('config'),
  });
  localRunner?.onChange(() => active?.manager.emit('config'));
  await machines.start().catch((e: Error) => console.warn('[hub] SSH のマシンにつなげません: ' + e.message));
  const host = { imports: 0, config, configPath, store, localRunner, machines, hubLog, accessRequests: new AccessRequests() };
  active = await prepare(host, gitCommit());
  active.activate();
  // 集計の時点のセッションの数（状態ごと。アーカイブしたものは数えない）
  sessionCounts = () => {
    const counts: Record<string, number> = {};
    for (const s of active.manager.list()) if (!s.archived) counts[s.status] = (counts[s.status] ?? 0) + 1;
    return counts;
  };

  const listener = serve(() => active);
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(config.port, HOST, () => {
      listener.off('error', reject);
      resolve();
    });
  });
  console.log('[hub] ' + process.env.AGENTPWA_HUB_URL + ' で待ち受けています（設定: ' + configPath + '）');
  const unwatch = watchConfig(configPath, config, (changed) => {
    machines.sync();
    active.aidb.sync();
    if (changed) active.manager.notifyConfigChanged();
  });

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    unwatch();
    active.retire();
    listener.close();
    await active.manager.shutdown();
    localRunner?.close();
    machines.close();
    await active.app.close();
    store.close();
    stopStallWatch();
    hubLog.stop();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  if (here.endsWith(path.sep + 'dist') && active.commit) {
    watchDeployment({
      host, entry: import.meta.url, gitCommit, close,
      current: () => active, switchTo: next => { active = next; }, closing: () => closing,
    });
  }
}

// 同じバンドルを更新用に読み込むときは常駐部を二重起動しない。
if (!new URL(import.meta.url).search) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
