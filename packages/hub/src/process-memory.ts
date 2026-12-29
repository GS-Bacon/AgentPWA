import { readFile, appendFile, rename, stat } from 'node:fs/promises';
import { freemem } from 'node:os';
import path from 'node:path';

const read = (name: string) => readFile(name, 'utf8').catch(() => '');
function kib(data: string, name: string) {
  return Number(data.match(new RegExp('^' + name + ':\\s+(\\d+)', 'm'))?.[1] ?? 0);
}

// Linux では共有ページを按分する。終了済み・参照できない子は飛ばし、引数や作業場所は記録しない。
export async function processMemory(pid = process.pid, root = '/proc') {
  const seen = new Set<number>();
  let children = 0, childPss = 0, childSwap = 0, ownPss = 0, ownSwap = 0;
  async function visit(id: number) {
    if (seen.has(id)) return;
    seen.add(id);
    const base = path.join(root, String(id));
    const [data, list] = await Promise.all([
      read(path.join(base, 'smaps_rollup')),
      read(path.join(base, 'task', String(id), 'children')),
    ]);
    if (data) {
      if (id === pid) {
        ownPss = kib(data, 'Pss');
        ownSwap = kib(data, 'SwapPss');
      } else {
        children++;
        childPss += kib(data, 'Pss');
        childSwap += kib(data, 'SwapPss');
      }
    }
    for (const child of list.match(/\d+/g) ?? []) await visit(Number(child));
  }
  await visit(pid);
  const mem = await read(path.join(root, 'meminfo'));
  const mib = (kb: number) => Math.round(kb / 1024);
  return {
    ownPssMiB: mib(ownPss), ownSwapMiB: mib(ownSwap), children,
    childPssMiB: mib(childPss), childSwapMiB: mib(childSwap),
    availableMiB: mib(kib(mem, 'MemAvailable')) || Math.round(freemem() / 2 ** 20),
    swapUsedMiB: mib(kib(mem, 'SwapTotal') - kib(mem, 'SwapFree')),
  };
}

/** 1 時間の集計では見えない負荷を記録する。更新時に旧世代の監視を止める。 */
export function watchMemory(dir: string, runnerPid?: () => number | undefined) {
  if (process.platform !== 'linux') return () => {};
  const file = path.join(dir, 'memory.jsonl');
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function sample() {
    try {
      const pid = runnerPid?.();
      const [memory, runner] = await Promise.all([processMemory(), pid ? processMemory(pid) : undefined]);
      // 計測中に切断した値や、参照できなかった PID をゼロとして記録しない。
      const local = runner && pid === runnerPid?.() && (runner.ownPssMiB || runner.ownSwapMiB) ? runner : undefined;
      if (stopped) return;
      const info = await stat(file).catch(() => undefined);
      if (info && info.size >= 4 * 1024 ** 2) await rename(file, file + '.1');
      await appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...memory, runner: local }) + '\n', { mode: 0o600 });
    } catch { /* 計測の失敗で配信を止めない */ }
    if (!stopped) timer = setTimeout(sample, 30_000).unref();
  }
  void sample();
  return () => { stopped = true; clearTimeout(timer); };
}
