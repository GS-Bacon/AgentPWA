// フォルダを共有する複数の AI の登録と、フォルダ単位のごみ箱を一緒に扱う。
import { isAgentKind, DEFAULT_AGENT } from '@agentpwa/shared';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { FolderEntry, ProjectDeletePreview, ProjectTarget, TrashEntry } from './api.ts';
import { findAllowedFolder, findMachine, loadConfig, stableJson } from './config.ts';
import { inConfigQueue, isInside, resolveInsideRoots, targetOf, writeConfig, type ProjectDeps } from './projects.ts';
import { HttpError, type SessionManager } from './sessions.ts';

const stale = () => new HttpError(409, '対象が変わりました。設定を開き直して、もう一度確認してください');

function project(d: ProjectDeps, ref: ProjectTarget): FolderEntry {
  if (typeof ref?.path !== 'string' || !isAgentKind(ref.agent)) throw new HttpError(400, '対象のプロジェクトを指定してください');
  const f = findAllowedFolder(d.config, ref.path, ref.agent);
  if (!f || f.machine !== ref.machine || f.path !== ref.path) throw stale();
  return f;
}

function snapshot(d: ProjectDeps) {
  const text = fs.readFileSync(d.configPath, 'utf8');
  const raw = JSON.parse(text);
  const disk = loadConfig(d.configPath).config;
  const key = (c: typeof disk) => stableJson([c.folders, c.machines ?? [], c.projectRoots, c.projectTrash ?? []]);
  if (key(disk) !== key(d.config)) throw stale();
  const folders: FolderEntry[] = raw.folders;
  const match = (f: FolderEntry) => {
    const item = folders.find((i) => (i.agent ?? DEFAULT_AGENT) === f.agent && (i.machine || 'local') === (f.machine || 'local')
      && findAllowedFolder(d.config, i.path, f.agent) === f);
    if (!item) throw stale();
    return item;
  };
  const save = async () => {
    if (fs.readFileSync(d.configPath, 'utf8') !== text) throw stale();
    await writeConfig(d.configPath, raw);
    const updated = loadConfig(d.configPath).config;
    d.config.folders = updated.folders;
    d.config.projectTrash = updated.projectTrash;
    d.onChanged();
  };
  return { raw, folders, match, save };
}

export function archiveProject(d: ProjectDeps, manager: SessionManager, ref: ProjectTarget & { archived: boolean }) {
  return inConfigQueue(async () => {
    const f = project(d, ref);
    if (typeof ref.archived !== 'boolean') throw new HttpError(400, 'archived は真偽値です');
    if (Boolean(f.archived) === ref.archived) return { ok: true };
    const cfg = snapshot(d);
    const item = cfg.match(f);
    if (ref.archived) item.archived = true;
    else delete item.archived;
    d.checkApproval?.();
    await manager.changeProjects([f], cfg.save, !!d.checkApproval);
    return { ok: true };
  });
}

async function inspect(d: ProjectDeps, ref: ProjectTarget) {
  const f = project(d, ref);
  if (d.config.projectTrash?.some((e) => e.machine === f.machine && e.path === f.path)) throw stale();
  const t = targetOf(d, f.machine);
  const api = t.fs.path;
  const { real, root } = await resolveInsideRoots(d.config, f.path, t);
  const contains = (child: string) => isInside(real, child, api, t.fs.caseInsensitive);
  if (api.relative(real, f.path) !== '' || /(^|[\\/])\.agentpwa-trash-/i.test(real)) throw new HttpError(403, 'リンクやごみ箱の中は削除できません');
  for (const p of t.roots) {
    if (contains(p) || contains(await t.fs.realpath(p))) throw new HttpError(403, 'ルートフォルダやその親は削除できません');
  }
  if (!t.machine && [process.cwd(), d.config.dataDir, d.configPath].some((p) => contains(path.resolve(p)))) {
    throw new HttpError(403, 'Hub の稼働に必要なフォルダは削除できません');
  }
  const affected: FolderEntry[] = [];
  for (const other of d.config.folders) {
    if (f.machine !== other.machine) continue;
    if (other.workspace?.some(w => contains(w.path))) throw new HttpError(409, '別のプロジェクトで使っている追加フォルダを先に設定から外してください');
    if (api.relative(real, other.path) === '') {
      affected.push(other);
      continue;
    }
    const actual = await t.fs.realpath(other.path).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return other.path;
    });
    if (contains(other.path) || contains(actual)) throw new HttpError(409, '別のプロジェクトを含むか、別名で参照されているフォルダです');
  }
  if (d.config.projectTrash?.some((e) => e.machine === f.machine && contains(e.path))) throw new HttpError(409, 'ごみ箱にあるプロジェクトを先に復元してください');
  const identity = await t.fs.projectIdentity(real).catch((e) => {
    if (t.machine && e.code === 'ENOSYS') throw new HttpError(409, 'SSH 先の Runner を更新してください');
    throw e;
  });
  const files = await t.fs.readdir(real);
  const aidb = files.some((e) => e.name.toLowerCase() === '.aidb');
  let git: ProjectDeletePreview['git'] = 'none';
  if (files.some((e) => e.name.toLowerCase() === '.git')) {
    const result = await t.fs.run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal'], real, 10000).catch(() => null);
    git = result?.code !== 0 ? 'unknown' : result.stdout.trim() ? 'dirty' : 'clean';
  }
  const projects = affected.map(({ name, agent }) => ({ name, agent }));
  const machine = findMachine(d.config, f.machine);
  const revision = createHash('sha256').update(stableJson([machine, real, identity, root, affected, aidb, git])).digest('hex');
  const preview: ProjectDeletePreview = { path: real, folderName: api.basename(real), machineName: machine?.name ?? d.config.machineName, projects, aidb, git, revision };
  return { preview, affected, identity, t, root };
}

export async function previewProject(d: ProjectDeps, ref: ProjectTarget) {
  return (await inspect(d, ref)).preview;
}

export function trashProject(d: ProjectDeps, manager: SessionManager, ref: ProjectTarget & { confirm: string; revision: string }) {
  return inConfigQueue(async () => {
    const cfg = snapshot(d);
    const { preview, affected, identity, t, root } = await inspect(d, ref);
    if (ref.confirm !== preview.folderName || ref.revision !== preview.revision) throw stale();
    const id = randomUUID();
    const folders = affected.map(cfg.match);
    const positions = folders.map((item) => cfg.folders.indexOf(item));
    const entry: TrashEntry = { id, path: preview.path, machine: t.machine, deletedAt: new Date().toISOString(), identity, folders, positions };
    cfg.raw.folders = cfg.folders.filter((f) => !folders.includes(f));
    cfg.raw.projectTrash = [...(cfg.raw.projectTrash ?? []), entry];
    d.checkApproval?.();
    await manager.changeProjects(affected, async () => {
      // 先に復元に必要な情報を残す。SSH の応答が途切れても移動先を見失わない。
      await cfg.save();
      try {
        await t.fs.moveProject({ path: entry.path, id, root, identity, restore: false });
      } catch (e) {
        // 移動していないと確認できた場合だけ登録を戻す。
        if (await t.fs.projectIdentity(entry.path).catch(() => null) === identity) {
          await restore(d, id);
          throw new HttpError(409, 'フォルダを移動できなかったため、登録を戻しました。' + (e as Error).message);
        }
        throw new HttpError(409, '移動の結果を確認できません。接続を確認し、設定のごみ箱から復元できます。');
      }
    }, !!d.checkApproval);
    return { ok: true };
  });
}

async function restore(d: ProjectDeps, id: string) {
  const cfg = snapshot(d);
  const entry = d.config.projectTrash?.find((e) => e.id === id);
  if (!entry) throw stale();
  if (entry.folders.some((f) => findAllowedFolder(d.config, entry.path, f.agent ?? DEFAULT_AGENT))) throw stale();
  const t = targetOf(d, entry.machine);
  const api = t.fs.path;
  const { root } = await resolveInsideRoots(d.config, api.dirname(entry.path), t);
  if (d.config.folders.some((f) => f.machine === entry.machine && api.relative(f.path, entry.path) === '')) throw new HttpError(409, '元の場所は別のプロジェクトで使用中です');
  const original = await t.fs.projectIdentity(entry.path).catch(() => null);
  // 移動後の通信切断・設定保存失敗からの再試行では同じ実体なら登録だけ戻す。
  if (original !== entry.identity) {
    await t.fs.moveProject({ path: entry.path, id, root, identity: entry.identity, restore: true });
  }
  entry.folders.forEach((item, i) => cfg.raw.folders.splice(entry.positions[i], 0, item));
  cfg.raw.projectTrash = d.config.projectTrash!.filter((e) => e.id !== id);
  await cfg.save();
  return { ok: true };
}

export function restoreProject(d: ProjectDeps, id: string) {
  return inConfigQueue(() => restore(d, id));
}
