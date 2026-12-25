import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DriverEvent, DriverSession } from '@agentpwa/shared';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

let cwd: string;
let server: FakeServer;
let session: DriverSession;
let events: DriverEvent[];
beforeEach(async () => {
  cwd = mkdtempSync(path.join(tmpdir(), 'rewind-'));
  server = new FakeServer();
  const driver = createDriver({ launch: server.launch, version: async () => 'codex-cli 0.180.0' });
  events = [];
  session = await driver.start({ sessionId: 'test', cwd, permissionMode: 'auto_edit', resumeToken: 'saved' }, (e) => events.push(e));
});
afterEach(async () => {
  await session.stop();
  rmSync(cwd, { recursive: true, force: true });
});
const file = (name: string) => path.join(cwd, name);
const read = (name: string) => readFileSync(file(name), 'utf8');
const rewind = (restore: 'code' | 'both') => session.send({ type: 'rewind', messageId: 'm', restore });
const change = (path: string, type: string, diff: string, move_path?: string) => ({ path, kind: { type, move_path }, diff });
const edit = (...changes: ReturnType<typeof change>[]) => ({ type: 'fileChange', status: 'completed', changes });
const turn = (id: string, ...edits: object[]) => ({ id, status: 'completed', itemsView: 'full',
  items: [{ type: 'userMessage', clientId: id }, ...edits] });
const reverted = () => server.messages.some((m) => m.method === 'thread/revert');

describe('Codex のファイルの巻き戻し', () => {
  it('再開後も対象の発言を含めて新しい編集から取り消し、コードだけなら会話を残す', async () => {
    writeFileSync(file('a'), '最後\n');
    writeFileSync(file('b'), '新規\n');
    server.handler = (m) => m.method === 'thread/turns/list' ? m.params.cursor
      ? { data: [turn('m', edit(change(file('a'), 'update', '@@ -1 +1 @@\n-元\n+途中\n'))),
          turn('old', edit(change('../outside', 'delete', '対象外')))] }
      : { data: [turn('new', edit(change('a', 'update', '@@ -1 +1 @@\n-途中\n+最後\n')),
          edit(change('b', 'add', '新規\n'), change('c', 'delete', '削除前')))], nextCursor: 'older' } : undefined;
    await rewind('code');
    expect(read('a')).toBe('元\n');
    expect(existsSync(file('b'))).toBe(false);
    expect(read('c')).toBe('削除前');
    expect(reverted()).toBe(false);
    expect(events.some((e) => e.type === 'rewound')).toBe(false);
  });

  it('移動・複数の差分・改行の違いを戻してから会話を戻す', async () => {
    writeFileSync(file('next'), '先頭\r\n追加\r\nそのまま\n末尾\n');
    const diff = '@@ -1 +1,2 @@\n 先頭\r\n+追加\r\n@@ -3 +4 @@\n-改行なし\n\\ No newline at end of file\n+末尾\n';
    server.turns = [turn('m', edit(change('prev', 'update', diff + '\n\nMoved to: next', 'next')))];
    await rewind('both');
    expect(read('prev')).toBe('先頭\r\nそのまま\n改行なし');
    expect(readdirSync(cwd)).toEqual(['prev']);
    expect(reverted()).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'rewound', messageId: 'm' });
  });

  it('会話の巻き戻しが失敗したらファイルを操作前に戻す', async () => {
    writeFileSync(file('a'), '新規');
    server.turns = [turn('m', edit(change('a', 'add', '新規'), change('b', 'delete', '元')))];
    server.handler = (m) => m.method === 'thread/revert' ? { error: { code: -32602 } } : undefined;
    await expect(rewind('both')).rejects.toThrow('thread/revert');
    expect(read('a')).toBe('新規');
    expect(readdirSync(cwd)).toEqual(['a']);
    expect(events.some((e) => e.type === 'rewound')).toBe(false);
  });

  it.each([
    change('a', 'update', '@@ -1 +1 @@\n-元\n+違う\n'),
    change('a', 'update', '@@ -1,2 +1 @@\n-元\n+現在\n'),
    change('a', 'update', '@@ -1 +1 @@\n-元\n+現在\n\\ No newline at end of file\n'),
    change('a', 'add', '違う\n'), change('a', 'delete', '元'),
    change('../outside', 'delete', '元'), change('.git/config', 'delete', '元'),
    change('a', 'update', '不明な形式'),
  ])('競合や不正な差分があれば全体を中止する %#', async (bad) => {
    writeFileSync(file('a'), '現在\n');
    server.turns = [turn('m', edit(bad), edit(change('b', 'delete', '元')))];
    await expect(rewind('both')).rejects.toThrow();
    expect(read('a')).toBe('現在\n');
    expect(readdirSync(cwd)).toEqual(['a']);
    expect(reverted()).toBe(false);
  });

  it('既存ファイルへの上書きが追加として記録されたときは削除しない', async () => {
    writeFileSync(file('a'), '内容');
    server.turns = [turn('m', { ...edit(change('a', 'add', '内容')), startedAtMs: Date.now() + 5000 })];
    await expect(rewind('both')).rejects.toThrow('編集時の状態');
    expect(read('a')).toBe('内容');
    expect(reverted()).toBe(false);
  });

  it('リンクを経由して作業フォルダの外を変更しない', async () => {
    symlinkSync(tmpdir(), file('link'), 'junction');
    server.turns = [turn('m', edit(change('link/other', 'delete', '元')))];
    await expect(rewind('both')).rejects.toThrow('リンク');
    expect(reverted()).toBe(false);
  });

  it('中断までに編集がなければ両方指定でも会話を戻せる', async () => {
    server.turns = [{ ...turn('m', { ...edit(change('a', 'delete', '元')), status: 'declined' }), status: 'interrupted' }];
    await expect(rewind('code')).rejects.toThrow('編集履歴がありません');
    await rewind('both');
    expect(reverted()).toBe(true);
    expect(readdirSync(cwd)).toEqual([]);
  });
});
