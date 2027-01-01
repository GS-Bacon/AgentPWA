/** 勢いよく遡っても先頭で止まりにくいよう、少し手前で前のページを読む。 */
export function watchHistoryStart(root: HTMLElement, marker: HTMLElement, load: () => void): () => void {
  const observer = new IntersectionObserver((entries) => {
    if (entries.at(-1)?.isIntersecting && root.clientHeight > 0) load();
  }, { root, rootMargin: '800px 0px 0px' });
  observer.observe(marker);
  return () => observer.disconnect();
}

/** 画面上端の行を基準にする。通信中のスクロールや末尾への追記は補正しない。 */
export function captureHistoryPosition(root: HTMLElement, marker: HTMLElement): () => void {
  const height = root.scrollHeight;
  const top = root.getBoundingClientRect().top;
  const offset = (el: Element) => el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  // 境界の作業詳細や返答が前のページとまとまったら、次の行を使う。
  const anchors: { row: Element; before: number }[] = [];
  for (let row = marker.nextElementSibling; row && anchors.length < 2; row = row.nextElementSibling) {
    if (row.getBoundingClientRect().bottom > top) anchors.push({ row, before: offset(row) });
  }
  return () => {
    const saved = anchors.find(({ row }) => root.contains(row));
    const delta = saved ? offset(saved.row) - saved.before : Math.max(0, root.scrollHeight - height);
    if (delta) root.scrollTop += delta;
  };
}
