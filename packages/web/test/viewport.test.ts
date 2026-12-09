import { describe, expect, it } from 'vitest';
import { viewportFrame } from '../src/lib/viewport.ts';

describe('viewportFrame', () => {
  it('キーボードが出ていないときは画面全体', () => {
    expect(viewportFrame({ offsetTop: 0, height: 852, scale: 1 }, 852)).toEqual({ top: 0, height: 852, bottom: 0, keyboard: false });
  });

  it('iOS が見えている範囲を下へずらしたときは、その位置と高さに合わせ、キーボードが出ているとみなす', () => {
    // iPhone 15 Pro 相当: レイアウトの高さ 852、キーボード（とアクセサリーバー）336
    expect(viewportFrame({ offsetTop: 336, height: 516, scale: 1 }, 852)).toEqual({ top: 336, height: 516, bottom: 0, keyboard: true });
  });

  it('見えている範囲が上端のままで下が隠れているときは、隠れている分を bottom に入れる', () => {
    expect(viewportFrame({ offsetTop: 0, height: 516, scale: 1 }, 852)).toEqual({ top: 0, height: 516, bottom: 336, keyboard: true });
  });

  it('ピンチで拡大しているときは合わせない', () => {
    expect(viewportFrame({ offsetTop: 100, height: 400, scale: 2 }, 852)).toBeNull();
  });

  it('ブラウザのツールバー程度の差はキーボードとみなさない', () => {
    expect(viewportFrame({ offsetTop: 0, height: 790, scale: 1 }, 852)?.keyboard).toBe(false);
  });
});
