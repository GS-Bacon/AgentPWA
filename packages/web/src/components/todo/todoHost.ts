// 別タブからの会話の操作は、入力欄と下書きのある元の画面で行う。
import { insertRefs, refTargetFor } from '../../lib/aidbRefs.ts';
import { getState, openSession, requestTodoFocus, setDraft } from '../../lib/store.ts';
import { startSessionIn } from '../NewSession.tsx';
import { openFile } from '../../lib/viewer.ts';
import { openNoticeUrl } from '../../lib/push.ts';
import { todoHash, type TodoLocation } from '../../lib/todoWindow.ts';

function target(db: string) {
  const { info, sessions } = getState();
  const id = refTargetFor(db, info, sessions);
  return id ? sessions[id] : null;
}

function restore(t: TodoLocation) {
  openNoticeUrl(todoHash(t));
  requestTodoFocus(t.db, t.coll, t.id, structuredClone(t));
}

const actions = { target, insertRefs, openSession, startSessionIn, setDraft, openFile, restore };
type Host = typeof actions;
type TodoWindow = Window & { todoActions?: Host };

export function installTodoHost() {
  (window as TodoWindow).todoActions = actions;
}

export function isTodoWindow() {
  return typeof location !== 'undefined' && new URLSearchParams(location.search).get('todo') === '1';
}

export function todoHost(): Host | undefined {
  try {
    if (!isTodoWindow()) return;
    const w = window.opener as TodoWindow | null;
    if (w && !w.closed && w.location.origin === location.origin) return w.todoActions;
  } catch { /* 元のタブが別のサイトに移った */ }
}
