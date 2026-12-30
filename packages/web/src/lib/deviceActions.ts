// 判定済みの操作を引き受けた画面だけで実行する。任意の storage キーやイベント名は受け付けない。
import { readRules, type NoticeKind } from '@agentpwa/hub/api';
import type { SettingsTab } from '../components/Settings.tsx';
import { closeOtherPanes, closePane, closeViewer, equalizeCols, equalizeRows, initial, movePane,
  resizeColumns, resizePreview, resizeWeights, setWorkspaceOpen, togglePaneLock, workspaceOpen, type LayoutState } from './layout.ts';
import { enableSystemNotify, getNotifyPrefs, NOTICE_KINDS, setNotifyPrefs, systemNotifyState } from './notify.ts';
import { disablePush, enablePush, openNoticeUrl, pushEndpoint, pushState, testPush } from './push.ts';
import { getShortcuts, rejectReason, resetShortcuts, setShortcut, SHORTCUTS } from './shortcuts.ts';
import { projectKey } from './projects.ts';
import { getState, openSession } from './store.ts';

type Input = Record<string, unknown>;
type Screen = { layout?: LayoutState; update?: (fn: (s: LayoutState) => LayoutState) => void; settings: (tab: SettingsTab) => void };
let screen: Screen | undefined;
export function bindScreen(value: Screen) {
  screen = value;
  return () => { if (screen === value) screen = undefined; };
}

function invalid(): never { throw new Error('この端末の対象・設定値を確認してください'); }

function pane(s: LayoutState, index: unknown) {
  return typeof index === 'number' && Number.isInteger(index) ? s.panes[index - 1] ?? invalid() : invalid();
}

function workspaceProjects() {
  return (getState().info?.folders ?? []).filter(f => f.workspace?.length)
    .map(f => ({ projectKey: projectKey(f.path, f.agent), name: f.name }));
}

export function changeLayout(s: LayoutState, b: Input): LayoutState {
  const { action, width, delta, groupedProjects, collapsed } = b;
  const fraction = () => typeof delta === 'number' && Math.abs(delta) <= 1 ? delta : invalid();
  if (action === 'reset') return initial();
  if (action === 'equalize') return equalizeCols(s);
  if (action === 'sidebar') {
    if (width !== undefined && (typeof width !== 'number' || width < 180 || width > 600)) invalid();
    if (b.open !== undefined && typeof b.open !== 'boolean') invalid();
    return { ...s, sidebarOpen: b.open ?? s.sidebarOpen, sidebarWidth: width ?? s.sidebarWidth };
  }
  if (action === 'workspace') {
    const key = b.projectKey;
    if (typeof key !== 'string' || typeof b.open !== 'boolean' || !workspaceProjects().some(p => p.projectKey === key)) invalid();
    return setWorkspaceOpen(s, key, b.open);
  }
  if (action === 'groups') {
    const keys = (value: unknown): value is string[] => Array.isArray(value) && value.every(x => typeof x === 'string');
    if (groupedProjects !== undefined && !keys(groupedProjects)) invalid();
    if (collapsed !== undefined && !keys(collapsed)) invalid();
    return { ...s, groupedProjects: groupedProjects ?? s.groupedProjects, collapsed: collapsed ?? s.collapsed };
  }
  if (action === 'resizeColumn' && typeof b.index === 'number' && Number.isInteger(b.index) && b.index > 0 && b.index < s.custom.length)
    return resizeColumns(s, b.index - 1, fraction());
  const p = pane(s, b.pane);
  const col = s.custom.find(c => c.rows.some(r => r.paneId === p.id))!;
  switch (action) {
    case 'focus': return { ...s, focused: p.id, previewFocus: null };
    case 'lock': return togglePaneLock(s, p.id);
    case 'close': return !p.locked ? closePane(s, p.id) : invalid();
    case 'closeOthers': return closeOtherPanes(s, p.id);
    case 'closeViewer': return p.view ? closeViewer(s, p.id) : invalid();
    case 'preview': return p.view && typeof width === 'number' && width > 0 && width < 1 ? resizePreview(s, p.id, width) : invalid();
    case 'equalizeRows': return equalizeRows(s, col.id);
    case 'resizeRow': {
      const i = col.rows.findIndex(r => r.paneId === p.id);
      if (i < 0 || i + 1 >= col.rows.length) invalid();
      return { ...s, custom: s.custom.map(c => c === col ? { ...c, rows: resizeWeights(c.rows, i, fraction()) } : c) };
    }
    case 'move': {
      const other = pane(s, b.other);
      const z = b.zone;
      if (other === p || (z !== 'left' && z !== 'right' && z !== 'top' && z !== 'bottom')) invalid();
      return movePane(s, p.id, other.id, z);
    }
    default: return invalid();
  }
}

export function deviceState(operation: string, archivedOpen: boolean) {
  const l = screen?.layout;
  const layout = l && { panes: l.panes.map(({ sessionId, locked, view }, i) =>
    ({ pane: i + 1, sessionId, locked: !!locked, preview: !!view })), sidebarOpen: l.sidebarOpen,
    sidebarWidth: l.sidebarWidth, groupedProjects: l.groupedProjects, collapsed: l.collapsed,
    workspaces: workspaceProjects().map(p => ({ ...p, open: workspaceOpen(l, p.projectKey) })) };
  const notify = { ...getNotifyPrefs(), permission: systemNotifyState(), push: !!pushEndpoint() };
  if (operation === 'device.read') return { layout, notify, archivedOpen, shortcuts: l && getShortcuts() };
  if (operation === 'device.layout') return layout;
  if (operation === 'device.shortcut') return getShortcuts();
  if (operation === 'device.notify' || operation === 'device.push') return notify;
  if (operation === 'device.archive') return { archivedOpen };
  return null;
}

export async function runDevice(operation: string, b: Input, archive: (open: boolean) => void) {
  const target = screen;
  if (!target) invalid();
  switch (operation) {
    case 'device.read': return;
    case 'device.settings': {
      const tab = b.tab ?? 'general';
      if (tab !== 'general' && tab !== 'projects' && tab !== 'notifications' && tab !== 'connection' && !(tab === 'keys' && target.layout)) invalid();
      return target.settings(tab);
    }
    case 'device.todo': {
      if (!getState().info?.aidb?.links.some(l => l.path === b.path && l.db === b.db)) invalid();
      const q = new URLSearchParams({ path: String(b.path) });
      if (typeof b.agent === 'string') q.set('agent', b.agent);
      if (typeof b.collection === 'string') q.set('coll', b.collection);
      if (typeof b.id === 'string') q.set('id', b.id);
      return openNoticeUrl('#/t/' + encodeURIComponent(String(b.db)) + '?' + q);
    }
    case 'device.open':
      if (typeof b.sessionId !== 'string' || !Object.hasOwn(getState().sessions, b.sessionId)) invalid();
      return openSession(b.sessionId);
    case 'device.archive': return typeof b.open === 'boolean' ? archive(b.open) : invalid();
    case 'device.layout': {
      if (!target.layout || !target.update) invalid();
      const next = changeLayout(target.layout, b);
      return target.update(() => next);
    }
    case 'device.shortcut': {
      if (!target.layout) invalid();
      if (b.reset === true) return resetShortcuts();
      const d = SHORTCUTS.find(x => x.id === b.id);
      if (!d || (b.combo !== null && (typeof b.combo !== 'string' || rejectReason(b.combo)))) invalid();
      if (b.combo && SHORTCUTS.some(x => x.id !== d.id && getShortcuts()[x.id] === b.combo)) invalid();
      setShortcut(d.id, b.combo);
      return;
    }
    case 'device.notify': {
      const { events, inApp, system, rules } = b;
      if (events !== undefined && (!Array.isArray(events) || events.some(x => !NOTICE_KINDS.includes(x)))) invalid();
      if (inApp !== undefined && typeof inApp !== 'boolean' || system !== undefined && typeof system !== 'boolean') invalid();
      if (system === true) await enableSystemNotify();
      return setNotifyPrefs({ ...(events !== undefined && { events: events as NoticeKind[] }),
        ...(typeof system === 'boolean' && { system }), ...(typeof inApp === 'boolean' && { inApp }),
        ...(rules !== undefined && { rules: readRules(rules) }) });
    }
    case 'device.push': {
      const prefs = getNotifyPrefs();
      if (b.action === 'test') return testPush();
      if (b.action === 'enable') {
        if (!('PushManager' in window) || !('serviceWorker' in navigator)) invalid();
        await enablePush(prefs.events, prefs.rules);
      }
      else if (b.action === 'disable') await disablePush();
      else invalid();
      if (await pushState() !== (b.action === 'enable' ? 'on' : 'off')) invalid();
      return;
    }
    default: invalid();
  }
}
