/** ペイン間で大きな変換を直列化する。待機中・実行中のどちらでも解除できる。 */
export function previewQueue() {
  const queue = new Set<() => void>();
  let busy = false;
  function next() {
    if (busy) return;
    const start = queue.values().next().value;
    if (!start) return;
    queue.delete(start);
    busy = true;
    start();
  }
  return (run: (done: () => void) => () => void) => {
    let cancel: (() => void) | undefined;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      busy = false;
      next();
    };
    const start = () => {
      try { cancel = run(done); }
      catch (error) { done(); throw error; }
    };
    queue.add(start);
    next();
    return () => {
      if (finished || queue.delete(start)) return;
      try { cancel?.(); } finally { done(); }
    };
  };
}
