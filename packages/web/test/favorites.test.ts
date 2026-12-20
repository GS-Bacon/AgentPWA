import { expect, it } from 'vitest';
import { parseFavorites, findFavorites } from '../src/lib/favorites.ts';

it('共通と対象案件だけを名前・本文で検索する', () => {
  const rows = ['','one','two'].map(scope => ({ scope, id: scope, name: '確認', text: 'Review ' + scope }));
  expect(findFavorites(rows, 'one', '確認')).toEqual(rows.slice(0,2));
  expect(findFavorites(rows, 'one', 'review ONE')).toEqual([rows[1]]);
  expect(findFavorites(rows, 'one', 'two')).toEqual([]);
  expect(parseFavorites(JSON.stringify(rows))).toEqual(rows);
  expect(() => parseFavorites('[{}]')).toThrow();
});
