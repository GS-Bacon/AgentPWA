// 画面で本人が選んだ候補だけを保存。表示用のコマンドや可変引数は照合・保存しない。
import { createHash, randomUUID } from 'node:crypto';
import type { PermissionMode } from '@agentpwa/shared';
import type { CommandGrant, FolderEntry } from './api.ts';
import { findAllowedFolder, isModeAllowed, stableJson } from './config.ts';
import { projectKey } from './operation-history.ts';
import { sensitive } from './operation-catalog.ts';
import { targetOf, type ProjectDeps } from './projects.ts';
import type { ServerOptions } from './server.ts';
import { HttpError } from './sessions.ts';

type Entry = CommandGrant & { identity: string };
const key = (f: FolderEntry) => 'operations.commands.' + projectKey(f);
const conflict = () => new HttpError(409, '継続許可の対象を確認できません。承認画面を開き直してください');

export function commandGrants({ manager, config, writes }: ServerOptions, deps: ProjectDeps) {
  const store = manager.storage;
  const list = (f: FolderEntry): Entry[] => JSON.parse(store.cacheValue(key(f)) ?? '[]');
  const save = (f: FolderEntry, entries: Entry[]) => store.setCacheValue(key(f), JSON.stringify(entries));
  function folder(id: string, mode: PermissionMode) {
    const s = manager.get(id);
    const f = findAllowedFolder(config, s.cwd, s.agent);
    if (!f || f.agent !== 'codex' || f.path !== s.cwd || s.archived || writes?.retired ||
        mode === 'plan' || s.permissionMode !== mode || !isModeAllowed(config, s.cwd, s.agent, mode) ||
        !manager.workspaceState(id).current) throw conflict();
    return f;
  }
  async function identity(f: FolderEntry) {
    const fs = targetOf(deps, f.machine).fs;
    const ids = await Promise.all([f, ...f.workspace ?? []].map(w => fs.projectIdentity(w.path)));
    const machine = config.machines?.find(m => m.id === f.machine);
    return createHash('sha256').update(stableJson([projectKey(f), machine, f.workspace, ids])).digest('hex');
  }
  manager.checkCommandGrant = async (id, rule, mode) => {
    const f = folder(id, mode);
    const match = (g: Entry) => (!g.sessionId || g.sessionId === id) && g.mode === mode &&
      JSON.stringify(g.rule) === JSON.stringify(rule);
    if (!list(f).some(match)) return false;
    const current = await identity(f);
    return folder(id, mode) === f && list(f).some(g => match(g) && g.identity === current);
  };
  return {
    list: (f: FolderEntry) => list(f).map(({ identity: _, ...grant }) => grant),
    revoke(f: FolderEntry, grantId: string) {
      const entries = list(f);
      if (!entries.some(g => g.id === grantId)) throw conflict();
      save(f, entries.filter(g => g.id !== grantId));
    },
    async remember(id: string, requestId: string, scope: 'session' | 'project') {
      const s = manager.get(id);
      const f = folder(id, s.permissionMode);
      const request = s.pendingApprovals.find(a => a.requestId === requestId);
      const rule = request?.commandRule?.prefix;
      if (request?.kind !== 'command' || request.cwd !== f.path || !request.choices.includes('allow') ||
          request.commandRule?.mode !== s.permissionMode || !rule?.length || sensitive(rule) ||
          !requestId.startsWith('rpc:prefix:')) throw conflict();
      const grant: Entry = { id: randomUUID(), mode: s.permissionMode, rule, identity: await identity(f),
        ...(scope === 'session' ? { sessionId: id } : {}) };
      if (folder(id, grant.mode) !== f || !manager.get(id).pendingApprovals.some(a => a.requestId === requestId)) throw conflict();
      // Driver が取り下げ・二重応答・認証失敗で拒んだ場合は保存しない。
      await manager.action(id, { type: 'approve', requestId, decision: 'allow' });
      if (folder(id, grant.mode) !== f) throw conflict();
      save(f, [...list(f), grant]);
    },
  };
}
