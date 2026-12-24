import { freemem, totalmem } from 'node:os';
import { adaptiveIdleMs } from '@agentpwa/shared';
import type { DriverEvent, DriverSession, StartOptions, UserAction } from '@agentpwa/shared';
import type { CodexSession } from './session.ts';

/** Hub から見た会話は維持し、待機中の app-server だけを手放す。 */
export async function startWithIdleRelease(
  opts: StartOptions,
  emit: (event: DriverEvent) => void,
  create: (options: StartOptions, publish: typeof emit) => CodexSession,
  timeoutMs?: number,
  beforeResume?: () => Promise<unknown>,
  available?: () => number,
): Promise<DriverSession> {
  let current: CodexSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> = Promise.resolve();
  let opening: Promise<CodexSession> | undefined;
  let stopped = false;
  let idle = false;
  let actions = 0;
  let helperMissing = false;

  function schedule() {
    clearTimeout(timer);
    if (stopped || !idle || !current || actions) return;
    const timeout = timeoutMs ?? adaptiveIdleMs(freemem(), totalmem());
    if (timeout <= 0) return;
    // 待機の途中で別の計算が始まることがある。送信や状態変化のたびに待機の起点を更新する。
    const poll = timeoutMs === undefined && !helperMissing ? available : undefined;
    function arm(elapsed: number) {
      const freeMiB = poll ? poll() / 2 ** 20 : Infinity;
      const pressure = freeMiB < 512 ? 30_000 : freeMiB < 768 ? 60_000 : Infinity;
      const remaining = Math.min(timeout, helperMissing ? 1000 : pressure) - elapsed;
      if (remaining <= 0) return release();
      const delay = poll ? Math.min(15_000, remaining) : remaining;
      timer = setTimeout(() => arm(elapsed + delay), delay);
      timer.unref?.();
    }
    function release() {
      const next = current?.resumeOptions();
      if (!next || !current) return schedule();
      opts = next;
      const old = current;
      current = undefined;
      idle = false;
      // 休止の終了通知は転送しない。終了中に届いた送信は close を待ってから一度だけ再開する。
      closing = old.stop().catch(() => {
        if (!stopped) emit({ type: 'error', fatal: false, message: '待機中の Codex を終了できませんでした' });
      });
    }
    arm(0);
  }

  async function open(resuming: boolean) {
    await closing;
    if (stopped) throw new Error('セッションは停止しています');
    if (resuming && beforeResume) {
      await beforeResume();
      if (stopped) throw new Error('セッションは停止しています');
    }
    helperMissing = false;
    const session = create(opts, (event) => {
      if (current !== session) return;
      // 更新前の app-server が古い補助プログラムを探し続ける場合に備える。
      // 実行中には触れず、次の安全な待機時に休止する。コマンドの再送はしない。
      if (event.type === 'tool' && event.name === 'commandExecution' && event.state === 'failed' &&
          /^Failed to create unified exec process: .*setup refresh failed to launch helper: .*codex-windows-sandbox-setup\.exe.*program not found/i.test(event.output ?? '')) {
        helperMissing = true;
      }
      if (event.type === 'status') {
        idle = event.status === 'idle';
        if (event.status === 'stopped') stopped = true;
      }
      if (event.type === 'status' || event.type === 'subagent') schedule();
      emit(event);
    });
    current = session;
    await session.start();
    return session;
  }

  await open(!!opts.resumeToken);
  return {
    async send(action: UserAction) {
      if (stopped) throw new Error('セッションは停止しています');
      if (!current && !opening && action.type === 'interrupt') return;
      actions++;
      clearTimeout(timer);
      try {
        if (!current && !opening) opening = open(true).finally(() => { opening = undefined; });
        const session = opening ? await opening : current;
        if (stopped || !session) throw new Error('セッションは停止しています');
        await session.send(action);
      } finally {
        actions--;
        schedule();
      }
    },
    async stop() {
      clearTimeout(timer);
      if (stopped) return current?.stop() ?? closing;
      stopped = true;
      if (current) return current.stop();
      await closing;
      emit({ type: 'status', status: 'stopped' });
    },
  };
}
