import { expect, it } from 'vitest';
import { groups } from '../src/components/TranscriptWindow.tsx';

it('履歴の追加とライブ追記で既存の組をずらさず、全行を順番どおり保持する', () => {
  const data = Array.from({ length: 2000 }, (_, i) => ({ kind: 'note' as const, key: 'n' + i, text: '' }));
  const old = groups(data.slice(501, 1901));
  const parts = groups(data, old[0][0].key);
  expect(parts.flat()).toEqual(data);
  expect(parts.every(part => part.length <= 32)).toBe(true);
  expect(parts.filter(part => part[0] === old[1][0])).toEqual([old[1]]);
});
