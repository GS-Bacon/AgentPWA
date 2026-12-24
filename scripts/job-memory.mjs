// 同期の検査コマンド用。Hub のリクエスト処理では待機しない。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

const MiB = 2 ** 20;
const cache = process.env.AGENTPWA_JOB_CACHE || path.join(os.homedir(), '.cache', 'agentpwa');
const slots = process.env.AGENTPWA_BUILD_SLOTS || path.join(cache, 'build-slots');
const freeMiB = () => Math.floor(Math.min(os.freemem(), process.availableMemory?.() ?? Infinity) / MiB);
const small = Math.min(os.totalmem(), process.constrainedMemory?.() || Infinity) <= 6144 * MiB;
const defaults = { typecheck: 640, test: 768, build: 640, check: 512, parallel: 1536 };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function jobPlan(free, peak, limited) {
  const estimate = Math.max(256, peak);
  const workers = free < 1152 || free < estimate + 384 ? 1 : free < 2048 || free < estimate + 768 ? 2 : 3;
  // 既に別の計算が走っている場合にも備え、2 件分と OS の余裕が収まる場合だけ並べる。
  return { workers, wait: free < 768, exclusive: limited && free < Math.max(1536, estimate * 2 + 512) };
}

// flock の親と子で同じファイル記述を参照する。終了・例外時は close で必ず手放す。
export function trySlots(dir, exclusive) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const held = [];
  const release = () => { while (held.length) fs.closeSync(held.pop()); };
  try {
    for (let i = 0; i < 2; i++) {
      const fd = fs.openSync(path.join(dir, 'build-' + i + '.lock'), 'a', 0o600);
      held.push(fd);
      const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      if (r.status === 0) {
        if (!exclusive || i === 1) return release;
      } else {
        if (r.status !== 1) throw new Error('flock が使えません');
        release();
        if (exclusive) return null;
      }
    }
    return null;
  } catch (error) {
    release();
    throw error;
  }
}

function reserve(estimate, log) {
  const until = Date.now() + 10 * 60_000;
  let announced = false;
  for (;;) {
    const plan = jobPlan(freeMiB(), estimate, small);
    if (!plan.wait) {
      if (!small) return { plan };
      try {
        const release = trySlots(slots, plan.exclusive);
        if (release) return { plan, release };
      } catch {
        log('計算枠を共有できないため検査の並列数を 1 に制限します');
        return { plan: { workers: 1 } };
      }
    }
    if (!announced) log('検査に必要なメモリまたは計算枠を待っています');
    if (Date.now() >= until) throw new Error('メモリまたは計算枠を 10 分待っても空かないため検査を開始できません');
    announced = true;
    sleep(2000);
  }
}

export function withJobMemory(kind, execute, log = console.error) {
  if (!Object.hasOwn(defaults, kind)) throw new Error('未対応の検査です');
  if (process.platform !== 'linux') return execute(3);
  const history = path.join(cache, kind + '-peaks.json');
  let peaks = [];
  try {
    peaks = JSON.parse(fs.readFileSync(history, 'utf8')).filter(n => Number.isSafeInteger(n) && n > 0).slice(-4);
  } catch { /* 未計測 */ }
  const estimate = Math.max(defaults[kind], ...peaks);
  const { plan, release } = reserve(estimate, log);
  let worker;
  try {
    const peak = new Int32Array(new SharedArrayBuffer(4));
    try {
      worker = new Worker(new URL('./measure-job.mjs', import.meta.url), { workerData: peak.buffer });
      worker.on('error', () => log('検査のメモリを計測できませんでした'));
    } catch { /* 計測できなくても検査は続ける */ }
    log(`検査 ${kind} 予測 ${estimate} MiB、並列上限 ${plan.workers}`);
    const result = execute(plan.workers);
    const measured = Atomics.load(peak, 0);
    if (measured && result.code === 0) {
      log(`検査 ${kind} 子プロセス合計の最大観測値 ${measured} MiB`);
      try {
        fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
        const tmp = history + '.' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify([...peaks.slice(-3), measured]), { mode: 0o600 });
        fs.renameSync(tmp, history);
      } catch { /* 読み取り専用でも検査結果を優先 */ }
    }
    return result;
  } finally {
    release?.();
    void worker?.terminate();
  }
}
