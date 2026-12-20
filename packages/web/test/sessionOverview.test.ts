import { describe, expect, it } from 'vitest';
import { sessionDetail, sessionHeading } from '../src/lib/sessionOverview.ts';

describe('セッションの概要', () => {
  it('概要が届かないときは名前を使う', () => {
    expect(sessionHeading({ title: '手動の名前' })).toBe('手動の名前');
    expect(sessionDetail({ title: '空', overview: {} })).toBe('空');
  });

  it('概要や返答が届いても見出しは一覧と同じ名前を保ち、詳細に要約と返答を残す', () => {
    const s = { title: '調査', overview: { topic: '表示崩れの調査。表が対象。', summarized: true, reply: '列幅を修正しました。確認済みです。' } };
    expect(sessionHeading(s)).toBe('調査');
    expect(sessionHeading({ ...s, job: 'abc' })).toBe('ABC 調査');
    expect(sessionDetail(s)).toBe('要約　表示崩れの調査。表が対象。\n直近の返答　列幅を修正しました。確認済みです。\n名前　調査');
  });

  it('長い名前は画面幅に合わせて表示し、詳細で同じ名前は繰り返さない', () => {
    const topic = '📖'.repeat(50);
    const s = { title: topic, overview: { topic } };
    expect(sessionHeading(s)).toBe(topic);
    expect(sessionDetail(s)).toBe(topic);
  });
});
