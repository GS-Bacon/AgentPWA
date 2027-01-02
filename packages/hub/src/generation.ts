// 更新ごとに作る Hub。CLI・Runner・保存先と待ち受けポートは常駐部から引き継ぐ。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_KINDS, type AgentDriver, type AgentKind, type BuiltinAgent } from '@agentpwa/shared';
import { createClaudeDriver } from '@agentpwa/driver-claude';
import { AidbHub, startAidbServer, type AidbNotice } from './aidb.ts';
import { AidbRefs } from './aidb-refs.ts';
import { PushService } from './push.ts';
import { DesktopNotifier } from './desktop-notify.ts';
import { Notifier, Presence, todoNotice } from './notifier.ts';
import { tailscaleStatus } from './tailscale.ts';
import { refreshCodexPath, withCodexPath } from './codex-path.ts';
import { findAllowedFolder, findMachine, type HubConfig } from './config.ts';
import type { AccessRequests } from './access.ts';
import type { Store } from './db.ts';
import type { HubLog } from './hub-log.ts';
import { watchMemory } from './process-memory.ts';
import type { LocalRunner } from './local-runner.ts';
import type { CodexDriverModule, MachineManager } from './machines.ts';
import { createFakeDriver } from './fake-driver.ts';
import type { LocalRunnerStatus } from './api.ts';
import { buildServer } from './server.ts';
import { SessionManager } from './sessions.ts';
import { OperationHistory } from './operation-history.ts';
import { cli } from './aidb-setup.ts';
import { migrateDelegations } from './delegation-store.ts';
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

export interface Host {
  /** ESM の読み込み済みモジュールはプロセスに残るため、上限を設ける。 */
  imports: number;
  config: HubConfig;
  configPath: string;
  hubLog: HubLog;
  store: Store;
  localRunner: LocalRunner | null;
  machines: MachineManager;
  accessRequests: AccessRequests;
}

export async function prepare(host: Host, commit: string | undefined, previous?: SessionManager) {
  const { config, configPath, hubLog, store, localRunner, machines, accessRequests } = host;
  const codex = await loadCodexDriver(config.codex, config.codexPath);
  if (previous && config.codex === 'driver' && codex.fake) throw new Error('新版の Driver を読み込めません');
  const remoteCodex = previous ? await import('@agentpwa/driver-codex') as CodexDriverModule : undefined;
  const localDrivers: Record<BuiltinAgent, AgentDriver> = {
    claude: createClaudeDriver({
      claudePath: config.claudePath,
      ...(localRunner ? { launcher: localRunner.launcher } : {}),
      // Claude in Chrome（設定の agentDefaults.claude.chrome）。起動のたびに読むので、変えたら次に起動するプロセスから効く
      chrome: () => config.agentDefaults?.claude?.chrome === true,
    }),
    codex: codex.driver,
  };
  const drivers = new Map<AgentKind, AgentDriver>(AGENT_KINDS.map((kind) => [kind, localDrivers[kind]]));
  const manager = new SessionManager(store, drivers, config);
  manager.setRemoteResolver((agent, cwd) => {
    const folder = findAllowedFolder(config, cwd, agent);
    const m = findMachine(config, folder?.machine);
    return m ? { machine: m.id, name: m.name, driver: machines.driverFor(m.id, agent) } : null;
  });
  const localRunnerStatus = config.localRunner
    ? (): LocalRunnerStatus => localRunner?.status() ?? { state: 'unavailable', error: 'Runner のパッケージを読み込めません' }
    : undefined;
  if (previous) manager.inherit(previous);
  else {
    manager.setSessionTokens(new SessionTokens(loadSessionSecret(config.dataDir)));
    manager.init();
  }
  manager.warmAuth(AGENT_KINDS);

  // aidb の Todo（docs/architecture.md の 5.2）。設定ファイルに aidb のトークンがあるときだけ、結び付いた DB の変更の通知を受ける
  // aidb サーバーが止まっていれば（PC の再起動のあとなど）、つなぐときに `aidb start` で起動する
  const aidb = new AidbHub(config, { startServer: () => startAidbServer(undefined, config.aidb?.url) });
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

  // 更新準備中の新旧 Hub が同じ予約を実行しないよう、切り替えまでは書き込まない。
  const writes = { count: 0, retired: !!previous };
  try {
    const operationHistory = new OperationHistory(store, config.dataDir, cli, writes);
    const app = await buildServer({ writes, manager, machines, operationHistory, ...(localRunnerStatus ? { localRunner: localRunnerStatus } : {}),
      aidb, refs, push, notifier, presence, desktop, config, configPath, accessRequests, webDist, log: hubLog,
      hubCommit: commit, liveUpdate: { version: 1, remaining: () => Math.max(0, 32 - host.imports) }, fakeAgents: codex.fake ? ['codex'] : [] });
    let stopMemory: (() => void) | undefined;
    app.addHook('onClose', async () => {
      stopMemory?.();
      notifier.close();
      aidb.close();
    });
    await app.ready();
    return {
      app, manager, aidb, commit, writes,
      retire() { writes.retired = true; },
      canSwitch: (restart = false) => !writes.count && manager.canSwitch(restart),
      activate() {
        stopMemory ??= watchMemory(hubLog.dir, localRunner?.memoryPid);
        aidb.sync();
        if (previous && remoteCodex) {
          if (previous.delegations) migrateDelegations(store, config.dataDir, previous.delegations);
          machines.replaceDrivers(createClaudeDriver, remoteCodex);
          manager.takeOver(previous);
          writes.retired = false;
          previous = undefined;
        } else manager.scheduleAutoResume();
        // 旧データの読み取りに失敗しても稼働版の切り替えは完了させる。
        try { manager.repairLegacyTitles(); }
        catch { console.warn('[hub] 旧版の自動タイトルを復元できませんでした'); }
      },
    };
  } catch (error) {
    notifier.close();
    aidb.close();
    throw error;
  }
}

export type Generation = Awaited<ReturnType<typeof prepare>>;
