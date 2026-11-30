import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Attachment, DriverEvent, DriverSession } from '@agentpwa/shared';
import { buildUserInput, createLocalAttachmentStore, type AttachmentStore } from '../src/attachments.ts';
import { createDriver } from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

const roots: string[] = [];
const sessions: DriverSession[] = [];
const png: Attachment = { name: 'スクショ.png', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=' };
const document: Attachment = { name: '資料.txt', mimeType: 'text/plain', data: Buffer.from('添付本文\n').toString('base64') };

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.stop()));
  // mkdtemp で作ったテスト専用フォルダだけを片付ける。
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

async function setup(store?: AttachmentStore) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentpwa-codex-test-'));
  roots.push(root);
  const server = new FakeServer();
  const driver = createDriver({ launch: server.launch, version: async () => 'codex-cli test', attachments: store ?? createLocalAttachmentStore(root) });
  const events: DriverEvent[] = [];
  const session = await driver.start({ sessionId: '添付テスト', cwd: process.cwd(), permissionMode: 'ask' }, (event) => events.push(event));
  sessions.push(session);
  return { root, server, driver, events, session };
}

describe('添付ファイルの送信', () => {
  it('画像とファイルを実際に保存し、ターン入力と履歴の情報を分ける', async () => {
    const { session, server, driver, events } = await setup();
    expect(driver.supportsAttachments).toBe(true);
    await session.send({ type: 'send', text: '内容を見て', attachments: [png, document] });
    const params = server.messages.find((m) => m.method === 'turn/start')!.params;
    const image = params.input[0];
    expect(image.type).toBe('localImage');
    expect(path.isAbsolute(image.path)).toBe(true);
    expect(await readFile(image.path)).toEqual(Buffer.from(png.data, 'base64'));
    const body = params.input[1];
    expect(body).toMatchObject({ type: 'text', text_elements: [] });
    expect(body.text).toMatch(/^内容を見て\n\n添付ファイル/);
    const saved = JSON.parse(body.text.split('\n').at(-1).slice(2));
    expect(await readFile(saved, 'utf8')).toBe('添付本文\n');
    const message = events.find((e) => e.type === 'message' && e.role === 'user');
    expect(message).toMatchObject({ text: '内容を見て', messageId: params.clientUserMessageId,
      attachments: [{ name: png.name, mimeType: 'image/png', size: Buffer.from(png.data, 'base64').length },
        { name: document.name, mimeType: 'text/plain', size: Buffer.byteLength('添付本文\n') }] });
    expect(JSON.stringify(message)).not.toContain(png.data);
    expect(JSON.stringify(message)).not.toContain(image.path);
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'running' });
    await session.stop();
    expect(await readFile(saved, 'utf8')).toBe('添付本文\n');
  });

  it.each([png, document])('本文なしで $name だけを送れる', async (attachment) => {
    const { session, server, events } = await setup();
    await session.send({ type: 'send', text: '', attachments: [attachment] });
    expect(server.messages.find((m) => m.method === 'turn/start')!.params.input).toHaveLength(1);
    expect(events.find((e) => e.type === 'message')).toMatchObject({ text: '', attachments: [{ name: attachment.name }] });
  });

  it('実行中の追加添付は steer に渡し、中断後は次のターンに渡す', async () => {
    const { session, server } = await setup();
    await session.send({ type: 'send', text: '開始' });
    await session.send({ type: 'send', text: '', attachments: [png] });
    expect(server.messages.find((m) => m.method === 'turn/steer')!.params).toMatchObject({
      expectedTurnId: 'turn-1', input: [{ type: 'localImage', path: expect.any(String) }],
    });
    await session.send({ type: 'interrupt' });
    server.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await session.send({ type: 'send', text: '', attachments: [document] });
    expect(server.messages.filter((m) => m.method === 'turn/start')).toHaveLength(2);
  });

  it('API キーに変わったら保存も送信もしない', async () => {
    const { session, server, root } = await setup();
    vi.stubEnv('OPENAI_API_KEY', 'test-only');
    await expect(session.send({ type: 'send', text: '', attachments: [png] })).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });

  it('保存の失敗では発言を記録せず、次の指示は送れる', async () => {
    const { session, server, events } = await setup({ save: async () => { throw new Error('保存失敗'); } });
    await expect(session.send({ type: 'send', text: '', attachments: [document] })).rejects.toThrow('保存失敗');
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
    expect(events.some((e) => e.type === 'message')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', fatal: false });
    await session.send({ type: 'send', text: '再送' });
    expect(server.messages.find((m) => m.method === 'turn/start')!.params.input).toEqual([{ type: 'text', text: '再送', text_elements: [] }]);
  });

  it('app-server に拒否された送信は履歴に記録しない', async () => {
    const { session, server, events } = await setup();
    server.handler = (m) => m.method === 'turn/start' ? { error: { code: -32602 } } : undefined;
    await expect(session.send({ type: 'send', text: '', attachments: [png] })).rejects.toThrow();
    expect(events.some((e) => e.type === 'message')).toBe(false);
  });

  it('保存中に停止された場合は停止後のターンを開始しない', async () => {
    let entered!: () => void;
    let complete!: (file: string) => void;
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    const saved = new Promise<string>((resolve) => { complete = resolve; });
    const { session, server } = await setup({ save: () => { entered(); return saved; } });
    const sending = session.send({ type: 'send', text: '', attachments: [png] });
    await saving;
    await session.stop();
    complete(path.resolve('saved-image'));
    await expect(sending).rejects.toThrow('停止');
    expect(server.messages.some((m) => m.method === 'turn/start')).toBe(false);
  });
});

describe('添付の変換と保存', () => {
  it('パスを含む同名ファイル・異なるセッションでも保存先を分ける', async () => {
    const { root } = await setup();
    const store = createLocalAttachmentStore(root);
    const files = await Promise.all(['../session', '../session', '..\\session'].map((id, i) => store.save(id, '../CON:資料.txt', Buffer.from(String(i)))));
    expect(new Set(files).size).toBe(3);
    for (const [i, file] of files.entries()) {
      expect(path.relative(root, file).startsWith('..')).toBe(false);
      expect(path.basename(file)).toMatch(/-CON_資料\.txt$/);
      expect(await readFile(file, 'utf8')).toBe(String(i));
    }
  });

  it.each(['image/png', 'IMAGE/JPEG', 'image/webp', 'image/gif'])('%s を画像入力として扱う', async (mimeType) => {
    const save = vi.fn(async () => path.resolve('saved-image'));
    const result = await buildUserInput('s', '', [{ ...png, mimeType }], { save });
    expect(result.input).toEqual([{ type: 'localImage', path: path.resolve('saved-image') }]);
    expect(result.infos[0].mimeType).toBe(mimeType.toLowerCase());
  });

  it('画像入力に対応しない形式はファイルとして渡す', async () => {
    const result = await buildUserInput('s', '', [{ ...document, name: 'image.svg', mimeType: 'image/svg+xml' }], { save: async () => path.resolve('saved.svg') });
    expect(result.input).toEqual([{ type: 'text', text: expect.stringContaining(JSON.stringify(path.resolve('saved.svg'))), text_elements: [] }]);
  });

  it.each(['A', 'a===', 'ab=', 'YWJj\n', 'data:image/png;base64,YQ=='])('不正な base64 %s は全件の保存前に拒否する', async (data) => {
    const save = vi.fn();
    await expect(buildUserInput('s', '', [document, { ...png, data }], { save })).rejects.toThrow('中身');
    expect(save).not.toHaveBeenCalled();
  });

  it('件数と合計サイズの上限を保存前に検査する', async () => {
    const save = vi.fn();
    await expect(buildUserInput('s', '', Array(11).fill(document), { save })).rejects.toThrow('10 件');
    const data = Buffer.alloc(11 * 1024 * 1024).toString('base64');
    await expect(buildUserInput('s', '', [{ ...document, data }, { ...document, data }], { save })).rejects.toThrow('20MB');
    expect(save).not.toHaveBeenCalled();
  });

  it('添付も本文もない送信は拒否する', async () => {
    await expect(buildUserInput('s', '  ', [], { save: vi.fn() })).rejects.toThrow('空');
  });
});
