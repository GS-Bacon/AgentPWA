// 発言のリンク・入力欄のチップの見出し（refInfoOf）: 描き直しや時間の経過で aidb を読み直し続けないこと。データは架空のもの。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetRefInfo, refInfoOf, resetRefCachesForTest } from '../src/lib/aidbRefs.ts';

const DESCRIBE = {
  db: 'demo',
  meta_fields: [],
  collections: [{ name: 'todo', label: 'Todo', prefix: 'TD', count: 0, human_create: true, human_delete: true, fields: { title: { type: 'text', required: true } } }],
};

let calls: string[] = [];
let fail = false;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

/** 描き直しの代わり: 表示されている ID をみな読む */
function render(ids: string[]) {
  return ids.map((id) => refInfoOf('demo', id));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetRefCachesForTest();
  calls = [];
  fail = false;
  vi.stubGlobal('fetch', async (url: string) => {
    const path = String(url).replace('/api/aidb/demo/', '');
    calls.push(path);
    if (fail) return respond(500, { error: { code: 'x', message: 'x' } });
    if (path === 'describe') return respond(200, DESCRIBE);
    const id = decodeURIComponent(path.replace(/^r\//, ''));
    if (id.startsWith('TD-0')) return respond(404, { error: { code: 'not_found', message: 'なし' } });
    return respond(200, { id, title: `見出し ${id}` });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('refInfoOf', () => {
  it('読んだ見出しは時間が経っても描き直しで読み直さない（describe は DB ごとに 1 回）', async () => {
    const ids = ['TD-1A', 'TD-2B', 'TD-3C'];
    render(ids);
    await flush();
    render(ids);
    await flush();
    expect(render(ids).map((r) => r?.title)).toEqual(['見出し TD-1A', '見出し TD-2B', '見出し TD-3C']);
    expect(render(ids)[0]?.label).toBe('Todo');
    const first = calls.length;
    expect(calls.filter((c) => c === 'describe')).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('r/'))).toHaveLength(3);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(61_000);
      render(ids);
      await flush();
    }
    // describe の 5 分のキャッシュの読み直しのほかは増えない
    expect(calls.filter((c) => c.startsWith('r/'))).toHaveLength(3);
    expect(calls.length - first).toBeLessThanOrEqual(2);
  });

  it('無い ID（404）は覚えて、繰り返し読みに行かない', async () => {
    render(['TD-0X']);
    await flush();
    expect(refInfoOf('demo', 'TD-0X')).toBeNull();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(120_000);
      render(['TD-0X']);
      await flush();
    }
    expect(calls.filter((c) => c === 'r/TD-0X')).toHaveLength(1);
  });

  it('変更の通知（forgetRefInfo）が来たら、その ID だけ読み直す', async () => {
    render(['TD-1A', 'TD-2B']);
    await flush();
    forgetRefInfo('demo', 'TD-1A');
    render(['TD-1A', 'TD-2B']);
    await flush();
    expect(calls.filter((c) => c === 'r/TD-1A')).toHaveLength(2);
    expect(calls.filter((c) => c === 'r/TD-2B')).toHaveLength(1);
  });

  it('失敗したら間を空けてから読み直す（描き直しのたびには読まない）', async () => {
    fail = true;
    render(['TD-1A']);
    await flush();
    for (let i = 0; i < 20; i++) {
      render(['TD-1A']);
      await flush();
    }
    expect(calls.filter((c) => c === 'r/TD-1A')).toHaveLength(1);
    expect(calls.filter((c) => c === 'describe')).toHaveLength(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(6_000);
    render(['TD-1A']);
    await flush();
    render(['TD-1A']);
    await flush();
    expect(refInfoOf('demo', 'TD-1A')?.title).toBe('見出し TD-1A');
    expect(calls.filter((c) => c === 'r/TD-1A')).toHaveLength(2);
  });

  it('画面が隠れているあいだは読みに行かない', async () => {
    vi.stubGlobal('document', { hidden: true });
    render(['TD-1A']);
    await flush();
    expect(calls).toHaveLength(0);
    vi.stubGlobal('document', { hidden: false });
    render(['TD-1A']);
    await flush();
    expect(calls).toEqual(['r/TD-1A']);
  });
});
