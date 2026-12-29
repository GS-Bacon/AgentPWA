import { expect, it, vi } from 'vitest';
import { writeSocket } from '../src/ws-broadcast.ts';

it('送信が滞った接続だけ終了し、通常の接続には配信を続ける', () => {
  const sock = { OPEN: 1, readyState: 1, bufferedAmount: 4 * 1024 ** 2, terminate: vi.fn(), send: vi.fn() };
  writeSocket(sock, 'a');
  expect(sock.terminate).toHaveBeenCalledOnce();
  expect(sock.send).not.toHaveBeenCalled();
  writeSocket({ ...sock, bufferedAmount: 0 }, 'b');
  expect(sock.send).toHaveBeenCalledWith('b');
});
