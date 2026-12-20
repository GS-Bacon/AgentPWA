import { describe, expect, it } from 'vitest';
import { sessionDetail, sessionHeading } from '../src/lib/sessionOverview.ts';

describe('セッションの概要', () => {
  it('概要が届かないときは名前を使う', () => {
    expect(sessionHeading({ title: '手動の名前' })).toBe('手動の名前');
    expect(sessionDetail({ title: '空', overview: {} })).toBe('空');
  });

  it('見出しには一文ずつ、詳細には要約・返答と元の名前を残す', () => {
    const s = { title: '調査', overview: { topic: '表示崩れの調査。表が対象。', summarized: true, reply: '列幅を修正しました。確認済みです。' } };
    expect(sessionHeading(s)).toBe('表示崩れの調査 · 列幅を修正しました');
    expect(sessionDetail(s)).toBe('要約　表示崩れの調査。表が対象。\n直近の返答　列幅を修正しました。確認済みです。\n名前　調査');
  });

  it('長い話題を短くし、同じ名前は繰り返さない', () => {
    const topic = '📖'.repeat(50);
    const s = { title: topic, overview: { topic } };
    expect(sessionHeading(s)).toBe('📖'.repeat(29) + '…');
    expect(sessionDetail(s)).toBe(topic);
  });
});
