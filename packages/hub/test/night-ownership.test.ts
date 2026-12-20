import { describe, expect, it } from 'vitest';

const libUrl: string = new URL('../../../scripts/nightly/lib.mjs', import.meta.url).href;
const { canEditNightFile } = await import(libUrl);

describe.each(['claude', 'codex'])('%s の夜の取り込み', (agent) => {
  it('共通機能とテスト・文書をどちらでも担当できる', () => {
    for (const file of ['packages/web/src/lib/store.ts', 'packages/hub/test/hub.test.ts', 'packages/runner/src/index.ts',
      'packages/shared/src/protocol.ts', 'docs/protocol.md', 'scripts/nightly/lib.mjs']) {
      expect(canEditNightFile(agent, file)).toBe(true);
    }
  });

  it('専用の Driver・画面・ガイドは担当を分ける', () => {
    for (const owner of ['claude', 'codex']) {
      for (const file of [`packages/driver-${owner}/src/index.ts`, `packages/web/src/agents/${owner}/view.tsx`,
        owner === 'claude' ? 'CLAUDE.md' : 'AGENTS.md']) {
        expect(canEditNightFile(agent, file)).toBe(agent === owner);
      }
    }
    expect(canEditNightFile(agent, 'packages/driver-other/src/index.ts')).toBe(false);
  });
});
