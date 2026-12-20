import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CompactMark } from '../src/components/Compact.tsx';

const at = '2026-12-09T05:02:00Z';

describe('一覧の圧縮の印', () => {
  it.each([
    ['running', '会話を圧縮しています'],
    ['done', '会話を圧縮しました'],
  ] as const)('%s はアイコンだけにし、ホバーと読み上げに詳細を残す', (state, message) => {
    const compact = { state, at, trigger: 'auto' as const, preTokens: 200_000 };
    const html = renderToStaticMarkup(<CompactMark s={{ compact }} />);
    expect(html).toContain('<svg');
    expect(html.replace(/<[^>]*>/g, '')).toBe('');
    const detail = html.match(/data-hover="([^"]+)"/)?.[1];
    expect(detail).toContain(message);
    expect(detail).toContain('自動・約 20万');
    expect(html).toContain(`aria-label="${detail}"`);
  });

  it('失敗は文字でも知らせる', () => {
    const html = renderToStaticMarkup(<CompactMark s={{ compact: { state: 'failed', at } }} />);
    expect(html).toContain('>圧縮失敗<');
  });

  it('圧縮の情報がなければ場所を取らない', () => {
    expect(renderToStaticMarkup(<CompactMark s={{}} />)).toBe('');
  });
});
