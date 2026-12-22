// iPad・Web のペインの並びと操作
import { describe, expect, it } from 'vitest';
import {
  closeOtherPanes, closePane, dismissPopped, dropSession, movePane, paneZoneAt, openSessionInNewPane, openTodo, openTodoRef, selectSidebarSession,
  closeViewer, columnSpans, resizeColumns, resizePreview, restoreLayout, openViewer, popOutViewer, restorePopped, setPaneSession, syncCustom, togglePaneLock, type LayoutState,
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
  it('ロックした組も選択した組もプレビューごと残す', () => {
    const s = openTodo(togglePaneLock(openViewer(base(), 's1', 'note.md'), 'a'), 'tasks', '/work');
    const next = restoreLayout(JSON.parse(JSON.stringify(closeOtherPanes(s, 'b'))));
    expect(next.panes.map((p) => p.id)).toEqual(['a', 'b']);
    expect(next.panes[0]).toMatchObject({ locked: true, sessionId: 's1', view: { path: 'note.md' } });
    expect(next.focused).toBe('b');
    expect(closeOtherPanes(togglePaneLock(next, 'a'), 'b').panes).toEqual([base().panes[1]]);
    expect(closeOtherPanes(next, 'a').panes[0].view?.path).toBe('note.md');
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

  it('整理した後も新規・既存とも右端に開く', () => {
    const s = syncCustom(closeOtherPanes(togglePaneLock(base(), 'a'), 'a'));
    const next = syncCustom(openSessionInNewPane(s, 's3'));
    expect(next.panes.map((p) => p.sessionId)).toEqual(['s1', 's3']);
    expect(next.focused).toBe(next.panes[1].id);
    expect(syncCustom(openSessionInNewPane(next, 's1'))).toMatchObject({ focused: 'a', panes: [next.panes[1], next.panes[0]] });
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

describe('共通ヘッダーのプレビュー', () => {
  it('親の位置と他の列はそのままで、右側の内容だけを更新する', () => {
    const opened = openViewer(base(), 's1', 'a.html');
    expect(opened.custom).toEqual(base().custom);
    expect(columnSpans(opened)).toEqual([2, 1]);
    expect(opened.previewFocus).toBe('a');
    const again = openViewer(opened, 's1', 'a.html');
    expect(again.panes[0].view?.revision).not.toBe(opened.panes[0].view?.revision);
    const both = openViewer(again, 's2', 'b.html');
    const changed = openViewer(both, 's1', 'c.html');
    expect(changed.panes.map((p) => p.view?.path)).toEqual(['c.html', 'b.html']);
    const closed = closeViewer(changed, 'a');
    expect(closed.panes[0].sessionId).toBe('s1');
    expect(closed.previewFocus).toBeNull();
    expect(columnSpans(closed)).toEqual([1, 2]);
  });

  it('未表示の会話のプレビューは親と一緒に右端へ。開き直すと組で移動する', () => {
    const opened = openViewer(base(), 's3', 'a.html');
    expect(opened.panes.map((p) => p.sessionId)).toEqual(['s1', 's2', 's3']);
    const next = syncCustom(openSessionInNewPane(openViewer(opened, 's1', 'b.html'), 's1'));
    expect(next.panes.map((p) => p.sessionId)).toEqual(['s2', 's3', 's1']);
    expect(next.panes.at(-1)).toMatchObject({ id: 'a', view: { path: 'b.html' } });
    expect(next.previewFocus).toBeNull();
  });

  it('左の一覧で表示中の会話を選ぶと、列の順番と幅を保ったまま選択する', () => {
    const s = resizeColumns({ ...base(), focused: 'b' }, 0, 0.1);
    const selected = syncCustom(selectSidebarSession(s, 's1'));
    expect(selected).toMatchObject({ focused: 'a', panes: s.panes, custom: s.custom });
    expect(syncCustom(selectSidebarSession({ ...selected, passiveFocus: 'a' }, 's1'))).toEqual(selected);
  });

  it('左の一覧から会話に戻っても上下の分割とプレビューを保つ', () => {
    const stacked = syncCustom(movePane(base(), 'a', 'b', 'top'));
    const s = resizePreview(openViewer(stacked, 's1', 'a.html'), 'a', 0.4);
    expect(syncCustom(selectSidebarSession(s, 's1'))).toEqual({ ...s, passiveFocus: null, previewFocus: null });
  });

  it('左の一覧で未表示の会話を選ぶと、空ペインを再利用して右端に開く', () => {
    const blank = setPaneSession(base(), 'a', null);
    const opened = syncCustom(selectSidebarSession(blank, 's3'));
    expect(opened.panes.map((p) => p.sessionId)).toEqual(['s2', 's3']);
    expect(opened.focused).toBe('a');
  });

  it('通知などから上下に積んだ会話を開くと、その会話だけ右端に移す', () => {
    const stacked = syncCustom(movePane(openViewer(base(), 's1', 'a.html'), 'a', 'b', 'top'));
    const next = syncCustom(openSessionInNewPane(stacked, 's1'));
    expect(next.custom.map((c) => c.rows.map((r) => r.paneId))).toEqual([['b'], ['a']]);
    expect(columnSpans(next)).toEqual([1, 2]);
    const moved = dropSession(next, 's1', 'b', 'center');
    expect(moved.panes[0].view?.path).toBe('a.html');
    expect(moved.panes[1]).toEqual({ id: 'a', sessionId: null });
  });

  it('列の幅と組の内側の比率を別々に調整し、別タブから戻しても保持する', () => {
    const s = resizePreview(resizeColumns(openViewer(base(), 's1', 'a.png'), 0, -0.1), 'a', 0.4);
    expect(s.custom.map((c) => c.weight)).toEqual([0.85, 1.3]);
    const out = popOutViewer(s, 'a');
    expect(out.panes[0].view).toBeUndefined();
    expect(out.popped).toEqual([{ sessionId: 's1', path: 'a.png', split: 0.4 }]);
    const back = restorePopped(out, 's1');
    expect(back.panes[0].view).toMatchObject({ path: 'a.png', split: 0.4 });
    expect(back.custom).toEqual(s.custom);
    expect(back.popped).toEqual([]);
    expect(openViewer(out, 's1', 'b.md').popped).toEqual([]);
    expect(dismissPopped(out, 's1').popped).toEqual([]);
    expect(dismissPopped(out, 's2')).toBe(out);
  });

  it('旧版のビュワーを対応する会話にまとめ、ロックと操作先を維持する', () => {
    const old = { id: 'v', sessionId: null, locked: true, view: { sessionId: 's1', path: 'note.md' } };
    const s = restoreLayout({ ...base(), focused: 'v', panes: [...base().panes, old] });
    expect(s.panes).toHaveLength(2);
    expect(s.panes[0]).toMatchObject({ sessionId: 's1', locked: true, view: { path: 'note.md' } });
    expect(s.previewFocus).toBe('a');
    expect(restoreLayout({ ...base(), focused: 'v', panes: [old] }).panes[0].sessionId).toBe('s1');
  });
});

it('成果物とプレビューを同じサブペインで往復し、幅を維持する', () => {
  const list = openViewer(base(),'s1','agentpwa:outputs');
  const file = openViewer(resizePreview(list,'a',0.42),'s1','report.pdf');
  expect(file.panes).toHaveLength(2);
  expect(file.panes[0].view).toMatchObject({path:'report.pdf',fromOutputs:true,split:0.42});
  const back = openViewer(restoreLayout(file),'s1','agentpwa:outputs');
  expect(back.panes[0].view?.fromOutputs).toBeUndefined();
  expect(back.panes[0].view?.split).toBe(0.42);
  expect(closeViewer(back,'a').panes[0].sessionId).toBe('s1');
});
