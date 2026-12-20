// ペイン領域全体で候補を1つだけ持つ。通過したペインの dragleave が届かなくても古い候補は残らない。
import { useEffect, useLayoutEffect, useState, type DragEvent, type RefObject } from 'react';
import { canDropSessionAtCenter, dropSession, movePane, paneZoneAt, zoneAt, type DropZone, type LayoutState } from '../lib/layout.ts';
import { expectLanding, expectPaneMove } from './paneMotion.ts';
import { DRAG_TYPE, draggingSessionId } from './Sidebar.tsx';

const PANE_DRAG_TYPE = 'application/x-agentpwa-pane';
// dragover の間は dataTransfer の中身を読めない。
let draggingPane: string | null = null;

export function startPaneDrag(e: DragEvent, id: string) {
  if ((e.target as HTMLElement).closest('button, [role="menu"]')) {
    e.preventDefault();
    return;
  }
  draggingPane = id;
  e.dataTransfer.setData(PANE_DRAG_TYPE, id);
  e.dataTransfer.effectAllowed = 'move';
}

type Candidate = {
  source: string | null; // 一覧からのセッションなら null
  target: string;
  zone: DropZone;
  slide: boolean;
};

/** 動くのは中の section だけ。判定には動かない外枠を使い、同じ場所で候補が往復しないようにする。 */
function hitTest(box: HTMLElement, x: number, y: number, source: string | null, session: string | null, layout: LayoutState): Candidate | null {
  for (const slot of box.querySelectorAll<HTMLElement>('[data-slot]')) {
    const rect = slot.getBoundingClientRect();
    // 1px の区切り線の上でも離せるようにする。
    if (x < rect.left - 0.5 || x > rect.right + 0.5 || y < rect.top - 0.5 || y > rect.bottom + 0.5) continue;
    const target = slot.dataset.slot!;
    if (source === target) return null;
    if (!source) {
      const zone = zoneAt(rect, x, y);
      if (zone === 'center' && !canDropSessionAtCenter(layout, session, target)) return null;
      return { source, target, zone, slide: false };
    }
    const header = slot.querySelector<HTMLElement>('.pane-head, .todo-head, .viewer-head');
    const zone = paneZoneAt(rect, x, y, header?.offsetHeight ?? 0);
    const slide = (zone === 'left' || zone === 'right') && layout.custom.some((c) => c.rows.length === 1 && c.rows[0].paneId === source);
    return { source, target, zone, slide };
  }
  return null;
}

/** 1列ごと移せるときは、保存する前に実際の幅でペインを横へずらす。 */
function previewColumns(box: HTMLElement, drag: Candidate) {
  if (!drag.source) return;
  const cols = Array.from(box.querySelectorAll<HTMLElement>('[data-col]'));
  const index = (id: string) => cols.findIndex((c) => c.querySelector(`[data-slot="${CSS.escape(id)}"]`));
  const from = index(drag.source);
  const target = index(drag.target);
  if (from < 0 || target < 0) return;
  const gap = target + Number(drag.zone === 'right');
  const rects = cols.map((c) => c.getBoundingClientRect());
  const src = rects[from];
  const edge = rects[target][drag.zone === 'right' ? 'right' : 'left'];
  const changed: HTMLElement[] = [];
  cols.forEach((col, i) => {
    let dx = 0;
    if (i === from) dx = edge - (gap > from ? src.right : src.left);
    else if (i > from && i < gap) dx = -src.width - 1;
    else if (i < from && i >= gap) dx = src.width + 1;
    if (!dx) return;
    for (const pane of col.querySelectorAll<HTMLElement>('.pane-section')) {
      pane.style.translate = `${dx}px`;
      changed.push(pane);
    }
  });
  return () => {
    for (const pane of changed) pane.style.removeProperty('translate');
  };
}

export function usePaneDrop(box: RefObject<HTMLDivElement | null>, layout: LayoutState, update: (fn: (s: LayoutState) => LayoutState) => void) {
  const [drag, setDrag] = useState<Candidate | null>(null);
  useEffect(() => {
    const clear = () => {
      draggingPane = null;
      setDrag(null);
    };
    const outside = (e: globalThis.DragEvent) => {
      if (!box.current?.contains(e.target as Node)) setDrag(null);
    };
    document.addEventListener('dragover', outside);
    document.addEventListener('dragend', clear);
    document.addEventListener('drop', clear);
    return () => {
      document.removeEventListener('dragover', outside);
      document.removeEventListener('dragend', clear);
      document.removeEventListener('drop', clear);
    };
  }, [box]);

  useLayoutEffect(() => {
    if (drag?.slide && box.current) return previewColumns(box.current, drag);
  }, [box, drag, layout]);

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    const types = e.dataTransfer.types;
    const source = types.includes(PANE_DRAG_TYPE) ? draggingPane : null;
    if (!source && !types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    const next = hitTest(e.currentTarget, e.clientX, e.clientY, source, draggingSessionId, layout);
    e.dataTransfer.dropEffect = next ? (source ? 'move' : 'copy') : 'none';
    setDrag((prev) => next?.target === prev?.target && next?.zone === prev?.zone &&
      next?.source === prev?.source && next?.slide === prev?.slide ? prev : next);
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) setDrag(null);
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    const source = e.dataTransfer.getData(PANE_DRAG_TYPE) || null;
    const session = e.dataTransfer.getData(DRAG_TYPE);
    if (!source && !session) return;
    e.preventDefault();
    const hit = hitTest(e.currentTarget, e.clientX, e.clientY, source, session, layout);
    setDrag(null);
    if (!hit) return;
    const { target, zone } = hit;
    if (source && zone !== 'center') {
      expectPaneMove(layout, source);
      update((l) => movePane(l, source, target, zone));
    } else if (session) {
      const overlay = e.currentTarget.querySelector('.drop-overlay')?.getBoundingClientRect() ?? null;
      if (zone === 'center') expectLanding(() => target, null);
      else expectLanding((l) => l.panes.find((p) => p.sessionId === session)?.id, overlay);
      update((l) => dropSession(l, session, target, zone));
    }
  }

  // ペインがポインターの下へ動くと、ブラウザが離す直前に対象を選び直す。
  // 次の dragover が届く前でも落とせるよう、dragenter で同じ判定をする。
  return { drag, handlers: { onDragEnter: onDragOver, onDragOver, onDragLeave, onDrop } };
}
