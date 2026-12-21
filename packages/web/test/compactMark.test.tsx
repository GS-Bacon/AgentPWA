import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CompactDivider, CompactMark } from '../src/components/Compact.tsx';

const at = '2026-12-09T05:02:00Z';

describe('会話の圧縮の区切り線', () => {
  const base = { kind: 'compact', key: 'c1', compactId: '1', at, trigger: 'auto', preTokens: 200_000 } as const;

  it.each(['running', 'done'] as const)('%s で圧縮量が不明なら印だけで、要約がなくても詳細を開ける', (state) => {
    const html = renderToStaticMarkup(<CompactDivider item={{ ...base, state, preTokens: undefined }} />);
    expect(html).toMatch(/^<details class="compact-sep [^"]+">/);
    const line = html.split('</summary>')[0]!;
    expect(line).toContain('<svg');
    expect(line.replace(/<[^>]*>/g, '')).toBe('');
    expect(line).toMatch(/data-hover="[^"]*自動/);
    expect(html).toContain('<div class="compact-info">');
  });

  it.each([
    [200_000, 15_000, '20万 → 1.5万トークン（−92.5%）'],
    [200_000, undefined, '圧縮前 20万トークン'],
    [undefined, 9_800, '圧縮後 9,800トークン'],
    [0, 0, '0 → 0トークン'],
  ] as const)('完了時の %s → %s を閉じた行と読み上げに出す', (preTokens, postTokens, expected) => {
    const html = renderToStaticMarkup(<CompactDivider item={{ ...base, state: 'done', preTokens, postTokens }} />);
    const line = html.split('</summary>')[0]!;
    expect(line.replace(/<[^>]*>/g, '')).toBe(expected);
    expect(line).toContain(`aria-label="会話を圧縮しました。${expected}。詳細"`);
  });

  it('要約は開いた中に置く', () => {
    const html = renderToStaticMarkup(<CompactDivider item={{ ...base, state: 'done', summary: '引き継ぎ内容' }} />);
    expect(html).toContain('詳細と要約');
    expect(html).toMatch(/<\/summary>.*引き継ぎ内容.*<\/details>/);
  });

  it('失敗は閉じたままでも分かり、開くと理由が読める', () => {
    const html = renderToStaticMarkup(<CompactDivider item={{ ...base, state: 'failed', error: '中断しました' }} />);
    expect(html).toMatch(/>圧縮失敗<\/summary>.*中断しました/);
  });
});

describe('一覧の圧縮の印', () => {
  it('左の一覧では圧縮中と失敗の印を残し、成功したら場所を取らない', () => {
    const render = (state: 'running' | 'done' | 'failed') =>
      renderToStaticMarkup(<CompactMark s={{ compact: { state, at } }} hideDone />);
    expect(render('running')).toContain('会話を圧縮しています');
    expect(render('done')).toBe('');
    expect(render('failed')).toContain('>圧縮失敗<');
  });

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
