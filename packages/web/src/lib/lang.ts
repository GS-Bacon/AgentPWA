/** 英語ブラウザの導入・接続・初回操作に使う。未対応の言語は日本語。 */
export const english = typeof window !== 'undefined' && typeof navigator !== 'undefined' && /^en(?:-|$)/i.test(navigator.language);
export function t(ja: string, en: string): string {
  return english ? en : ja;
}
