import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { processMemory, watchMemory } from '../src/process-memory.ts';

it.runIf(process.platform === 'linux')('接続中の Runner 測定値を本体と分けて保存する', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-'));
  const stop = watchMemory(dir, () => process.pid);
  try {
    const file = path.join(dir, 'memory.jsonl');
    await vi.waitFor(() => {
      const sample = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(sample.runner.ownPssMiB).toBeGreaterThan(0);
      expect(sample.ownPssMiB).toBeGreaterThan(0);
      expect(sample.runner).not.toHaveProperty('pid');
    });
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  } finally {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('共有分を按分した値と退避量を子孫まで集計し、途中で消えた子を無視する', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-'));
  try {
    fs.writeFileSync(path.join(dir, 'meminfo'), 'MemAvailable: 102400 kB\nSwapTotal: 8192 kB\nSwapFree: 2048 kB\n');
    for (const [id, list] of [['1', '2 4'], ['2', '3'], ['3', '']]) {
      const task = path.join(dir, id, 'task', id);
      fs.mkdirSync(task, { recursive: true });
      fs.writeFileSync(path.join(task, 'children'), list);
      fs.writeFileSync(path.join(dir, id, 'smaps_rollup'), 'Pss: 2048 kB\nSwapPss: 1024 kB\n');
    }
    expect(await processMemory(1, dir)).toEqual({
      ownPssMiB: 2, ownSwapMiB: 1, children: 2, childPssMiB: 4, childSwapMiB: 2,
      availableMiB: 100, swapUsedMiB: 6,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
