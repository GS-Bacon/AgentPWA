// iPad・Web のペインの並びと操作
import { describe, expect, it } from 'vitest';
import {
  closeOtherPanes, closePane, dismissPopped, dropSession, movePane, paneZoneAt, openSessionInNewPane, openTodo, openTodoRef,
  openViewer, popOutViewer, restorePopped, setPaneSession, syncCustom, togglePaneLock, type LayoutState,
} from '../src/lib/layout.ts';

function base(): LayoutState {
  return {
    panes: [
      { id: 'a', sessionId: 's1' },
      { id: 'b', sessionId: 's2' },
    ],
    focused: 'a',
    custom: [
      { id: 'c1', weight: 1, rows: [{ paneId: 'a', weight: 1 }] },
      { id: 'c2', weight: 1, rows: [{ paneId: 'b', weight: 1 }] },
    ],
    sidebarOpen: true,
    collapsed: [],
  };
}

describe('ペインの差し込み', () => {
  it('見出しと中央は左右で振り分け、本文の上下は分割する', () => {
    const rect = { left: 100, top: 40, width: 300, height: 700 };
    const at = (x: number, y: number) => paneZoneAt(rect, x, y, 32);
    expect(at(230, 50)).toBe('left');
    expect(at(270, 50)).toBe('right');
    expect(at(230, 380)).toBe('left');
    expect(at(270, 380)).toBe('right');
    expect(at(250, 90)).toBe('top');
    expect(at(250, 710)).toBe('bottom');
    expect(paneZoneAt({ ...rect, height: 120 }, 250, 80, 32)).toBe('top');
  });

  it('左右どちらからでも間に挿入し、列幅、ロック、フォーカスを保つ', () => {
    const s = syncCustom(openSessionInNewPane(openSessionInNewPane({ ...base(), focused: 'b' }, 's3'), 's4'));
    const [a, b, c, d] = s.panes.map((p) => p.id);
    s.custom[0].weight = 1.7;
    const start = togglePaneLock(s, a);
    const next = syncCustom(movePane(start, a, d, 'left'));
    expect(next.panes.map((p) => p.id)).toEqual([b, c, a, d]);
    expect(next.custom[2]).toEqual(start.custom[0]);
    expect(next.panes[2]).toMatchObject({ locked: true, sessionId: 's1' });
    expect(next.focused).toBe(a);
    expect(syncCustom(movePane(start, a, c, 'right'))).toEqual(next);
    expect(syncCustom(movePane(next, d, b, 'right')).panes.map((p) => p.id)).toEqual([b, d, c, a]);
    expect(syncCustom(movePane(next, a, d, 'left'))).toEqual(next);
    expect(movePane(next, a, a, 'right')).toBe(next);
  });

  it('同じ列では高さを保ち、別の列に出すときは掴んだ段だけを動かす', () => {
    const s = syncCustom(openSessionInNewPane({ ...base(), focused: 'b' }, 's3'));
    const c = s.panes[2].id;
    const stacked = syncCustom(movePane(s, 'a', 'b', 'top'));
    stacked.custom[0].rows[0].weight = 2;
    const next = syncCustom(movePane(stacked, 'a', 'b', 'bottom'));
    expect(next.custom[0].rows).toEqual([{ paneId: 'b', weight: 1 }, { paneId: 'a', weight: 2 }]);
    expect(syncCustom(movePane(next, 'a', c, 'right')).panes.map((p) => p.id)).toEqual(['b', c, 'a']);
  });
});

describe('ほかのペインを閉じる・ロック', () => {
  it('操作したペインとロックしたビュワーを残し、空いた行と列を詰める', () => {
    let s = openViewer(base(), 's1', 'note.md');
    const viewer = s.focused!;
    s = movePane(s, viewer, 'a', 'bottom');
    s = openTodo(s, 'tasks', '/work');
    s = syncCustom(JSON.parse(JSON.stringify(togglePaneLock(s, viewer))));
    const next = syncCustom(closeOtherPanes(s, 'b'));
    expect(next.panes.map((p) => p.id)).toEqual([viewer, 'b']);
    expect(next.panes[0]).toMatchObject({ locked: true, view: { path: 'note.md' } });
    expect(next.custom.map((c) => c.rows.map((r) => r.paneId))).toEqual([[viewer], ['b']]);
    expect(next.focused).toBe('b');
    expect(closeOtherPanes(togglePaneLock(next, viewer), 'b').panes).toEqual([base().panes[1]]);
  });

  it('ロックした会話は上書きも取り外しもされず、中央へのドロップで移動元も消えない', () => {
    const s = togglePaneLock(base(), 'a');
    expect(setPaneSession(s, 'a', null)).toBe(s);
    expect(dropSession(s, 's3', 'a', 'center')).toBe(s);
    expect(dropSession(s, 's2', 'a', 'center')).toBe(s);
    expect(dropSession(s, 's1', 'b', 'center')).toBe(s);
    expect(dropSession(togglePaneLock(s, 'a'), 's2', 'a', 'center').panes.map((p) => p.sessionId)).toEqual(['s2', null]);
    expect(closePane(s, 'a').panes).toEqual([base().panes[1]]);
  });

  it('整理した後も新規の会話は隣に開き、既存の会話を選ぶと元のペインに移る', () => {
    const s = syncCustom(closeOtherPanes(togglePaneLock(base(), 'a'), 'a'));
    const next = syncCustom(openSessionInNewPane(s, 's3'));
    expect(next.panes.map((p) => p.sessionId)).toEqual(['s1', 's3']);
    expect(next.focused).toBe(next.panes[1].id);
    expect(openSessionInNewPane(next, 's1')).toMatchObject({ focused: 'a', panes: next.panes });
    expect(dropSession(s, 's3', 'a', 'right').panes).toHaveLength(2);
    expect(closeOtherPanes(s, 'missing')).toBe(s);
  });
});

describe('openTodoRef', () => {
  it('はじめはセッションのペインの右に置き、フォーカスを移す', () => {
    const s = openTodoRef(base(), 's1', 'T-1S7Q');
    const p = s.panes.find((x) => x.todoRef)!;
    expect(p.todoRef).toEqual({ sessionId: 's1', id: 'T-1S7Q', db: undefined });
    expect(s.focused).toBe(p.id);
    expect(s.custom.map((c) => c.rows[0].paneId)).toEqual(['a', p.id, 'b']);
  });

  it('同じセッションで別の番号を押すと、同じペインの中身を替える', () => {
    const s1 = openTodoRef(base(), 's1', 'T-1S7Q');
    const id = s1.panes.find((x) => x.todoRef)!.id;
    const s2 = openTodoRef({ ...s1, focused: 'a' }, 's1', 'T-XSJ1', 'demo');
    expect(s2.panes.filter((x) => x.todoRef)).toEqual([{ id, sessionId: null, todoRef: { sessionId: 's1', id: 'T-XSJ1', db: 'demo' } }]);
    expect(s2.focused).toBe(id);
  });

  it('別のセッションからは別のペイン。Todo の一覧のペインには触れない', () => {
    let s = openTodo(base(), 'demo', 'C:\DEMO', 'claude');
    const list = s.panes.find((x) => x.todo)!;
    s = openTodoRef(s, 's1', 'T-1S7Q');
    s = openTodoRef(s, 's2', 'T-XSJ1');
    expect(s.panes.filter((x) => x.todoRef).map((x) => x.todoRef!.sessionId)).toEqual(['s1', 's2']);
    expect(s.panes.find((x) => x.id === list.id)).toEqual(list);
  });
});

describe('popOutViewer / restorePopped', () => {
  it('別タブに出すとビュワーのペインを閉じ、「戻す」を覚える。戻すと同じ位置・大きさに戻る', () => {
    let s = openViewer(base(), 's1', 'views/a.html');
    const id = s.panes.find((x) => x.view)!.id;
    s = { ...s, custom: s.custom.map((c) => (c.rows[0].paneId === id ? { ...c, weight: 1.6 } : c)) };
    const out = syncCustom(popOutViewer(s, id));
    expect(out.panes.some((x) => x.view)).toBe(false);
    expect(out.popped).toEqual([{ sessionId: 's1', path: 'views/a.html', slot: { near: 'a', zone: 'right', weight: 1.6 } }]);
    const back = restorePopped(out, 's1');
    const v = back.panes.find((x) => x.view)!;
    expect(v.view).toEqual({ sessionId: 's1', path: 'views/a.html' });
    expect(back.custom.map((c) => [c.rows[0].paneId, c.weight])).toEqual([['a', 1], [v.id, 1.6], ['b', 1]]);
    expect(back.popped).toEqual([]);
    expect(back.focused).toBe(v.id);
  });

  it('同じ列に積んだビュワーは、上のペインの下に戻る', () => {
    let s = openViewer(base(), 's1', 'a.png');
    const id = s.panes.find((x) => x.view)!.id;
    s = movePane(s, id, 'a', 'bottom');
    const out = syncCustom(popOutViewer(s, id));
    expect(out.popped?.[0].slot).toMatchObject({ near: 'a', zone: 'bottom' });
    const back = restorePopped(out, 's1');
    const v = back.panes.find((x) => x.view)!;
    expect(back.custom[0].rows.map((r) => r.paneId)).toEqual(['a', v.id]);
  });

  it('基準のペインが無くなっていたら、セッションのペインの右に戻す', () => {
    let s = openViewer(base(), 's2', 'https://example.com/x');
    const id = s.panes.find((x) => x.view)!.id;
    s = syncCustom(popOutViewer(s, id));
    s = { ...s, panes: s.panes.filter((x) => x.id !== 'b') };
    s = { ...s, panes: [...s.panes, { id: 'z', sessionId: 's2' }], custom: [...s.custom.filter((c) => c.rows[0].paneId !== 'b'), { id: 'cz', weight: 1, rows: [{ paneId: 'z', weight: 1 }] }] };
    const back = restorePopped(s, 's2');
    const v = back.panes.find((x) => x.view)!;
    expect(back.custom.map((c) => c.rows[0].paneId)).toEqual(['a', 'z', v.id]);
  });

  it('同じセッションのファイルをビュワーで開くと「戻す」は消える。消すだけもできる', () => {
    let s = openViewer(base(), 's1', 'a.md');
    s = popOutViewer(s, s.panes.find((x) => x.view)!.id);
    expect(openViewer(s, 's1', 'b.md').popped).toEqual([]);
    expect(dismissPopped(s, 's1').popped).toEqual([]);
    expect(dismissPopped(s, 's2')).toBe(s);
  });
});
