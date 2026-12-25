import type { RpcClient, Wire } from './rpc.ts';

// 終了したターンの本文・コマンド出力は子の発見に不要。進行中と子の最新だけは復元に使う。
function summary(turn: Wire): Wire {
  return { id: turn.id, status: turn.status, items: (turn.items ?? []).filter((item: Wire) =>
    item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall') };
}

/** 同じ会話の休止をまたいで保持する。CLI のカーソルはリクエスト列をまたいで再利用しない。 */
export class ResumeHistory {
  private saved = new Map<string, Wire[]>();

  clear() { this.saved.clear(); }

  async read(rpc: RpcClient, threadId: string, thread: Wire, child: boolean): Promise<Wire[]> {
    const saved = this.saved.get(threadId);
    this.saved.delete(threadId);
    if (thread.historyMode !== 'paginated') return thread.turns ?? [];
    const anchor = saved?.at(-1);
    const turns = new Map<string, Wire>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let latest: Wire | undefined;
    let match = false;
    do {
      const page = await rpc.request('thread/turns/list', {
        threadId, itemsView: 'full', sortDirection: anchor ? 'desc' : 'asc', limit: anchor ? 4 : 16, deferImages: true,
        ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(page.data)) throw new Error('サブエージェントの履歴を取得できません');
      for (const turn of page.data) {
        if (typeof turn?.id !== 'string' || !turn.id) throw new Error('履歴のターンを識別できません');
        const compact = summary(turn);
        turns.set(turn.id, turn.status === 'inProgress' ? turn : compact);
        if (child && (!anchor || !latest || latest.id === turn.id)) latest = turn;
        // 巻き戻しや履歴差し替えで境界が一致しないときは、そのまま先頭までたどる。
        if (anchor && turn.id === anchor.id && JSON.stringify(compact) === JSON.stringify(anchor)) {
          match = true;
          break;
        }
      }
      if (match) break;
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error('サブエージェントの履歴のページが重複しています');
      if (cursor) cursors.add(cursor);
    } while (cursor);

    const ordered = [...turns.values()];
    if (anchor) ordered.reverse();
    if (match && saved) ordered.unshift(...saved.slice(0, -1));
    // 再起動・明示停止で破棄。長い会話や子が多い会話でも常駐量を制限する。
    if (ordered.length && ordered.length <= 1024 && this.saved.size < 16 &&
        ordered.every(turn => turn.status !== 'inProgress')) {
      const bytes = [...this.saved.values(), ordered].reduce((n, list) => n + Buffer.byteLength(JSON.stringify(list)), 0);
      if (bytes <= 128 * 1024) this.saved.set(threadId, ordered.slice());
    }
    if (child && latest && latest.id === ordered.at(-1)?.id) ordered[ordered.length - 1] = latest;
    return ordered;
  }
}

/** clientUserMessageId は履歴の userMessage.clientId として保存され、再起動後も照合できる。 */
export async function findMessageTurn(rpc: RpcClient, threadId: string, messageId: string, visit?: (turn: Wire) => void): Promise<Wire> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await rpc.request('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'desc', deferImages: true, limit: 16, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error('会話の履歴を取得できません');
    for (const turn of page.data) {
      visit?.(turn);
      const users = (turn.items ?? []).filter((item: Wire) => item.type === 'userMessage');
      if (users[0]?.clientId === messageId) {
        if (turn.status === 'inProgress') throw new Error('実行中のターンは巻き戻し・フォークできません');
        return turn;
      }
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor)) throw new Error('会話の履歴のページが重複しています');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  throw new Error('発言に対応するターンが見つかりません。実行中の追加指示や古い発言は対象にできません');
}
