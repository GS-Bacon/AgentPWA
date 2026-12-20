// 公開フィクスチャだけを使い、承認要求で中断する。外部 CLI は起動しない。
import { fileURLToPath } from 'node:url';
import { createFakeDriver } from '../packages/hub/src/fake-driver.ts';
import type { AgentDriver, DriverSession } from '@agentpwa/shared';

const driver: AgentDriver = createFakeDriver({
  kind: 'codex',
  fixturesDir: fileURLToPath(new URL('../packages/hub/fixtures/codex/', import.meta.url)),
  delayMs: 5,
});
const auth = await driver.checkAuth();
if (!auth.ok) throw Error('フィクスチャを確認してください');
let session: DriverSession;
const ready = Promise.withResolvers<void>();
session = await driver.start({ sessionId: 'sample', cwd: '.', permissionMode: 'ask' }, event => {
  console.log(event.type, event.type === 'status' ? event.status : '');
  if (event.type === 'status' && event.status === 'waiting_approval') ready.resolve();
});
await ready.promise;
await session.send({ type: 'interrupt' });
await session.stop();
