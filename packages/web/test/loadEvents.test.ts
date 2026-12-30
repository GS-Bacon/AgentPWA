// セッションの履歴の読み込み（lib/store.ts の loadEvents）。通信の失敗と HTTP のエラーの扱い。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@agentpwa/hub/api';

const events = vi.fn();
const before = vi.fn();
vi.mock('../src/lib/api.ts', () => ({ api: { events: (...a: unknown[]) => events(...a), eventsBefore: (...a: unknown[]) => before(...a) } }));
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
  before.mockReset();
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
  it.each([['saver', 100], ['ultra', 50]] as const)('%s は初回の履歴を絞り、まとめた区間と一覧の差分を補完なしで反映する', async (mode, size) => {
    const info = store.getState().info;
    const sessions = [{ id: 's1', lastSeq: 1000, activity: 'test' }, { id: 's2' }];
    store.handleServerMessage({ type: 'hello', mode, sessions, info, cursor: '1' } as ServerMessage);
    before.mockResolvedValueOnce(Array.from({ length: size + 1 }, (_, i) => ev(1000 - size + i)));
    await store.loadEvents('s1');
    expect(before).toHaveBeenCalledWith('s1', Number.MAX_SAFE_INTEGER, size + 1);
    expect(store.getState().events.s1).toHaveLength(size);
    store.handleServerMessage({ type: 'events', fromSeq: 1001, events: [ev(1004), ev(1005)] } as unknown as ServerMessage);
    expect(store.getState().events.s1.at(-1)?.seq).toBe(1005);
    store.handleServerMessage({ type: 'session_patch', patch: { id: 's1', changes: { lastSeq: 1005 }, unset: ['activity'] } });
    store.handleServerMessage({ type: 'hello', mode, sessions: [], removed: ['s2'], info, cursor: '2' } as ServerMessage);
    expect(store.getState().sessions.s1).toEqual({ id: 's1', lastSeq: 1005 });
    expect(store.getState().sessions.s2).toBeUndefined();
    expect(events).not.toHaveBeenCalled();
    events.mockResolvedValueOnce([ev(1006), ev(1007)]);
    store.handleServerMessage({ type: 'events', fromSeq: 1007, events: [ev(1007)] } as unknown as ServerMessage);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveBeenCalledWith('s1', 1005, 5000);
    expect(store.getState().events.s1.at(-1)?.seq).toBe(1007);
  });

  it('購読前に取得した履歴より新しい末尾があれば差分を一度だけ補う', async () => {
    events.mockResolvedValueOnce([ev(1)]).mockResolvedValueOnce([ev(2)]);
    await store.loadEvents('s1');
    const ready = { type: 'stream_ready', latest: { s1: 2 } } as const;
    store.handleServerMessage(ready);
    await vi.advanceTimersByTimeAsync(0);
    store.handleServerMessage(ready);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveBeenCalledTimes(2);
    expect(store.getState().events.s1).toHaveLength(2);
  });

  it('長い会話は末尾だけを読み、古いページを二重取得せずライブの続きも残す', async () => {
    store.getState().sessions.s1.lastSeq = 2000;
    before.mockResolvedValueOnce(Array.from({ length: 501 }, (_, i) => ev(1500 + i)));
    await store.loadEvents('s1');
    expect(before).toHaveBeenCalledWith('s1', Number.MAX_SAFE_INTEGER, 501);
    expect(store.getState().events.s1[0].seq).toBe(1501);
    expect(store.getState().older.s1).toBe(true);
    before.mockResolvedValueOnce([ev(1), ev(1500)]);
    const p = store.loadOlder('s1');
    expect(store.loadOlder('s1')).toBe(p);
    store.handleServerMessage({ type: 'event', event: ev(2001) } as unknown as ServerMessage);
    await p;
    expect(before).toHaveBeenLastCalledWith('s1', 1501, 501);
    expect(store.getState().older.s1).toBe(false);
    expect(store.getState().events.s1).toHaveLength(503);
    expect(store.getState().events.s1.at(-1)?.seq).toBe(2001);
    events.mockResolvedValueOnce([]);
    await store.loadEvents('s1');
    expect(events).toHaveBeenCalledWith('s1', 2001, 5000);
  });

  it('閉じて1分の時点で読み込み中でも、その後に解放する', async () => {
    let finish!: (page: unknown[]) => void;
    events.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const loading = store.loadEvents('s1');
    store.retainEvents('s1')();
    await vi.advanceTimersByTimeAsync(60_000);
    finish([ev(1)]);
    await loading;
    expect(store.getState().events.s1).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getState().events.s1).toBeUndefined();
  });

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
    await vi.advanceTimersByTimeAsync(59_999);
    expect(store.getState().events.s1).toBeDefined();
    // 途中でまた使い始めたら手放さない
    const again = store.retainEvents('s1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(store.getState().events.s1).toBeDefined();
    again();
    await vi.advanceTimersByTimeAsync(60_000);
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
    expect(sent).toEqual([{ type: 'stream', sessions: [], details: true }]);
    await store.loadEvents('s1');
    expect(sent).toEqual([
      { type: 'stream', sessions: [], details: true },
      { type: 'stream', sessions: ['s1'], details: true },
    ]);
    // 同じなら送り直さない
    await store.loadEvents('s1');
    expect(sent).toHaveLength(2);
    const release = store.retainEvents('s1');
    release();
    expect(sent.at(-1)).toEqual({ type: 'stream', sessions: [], details: true });
    expect(store.getState().events.s1).toHaveLength(1);
  });
});
