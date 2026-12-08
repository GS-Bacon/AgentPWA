// 画面の中のトースト（docs/architecture.md の 5.3）。画面を見ているときに、ほかのセッションの許可待ち・質問・完了などを知らせる。
// 押すとそのセッション（aidb の Todo）を開く。出し方は lib/notify.ts が決める
import type { NoticeKind } from '@agentpwa/hub/api';
import { dismissNoticeToast, NOTICE_LABEL, useNoticeToasts } from '../lib/notify.ts';
import { openNoticeUrl } from '../lib/push.ts';
import { IconClose } from './Icons.tsx';

const TONE: Record<NoticeKind, string> = {
  approval: 'var(--attention)',
  question: 'var(--question)',
  done: 'var(--unread)',
  error: 'var(--danger)',
  todo: 'var(--question)',
};

export function NoticeToasts() {
  const toasts = useNoticeToasts();
  if (toasts.length === 0) return null;
  return (
    <div className="notice-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="notice-toast" style={{ borderLeftColor: TONE[t.kind] }}>
          <button
            className="notice-main"
            onClick={() => {
              dismissNoticeToast(t.id);
              openNoticeUrl(t.url);
            }}
            data-hover="押すと開きます"
          >
            <span className="notice-kind" style={{ color: TONE[t.kind] }}>
              {NOTICE_LABEL[t.kind]}
            </span>
            <span className="notice-title">{t.title}</span>
            {t.body && <span className="notice-body">{t.body}</span>}
          </button>
          <button className="btn btn-ghost btn-icon" aria-label="閉じる" onClick={() => dismissNoticeToast(t.id)}>
            <IconClose size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
