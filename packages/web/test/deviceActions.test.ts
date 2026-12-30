import { expect, it } from 'vitest';
import { changeLayout } from '../src/lib/deviceActions.ts';
import { initial, openSessionInNewPane, syncCustom } from '../src/lib/layout.ts';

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
