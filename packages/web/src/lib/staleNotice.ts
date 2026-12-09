// 出ている OS の通知のうち、もう済んだもの（ほかの端末で既読にした・許可を済ませたなど）を見分ける（docs/architecture.md の 5.3）。
// Web Push は送ったあとに取り消せず、閉じていた端末を開くと、ためられていた通知がまとめて届く。
// 画面が Hub とつながったら、今のセッションの状態と比べて、済んだ通知を閉じる（notify.ts の closeStaleNotifications）。
import type { NoticeKind, SessionSummary } from '@agentpwa/hub/api';

/** 通知の tag（session:<id>）からセッションの ID。セッションの通知でなければ null */
export function sessionIdOfTag(tag: string | undefined): string | null {
  const m = /^session:(.+)$/.exec(tag ?? '');
  return m ? m[1] : null;
}

/**
 * その通知はもう済んだか（閉じてよいか）。セッションの通知だけを見る（aidb の Todo や試しの通知は閉じない）。
 * kind は通知を出したときの種類（同じセッションの通知は tag で置き換わるので、最後のもの）。無いもの（前の版の通知）は、
 * 一覧の「あなたの番」でもエラーでもなければ済んだとみなす。
 * viewing は、この端末で今そのセッションを見ているか（見ていれば通知は要らない）
 */
export function isStaleNotice(n: { tag?: string; kind?: NoticeKind }, sessions: Record<string, SessionSummary>, viewing: (id: string) => boolean = () => false): boolean {
  const id = sessionIdOfTag(n.tag);
  if (!id) return false;
  const s = sessions[id];
  if (!s || s.archived) return true;
  if (viewing(id)) return true;
  switch (n.kind) {
    case 'approval':
      return s.pendingApprovals.length === 0;
    case 'question':
      return s.pendingQuestions.length === 0 || !!s.laterSince;
    case 'done':
      return !(s.status === 'idle' && s.unread) || !!s.laterSince;
    case 'error':
      return s.status !== 'error';
    default:
      return !(s.rank <= 3 || s.status === 'error');
  }
}
