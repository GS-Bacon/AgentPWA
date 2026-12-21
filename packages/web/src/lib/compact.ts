// 会話の圧縮（自動の圧縮・/compact）の表示に使う文言

/** トークン数を短く書く（235082 → 「23.5万」、9800 → 「9,800」） */
export function tokenLabel(n: number): string {
  if (n < 10_000) return n.toLocaleString('ja-JP');
  const man = n / 10_000;
  return `${man >= 100 ? Math.round(man) : Math.round(man * 10) / 10}万`;
}

/** 区切り線には前後の量と、丸める前のトークン数から求めた削減率を出す。 */
export function compactAmount({ preTokens: before, postTokens: after }: { preTokens?: number; postTokens?: number }): string {
  if (before === undefined) return after === undefined ? '' : `圧縮後 ${tokenLabel(after)}トークン`;
  if (after === undefined) return `圧縮前 ${tokenLabel(before)}トークン`;
  const tokens = `${tokenLabel(before)} → ${tokenLabel(after)}トークン`;
  if (before <= after) return tokens;
  const percent = Math.round(((before - after) / before) * 1000) / 10;
  return percent > 0 ? `${tokens}（−${percent}%）` : tokens;
}

/** 圧縮のきっかけ */
export function compactTriggerLabel(trigger: 'auto' | 'manual' | undefined): string | undefined {
  if (trigger === 'auto') return '自動';
  if (trigger === 'manual') return '/compact で手動';
  return undefined;
}

/** 「自動・約 23.5万 → 1.5万トークン」のような説明。分からないところは省く */
export function compactDetail(c: { trigger?: 'auto' | 'manual'; preTokens?: number; postTokens?: number }): string {
  const parts: string[] = [];
  const t = compactTriggerLabel(c.trigger);
  if (t) parts.push(t);
  if (c.preTokens !== undefined) {
    parts.push(
      c.postTokens !== undefined
        ? `約 ${tokenLabel(c.preTokens)} → ${tokenLabel(c.postTokens)}トークン`
        : `約 ${tokenLabel(c.preTokens)}トークン → 要約`,
    );
  }
  return parts.join('・');
}

/** 日時を「12/9 14:03」の形で書く */
export function shortDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
