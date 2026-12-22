// 入力欄の履歴（ターミナルのように、↑ でそのセッションで前に送った発言を呼び出す）
import { splitHandoffs, type SessionEvent } from '@agentpwa/shared';

/** 別のセッションの AI から届いた発言の書き出し（Hub が先頭に付ける。自分で打った発言ではないので履歴に入れない） */
const FROM_SESSION = '[AgentPWA] ';

/**
 * セッションで送った発言を古い順に返す。
 * サブエージェントへの指示と別のセッションからのメッセージは除き、続けて同じ文を送ったときは 1 つにまとめる。
 * 巻き戻しで画面から消えた発言も残す（ターミナルの履歴と同じく、打ったものはすべて呼び出せるように）。
 */
export function historyOf(events: readonly SessionEvent[] | undefined): string[] {
  const out: string[] = [];
  for (const ev of events ?? []) {
    if (ev.type !== 'message' || ev.role !== 'user' || ev.parentToolId) continue;
    const text = splitHandoffs(ev.text).text.trim();
    if (!text || text.startsWith(FROM_SESSION)) continue;
    if (out[out.length - 1] !== text) out.push(text);
  }
  return out;
}

/**
 * ↑ / ↓ を履歴の移動に使うかどうか。使わないときは、普段どおり入力欄の中でカーソルを動かす。
 * - ↑: 入力欄が空か、カーソルが先頭にあるとき。履歴を見ているあいだは、カーソルが 1 行目にあれば
 * - ↓: 履歴を見ているあいだで、カーソルが最後の行にあるとき
 * 範囲を選んでいるときは使わない。
 */
export function wantsHistory(dir: 'up' | 'down', value: string, start: number, end: number, browsing: boolean): boolean {
  if (start !== end) return false;
  if (dir === 'up') return value === '' || start === 0 || (browsing && !value.slice(0, start).includes('\n'));
  return browsing && !value.slice(start).includes('\n');
}
