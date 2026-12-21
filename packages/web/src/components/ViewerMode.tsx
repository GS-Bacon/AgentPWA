/** Markdown、図面、表で共通の表示切り替え。 */
export function ViewerMode({ source, change }: { source: boolean; change: (source: boolean) => void }) {
  return (
    <div className="viewer-toolbar" role="group" aria-label="表示形式">
      <button className="btn btn-sm" aria-pressed={!source} onClick={() => change(false)}>プレビュー</button>
      <button className="btn btn-sm" aria-pressed={source} onClick={() => change(true)}>ソース</button>
    </div>
  );
}
