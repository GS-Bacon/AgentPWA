import { describe, expect, it } from 'vitest';
import { topFloor } from '../src/lib/safeArea.ts';

describe('topFloor（iOS のホーム画面のアプリで env が 0 のときの上端の下限）', () => {
  it('env が取れていれば下限を付けない', () => {
    expect(topFloor(24, 834, 834, 834)).toBe(0);
  });
  it('iPad でページが画面の上端まであれば、ステータスバーの高さ分', () => {
    expect(topFloor(0, 834, 834, 834)).toBe(32);
  });
  it('iPhone でページが画面の上端まであれば、iPhone のステータスバーの高さ分', () => {
    expect(topFloor(0, 852, 852, 393)).toBe(50);
  });
  it('ページがステータスバーの下から始まるときは、フェードを避ける分だけ', () => {
    expect(topFloor(0, 802, 834, 834)).toBe(12);
  });
  it('窓の表示で画面より十分に小さいときは付けない', () => {
    expect(topFloor(0, 600, 834, 834)).toBe(0);
  });
});
