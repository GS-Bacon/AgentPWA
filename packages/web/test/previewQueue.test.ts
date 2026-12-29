import { expect, it, vi } from 'vitest';
import { previewQueue } from '../src/lib/previewQueue.ts';

it('解析を一つずつ開始し、待機中の取消と終了後の解除を区別する', () => {
  const schedule = previewQueue();
  const terminate = vi.fn();
  const begin = vi.fn((_done: () => void) => terminate);
  const stop = schedule(begin);
  const skip = schedule(begin);
  schedule(begin);
  schedule(begin);
  skip();
  expect(begin).toHaveBeenCalledTimes(1);
  stop();
  stop();
  expect(terminate).toHaveBeenCalledOnce();
  expect(begin).toHaveBeenCalledTimes(2);
  begin.mock.calls[0][0]();
  expect(begin).toHaveBeenCalledTimes(2);
  begin.mock.calls[1][0]();
  expect(begin).toHaveBeenCalledTimes(3);
});
