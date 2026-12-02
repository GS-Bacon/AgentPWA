// ペインの並び: 会話の中の Todo の番号から開く、Todo の詳細のペイン（セッションごとに 1 枚）
import { describe, expect, it } from 'vitest';
import { openTodo, openTodoRef, type LayoutState } from '../src/lib/layout.ts';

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
    const s2 = openTodoRef({ ...s1, focused: 'a' }, 's1', 'T-XSJ1', 'aicad');
    expect(s2.panes.filter((x) => x.todoRef)).toEqual([{ id, sessionId: null, todoRef: { sessionId: 's1', id: 'T-XSJ1', db: 'aicad' } }]);
    expect(s2.focused).toBe(id);
  });

  it('別のセッションからは別のペイン。Todo の一覧のペインには触れない', () => {
    let s = openTodo(base(), 'aicad', 'C:\AICAD', 'claude');
    const list = s.panes.find((x) => x.todo)!;
    s = openTodoRef(s, 's1', 'T-1S7Q');
    s = openTodoRef(s, 's2', 'T-XSJ1');
    expect(s.panes.filter((x) => x.todoRef).map((x) => x.todoRef!.sessionId)).toEqual(['s1', 's2']);
    expect(s.panes.find((x) => x.id === list.id)).toEqual(list);
  });
});
