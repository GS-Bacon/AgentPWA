// このPCの Runner を通す起動役を用意する（設定ファイルの localRunner が true のときだけ）。
// docs/architecture.md の 6.4「同じPCでの Runner」。今の環境を壊さないよう、どこで失敗しても直接起動に戻る。
import { createLocalLauncher, type ProcessLauncher } from '@agentpwa/driver-claude';
import type * as RunnerModule from '@agentpwa/runner';

export interface LocalRunner {
  launcher: ProcessLauncher;
  close(): void;
}

/** Hub の起動時に、Runner につながるのを待つ時間（ミリ秒）。つながらなくても、その後も裏でつなぎ直し続ける */
const INITIAL_WAIT_MS = 3000;

export async function setupLocalRunner(log: (msg: string) => void = (m) => console.log(`[hub] ${m}`)): Promise<LocalRunner | null> {
  let mod: typeof RunnerModule;
  try {
    // Runner のパッケージが無い環境（依存を入れ直していない作業フォルダなど）でも Hub が起動するよう、動的に読む
    const name = '@agentpwa/runner';
    mod = (await import(name)) as typeof RunnerModule;
  } catch (e) {
    log(`Runner のパッケージを読み込めないため、CLI を直接起動します: ${(e as Error).message}`);
    return null;
  }
  const socketPath = mod.defaultSocketPath();
  const client = new mod.RunnerClient({
    transport: mod.socketTransport(socketPath),
    token: () => mod.readToken(),
    log: (m) => log(`Runner: ${m}`),
  });
  client.start();
  const ok = await client.waitReady(INITIAL_WAIT_MS);
  if (!ok) log(`このPCの Runner（${socketPath}）にまだつながりません。つながるまでは CLI を直接起動します`);
  const launcher = mod.createLocalRunnerLauncher(client, { fallback: createLocalLauncher(), log: (m) => log(m) });
  return { launcher, close: () => client.close() };
}
