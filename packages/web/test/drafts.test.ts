// 入力欄の下書き（lib/drafts.ts）。セッションごとに持ち、空にすると消える。
import { describe, expect, it } from 'vitest';
import { getDraftText, insertDraftText, insertSpaced, onDraftInserted, setDraftCaret, setDraftText } from '../src/lib/drafts.ts';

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

describe('カーソルの位置への差し込み（insertDraftText）', () => {
  it('前後に空白が無ければ 1 つ足す', () => {
    expect(insertSpaced('', 0, '&A:f1')).toEqual({ text: '&A:f1 ', caret: 6 });
    expect(insertSpaced('この面', 3, '&A:f1')).toEqual({ text: 'この面 &A:f1 ', caret: 10 });
    expect(insertSpaced('ab', 1, '&X')).toEqual({ text: 'a &X b', caret: 5 });
    expect(insertSpaced('a b', 2, '&X')).toEqual({ text: 'a &X b', caret: 5 });
    expect(insertSpaced('a\n', 2, '&X')).toEqual({ text: 'a\n&X ', caret: 5 });
    // 範囲の外の位置は端に寄せる
    expect(insertSpaced('ab', 99, '&X')).toEqual({ text: 'ab &X ', caret: 6 });
  });

  it('覚えたカーソルの位置に入れ、続けて入れると後ろに並ぶ', () => {
    const seen: number[] = [];
    const off = onDraftInserted('s1', (c) => seen.push(c));
    setDraftText('s1', 'ここと');
    setDraftCaret('s1', 2);
    insertDraftText('s1', '&P:f12');
    insertDraftText('s1', '&P:d3');
    expect(getDraftText('s1')).toBe('ここ &P:f12 &P:d3 と');
    expect(seen).toEqual([10, 16]);
    off();
    // カーソルを知らないセッションは末尾に入れる
    setDraftText('s2', 'abc');
    insertDraftText('s2', '&Q');
    expect(getDraftText('s2')).toBe('abc &Q ');
  });
});
