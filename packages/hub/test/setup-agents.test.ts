import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseAgents, enableCodex, setupSelection } from '../src/setup-agents.ts';

it.each(['claude','codex','both'] as const)('選んだ AI だけ診断する %s', async choice => {
  const calls: string[] = [];
  const checks = await diagnoseAgents(choice, async agent => {
    calls.push(agent);
    return { ok: true, auth: 'subscription' };
  });
  expect(calls).toEqual(choice === 'both' ? ['claude', 'codex'] : [choice]);
  expect(Object.keys(checks)).toEqual(calls);
});
it('未認証・例外なら有効にせず、再実行で既存設定を保持する', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-test-'));
  try {
    const file = join(dir, 'config.json');
    const old = { codex: 'fake', folders: [], port: 9876 };
    writeFileSync(file, JSON.stringify(old));
    const checks = await diagnoseAgents('both', async a => {
      if (a === 'claude') throw Error('SECRET');
      return { ok: false, auth: 'none' };
    });
    expect(checks).toMatchObject({ codex: { ok: false }, claude: { ok: false } });
    expect(JSON.stringify(checks)).not.toContain('SECRET');
    await enableCodex(file, checks.codex);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(old);
    for (let i = 0; i < 2; i++) await enableCodex(file, { ok: true, auth: 'subscription' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...old, codex: 'driver' });
    expect(setupSelection(undefined, false)).toBe('claude');
    expect(setupSelection(undefined, true)).toBe('both');
    expect(() => setupSelection('other', false)).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
