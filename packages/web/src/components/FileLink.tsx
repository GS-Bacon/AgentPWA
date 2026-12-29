// 会話の中のファイルへのリンク（docs/architecture.md の 5.1）。押すとビュワーで開く。
// 右クリック（iPad は長押し）で、別のウィンドウで開く・エクスプローラーで表示・パスをコピーのメニューを出す。
// 「エクスプローラーで表示」は、Hub の PC にあるファイル（SSH 先のマシンのプロジェクトでない）のときだけ出し、Hub の PC の画面に開く。
import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { folderOf } from '../lib/projects.ts';
import { workspaceLocation } from '../lib/workspace.ts';
import { api } from '../lib/api.ts';
import { showToast, useStore } from '../lib/store.ts';
import { absolutePath, openFile, openFileInWindow } from '../lib/viewer.ts';
import { ContextMenu, useLongPress, type MenuItem } from './common.tsx';
import { copyText } from './PathMarkdown.tsx';

export function FileLink({
  sessionId,
  path,
  className = 'path-link',
  title = 'ビュワーで開く（右クリック・長押しでほかの開き方）',
  onClick,
  children,
}: {
  sessionId: string;
  path: string;
  className?: string;
  title?: string;
  /** 押したときの追加の処理（details の summary の中で開閉を止めるなど） */
  onClick?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const close = useCallback(() => setMenu(null), []);
  const longPress = useLongPress((x, y) => setMenu({ x, y }));
  const session = useStore((s) => s.sessions[sessionId]);
  const info = useStore((s) => s.info);
  // Hub の PC のファイルか（SSH 先のマシンのプロジェクトのセッションは、machine がそのマシンの名前になる）
  const location = workspaceLocation(session && folderOf(info, session.cwd, session.agent), path);
  const local = !!session && !!info && session.machine === info.machine;
  const items = (): MenuItem[] => [
    { label: 'ビュワーで開く', onClick: () => openFile(sessionId, path) },
    { label: '新しいウィンドウで開く', onClick: () => openFileInWindow(sessionId, path) },
    ...(local && info?.reveal
      ? [
          {
            label: info.reveal === 'finder' ? 'Finder で表示' : 'エクスプローラーで表示',
            onClick: () => {
              api.reveal(sessionId, path).catch((e: Error) => showToast(`開けませんでした: ${e.message}`));
            },
          },
        ]
      : []),
    {
      label: 'パスをコピー',
      onClick: () => {
        void copyText(absolutePath(path, session?.cwd)).then((ok) => !ok && showToast('コピーできませんでした'));
      },
    },
  ];
  return (
    <>
      <button
        type="button"
        className={className}
        data-hover={title}
        onClick={(e) => {
          onClick?.(e);
          openFile(sessionId, path);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        onPointerDown={longPress.onPointerDown}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onClickCapture={longPress.onClickCapture}
        // iPad の長押しで、Safari のリンクのメニュー・文字の選択が出ないようにする
        style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
      >
        {location && <b>{location.name} / </b>}{children}
      </button>
      {/* ペインの中の transform などの影響を受けないように、body の直下に出す */}
      {menu && createPortal(<ContextMenu x={menu.x} y={menu.y} items={items()} onClose={close} />, document.body)}
    </>
  );
}
