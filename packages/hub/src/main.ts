// Hub の起動。127.0.0.1 でだけ待ち受ける（外への公開は tailscale serve に任せる）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_KINDS, type AgentDriver, type AgentKind } from '@agentpwa/shared';
import { createClaudeDriver } from '@agentpwa/driver-claude';
import { AidbHub, startAidbServer, type AidbNotice } from './aidb.ts';
import { AidbRefs } from './aidb-refs.ts';
import { PushService } from './push.ts';
import { DesktopNotifier } from './desktop-notify.ts';
import { Notifier, Presence, todoNotice } from './notifier.ts';
import { tailscaleStatus } from './tailscale.ts';
import { autoFillConfig } from './autoconfig.ts';
import { refreshCodexPath, withCodexPath } from './codex-path.ts';
import { findAllowedFolder, findMachine, loadConfig, watchConfig } from './config.ts';
import { Store } from './db.ts';
import { HubLog } from './hub-log.ts';
import { createFakeDriver } from './fake-driver.ts';
import { setupLocalRunner } from './local-runner.ts';
import type { LocalRunnerStatus } from './api.ts';
import { MachineManager } from './machines.ts';
import { buildServer } from './server.ts';
import { SessionManager } from './sessions.ts';
import { loadSessionSecret, SessionTokens } from './session-token.ts';

const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));

async function loadCodexDriver(mode: 'fake' | 'driver', codexPath?: string): Promise<{ driver: AgentDriver; fake: boolean }> {
  if (mode === 'driver') {
    try {
      // Codex 担当の Driver（packages/driver-codex）。まだ無い環境でも Hub が型エラーにならないよう動的に読む
      const mod = await import('@agentpwa/driver-codex');
      if (codexPath) return { driver: mod.createCodexDriver({ codexPath }), fake: false };
      // パスを指定しないときは、Codex アプリの更新で codex.exe の場所が変わっても追えるよう、確認と起動のたびに PATH を直す
      return { driver: withCodexPath(mod.createCodexDriver({ beforeResume: () => refreshCodexPath(process.env) })), fake: false };
    } catch (e) {
      console.warn(`[hub] driver-codex を読み込めないため、フェイク Driver を使います: ${(e as Error).message}`);
    }
  }
  return { driver: createFakeDriver({ kind: 'codex', fixturesDir: path.resolve(here, '../fixtures/codex') }), fake: true };
}

/** 起動したときのリポジトリのコミット（夜の反映が、動いている版と origin/main を比べるのに使う） */
function gitCommit(): string | undefined {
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
  const store = new Store(dbPath);

  // セッションの中の AI が Hub の API を呼べるよう、子プロセスに URL を伝える（driver-claude の hub-guide.ts）
  process.env.AGENTPWA_HUB_URL = `http://${HOST}:${config.port}`;

  const codex = await loadCodexDriver(config.codex, config.codexPath);
  // このPCの Runner を通すのは、設定で選んだときだけ（既定は今までどおり Hub が直接起動する）
  const localRunner = config.localRunner
    ? await setupLocalRunner().catch((e: Error) => {
        console.warn(`[hub] Runner を使えないため、CLI を直接起動します: ${e.message}`);
        return null;
      })
    : null;
  const localDrivers: Record<AgentKind, AgentDriver> = {
    claude: createClaudeDriver({
      claudePath: config.claudePath,
      ...(localRunner ? { launcher: localRunner.launcher } : {}),
      // Claude in Chrome（設定の agentDefaults.claude.chrome）。起動のたびに読むので、変えたら次に起動するプロセスから効く
      chrome: () => config.agentDefaults?.claude?.chrome === true,
    }),
    codex: codex.driver,
  };
  const drivers = new Map(AGENT_KINDS.map((kind) => [kind, localDrivers[kind]]));
  const manager = new SessionManager(store, drivers, config);
  // セッションの合言葉（X-AgentPWA-Token）。秘密の値は dataDir に残し、Hub を再起動しても同じ合言葉にする
  manager.setSessionTokens(new SessionTokens(loadSessionSecret(config.dataDir)));
  // SSH のマシン（設定ファイルの machines）。マシンのプロジェクトのセッションは、そのマシンの Runner で動かす
  const machines = new MachineManager(config, {
    hubUrl: `http://${HOST}:${config.port}`,
    machineOfSession: (id) => manager.machineOfSession(id),
    sessionToken: (id) => manager.sessionToken(id),
    onChange: () => manager.emit('config'),
  });
  manager.setRemoteResolver((agent, cwd) => {
    const folder = findAllowedFolder(config, cwd, agent);
    const m = findMachine(config, folder?.machine);
    return m ? { machine: m.id, name: m.name, driver: machines.driverFor(m.id, agent) } : null;
  });
  // このPCの Runner の接続状態（設定タブの「マシン」の「このPC」に出す）。変わったら画面の info を送り直す
  localRunner?.onChange(() => manager.emit('config'));
  const localRunnerStatus = config.localRunner
    ? (): LocalRunnerStatus => localRunner?.status() ?? { state: 'unavailable', error: 'Runner のパッケージを読み込めません' }
    : undefined;
  await machines.start().catch((e: Error) => console.warn(`[hub] SSH のマシンにつなげません: ${e.message}`));
  manager.init();
  // 最初の画面（info・hello）で claude CLI の起動を待たないよう、認証の確かめを先に始めておく
  manager.warmAuth(AGENT_KINDS);
  // 集計の時点のセッションの数（状態ごと。アーカイブしたものは数えない）
  sessionCounts = () => {
    const counts: Record<string, number> = {};
    for (const s of manager.list()) if (!s.archived) counts[s.status] = (counts[s.status] ?? 0) + 1;
    return counts;
  };

  // aidb の Todo（docs/architecture.md の 5.2）。設定ファイルに aidb のトークンがあるときだけ、結び付いた DB の変更の通知を受ける
  // aidb サーバーが止まっていれば（PC の再起動のあとなど）、つなぐときに `aidb start` で起動する
  const aidb = new AidbHub(config, { startServer: startAidbServer });
  aidb.on('links', () => manager.emit('config'));
  // 変更の通知の種類を数える（画面の読み直しの引き金になるので、多すぎないかを夜の集計で見る）
  aidb.on('change', (_db: string, change: { type: string }) => hubLog.count(`aidb change ${change.type}`));
  // 中身が変わらず捨てた schema の通知（aidb が登録を読み直すたびに送ってくる）
  aidb.on('schema-same', () => hubLog.count('aidb change schema (same)'));
  aidb.on('reset', () => hubLog.count('aidb reset'));
  // 入力欄の @ID（aidb のレコードの参照）: 送る文に読み方の段落を足し、参照したセッションを覚える
  const refs = new AidbRefs(aidb, store);
  manager.setAidbRefs(refs);
  // 通知（docs/architecture.md の 5.3）。セッションの許可待ち・質問・完了・エラーと、aidb の人に聞くもの・担当が人になったものを、
  // 画面の中のトースト（WebSocket）・Web Push・このPCのデスクトップ通知（Windows のトースト）で知らせる
  const webDist = path.resolve(here, '../../web/dist');
  const push = new PushService({ dataDir: config.dataDir, store });
  const presence = new Presence();
  const desktop = new DesktopNotifier({ iconPath: path.join(webDist, 'icon-192.png') });
  // デスクトップ通知を押したときに開くオリジン: このPCのブラウザが使ったもの → tailscale serve の名前 → 直接
  let tsOrigin: string | undefined;
  if (desktop.available) void tailscaleStatus().then((t) => (tsOrigin = t?.running && t.dnsName ? `https://${t.dnsName}` : undefined));
  const notifier = new Notifier({
    source: manager,
    presence,
    push,
    desktop,
    desktopSettings: () => config.desktopNotify,
    publicOrigin: () => presence.localOrigin ?? tsOrigin ?? `http://127.0.0.1:${config.port}`,
  });
  aidb.on('notify', (n: AidbNotice) => void notifier.dispatch(todoNotice(n, aidb.noticeTarget(n))));
  aidb.sync();

  const app = await buildServer({ manager, machines, ...(localRunnerStatus ? { localRunner: localRunnerStatus } : {}), aidb, refs, push, notifier, presence, desktop, config, configPath, webDist, log: hubLog, hubCommit: gitCommit(), fakeAgents: codex.fake ? ['codex'] : [] });
  await app.listen({ host: HOST, port: config.port });
  console.log(`[hub] http://${HOST}:${config.port} で待ち受けています（設定: ${configPath}）`);
  if (!fs.existsSync(path.join(webDist, 'index.html'))) console.log('[hub] Web は未ビルドです。開発中は npm run dev の Vite（http://127.0.0.1:5173）を開いてください');
  // 前回の Hub の再起動で作業の途中で止まったセッションを、Hub が落ち着いてから（AUTO_RESUME_DELAY_MS 後）自動で再開する
  manager.scheduleAutoResume();

  // Hub 自身が書き込んで反映済みのとき（changed が false）は、各端末へ info を送り直さない。
  // マシンの接続と aidb の見張りは、どちらも変わったところだけ作り直すので、念のため毎回合わせる
  const unwatch = watchConfig(configPath, config, (changed) => {
    machines.sync();
    aidb.sync();
    if (changed) manager.notifyConfigChanged();
  });

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    console.log('[hub] 終了します');
    unwatch();
    notifier.close();
    await manager.shutdown();
    localRunner?.close();
    machines.close();
    aidb.close();
    await app.close();
    store.close();
    hubLog.stop();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
