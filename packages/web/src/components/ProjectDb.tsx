import { english, t } from '../lib/lang.ts';
import { useState } from 'react';
import type { FolderEntry } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { openNoticeUrl } from '../lib/push.ts';
import { openSession, setDraft, showToast } from '../lib/store.ts';

const choices = [
  ['basic', '基本 / Basic · Todo'],
  ['design', '開発・設計 / Design · Todo ＋ 決定記録'],
  ['research', '調査・学習 / Research · Todo ＋ 知識'],
  ['order', '購入・手配 / Orders · Todo ＋ 発注管理'],
  ['custom', 'AI に頼んで作る / Ask AI · Todo ＋ 相談'],
] as const;

export function DbChoice({ value, change }: {value: string; change: (v: string) => void}) {
  return <label style={{ display: 'grid', gap: 8, padding: '8px 16px' }}>
    AIDB 管理表 / Project database
    <select className="select" value={value} style={{ minHeight: 44, maxWidth: '100%' }} onChange={e => change(e.target.value)}>
      <option value="">後で設定 / Later</option>
      {choices.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
    </select>
    {value && <small>{t("既存の表を優先します。新規はフォルダに .aidb と質問・回答欄付きの Todo を作り、必要な場合にこの DB 限定の鍵を Hub に保存します。外部への発注や自動送信は行いません。", "Existing tables are reused. For new projects we create .aidb with a Todo table for questions and answers. The Hub stores a key for this database if needed. No orders or messages are sent automatically.")}</small>}
  </label>;
}

export async function connectDb(f: FolderEntry, template: string, close: () => void) {
  const { db } = await api.prepareDb(f.path, template);
  if (template === 'custom') {
    const { startSessionIn } = await import('./NewSession.tsx');
    const s = await startSessionIn(f);
    if (!s) return;
    setDraft(s.id, english ? 'Help me design a table for AIDB database ' + db + '. Review the existing schema, propose fields, types, options, permissions and columns. Wait for approval. Use the official CLI, keep existing tables and verify with aidb check. My goal is ' : 'aidb の DB「' + db + '」の管理表を相談したいです。現在の定義を確認し、項目・型・選択肢、人と AI の編集範囲、一覧表示を提案してください。承認を待ち、既存の表を消さず公式 CLI で作成して aidb check で確認してください。用途は ');
    close();
    openSession(s.id);
  } else {
    close();
    openNoticeUrl('#/t/' + encodeURIComponent(db) + '?' + new URLSearchParams({path:f.path,agent:f.agent}));
  }
}

export function ProjectDb({ folder, leave }: {folder: FolderEntry; leave: () => void}) {
  const [choice, select] = useState('');
  const [busy, setBusy] = useState(false);
  if (folder.machine) return <p>{t("SSH 先の AIDB は未対応です。", "AIDB on remote SSH hosts is not supported yet.")}</p>;
  return <details>
    <summary style={{ minHeight: 44 }}>{t("AIDB を接続・相談", "Connect AIDB or ask AI")}</summary>
    <DbChoice value={choice} change={select} />
    <button className="btn" disabled={busy || !choice} onClick={async () => {
      setBusy(true);
      try { await connectDb(folder, choice, leave); }
      catch (e) { showToast((e as Error).message); }
      finally { setBusy(false); }
    }}>{busy ? t("準備中…", "Preparing…") : t("接続して開く", "Connect and open")}</button>
  </details>;
}
