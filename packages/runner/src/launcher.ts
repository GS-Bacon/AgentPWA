// Runner を通す起動役（driver-claude の ProcessLauncher の形）。docs/architecture.md の 6.4「同じPCでの Runner」。
//
// このPCの Runner を通すときは、CLI の起動と入出力だけを Runner に任せ、ファイルの読み書きやコマンドの実行は
// これまでどおり Hub が直接行う。Runner につながっていなければ、直接起動に戻る（今の環境を壊さないため）。
import type { LaunchedProcess, LaunchSpec, ProcessLauncher } from '@agentpwa/driver-claude';
import type { RunnerClient } from './client.ts';

export interface LocalRunnerLauncherOptions {
  /** つながっていないときに使う起動役（createLocalLauncher） */
  fallback: ProcessLauncher;
  log?: (msg: string) => void;
}

export function createLocalRunnerLauncher(client: RunnerClient, options: LocalRunnerLauncherOptions): ProcessLauncher {
  const { fallback } = options;
  const log = options.log ?? (() => {});
  let warned = false;
  const launcher: ProcessLauncher = {
    os: fallback.os,
    local: true,
    homeDir: () => fallback.homeDir(),
    spawn(spec: LaunchSpec): LaunchedProcess {
      if (client.ready) {
        warned = false;
        return client.spawn({ command: spec.command, args: spec.args, cwd: spec.cwd, env: { ...spec.env }, envMode: 'replace' });
      }
      if (!warned) {
        warned = true;
        log('Runner につながらないため、CLI を直接起動します');
      }
      return fallback.spawn(spec);
    },
    run: (spec, timeoutMs) => fallback.run(spec, timeoutMs),
    remove: (paths) => fallback.remove(paths),
  };
  if (fallback.readText) launcher.readText = (p) => fallback.readText!(p);
  return launcher;
}
