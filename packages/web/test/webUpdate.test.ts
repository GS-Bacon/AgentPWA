// 新しい版の知らせ（lib/webUpdate.ts）
import { describe, expect, it } from 'vitest';
import { isOutdated } from '../src/lib/webUpdate.ts';

describe('isOutdated', () => {
  it('両方の印が分かって違うときだけ新しい版がある', () => {
    expect(isOutdated('index-A.js', 'index-B.js')).toBe(true);
    expect(isOutdated('index-A.js', 'index-A.js')).toBe(false);
    // 開発中の Vite（自分の印が無い）・Hub の Web が未ビルド（配っている印が無い）なら出さない
    expect(isOutdated(undefined, 'index-B.js')).toBe(false);
    expect(isOutdated('index-A.js', undefined)).toBe(false);
  });
});
