import { expect, it } from 'vitest';
import { ResumeHistory } from '../src/history.ts';
import type { RpcClient, Wire } from '../src/rpc.ts';

const turn = (id: string, type = 'commandExecution', status = 'completed') =>
  ({ id, status, items: [{ id: 'i-' + id, type, text: '出力' }] });
const thread = { historyMode: 'paginated' };
function pages(...pages: Wire[][]) {
  const directions: string[] = [];
  const rpc = { async request(_method: string, args: Wire) {
    directions.push(args.sortDirection);
    const data = pages.shift();
    return { data, nextCursor: pages.length ? String(pages.length) : null };
  } } as unknown as RpcClient;
  return { rpc, directions };
}

it('完了した本流の本文は保持せず、再開時は境界までで終了する', async () => {
  const h = new ResumeHistory();
  const old = turn('a', 'collabAgentToolCall');
  const last = turn('b');
  const first = pages([old], [last]);
  const saved = await h.read(first.rpc, 'main', thread, false);
  expect(saved[0]).toEqual(old);
  expect(saved[1].items).toEqual([]);
  const active = turn('c', 'commandExecution', 'inProgress');
  const diff = pages([active, last], [old]);
  expect(await h.read(diff.rpc, 'main', thread, false)).toEqual([...saved, active]);
  expect(diff.directions).toEqual(['desc']);
  const next = pages([last]);
  await h.read(next.rpc, 'main', thread, false);
  expect(next.directions).toEqual(['asc']);
});

it('境界が変わった履歴から古い子を除き、子の最新だけを本文付きで復元する', async () => {
  const h = new ResumeHistory();
  await h.read(pages([turn('a', 'subAgentActivity'), turn('b')]).rpc, 'child', thread, true);
  const next = pages([turn('c'), turn('b', 'subAgentActivity')], [turn('x')]);
  const result = await h.read(next.rpc, 'child', thread, true);
  expect(result.map(t => t.id)).toEqual(['x', 'b', 'c']);
  expect(result[0].items).toEqual([]);
  expect(result[1].items[0].type).toBe('subAgentActivity');
  expect(result[2]).toEqual(turn('c'));
  h.clear();
  const fresh = pages([turn('q')]);
  await h.read(fresh.rpc, 'child', thread, true);
  expect(fresh.directions).toEqual(['asc']);
});
