/** ページの先頭を監視する。初回の通知も受け取るので、スクロールできない間も読み進められる。 */
export function watchHistoryStart(root: HTMLElement, marker: HTMLElement, load: () => void): () => void {
  let pending: MutationObserver | undefined;
  const observer = new IntersectionObserver((entries) => {
    pending?.disconnect();
    if (!entries.at(-1)?.isIntersecting || !root.clientHeight) return;
    // 一気に遡ると、先頭の組の描画と同時に通知が来る。仮の高さのまま位置を記録しない。
    const first = marker.nextElementSibling;
    if (!first?.hasAttribute('data-placeholder')) return load();
    pending = new MutationObserver(() => {
      if (first.hasAttribute('data-placeholder')) return;
      pending?.disconnect();
      if (root.clientHeight > 0) load();
    });
    pending.observe(first, { attributeFilter: ['data-placeholder'] });
  }, { root, rootMargin: '200px 0px 0px' });
  observer.observe(marker);
  return () => {
    pending?.disconnect();
    observer.disconnect();
  };
}

// 作業詳細内の発言は折りたたまれるので、会話本体の発言だけを使う。
const messages = '.transcript-group > [data-answer], .transcript-group > [data-history-key]';
const messageKey = (el: HTMLElement) => el.dataset.answer ?? el.dataset.historyKey;

/** 画面上端の発言を基準にする。通信中のスクロールや末尾への追記は補正しない。 */
export function captureHistoryPosition(root: HTMLElement, marker: HTMLElement) {
  const height = root.scrollHeight;
  const top = root.getBoundingClientRect().top;
  let row = marker.nextElementSibling;
  while (row && row.getBoundingClientRect().bottom <= top) row = row.nextElementSibling;
  const offset = (el: Element) => el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  const before = row ? offset(row) : 0;
  const positions = new Map<string, number>();
  for (const el of root.querySelectorAll<HTMLElement>(messages)) {
    if (el.getBoundingClientRect().bottom <= top) continue;
    const key = messageKey(el);
    if (key) positions.set(key, offset(el));
    // ページ境界の返答が前の断片とまとまってキーが変わる場合に備える。
    if (positions.size === 2) break;
  }
  const restore = () => {
    // 組が作り直されると、描画前の仮の高さを含む全体の差は使えない。
    if (positions.size) {
      for (const el of root.querySelectorAll<HTMLElement>(messages)) {
        const key = messageKey(el);
        if (!key) continue;
        const previous = positions.get(key);
        if (previous === undefined) continue;
        root.scrollTop += offset(el) - previous;
        return;
      }
    }
    // 発言が残らなければ、元の組か上に増えた高さを使う。
    root.scrollTop += row && root.contains(row) ? offset(row) - before : Math.max(0, root.scrollHeight - height);
  };
  return { positions, restore };
}
