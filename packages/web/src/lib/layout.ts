// iPad / Web のペインの並び。端末ごとに localStorage へ自動保存し、次に開いたときに復元する。
// （名前を付けて保存する「ワークスペース」は MVP では作らない）
import { useEffect, useState } from 'react';
import type { AgentKind } from '@agentpwa/shared';

export interface Pane {
  id: string;
  sessionId: string | null;
  /** 一括で閉じる操作と別の会話への差し替えから守る。個別に閉じる操作は妨げない。 */
  locked?: boolean;
  /** ビュワーのペイン（docs/architecture.md の 5.1）。このときの sessionId は null */
  view?: { sessionId: string; path: string };
  /** aidb の Todo のペイン（docs/architecture.md の 5.2）。db は aidb の DB 名、path は開いたプロジェクトのフォルダ。このときの sessionId は null */
  todo?: { db: string; path: string; agent?: AgentKind };
  /**
   * 会話の中の番号から開いた Todo の詳細のペイン（docs/architecture.md の 5.2「会話の中の番号」）。セッションごとに 1 枚。
   * db は分かっていれば（発言の @ID の DB）。無ければペインが探す。このときの sessionId は null
   */
  todoRef?: { sessionId: string; id: string; db?: string };
}

/** セッションもファイルも表示していないペイン */
export function isEmptyPane(p: Pane): boolean {
  return !p.sessionId && !p.view && !p.todo && !p.todoRef;
}

/** ペインの並び: 列の並び。各列にペインを縦に積む。weight は相対的な大きさ（VS Code のエディターグループに近い形）。 */
export interface CustomCol {
  id: string;
  weight: number;
  rows: { paneId: string; weight: number }[];
}

export interface LayoutState {
  panes: Pane[];
  focused: string | null;
  custom: CustomCol[];
  /** サイドバーを広げて表示するか */
  sidebarOpen: boolean;
  /** 一覧で畳んでいるプロジェクト（projectKey） */
  collapsed: string[];
  /**
   * ペインを閉じたことで自動でフォーカスが移ったペイン。
   * ユーザーがそのペインを触るか、別の操作でフォーカスを決め直すまで、そのペインのセッションを既読にしない。
   */
  passiveFocus?: string | null;
  /**
   * 「新しいタブで開く」で別タブに出して閉じたビュワーのペイン（docs/architecture.md の 5.1）。セッションごとに 1 つ。
   * そのセッションのペインの入力欄の上に「ペインに戻す」を出し、押すと slot の位置に戻す。
   */
  popped?: PoppedView[];
}

/** 別タブに出して閉じたビュワー。slot は閉じる前の位置（near のペインの zone の側に、weight の大きさで戻す） */
export interface PoppedView {
  sessionId: string;
  path: string;
  slot?: { near: string; zone: Exclude<DropZone, 'center'>; weight: number };
}

/** 覚えておく「戻す」の数の上限（古いものから捨てる） */
const POPPED_MAX = 20;

const KEY = 'agentpwa.layout.v1';

let counter = 0;
export function newId(prefix = 'p'): string {
  return `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;
}

function initial(): LayoutState {
  const p: Pane = { id: newId(), sessionId: null };
  const wide = typeof window !== 'undefined' && window.innerWidth >= 1100;
  return {
    panes: [p],
    focused: p.id,
    custom: [{ id: newId('c'), weight: 1, rows: [{ paneId: p.id, weight: 1 }] }],
    sidebarOpen: wide,
    collapsed: [],
  };
}

function load(): LayoutState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      // 以前の保存データにある mode（1列・2列…の切り替え）は使わない
      const { mode: _mode, ...s } = JSON.parse(raw) as LayoutState & { mode?: unknown };
      if (Array.isArray(s.panes) && s.panes.length > 0) return syncCustom({ ...s, collapsed: Array.isArray(s.collapsed) ? s.collapsed : [] });
    }
  } catch {
    /* 読めなければ初期状態 */
  }
  return initial();
}

/** custom の木を panes に合わせる（無いペインは右に列を足し、消えたペインは取り除く）。 */
export function syncCustom(s: LayoutState): LayoutState {
  const ids = new Set(s.panes.map((p) => p.id));
  let custom = (s.custom ?? [])
    .map((c) => ({ ...c, rows: c.rows.filter((r) => ids.has(r.paneId)) }))
    .filter((c) => c.rows.length > 0);
  const placed = new Set(custom.flatMap((c) => c.rows.map((r) => r.paneId)));
  for (const p of s.panes) {
    if (!placed.has(p.id)) custom = [...custom, { id: newId('c'), weight: avgWeight(custom), rows: [{ paneId: p.id, weight: 1 }] }];
  }
  // panes を見た目の順（列を左から、列の中は上から）に並べる。ペインの番号と Alt+1〜9 がこの順になる
  const order = new Map(custom.flatMap((c) => c.rows.map((r) => r.paneId)).map((id, i) => [id, i]));
  const panes = [...s.panes].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const focused = s.focused && ids.has(s.focused) ? s.focused : panes[0]?.id ?? null;
  return { ...s, panes, custom, focused };
}

export function useLayout(): [LayoutState, (fn: (s: LayoutState) => LayoutState) => void] {
  const [state, setState] = useState<LayoutState>(load);
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      /* 保存できなくても動作は続ける */
    }
  }, [state]);
  return [state, (fn) => setState((s) => syncCustom(settlePassiveFocus(s, fn(s))))];
}

/**
 * 自動で移ったフォーカス（passiveFocus）を、フォーカスに関わる操作が来たら外す。
 * 幅の調整・一覧の開閉・プロジェクトの畳み・ペインを閉じる操作では外さない。
 */
export function settlePassiveFocus(prev: LayoutState, next: LayoutState): LayoutState {
  if (!next.passiveFocus) return next;
  if (next.focused !== next.passiveFocus) return { ...next, passiveFocus: null };
  if (next.passiveFocus !== prev.passiveFocus || next === prev) return next;
  const layoutOnly = next.custom !== prev.custom || next.sidebarOpen !== prev.sidebarOpen || next.collapsed !== prev.collapsed;
  const closing = next.panes.length < prev.panes.length;
  return layoutOnly || closing ? next : { ...next, passiveFocus: null };
}

export function resetLayout(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* noop */
  }
}

// ---- 操作（純粋関数） ----

export function addPane(s: LayoutState, sessionId: string | null = null): LayoutState {
  const p: Pane = { id: newId(), sessionId };
  return { ...s, panes: [...s.panes, p], focused: p.id };
}

export function closePane(s: LayoutState, paneId: string): LayoutState {
  let panes = s.panes.filter((p) => p.id !== paneId);
  if (panes.length === 0) panes = [{ id: newId(), sessionId: null }];
  if (s.focused !== paneId) return { ...s, panes };
  // 閉じたペインの隣へフォーカスを移すが、ユーザーが選んだわけではないので、そのセッションはまだ既読にしない
  const focused = panes[Math.max(0, s.panes.findIndex((p) => p.id === paneId) - 1)]?.id ?? panes[0].id;
  return { ...s, panes, focused, passiveFocus: focused };
}

export function togglePaneLock(s: LayoutState, paneId: string): LayoutState {
  return { ...s, panes: s.panes.map((p) => p.id === paneId && !isEmptyPane(p) ? { ...p, locked: !p.locked } : p) };
}

/** 操作したペインとロック済みのペインを残す。空いた列・行は通常の閉じる操作と同じく syncCustom で詰める。 */
export function closeOtherPanes(s: LayoutState, paneId: string): LayoutState {
  if (!s.panes.some((p) => p.id === paneId)) return s;
  const panes = s.panes.filter((p) => p.id === paneId || p.locked);
  return { ...s, panes, focused: paneId, passiveFocus: null };
}

export function setPaneSession(s: LayoutState, paneId: string, sessionId: string | null): LayoutState {
  if (s.panes.find((p) => p.id === paneId)?.locked) return s;
  return { ...s, panes: s.panes.map((p) => (p.id === paneId ? { id: p.id, sessionId } : p)), focused: paneId };
}

/**
 * セッションを開く（一覧・次の未読へ・通知）: 既にどこかのペインにあればそこへ移る。
 * なければ新しいペインで開く（フォーカス中のペインの右に足す）。フォーカス中のペインが空なら、そこに表示する。
 */
export function openSessionInNewPane(s: LayoutState, sessionId: string): LayoutState {
  const existing = s.panes.find((p) => p.sessionId === sessionId);
  if (existing) return { ...s, focused: existing.id };
  const target = s.panes.find((p) => p.id === s.focused);
  if (target && isEmptyPane(target)) return setPaneSession(s, target.id, sessionId);
  const p: Pane = { id: newId(), sessionId };
  const custom = target ? insertAt(s.custom, p.id, target.id, 'right') : s.custom;
  return { ...s, panes: [...s.panes, p], custom, focused: p.id };
}

/** 境界をドラッグしたときの重み調整（i と i+1 の間） */
export function resizeWeights<T extends { weight: number }>(items: T[], i: number, deltaFrac: number): T[] {
  const a = items[i];
  const b = items[i + 1];
  if (!a || !b) return items;
  const total = a.weight + b.weight;
  const sum = items.reduce((n, x) => n + x.weight, 0);
  const d = deltaFrac * sum;
  const min = total * 0.12;
  const na = Math.min(total - min, Math.max(min, a.weight + d));
  const out = [...items];
  out[i] = { ...a, weight: na };
  out[i + 1] = { ...b, weight: total - na };
  return out;
}

/**
 * ファイルをビュワーのペインで開く。同じセッションのビュワーのペインがあれば中身を差し替える（ペインを増やし続けない）。
 * なければ、そのセッションのペインの右に列を足して置く。フォーカスはビュワーに移す。
 */
export function openViewer(s0: LayoutState, sessionId: string, path: string): LayoutState {
  // ペインに出すので、別タブに出した印（「ペインに戻す」）は要らなくなる
  const s = dismissPopped(s0, sessionId);
  const existing = s.panes.find((p) => p.view?.sessionId === sessionId);
  if (existing) {
    return { ...s, panes: s.panes.map((p) => (p.id === existing.id ? { ...p, view: { sessionId, path } } : p)), focused: existing.id };
  }
  const p: Pane = { id: newId(), sessionId: null, view: { sessionId, path } };
  const src = s.panes.find((x) => x.sessionId === sessionId);
  const custom = src ? insertAt(s.custom, p.id, src.id, 'right') : s.custom;
  return { ...s, panes: [...s.panes, p], custom, focused: p.id };
}

/**
 * ビュワーのペインを別タブに出したので閉じる。閉じる前の位置を覚え、そのセッションに「ペインに戻す」を出す。
 * 位置は、同じ列にほかのペインがあれば上（無ければ下）のペイン、列に 1 枚だけなら左（無ければ右）の列を基準にする。
 */
export function popOutViewer(s: LayoutState, paneId: string): LayoutState {
  const pane = s.panes.find((p) => p.id === paneId);
  if (!pane?.view) return s;
  let slot: PoppedView['slot'];
  const ci = s.custom.findIndex((c) => c.rows.some((r) => r.paneId === paneId));
  const col = s.custom[ci];
  if (col) {
    const ri = col.rows.findIndex((r) => r.paneId === paneId);
    if (col.rows.length > 1) {
      const up = col.rows[ri - 1];
      slot = up ? { near: up.paneId, zone: 'bottom', weight: col.rows[ri].weight } : { near: col.rows[ri + 1].paneId, zone: 'top', weight: col.rows[ri].weight };
    } else {
      const left = s.custom[ci - 1];
      const right = s.custom[ci + 1];
      if (left) slot = { near: left.rows[0].paneId, zone: 'right', weight: col.weight };
      else if (right) slot = { near: right.rows[0].paneId, zone: 'left', weight: col.weight };
    }
  }
  const { sessionId, path } = pane.view;
  const closed = closePane(s, paneId);
  const popped = [...(s.popped ?? []).filter((x) => x.sessionId !== sessionId), { sessionId, path, slot }].slice(-POPPED_MAX);
  return { ...closed, popped };
}

/** 別タブに出したビュワーを、閉じる前の位置に戻す（基準のペインが無くなっていれば、そのセッションのペインの右に置く） */
export function restorePopped(s: LayoutState, sessionId: string): LayoutState {
  const entry = s.popped?.find((x) => x.sessionId === sessionId);
  if (!entry) return s;
  const slot = entry.slot && s.panes.some((p) => p.id === entry.slot?.near) ? entry.slot : undefined;
  if (!slot || s.panes.some((p) => p.view?.sessionId === sessionId)) return openViewer(s, sessionId, entry.path);
  const p: Pane = { id: newId(), sessionId: null, view: { sessionId, path: entry.path } };
  const custom = insertAt(s.custom, p.id, slot.near, slot.zone).map((c) =>
    slot.zone === 'left' || slot.zone === 'right'
      ? c.rows.length === 1 && c.rows[0].paneId === p.id ? { ...c, weight: slot.weight } : c
      : { ...c, rows: c.rows.map((r) => (r.paneId === p.id ? { ...r, weight: slot.weight } : r)) },
  );
  return { ...dismissPopped(s, sessionId), panes: [...s.panes, p], custom, focused: p.id };
}

/** 「ペインに戻す」を消す（ペインには戻さない） */
export function dismissPopped(s: LayoutState, sessionId: string): LayoutState {
  if (!s.popped?.some((x) => x.sessionId === sessionId)) return s;
  return { ...s, popped: s.popped.filter((x) => x.sessionId !== sessionId) };
}

/**
 * aidb の Todo をペインで開く。同じ DB の Todo のペインがあれば、そこへ移る（同じ DB を2枚出さない）。
 * なければ、フォーカス中のペインが空ならそこに、そうでなければその右に列を足して置く。
 */
export function openTodo(s: LayoutState, db: string, path: string, agent?: AgentKind): LayoutState {
  const existing = s.panes.find((p) => p.todo?.db === db);
  if (existing) return { ...s, focused: existing.id };
  const target = s.panes.find((p) => p.id === s.focused);
  if (target && isEmptyPane(target)) {
    return { ...s, panes: s.panes.map((p) => (p.id === target.id ? { id: p.id, sessionId: null, todo: { db, path, agent } } : p)), focused: target.id };
  }
  const p: Pane = { id: newId(), sessionId: null, todo: { db, path, agent } };
  const custom = target ? insertAt(s.custom, p.id, target.id, 'right') : s.custom;
  return { ...s, panes: [...s.panes, p], custom, focused: p.id };
}

/**
 * 会話の中の Todo の番号を、そのセッションの Todo の詳細のペインで開く。
 * そのセッションから開いた詳細のペインがあれば中身を替える（ペインを増やさない。ほかの Todo のペインには触れない）。
 * なければ、そのセッションのペインの右に列を足して置く。フォーカスはそのペインに移す。
 */
export function openTodoRef(s: LayoutState, sessionId: string, id: string, db?: string): LayoutState {
  const existing = s.panes.find((p) => p.todoRef?.sessionId === sessionId);
  if (existing) {
    return { ...s, panes: s.panes.map((p) => (p.id === existing.id ? { ...p, todoRef: { sessionId, id, db } } : p)), focused: existing.id };
  }
  const p: Pane = { id: newId(), sessionId: null, todoRef: { sessionId, id, db } };
  const src = s.panes.find((x) => x.sessionId === sessionId);
  const custom = src ? insertAt(s.custom, p.id, src.id, 'right') : s.custom;
  return { ...s, panes: [...s.panes, p], custom, focused: p.id };
}

// ---- ドラッグ＆ドロップ ----

/** 一覧からのドロップは中央なら表示、端なら分割。ペインの移動では中央も左右に振り分ける。 */
export type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';

/** ペインの中の位置から、ドロップ先を決める（端から 25% の範囲を端とみなす） */
export function zoneAt(rect: { left: number; top: number; width: number; height: number }, x: number, y: number): DropZone {
  const fx = (x - rect.left) / Math.max(1, rect.width);
  const fy = (y - rect.top) / Math.max(1, rect.height);
  const d = Math.min(fx, 1 - fx, fy, 1 - fy);
  if (d >= 0.25) return 'center';
  if (d === fx) return 'left';
  if (d === 1 - fx) return 'right';
  return d === fy ? 'top' : 'bottom';
}

/** 見出しどうしを横にたどれるように、上分割は見出しの下で受け付ける。 */
export function paneZoneAt(rect: { left: number; top: number; width: number; height: number }, x: number, y: number, headerHeight: number): Exclude<DropZone, 'center'> {
  // 高さが小さい段でも、見出しの下に上分割の領域を残す。
  const top = rect.top + headerHeight;
  if (y >= top) {
    const zone = zoneAt({ left: rect.left, width: rect.width, top, height: rect.height - headerHeight }, x, y);
    if (zone === 'top' || zone === 'bottom') return zone;
  }
  return x < rect.left + rect.width / 2 ? 'left' : 'right';
}

/** 木からペインを外す（空いた列は消す） */
function detach(custom: CustomCol[], paneId: string): CustomCol[] {
  return custom
    .map((c) => {
      const rows = c.rows.filter((r) => r.paneId !== paneId);
      // 1枚だけ残った列は、高さの重みを 1 に戻す（次に上下に分けたとき半分ずつになるように）
      return { ...c, rows: rows.length === 1 ? [{ ...rows[0], weight: 1 }] : rows };
    })
    .filter((c) => c.rows.length > 0);
}

/** 重みの平均（足すペインを、ほかと同じ大きさにするため） */
function avgWeight(items: { weight: number }[]): number {
  return items.length ? items.reduce((n, x) => n + x.weight, 0) / items.length : 1;
}

/**
 * 木の中で、target の上下左右にペインを入れる。
 * 足すペインは、その並びの平均の大きさにする（隣を半分にしない）。こうすると、ペインを外したり戻したりしても大きさが崩れない。
 */
function insertAt(custom: CustomCol[], paneId: string, targetId: string, zone: Exclude<DropZone, 'center'>): CustomCol[] {
  const ci = custom.findIndex((c) => c.rows.some((r) => r.paneId === targetId));
  if (ci < 0) return [...custom, { id: newId('c'), weight: avgWeight(custom), rows: [{ paneId, weight: 1 }] }];
  const out = [...custom];
  const col = out[ci];
  if (zone === 'left' || zone === 'right') {
    out.splice(zone === 'left' ? ci : ci + 1, 0, { id: newId('c'), weight: avgWeight(custom), rows: [{ paneId, weight: 1 }] });
    return out;
  }
  const ri = col.rows.findIndex((r) => r.paneId === targetId);
  const rows = [...col.rows];
  rows.splice(zone === 'top' ? ri : ri + 1, 0, { paneId, weight: avgWeight(col.rows) });
  out[ci] = { ...col, rows };
  return out;
}

/** 間にあるペインの順序を保って差し込む。列・行をそのまま動かせるときはキーと大きさも保つ。 */
export function movePane(s: LayoutState, paneId: string, targetId: string, zone: Exclude<DropZone, 'center'>): LayoutState {
  if (paneId === targetId || !s.panes.some((p) => p.id === paneId) || !s.panes.some((p) => p.id === targetId)) return s;
  const source = s.custom.find((c) => c.rows.some((r) => r.paneId === paneId));
  const target = s.custom.find((c) => c.rows.some((r) => r.paneId === targetId));
  if (!source || !target) return s;
  if ((zone === 'left' || zone === 'right') && source.rows.length === 1) {
    const custom = s.custom.filter((c) => c !== source);
    custom.splice(custom.indexOf(target) + Number(zone === 'right'), 0, source);
    return { ...s, custom, focused: paneId };
  }
  if ((zone === 'top' || zone === 'bottom') && source === target) {
    const rows = source.rows.filter((r) => r.paneId !== paneId);
    rows.splice(rows.findIndex((r) => r.paneId === targetId) + Number(zone === 'bottom'), 0, source.rows.find((r) => r.paneId === paneId)!);
    return { ...s, custom: s.custom.map((c) => c === source ? { ...c, rows } : c), focused: paneId };
  }
  return { ...s, custom: insertAt(detach(s.custom, paneId), paneId, targetId, zone), focused: paneId };
}

/** 中央へのドロップは移動元も空にするので、両方のロックを確認する。プレビューと実際のドロップで共用。 */
export function canDropSessionAtCenter(s: LayoutState, sessionId: string | null, targetId: string): boolean {
  const target = s.panes.find((p) => p.id === targetId);
  return !!target && !target.locked && (!sessionId || !s.panes.some((p) => p.sessionId === sessionId && p.locked));
}

/**
 * 一覧からセッションをペインへ落とす。中央ならそのペインに表示し（別のペインに出ていたら、そちらは空にする）、
 * 端なら、そのセッションのペインをその位置に置く（すでに別のペインに出ていれば、そのペインを動かす）。
 */
export function dropSession(s: LayoutState, sessionId: string, targetId: string, zone: DropZone): LayoutState {
  const existing = s.panes.find((p) => p.sessionId === sessionId);
  if (zone === 'center') {
    if (!canDropSessionAtCenter(s, sessionId, targetId)) return s;
    if (existing?.id === targetId) return { ...s, focused: targetId };
    const cleared = { ...s, panes: s.panes.map((p) => (p.sessionId === sessionId ? { ...p, sessionId: null } : p)) };
    return setPaneSession(cleared, targetId, sessionId);
  }
  if (existing) return movePane(s, existing.id, targetId, zone);
  const p: Pane = { id: newId(), sessionId };
  return { ...s, panes: [...s.panes, p], custom: insertAt(s.custom, p.id, targetId, zone), focused: p.id };
}

/** フォーカスを番号順で前（-1）・後（+1）のペインへ移す。端からは反対の端へ回る */
export function focusPaneStep(s: LayoutState, dir: -1 | 1): LayoutState {
  const n = s.panes.length;
  if (n === 0) return s;
  const i = s.panes.findIndex((p) => p.id === s.focused);
  const next = s.panes[i < 0 ? 0 : (i + dir + n) % n];
  return { ...s, focused: next.id };
}

/** フォーカス中のペインを、番号順で前（-1）・後（+1）のペインと入れ替える（端では動かさない） */
export function movePaneStep(s: LayoutState, dir: -1 | 1): LayoutState {
  const i = s.panes.findIndex((p) => p.id === s.focused);
  const target = i < 0 ? undefined : s.panes[i + dir];
  if (!target) return s;
  const id = s.panes[i].id;
  const col = s.custom.find((c) => c.rows.some((r) => r.paneId === id));
  const other = s.custom.find((c) => c.rows.some((r) => r.paneId === target.id));
  if (col?.rows.length === 1 && other?.rows.length === 1) return movePane(s, id, target.id, dir < 0 ? 'left' : 'right');
  // 段組みの境界を越えるときも、番号が隣の枠へちょうど1つ動かす。
  const swap = (p: string) => p === id ? target.id : p === target.id ? id : p;
  return { ...s, custom: s.custom.map((c) => ({ ...c, rows: c.rows.map((r) => ({ ...r, paneId: swap(r.paneId) })) })) };
}

/** 列の幅をそろえる（列の境界のダブルクリック） */
export function equalizeCols(s: LayoutState): LayoutState {
  return { ...s, custom: s.custom.map((c) => ({ ...c, weight: 1 })) };
}

/** 列の中のペインの高さをそろえる（行の境界のダブルクリック） */
export function equalizeRows(s: LayoutState, colId: string): LayoutState {
  return { ...s, custom: s.custom.map((c) => (c.id === colId ? { ...c, rows: c.rows.map((r) => ({ ...r, weight: 1 })) } : c)) };
}
