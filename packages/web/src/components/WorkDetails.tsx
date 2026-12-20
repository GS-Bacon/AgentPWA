import { useState, type ReactNode } from 'react';
import { relPath } from '../lib/format.ts';
import type { ToolItem } from '../lib/transcript.ts';
import { IconChevron } from './Icons.tsx';

interface Props {
  done: number;
  failed: number;
  previewText?: string;
  previewTool?: ToolItem;
  cwd: string;
  children: ReactNode;
}

const sentences = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ja', { granularity: 'sentence' }) : null;

/** 書きかけの文も含め、最後の1文は長さで切らない。 */
function latestSentence(text: string): string {
  const value = text.trim();
  if (!value) return '';
  return sentences?.segment(value).containing(value.length - 1)?.segment.trim()
    ?? value.split(/(?<=[。！？!?])\s*|\r?\n/).at(-1)?.trim() ?? value;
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
export function WorkDetails({ done, failed, previewText, previewTool, cwd, children }: Props) {
  const [open, setOpen] = useState(false);
  const showSummary = open || (!previewText && !previewTool);
  return (
    <div className="work-details">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="work-heading">
          <IconChevron size={13} />
          <span className="sr-only">作業詳細</span>
        </span>
        <span className="work-preview">
          {showSummary && done > 0 && <span>ツール完了 {done}件</span>}
          {showSummary && !done && !failed && <span>作業経過</span>}
          {failed > 0 && <span className="note-error">ツール失敗 {failed}件</span>}
          {!open && previewText && <span className="work-text">{latestSentence(previewText)}</span>}
          {!open && previewTool && <ToolPreview tool={previewTool} cwd={cwd} />}
        </span>
      </button>
      {open && <div className="work-entries">{children}</div>}
    </div>
  );
}
