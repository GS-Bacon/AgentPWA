import { expect, it } from 'vitest';
import { envDiff } from '../src/launcher.ts';
import { buildEnv } from '../src/ops.ts';

it('中継の鍵を差分や子の環境に引き継がず、セッション ID を残す', () => {
  const env = { AGENTPWA_SESSION_ID: 'test', agentpwa_hub_token:'PRIVATE_MARKER', AGENTPWA_RUNNER_TOKEN:'PRIVATE_MARKER' };
  expect(envDiff(env, {}).set).toEqual({ AGENTPWA_SESSION_ID: 'test' });
  expect(buildEnv(env, 'replace')).toEqual({ AGENTPWA_SESSION_ID: 'test' });
  expect(buildEnv(env, 'merge').agentpwa_hub_token).toBeUndefined();
});
