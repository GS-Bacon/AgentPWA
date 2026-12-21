import { expect, it } from 'vitest';
import { standaloneTodoParams, todoHash } from '../src/lib/todoWindow.ts';

it('単独タブで開いたときだけ、選択中の表と詳細、検索と絞り込みを引き継ぐ', () => {
  const target = {
    db: 'demo', path: '例/図 #1', agent: 'codex' as const, coll: 'part', id: 'P-1',
    query: '軸 & #2', value: '', questions: false, catalogFilter: '*', child: { collection: 'todo', id: 'T-2' },
  };
  const hash = todoHash(target);
  expect(standaloneTodoParams({ search: '?todo=1', hash })).toEqual(target);
  expect(standaloneTodoParams({ search: '', hash })).toBeNull();
  expect(standaloneTodoParams({ search: '?todo=1', hash: '#/t/%ZZ' })).toBeNull();
});
