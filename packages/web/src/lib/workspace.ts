import type { FolderEntry } from '@agentpwa/hub/api';
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from '@agentpwa/shared';

export function workspaceDefault(folder?: FolderEntry) {
  const mode = folder?.defaultPermissionMode ?? DEFAULT_PERMISSION_MODE;
  return folder?.workspace?.length && mode === 'full_auto' ? 'ask' : mode;
}

export function workspaceAccess(mode: PermissionMode, writable: boolean) {
  if (!writable || mode === 'plan') return '読み取りのみ';
  return mode === 'ask' ? '編集時に確認' : '読み書き';
}

/** 相対パスはメインから解決する。表示用のみ。アクセス判定は Hub の実パスで行う。 */
export function workspaceLocation(folder: FolderEntry | undefined, file: string) {
  if (!folder?.workspace?.length) return;
  const slash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = slash(folder.path);
  const parts: string[] = [];
  for (const part of (/^(?:[a-z]:)?\//i.test(slash(file)) ? slash(file) : base + '/' + slash(file)).split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  const absolute = parts.join('/');
  const key = (s: string) => /^[a-z]:/i.test(base) ? s.toLowerCase() : s;
  for (const row of [folder, ...folder.workspace]) {
    const root = slash(row.path);
    if (key(absolute).startsWith(key(root) + '/')) return { name: row.name, relative: absolute.slice(root.length + 1) };
  }
}

export function workspaceLabel(folder: FolderEntry | undefined, file: string, fallback = file) {
  const loc = workspaceLocation(folder, file);
  return loc ? loc.name + ' / ' + loc.relative : fallback;
}
