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
    expect(events).toHaveBeenCalledWith('s1', 0, 5000);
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

  it('5000 件で満杯なら、続きを after をずらして取る', async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ev(from + i));
    events.mockResolvedValueOnce(page(1, 5000)).mockResolvedValueOnce(page(5001, 5000)).mockResolvedValueOnce(page(10001, 7));
    await store.loadEvents('s1');
    expect(events.mock.calls).toEqual([
      ['s1', 0, 5000],
      ['s1', 5000, 5000],
      ['s1', 10000, 5000],
    ]);
    const seqs = store.getState().events.s1!.map((e) => e.seq);
    expect(seqs).toHaveLength(10007);
    expect(seqs[seqs.length - 1]).toBe(10007);
  });
});

describe('WebSocket のイベント', () => {
  const delta = (seq: number, text: string) => ({ sessionId: 's1', seq, at: '', type: 'message_delta', messageId: 'm1', text });

  it('まとめた断片（fromSeq 付き）は続きなら足し、一部を持っていれば取り直す', async () => {
    events.mockResolvedValueOnce([ev(1)]);
    await store.loadEvents('s1');
    store.handleServerMessage({ type: 'event', event: delta(4, 'abc'), fromSeq: 2 } as unknown as ServerMessage);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1, 4]);
    expect(events).toHaveBeenCalledTimes(1);

    // 5〜7 をまとめたものだが、こちらはまだ 4 まで（抜けがある）
    events.mockResolvedValueOnce([delta(5, 'd'), delta(6, 'e'), delta(7, 'f')]);
    store.handleServerMessage({ type: 'event', event: delta(8, 'g'), fromSeq: 6 } as unknown as ServerMessage);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveBeenLastCalledWith('s1', 4, 5000);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1, 4, 5, 6, 7]);
  });

  it('読み込み中に抜けに気づいたら、読み込みが終わってからもう一度差分を取る', async () => {
    let resolve!: (v: unknown) => void;
    events.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const p = store.loadEvents('s1');
    resolve([ev(1)]);
    // 読み込みが返る前に届いた、抜けのあるイベント
    store.handleServerMessage({ type: 'event', event: ev(3) } as unknown as ServerMessage);
    events.mockResolvedValueOnce([ev(2), ev(3)]);
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveBeenLastCalledWith('s1', 1, 5000);
    expect(store.getState().events.s1?.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('誰も使わなくなった履歴は、しばらくしたら手放す（また使うときは読み直す）', async () => {
    events.mockResolvedValueOnce([ev(1)]);
    const release = store.retainEvents('s1');
    await store.loadEvents('s1');
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getState().events.s1).toBeDefined();
    // 途中でまた使い始めたら手放さない
    const again = store.retainEvents('s1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(store.getState().events.s1).toBeDefined();
    again();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(store.getState().events.s1).toBeUndefined();
  });

  it('履歴を持っている・読み込み中のセッションだけを stream で Hub に伝える', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    vi.stubGlobal(
      'WebSocket',
      class {
        static OPEN = 1;
        readyState = 1;
        send(m: string) {
          sent.push(JSON.parse(m));
        }
      },
    );
    store.connect();
    events.mockResolvedValue([ev(1)]);
    hello(['s1', 's2']);
    expect(sent).toEqual([{ type: 'stream', sessions: [] }]);
    await store.loadEvents('s1');
    expect(sent).toEqual([
      { type: 'stream', sessions: [] },
      { type: 'stream', sessions: ['s1'] },
    ]);
    // 同じなら送り直さない
    await store.loadEvents('s1');
    expect(sent).toHaveLength(2);
  });
});
