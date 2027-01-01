import { expect, it } from 'vitest';
import type { HubInfo } from '@agentpwa/hub/api';
import { getState } from '../src/lib/store.ts';
import { bindScreen, changeLayout, deviceState, runDevice } from '../src/lib/deviceActions.ts';
import { initial, openSessionInNewPane, restoreLayout, settlePassiveFocus, syncCustom } from '../src/lib/layout.ts';

it('端末で許可されたペインだけを操作し、ロックと範囲を守る', () => {
  const layout = openSessionInNewPane(openSessionInNewPane(initial(), 'a'), 'b');
  const locked = changeLayout(layout, { action: 'lock', pane: 1 });
  expect(() => changeLayout(locked, { action: 'close', pane: 1 })).toThrow();
  expect(() => changeLayout(locked, { action: 'close', pane: 3 })).toThrow();
  expect(() => changeLayout(locked, { action: 'sidebar', width: -1 })).toThrow();
  const moved = syncCustom(changeLayout(locked, { action: 'move', pane: 1, other: 2, zone: 'right' }));
  expect(moved.panes.map(p => p.sessionId)).toEqual(['b', 'a']);
  expect(changeLayout(moved, { action: 'closeOthers', pane: 1 }).panes).toHaveLength(2);
  expect(changeLayout(moved, { action: 'sidebar', width: 280, open: true })).toMatchObject({ sidebarWidth: 280, sidebarOpen: true });
});

it('端末の委任で追加のあるプロジェクトだけを確認・開閉し、再読込後も案件や未読を保つ', async () => {
  const previous = getState().info;
  const workspace = [{ name: '資料', path: '/docs', access: 'read' }];
  const folders = [
    { agent: 'codex', name: '一', path: '/One', workspace },
    { agent: 'codex', name: '二', path: '/Two', workspace },
    { agent: 'codex', name: '三', path: '/Three' },
  ];
  getState().info = { folders } as HubInfo;
  const base = initial();
  const layout = { ...base, passiveFocus: base.focused, collapsed: ['codex:/one'], groupedProjects: ['codex:/two'] };
  const screen = { layout: layout as typeof base, settings: () => {}, update: (fn: (s: typeof base) => typeof base) => {
    screen.layout = restoreLayout(JSON.parse(JSON.stringify(settlePassiveFocus(screen.layout, fn(screen.layout)))));
  } };
  const unbind = bindScreen(screen);
  const input = { action: 'workspace', projectKey: 'codex:/one', open: true };
  try {
    const read = () => deviceState('device.read', false);
    const first = { name: '一', projectKey: 'codex:/one', open: false };
    const second = { name: '二', projectKey: 'codex:/two', open: false };
    expect(read()).toMatchObject({ layout: { workspaces: [first, second] } });
    await runDevice('device.layout', input, () => {});
    expect(read()).toMatchObject({ layout: { workspaces: [{ ...first, open: true }, second] } });
    expect(screen.layout).toMatchObject({ ...layout, workspaceProject: 'codex:/one' });
    expect(() => changeLayout(screen.layout, { ...input, projectKey: 'codex:/three' })).toThrow();
    expect(() => changeLayout(screen.layout, { ...input, open: 'false' })).toThrow();
    await runDevice('device.layout', { ...input, projectKey: second.projectKey }, () => {});
    expect(read()).toMatchObject({ layout: { workspaces: [first, { ...second, open: true }] } });
    await runDevice('device.layout', { ...input, projectKey: second.projectKey, open: false }, () => {});
    expect(read()).toMatchObject({ layout: { workspaces: [first, second] } });
  } finally {
    unbind();
    getState().info = previous;
  }
});
