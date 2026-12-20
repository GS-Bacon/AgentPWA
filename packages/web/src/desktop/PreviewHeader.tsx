import { IconBack, IconClose, IconFile, IconGlobe } from '../components/Icons.tsx';
import { isViewUrl, viewUrlLabel } from '../lib/viewer.ts';

/** ビュワー本体の読み込み中もファイル名と閉じるボタンを表示する。 */
export function PreviewHeader({ path, controlsRef, onBack, onClose }: {
  path: string;
  controlsRef: React.Ref<HTMLDivElement>;
  onBack?: () => void;
  onClose: () => void;
}) {
  const url = isViewUrl(path);
  const name = url ? viewUrlLabel(path) : path.split(/[\\/]/).pop() || path;
  return (
    <header className="viewer-head preview-head">
      {onBack && <button className="btn btn-ghost btn-icon" aria-label="成果物一覧に戻る" data-hover="成果物一覧に戻る" onClick={onBack}>
        <IconBack size={16} />
      </button>}
      <button
        className="btn btn-ghost mono preview-file"
        aria-label={`プレビューを選択（${name}）`}
        data-hover={path}
        onClick={(e) => {
          const area = e.currentTarget.closest<HTMLElement>('[data-preview]');
          (area?.querySelector('iframe') ?? area)?.focus({ preventScroll: true });
        }}
      >
        {url ? <IconGlobe size={15} /> : <IconFile size={15} />}
        <span className="ellipsis">{name}</span>
      </button>
      <div className="preview-controls" ref={controlsRef} />
      <button
        className="btn btn-ghost btn-icon" data-close-pane
        aria-label="プレビューを閉じる" data-hover="プレビューだけを閉じる"
        onClick={onClose}
      >
        <IconClose size={18} />
      </button>
    </header>
  );
}
