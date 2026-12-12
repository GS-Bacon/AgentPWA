import type { RpcClient, Wire } from './rpc.ts';

/** clientUserMessageId は履歴の userMessage.clientId として保存され、再起動後も照合できる。 */
export async function findMessageTurn(rpc: RpcClient, threadId: string, messageId: string): Promise<Wire> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await rpc.request('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error('会話の履歴を取得できません');
    for (const turn of page.data) {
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
