// セッションの履歴の読み込み（lib/store.ts の loadEvents）。通信の失敗と HTTP のエラーの扱い。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@agentpwa/hub/api';

const events = vi.fn();
vi.mock('../src/lib/api.ts', () => ({ api: { events: (...a: unknown[]) => events(...a) } }));
vi.mock('../src/lib/clientLog.ts', () => ({ logClientError: () => {}, logClientPerf: () => {}, webBuild: () => undefined }));

type Store = typeof import('../src/lib/store.ts');
let store: Store;

function hello(ids: string[]): void {
  store.handleServerMessage({
    type: 'hello',
    sessions: ids.map((id) => ({ id, archived: false })),
    info: { usage: { claude: [], codex: [] } },
  } as unknown as ServerMessage);
}

const ev = (seq: number) => ({ sessionId: 's1', seq, ts: 0, type: 'status', status: 'idle' });

beforeEach(async () => {
  vi.useFakeTimers();
  // store.ts は hello でタブの題を書き換える
  vi.stubGlobal('document', { title: '', visibilityState: 'visible', addEventListener: () => {} });
  events.mockReset();
  // テストごとに状態を空にする
  vi.resetModules();
  store = await import('../src/lib/store.ts');
  hello(['s1']);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('loadEvents', () => {
  it('通信の失敗はつながったままなら知らせず、少し待って読み直す', async () => {
    events.mockRejectedValueOnce(new TypeError('Load failed')).mockResolvedValueOnce([ev(1)]);
    await store.loadEvents('s1');
    expect(store.getState().toast).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);
    expect(events).toHaveBeenCalledTimes(2);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1]);
    expect(store.getState().toast).toBeNull();
  });

  it('読み直しも通信で失敗したら知らせ、次の hello でまた読み直す', async () => {
    events.mockRejectedValue(new TypeError('Failed to fetch'));
    await store.loadEvents('s1');
    await vi.advanceTimersByTimeAsync(2500);
    expect(store.getState().toast?.text).toContain('Failed to fetch');
    expect(store.getState().events.s1).toBeUndefined();

    // 初めての読み込みが失敗して state.events に無くても、つなぎ直しで読み直す
    events.mockReset();
    events.mockResolvedValue([ev(1), ev(2)]);
    hello(['s1']);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveBeenCalledWith('s1', 0);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('HTTP のエラーはすぐ知らせる', async () => {
    events.mockRejectedValueOnce(new Error('500'));
    await store.loadEvents('s1');
    expect(store.getState().toast?.text).toBe('履歴を読み込めませんでした: 500');
    await vi.advanceTimersByTimeAsync(2500);
    expect(events).toHaveBeenCalledTimes(1);
  });
  it('WebSocket が切れているあいだの通信の失敗は知らせず、つなぎ直しの hello で読み直す', async () => {
    const socks: { onclose?: () => void }[] = [];
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          socks.push(this as never);
        }
      },
    );
    store.connect();
    socks[0].onclose!();
    expect(store.getState().connected).toBe(false);

    events.mockRejectedValueOnce(new TypeError('Load failed'));
    await store.loadEvents('s1');
    await vi.advanceTimersByTimeAsync(300);
    expect(store.getState().toast).toBeNull();
    expect(events).toHaveBeenCalledTimes(1);

    events.mockResolvedValueOnce([ev(1)]);
    hello(['s1']);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1]);
    expect(store.getState().toast).toBeNull();
  });
});
