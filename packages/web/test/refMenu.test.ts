import { expect, it, vi } from 'vitest';
import { AGENT_KINDS, AGENT_LABEL } from '@agentpwa/shared';
import { refMenuItems } from '../src/components/todo/refMenu.ts';
import { startSessionIn } from '../src/components/NewSession.tsx';

vi.mock('../src/components/NewSession.tsx', () => ({ startSessionIn: vi.fn(async () => null) }));
vi.mock('../src/lib/store.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/store.ts')>(),
  getState: () => ({
    info: {
      folders: AGENT_KINDS.map(agent => ({ agent, name: '例', path: '/demo' })),
      aidb: { links: [{ path: '/demo', db: 'demo' }] },
    },
    sessions: {},
  }),
}));

it('同じプロジェクトでも行頭の AI 名で区別でき、選んだ AI でセッションを始める', () => {
  const items = refMenuItems({ db: 'demo', folder: undefined, id: 'TD-1', refTarget: null });
  for (const agent of AGENT_KINDS) {
    const matches = items.filter(item => item.label.startsWith(AGENT_LABEL[agent]));
    expect(matches).toHaveLength(1);
    expect(matches[0].label).toContain('例');
    matches[0].onClick();
    expect(startSessionIn).toHaveBeenLastCalledWith(expect.objectContaining({ agent, path: '/demo' }));
  }
});
