/** ページの先頭を監視する。初回の通知も受け取るので、スクロールできない間も読み進められる。 */
export function watchHistoryStart(root: HTMLElement, marker: HTMLElement, load: () => void): () => void {
  const observer = new IntersectionObserver((entries) => {
    if (entries.at(-1)?.isIntersecting && root.clientHeight > 0) load();
  }, { root, rootMargin: '200px 0px 0px' });
  observer.observe(marker);
  return () => observer.disconnect();
}

/** 履歴を上に足す前の行を基準にする。通信中のスクロールや末尾への追記は補正しない。 */
export function captureHistoryPosition(root: HTMLElement, marker: HTMLElement): () => void {
  const height = root.scrollHeight;
  const top = root.getBoundingClientRect().top;
  let row = marker.nextElementSibling;
  while (row && row.getBoundingClientRect().bottom <= top) row = row.nextElementSibling;
  const offset = (el: Element) => el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  const before = row ? offset(row) : 0;
  return () => {
    // ページ境界の作業詳細がまとまって元の行がなくなった場合は、高さの差で補う。
    root.scrollTop += row && root.contains(row) ? offset(row) - before : root.scrollHeight - height;
  };
}
