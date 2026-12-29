import { expect, it } from 'vitest';
import { workspaceAccess, workspaceDefault, workspaceLocation } from '../src/lib/workspace.ts';
import type { FolderEntry } from '@agentpwa/hub/api';

const folder: FolderEntry = { name: 'アプリ', agent: 'codex', path: '/work/app', defaultPermissionMode: 'full_auto',
  workspace: [{ name: '共有', path: '/work/lib', access: 'write' }] };

it('メインと追加先の同名ファイルを区別して表示する', () => {
  expect(workspaceLocation(folder, 'README.md')).toEqual({ name: 'アプリ', relative: 'README.md' });
  for (const p of ['../lib/README.md', '/work/lib/README.md']) {
    expect(workspaceLocation(folder, p)).toEqual({ name: '共有', relative: 'README.md' });
  }
  expect(workspaceLocation(folder, '/work/library/README.md')).toBeUndefined();
});

it('フォルダと会話の両方の制限を反映する', () => {
  expect(workspaceDefault(folder)).toBe('ask');
  expect(workspaceAccess('auto', false)).toBe('読み取りのみ');
  expect(workspaceAccess('plan', true)).toBe('読み取りのみ');
  expect(workspaceAccess('ask', true)).toBe('編集時に確認');
  expect(workspaceAccess('auto_edit', true)).toBe('読み書き');
});
