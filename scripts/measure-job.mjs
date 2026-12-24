// 検査は親が同期で実行する。別スレッドから子孫だけのピークを測り、次の検査で参照する。
import { workerData } from 'node:worker_threads';
import { processMemory } from '../packages/hub/src/process-memory.ts';

const peak = new Int32Array(workerData);
async function sample() {
  const { childPssMiB, childSwapMiB } = await processMemory();
  Atomics.store(peak, 0, Math.max(Atomics.load(peak, 0), childPssMiB + childSwapMiB));
  setTimeout(sample, 500);
}
await sample();
