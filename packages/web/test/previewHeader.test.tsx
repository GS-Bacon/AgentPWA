import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PreviewHeader } from '../src/desktop/PreviewHeader.tsx';

describe('プレビュー専用の見出し', () => {
  it.each([
    ['docs/example.html', 'example.html'],
    ['docs\\図面.svg', '図面.svg'],
    ['https://example.org/demo/index.html?q=1', 'example.org index.html'],
  ])('読み込み前から %s の短い名前とプレビューだけを閉じる × を出す', (path, name) => {
    const html = renderToStaticMarkup(<PreviewHeader path={path} controlsRef={null} onClose={() => {}} />);
    expect(html).toContain(`aria-label="プレビューを選択（${name}）"`);
    expect(html).toContain(`data-hover="${path}"`);
    expect(html).toMatch(/class="preview-controls".*data-close-pane.*aria-label="プレビューを閉じる"/);
    expect(html).not.toContain('会話とプレビューを閉じる');
  });
});
