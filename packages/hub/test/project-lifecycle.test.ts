import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '../src/db.ts';
import { loadConfig } from '../src/config.ts';
import { SessionManager } from '../src/sessions.ts';
import { archiveProject, previewProject, trashProject, restoreProject } from '../src/project-lifecycle.ts';
import { restrictedMayCall } from '../src/auth.ts';
import { localFs } from '../src/machine-fs.ts';

const clean: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (clean.length) clean.pop()!();
});

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-project-')));
  const cwd = path.join(root, '共有');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'sample'), 'test');
  const configPath = path.join(root, 'config.json');
  const ref = { path: cwd, agent: 'codex' as const };
  fs.writeFileSync(configPath, JSON.stringify({ projectRoots: [root], folders: [{ ...ref, hidden: true }, { path: cwd }] }));
  const { config } = loadConfig(configPath);
  const store = new Store(':memory:');
  const start = () => new SessionManager(store, new Map([['codex', {
    kind: 'codex',
    async checkAuth() { return { ok: true, auth: 'subscription' }; },
    async start(_, emit) {
      emit({ type: 'status', status: 'running' });
      return { async stop() { emit({ type: 'status', status: 'stopped' }); }, async send() {} };
    },
  }]]), config);
  const manager = start();
  manager.init();
  const d = { config, configPath, agentAvailable: async () => true, onChanged: () => manager.notifyConfigChanged() };
  clean.push(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { d, config, ref, manager, cwd, root, start };
}

it('非表示とは別に停止・復帰し、個別のアーカイブは維持する', async () => {
  const { d, config, ref, manager, cwd } = setup();
  const a = await manager.create({ cwd, agent: 'codex', prompt: 'a' });
  const b = await manager.create({ cwd, agent: 'codex', prompt: 'b' });
  await manager.update(b.id, { archived: true });
  await archiveProject(d, manager, { ...ref, archived: true });
  expect(manager.get(a.id)).toMatchObject({ archived: true, projectClosed: 'archived', live: false });
  expect(config.folders[1].archived).toBeUndefined();
  await expect(manager.create({ cwd, agent: 'codex' })).rejects.toThrow();
  await expect(manager.resume(a.id)).rejects.toThrow();
  await expect(manager.action(a.id, { type: 'send', text: 'no' })).rejects.toThrow();
  await expect(manager.update(a.id, { archived: false })).rejects.toThrow();
  await archiveProject(d, manager, { ...ref, archived: false });
  expect(config.folders[0].hidden).toBe(true);
  expect(manager.get(a.id)).toMatchObject({ archived: false, live: false });
  expect(manager.get(b.id).archived).toBe(true);
});

it('共有先と .aidb を知らせ、誤入力を拒否し、移動と復元を行う。別のフォルダは上書きしない', async () => {
  const { d, config, ref, manager, cwd } = setup();
  const a = await manager.create({ cwd, agent: 'codex', prompt: 'a' });
  fs.mkdirSync(path.join(cwd, '.aidb'));
  const preview = await previewProject(d, ref);
  expect(preview.projects).toHaveLength(2);
  expect(preview.aidb).toBe(true);
  const req = { ...ref, revision: preview.revision, confirm: preview.folderName };
  await expect(trashProject(d, manager, { ...req, confirm: 'no' })).rejects.toThrow();
  await trashProject(d, manager, req);
  expect(config.folders).toHaveLength(0);
  expect(manager.get(a.id)).toMatchObject({ archived: true, live: false, projectClosed: 'removed' });
  expect(fs.existsSync(cwd)).toBe(false);
  await expect(manager.resume(a.id)).rejects.toThrow();
  const id = config.projectTrash![0].id;
  fs.mkdirSync(cwd);
  await expect(restoreProject(d, id)).rejects.toThrow();
  fs.rmdirSync(cwd);
  await restoreProject(d, id);
  expect(config.folders).toHaveLength(2);
  expect(fs.readFileSync(path.join(cwd, 'sample'), 'utf8')).toBe('test');
  expect(manager.get(a.id).archived).toBe(false);
});

it('移動失敗時は登録を戻す', async () => {
  const { d, config, ref, manager, cwd } = setup();
  const { revision, folderName } = await previewProject(d, ref);
  vi.spyOn(localFs, 'moveProject').mockRejectedValueOnce(new Error('EBUSY'));
  await expect(trashProject(d, manager, { ...ref, revision, confirm: folderName })).rejects.toThrow('登録を戻しました');
  expect(config.folders).toHaveLength(2);
  expect(fs.existsSync(cwd)).toBe(true);
});

it('ルート自身と他プロジェクトの親、確認後の入れ替えを拒否する', async () => {
  const { d, config, ref, manager, cwd, root } = setup();
  const { revision, folderName } = await previewProject(d, ref);
  fs.renameSync(cwd, path.join(root, 'old'));
  fs.mkdirSync(cwd);
  await expect(trashProject(d, manager, { ...ref, revision, confirm: folderName })).rejects.toThrow();
  config.projectRoots.push(cwd);
  await expect(previewProject(d, ref)).rejects.toThrow('ルート');
  config.projectRoots.pop();
  config.folders.push({ ...ref, path: path.join(cwd, 'child'), name: 'child' });
  await expect(previewProject(d, ref)).rejects.toThrow('別のプロジェクト');
});

it('AI とローカルプログラムの操作は許可しない', () => {
  for (const name of ['archive', 'delete-preview', 'trash', 'restore']) expect(restrictedMayCall('POST', '/api/projects/' + name)).toBe(false);
});

it('移動直後に SSH の応答が失われても設定の読み直し後に復元できる', async () => {
  const { d, config, ref, manager, cwd } = setup();
  const { revision, folderName } = await previewProject(d, ref);
  const move = localFs.moveProject;
  vi.spyOn(localFs, 'moveProject').mockImplementationOnce(async (args) => {
    await move(args);
    throw new Error('切断');
  });
  await expect(trashProject(d, manager, { ...ref, revision, confirm: folderName })).rejects.toThrow('移動の結果');
  expect(fs.existsSync(cwd)).toBe(false);
  const disk = loadConfig(d.configPath).config;
  expect(disk.folders).toHaveLength(0);
  await restoreProject(d, disk.projectTrash![0].id);
  expect(config.folders[0].agent).toBe('codex');
  expect(fs.readFileSync(path.join(cwd, 'sample'), 'utf8')).toBe('test');
});

it('手動で登録を外しても起動済みのセッションを閉じる', async () => {
  const { d, config, manager, cwd } = setup();
  const a = await manager.create({ cwd, agent: 'codex', prompt: 'a' });
  config.folders = [];
  d.onChanged();
  await vi.waitFor(() => expect(manager.get(a.id)).toMatchObject({ archived: true, live: false }));
  await expect(manager.resume(a.id)).rejects.toThrow();
});

it('再起動直後にアーカイブしたら、解除しても自動再開しない', async () => {
  const { d, ref, manager, cwd, start } = setup();
  const session = await manager.create({ cwd, agent: 'codex', prompt: 'a' });
  const next = start();
  next.init();
  expect(next.get(session.id).statusReason).toContain('自動で再開');
  const deps = { ...d, onChanged: () => next.notifyConfigChanged() };
  await archiveProject(deps, next, { ...ref, archived: true });
  await archiveProject(deps, next, { ...ref, archived: false });
  expect(await next.runAutoResume(0)).toEqual([]);
});
