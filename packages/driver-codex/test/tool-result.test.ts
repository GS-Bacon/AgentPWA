import { expect, it } from 'vitest';
import { toolEvent } from '../src/mapping.ts';

const item = { id: 'a', type: 'commandExecution', command: 'rg abc', status: 'failed' };
it.each([-1, 0, 1, 2])('終了コード %i を保存し、CLI が返した状態を保つ', (exitCode) => {
  expect(toolEvent({ ...item, exitCode }, true)).toMatchObject({ state: 'failed', exitCode });
  expect(toolEvent({ ...item, exitCode }, false)).not.toHaveProperty('exitCode');
});
it('終了コードが分からない場合は補わない', () => {
  for (const exitCode of [undefined, null, '1', 0.5]) {
    expect(toolEvent({ ...item, exitCode }, true)).not.toHaveProperty('exitCode');
  }
  expect(toolEvent({ ...item, status: 'completed', exitCode: 0 }, true)).toMatchObject({ state: 'done', exitCode: 0 });
});
