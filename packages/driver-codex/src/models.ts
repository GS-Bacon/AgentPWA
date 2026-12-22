import type { ModelInfo } from '@agentpwa/shared';
import { isEffort } from './mapping.ts';
import type { RpcClient, Wire } from './rpc.ts';

/** セッションの検証とメニューの取得で、同じ全ページの一覧を使う。 */
export async function loadModels(rpc: RpcClient): Promise<Wire[]> {
  const models: Wire[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.request('model/list', { ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error('モデルの一覧を取得できません');
    models.push(...page.data);
    if (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor)) {
      throw new Error('モデルの一覧のページを確認できません');
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor)) throw new Error('モデルの一覧のページが重複しています');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

/** 同じ Driver・フォルダ・アカウントの連続起動だけで一覧を共有。認証と使用枠は共有しない。 */
export class StartupModels {
  private last?: { scope: string; at: number; models: Wire[] };

  clear() { this.last = undefined; }

  async read(rpc: RpcClient, scope?: string, requested?: string | null) {
    const prev = this.last;
    if (scope && prev?.scope === scope && Date.now() - prev.at < 60_000 &&
        (!requested || prev.models.some(m => m.model === requested || m.id === requested))) return prev.models;
    const models = await loadModels(rpc);
    if (scope && models.length) this.last = { scope, at: Date.now(), models };
    return models;
  }
}

export async function listModels(rpc: RpcClient): Promise<ModelInfo[]> {
  const models = await loadModels(rpc);
  // 現行の model/list は表示対象だけを返す。hidden を使う版にも対応し、
  // visibility / priority が届く版では明示された表示対象と順序を優先する。
  const priority = (model: Wire) => Number.isFinite(model.priority) ? model.priority : Infinity;
  return models.filter((model) => model && model.hidden !== true
    && (model.visibility === undefined || model.visibility === 'list')
    && typeof model.model === 'string' && !!model.model)
    .sort((a, b) => priority(a) - priority(b))
    .map((model): ModelInfo => ({
      value: model.model,
      label: typeof model.displayName === 'string' && model.displayName ? model.displayName : model.model,
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      ...(Array.isArray(model.supportedReasoningEfforts) ? {
        efforts: model.supportedReasoningEfforts.flatMap((option: Wire | null) => isEffort(option?.reasoningEffort) ? [option.reasoningEffort] : []),
      } : {}),
      ...(isEffort(model.defaultReasoningEffort) ? { defaultEffort: model.defaultReasoningEffort } : {}),
      ...(typeof model.isDefault === 'boolean' ? { isDefault: model.isDefault } : {}),
    }));
}
