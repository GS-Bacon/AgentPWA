// 実 CLI 用。最小の2ターンだけ推論し、補完・保存された発言ID・フォーク・巻き戻しを検証する。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DriverEvent } from '@agentpwa/shared';
import { createCodexDriver } from '../src/index.ts';
import { localLaunch, RpcClient } from '../src/rpc.ts';

const cwd = path.resolve(import.meta.dirname, '../.local/scenarios/features');
await mkdir(cwd, { recursive: true });
const command = process.argv[2] ?? 'codex';
const driver = createCodexDriver({ codexPath: command });
const auth = await driver.checkAuth();
assert.equal(auth.ok, true, auth.detail);
const commands = await driver.listCommands!(cwd);
assert(commands.some((c) => c.name === 'model'));
process.stdout.write(JSON.stringify({ version: auth.version, commands: commands.length }) + '\n');

const events: DriverEvent[] = [];
const session = await driver.start({ cwd, sessionId: randomUUID(), permissionMode: 'ask' }, (e) => events.push(e));
const rpc = new RpcClient(localLaunch(command, { ...process.env })(cwd));
try {
  for (let i = 0; i < 2; i++) {
    const at = events.length;
    await session.send({ type: 'send', text: `Driver の動作検証 ${i + 1} です。ツールを使わず「確認済み」とだけ返してください。` });
    const deadline = Date.now() + 120_000;
    while (!events.slice(at).some((e) => e.type === 'status' && e.status === 'idle')) {
      const error = events.slice(at).find((e) => e.type === 'error');
      if (error?.type === 'error') throw new Error(error.message);
      assert(Date.now() < deadline, 'ターン完了がタイムアウトしました');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const users = events.filter((e): e is Extract<DriverEvent, { type: 'message' }> => e.type === 'message' && e.role === 'user');
  assert.equal(users.length, 2);
  assert(users.every((u) => u.rewindable));
  const token = events.find((e) => e.type === 'resume_token');
  assert(token?.type === 'resume_token');
  await rpc.initialize();
  const original = await rpc.request('thread/turns/list', { threadId: token.token, itemsView: 'full', sortDirection: 'asc' });
  assert.equal(original.data.length, 2);
  assert.equal(original.data[0].items.find((i: { type: string }) => i.type === 'userMessage').clientId, users[0].messageId);
  const forkToken = await driver.forkToken!({ cwd, resumeToken: token.token, messageId: users[0].messageId });
  const fork = await rpc.request('thread/turns/list', { threadId: forkToken, itemsView: 'full' });
  assert.equal(fork.data.length, 1);
  assert.equal(fork.data[0].id, original.data[0].id);
  await session.send({ type: 'rewind', messageId: users[1].messageId, restore: 'conversation' });
  const rewound = await rpc.request('thread/turns/list', { threadId: token.token, itemsView: 'full' });
  assert.equal(rewound.data.length, 1);
  assert(events.some((e) => e.type === 'rewound' && e.messageId === users[1].messageId));
  process.stdout.write(JSON.stringify({ fork: 'ok', rewind: 'ok', context: events.some((e) => e.type === 'context') }) + '\n');
} finally { await rpc.close(); await session.stop(); }
