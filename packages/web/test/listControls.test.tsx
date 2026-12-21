import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NewSessionButton, SearchField } from '../src/components/ListControls.tsx';

describe('一覧の検索とセッション作成', () => {
  it('＋だけを表示して操作名を読み上げとホバーに残す', () => {
    const html = renderToStaticMarkup(<NewSessionButton onClick={() => {}} />);
    expect(html).toContain('aria-label="新しいセッション"');
    expect(html).toContain('data-hover="新しいセッション"');
    expect(html).toContain('<svg');
    expect(html.replace(/<[^>]*>/g, '').trim()).toBe('');
  });

  it('入力中も検索対象が読み取れ、横断検索の入力制限を保つ', () => {
    const html = renderToStaticMarkup(
      <SearchField label="キーワード" value="図面" maxLength={128} required onChange={() => {}} />,
    );
    expect(html).toMatch(/<label.*<svg.*<input type="search".*<\/label>/);
    expect(html).toContain('aria-label="キーワード"');
    expect(html).toContain('value="図面"');
    expect(html).toMatch(/maxlength="128"/i);
    expect(html).toContain('required');
  });
});
