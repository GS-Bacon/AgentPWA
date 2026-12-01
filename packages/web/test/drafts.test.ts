// 入力欄の下書き（lib/drafts.ts）。セッションごとに持ち、空にすると消える。
import { describe, expect, it } from 'vitest';
import { getDraftText, setDraftText } from '../src/lib/drafts.ts';

describe('drafts', () => {
  it('セッションごとに別の下書きを持つ', () => {
    setDraftText('a', 'こんにちは');
    setDraftText('b', 'world');
    expect(getDraftText('a')).toBe('こんにちは');
    expect(getDraftText('b')).toBe('world');
    expect(getDraftText('c')).toBe('');
  });

  it('空にすると消える', () => {
    setDraftText('a', 'x');
    setDraftText('a', '');
    expect(getDraftText('a')).toBe('');
  });
});
