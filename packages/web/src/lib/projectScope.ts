import { parsePeerMessage, splitAidbRefs, splitHandoffs } from '@agentpwa/shared';
import type { FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import type { Item } from './transcript.ts';

// 最後の確定回答だけを採用する。AI の出力を移動先や引き継ぎ本文に使わない。
export function scopeRequest(items: readonly Item[], session: SessionSummary) {
  if (session.archived || session.projectClosed || !['idle', 'stopped'].includes(session.status)) return;
  const answer = items.at(-1);
  if (answer?.kind !== 'assistant' || answer.streaming || !answer.text.trimStart().startsWith('【依頼先を確認】')) return;
  for (let i = items.length - 2; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== 'user') continue;
    const seq = Number(item.key.slice(1));
    if (!Number.isSafeInteger(seq) || seq <= 0 || session.scopeDismissed === seq) return;
    const { text } = splitHandoffs(item.text);
    if (parsePeerMessage(text) || text.startsWith('[AgentPWA]')) return;
    return { seq, text: splitAidbRefs(text)?.text ?? text, files: !!item.attachments?.length, reason: answer.text.slice(0, 300) };
  }
}

export type ScopeRequest = NonNullable<ReturnType<typeof scopeRequest>>;

// 候補の情報は端末内でだけ比較する。点数が同じなら同じ AI を優先し、同点は人に選んでもらう。
export function suggestProject(folders: FolderEntry[], agent: SessionSummary['agent'], request: ScopeRequest) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
  const text = normalize(request.text.slice(0, 1200));
  const terms = new Set((text + ' ' + normalize(request.reason)).match(/[a-z][a-z0-9_-]{2,}|[一-龠]{2,}|[ァ-ヶー]{3,}/g));
  for (const word of ['確認','担当','範囲','依頼','依頼先','作業','開発','プロジェクト','the','for','this','project']) terms.delete(word);
  let best: FolderEntry | undefined;
  let high = 0;
  for (const folder of folders) {
    const name = normalize(folder.name);
    const scope = normalize(folder.scope ?? '');
    let score = name.length >= 2 && text.includes(name) ? 20 : 0;
    for (const term of terms) score += name.includes(term) ? 4 : scope.includes(term) ? 1 : 0;
    if (!score) continue;
    score = score * 2 + Number(agent === folder.agent);
    if (score > high) { high = score; best = folder; }
    else if (score === high) best = undefined;
  }
  return best;
}
