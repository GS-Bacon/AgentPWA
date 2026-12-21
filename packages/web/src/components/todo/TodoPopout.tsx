import { todoHash, type TodoLocation } from '../../lib/todoWindow.ts';
import { showToast } from '../../lib/store.ts';
import { IconOpenTab } from '../Icons.tsx';
import { installTodoHost, todoHost } from './todoHost.ts';

export function TodoPopout({ target, standalone, onPopOut }: {
  target: TodoLocation;
  standalone?: boolean;
  onPopOut?: () => void;
}) {
  if (standalone) {
    return <button className="btn btn-sm" onClick={() => {
      const host = todoHost();
      if (!host) {
        location.assign('/' + todoHash(target));
        return;
      }
      host.restore(target);
      window.opener.focus();
      window.close();
    }}>ペインに戻す</button>;
  }
  return (
    <button className="btn btn-ghost btn-icon-sm" aria-label="新しいタブで開く"
      data-hover={onPopOut ? '新しいタブで開く（このペインは閉じる）' : '新しいタブで開く'}
      onClick={() => {
        installTodoHost();
        const tab = window.open('/?todo=1' + todoHash(target), '_blank');
        if (tab) onPopOut?.();
        else showToast('新しいタブを開けませんでした。ポップアップの許可を確認してください');
      }}>
      <IconOpenTab />
    </button>
  );
}
