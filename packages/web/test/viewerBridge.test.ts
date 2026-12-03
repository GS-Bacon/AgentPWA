// ビュワーの HTML からの文字の差し込み（lib/viewerBridge.ts の parseInsert）と、ビュワーで開く URL（lib/viewer.ts）。
import { describe, expect, it } from 'vitest';
import { MAX_INSERT, parseInsert } from '../src/lib/viewerBridge.ts';
import { isViewUrl, viewUrlLabel } from '../src/lib/viewer.ts';

describe('parseInsert', () => {
  it('前後の空白を外し、改行とタブは空白にする', () => {
    expect(parseInsert({ text: '  &XX000-0100-5001:f12 ' })).toEqual({ text: '&XX000-0100-5001:f12' });
    expect(parseInsert({ text: '&A\r\n&B\t&C' })).toEqual({ text: '&A &B &C' });
  });

  it('文字列でない・空・長すぎる・制御文字は断る', () => {
    expect(parseInsert({ text: 1 })).toHaveProperty('error');
    expect(parseInsert({})).toHaveProperty('error');
    expect(parseInsert({ text: '   ' })).toHaveProperty('error');
    expect(parseInsert({ text: 'a'.repeat(MAX_INSERT + 1) })).toHaveProperty('error');
    expect(parseInsert({ text: 'a\u0000b' })).toHaveProperty('error');
  });
});

describe('ビュワーの URL', () => {
  it('http(s) の URL だけを URL とみなす', () => {
    expect(isViewUrl('https://host.ts.net:8443/propose.html#study=1')).toBe(true);
    expect(isViewUrl('HTTP://100.64.0.1:8780/')).toBe(true);
    expect(isViewUrl('slides/index.html')).toBe(false);
    expect(isViewUrl('C:\a\b.html')).toBe(false);
  });

  it('見出しはホストとパスの最後の名前', () => {
    expect(viewUrlLabel('http://100.64.0.1:8780/propose.html#study=s1')).toBe('100.64.0.1:8780 propose.html');
    expect(viewUrlLabel('https://example.com')).toBe('example.com /');
  });
});
