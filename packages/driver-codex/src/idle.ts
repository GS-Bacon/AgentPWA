import type { DriverEvent, DriverSession, StartOptions, UserAction } from '@agentpwa/shared';
import type { CodexSession } from './session.ts';

/** Hub から見た会話は維持し、待機中の app-server だけを手放す。 */
export async function startWithIdleRelease(
  opts: StartOptions,
  emit: (event: DriverEvent) => void,
  create: (options: StartOptions, publish: typeof emit) => CodexSession,
  timeout = 20 * 60_000,
): Promise<DriverSession> {
  let current: CodexSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> = Promise.resolve();
  let opening: Promise<CodexSession> | undefined;
  let stopped = false;
  let idle = false;
  let actions = 0;

  function schedule() {
    clearTimeout(timer);
    if (stopped || !idle || !current || actions || timeout <= 0) return;
    timer = setTimeout(() => {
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
    }, timeout);
    timer.unref?.();
  }

  async function open() {
    await closing;
    if (stopped) throw new Error('セッションは停止しています');
    const session = create(opts, (event) => {
      if (current !== session) return;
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

  await open();
  return {
    async send(action: UserAction) {
      if (stopped) throw new Error('セッションは停止しています');
      if (!current && !opening && action.type === 'interrupt') return;
      actions++;
      clearTimeout(timer);
      try {
        if (!current && !opening) opening = open().finally(() => { opening = undefined; });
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
