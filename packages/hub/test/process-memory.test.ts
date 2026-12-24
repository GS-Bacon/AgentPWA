import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { processMemory } from '../src/process-memory.ts';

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
