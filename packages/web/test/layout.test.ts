// ペインの並び: 会話の中の Todo の番号から開く、Todo の詳細のペイン（セッションごとに 1 枚）
import { describe, expect, it } from 'vitest';
import { dismissPopped, movePane, syncCustom, openTodo, openTodoRef, openViewer, popOutViewer, restorePopped, type LayoutState } from '../src/lib/layout.ts';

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
