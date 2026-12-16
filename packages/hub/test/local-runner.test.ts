// このPCの Runner の見張り（local-runner.ts の LocalRunnerWatch）: 接続状態と、つながらないときの WARN
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalRunnerWatch } from '../src/local-runner.ts';

class FakeClient extends EventEmitter {
  ready = false;
  version: string | undefined;
  connect(v = '0.1.0') {
    this.ready = true;
    this.version = v;
    this.emit('ready');
  }
  drop() {
    this.ready = false;
    this.emit('disconnected');
  }
}

describe('LocalRunnerWatch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('つながらない間は fallback と最後の問題を返し、決めた時間を過ぎたら WARN を 1 回だけ出す', () => {
    const client = new FakeClient();
    const warn = vi.fn();
    const w = new LocalRunnerWatch(client, { socketPath: 'pipe', warn, warnAfterMs: 1000, now: () => 5 });
    w.noteLog('Runner につなげません: connect ENOENT');
    expect(w.status()).toEqual({ state: 'fallback', since: 5, error: 'Runner につなげません: connect ENOENT' });
    vi.advanceTimersByTime(999);
    expect(warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('connect ENOENT');
    vi.advanceTimersByTime(10_000);
    expect(warn).toHaveBeenCalledTimes(1);
    w.close();
  });

  it('つながれば ready になり WARN を出さず、切れたらまた数え直す', () => {
    const client = new FakeClient();
    const warn = vi.fn();
    const change = vi.fn();
    let t = 0;
    const w = new LocalRunnerWatch(client, { socketPath: 'pipe', warn, warnAfterMs: 1000, now: () => t });
    w.on('change', change);
    vi.advanceTimersByTime(500);
    client.connect('1.2.3');
    expect(w.status()).toEqual({ state: 'ready', runnerVersion: '1.2.3' });
    expect(change).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(warn).not.toHaveBeenCalled();
    // つながっている間のログは問題として覚えない
    w.noteLog('Runner とつながりました（windows、Runner 1.2.3）');
    t = 7000;
    client.drop();
    expect(w.status()).toEqual({ state: 'fallback', since: 7000 });
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledTimes(1);
    w.close();
  });
});
