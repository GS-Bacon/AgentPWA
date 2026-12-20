import { useState, type ReactNode } from 'react';
import { relPath } from '../lib/format.ts';
import type { ToolItem } from '../lib/transcript.ts';
import { IconChevron } from './Icons.tsx';

interface Props {
  failed: number;
  previewText?: string;
  previewTool?: ToolItem;
  cwd: string;
  children: ReactNode;
}

function ToolPreview({ tool, cwd }: { tool: ToolItem; cwd: string }) {
  // 長いシェルの起動パスで実際のコマンドが画面外に隠れないようにする。
  const command = tool.name === 'commandExecution';
  const summary = command
    ? tool.summary.replace(/^(?:"[^"]*\\(?:pwsh|powershell)\.exe"|\S*(?:pwsh|powershell)(?:\.exe)?)\s+-command\s+/i, '')
    : tool.summary;
  const state = tool.state === 'running' ? '実行中' : tool.state === 'failed' ? '失敗' : '完了';
  const name = command ? 'コマンド' : tool.name;
  const detail = summary && summary !== tool.name ? relPath(summary, cwd) : '';
  return <span className="work-tool ellipsis">{state} {command && detail ? detail : `${name} ${detail}`}</span>;
}

/** 本文を開くまで Markdown やツール出力を描画しない。追記されても開閉状態は維持する。 */
export function WorkDetails({ failed, previewText, previewTool, cwd, children }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="work-details">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="work-heading">
          <IconChevron size={13} />
          作業詳細
          {failed > 0 && <span className="note-error">ツール失敗 {failed}件</span>}
        </span>
        {!open && (previewText || previewTool) && (
          <span className="work-preview">
            {previewText && <span className="work-text ellipsis">{previewText}</span>}
            {previewText && previewTool && <span>·</span>}
            {previewTool && <ToolPreview tool={previewTool} cwd={cwd} />}
          </span>
        )}
      </button>
      {open && <div className="work-entries">{children}</div>}
    </div>
  );
}
