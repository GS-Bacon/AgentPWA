// Todo の行・詳細の見出しの、右クリック・長押しのメニュー（一覧のペインと、会話の番号から開く詳細のペインで共通）。
// - 新しいセッションで扱う: そのプロジェクトでまだ何も送っていないセッションを作って開き、入力欄に @ID を入れる（送らない）
// - 入力欄に入れる: この DB を使うプロジェクトのセッションのうち、最後に入力欄を触ったものへ @ID を入れる
import type { FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import { aidbDbFor } from '../../lib/aidb.ts';
import { insertRefs, refTargetFor, sessionsForDb } from '../../lib/aidbRefs.ts';
import { AGENT_LABEL } from '../../lib/format.ts';
import { getState, openSession, setDraft, showInfo, showToast } from '../../lib/store.ts';
import type { MenuItem } from '../common.tsx';
import { startSessionIn } from '../NewSession.tsx';
import { copyText } from '../PathMarkdown.tsx';
import { isTodoWindow, todoHost } from './todoHost.ts';

/** 新しいセッションを作って開き、入力欄に @ID を入れる */
export async function startWithRefs(folder: FolderEntry | undefined, ids: string[]): Promise<void> {
  if (!folder) {
    showToast('このプロジェクトが見つかりません');
    return;
  }
  const host = todoHost();
  if (!host && isTodoWindow()) {
    showToast('元のタブに接続できません。「ペインに戻す」で会話の画面を開いてください');
    return;
  }
  const s = await (host?.startSessionIn ?? startSessionIn)(folder);
  if (!s) return;
  (host?.setDraft ?? setDraft)(s.id, `${ids.map((id) => `@${id}`).join(' ')} `);
  (host?.openSession ?? openSession)(s.id);
  if (host) window.opener.focus();
}

/** 最後に入力欄を触ったセッションへ @ID を入れる（無ければ知らせる） */
export function refInto(db: string, ids: string[]): void {
  const host = todoHost();
  const t = host?.target(db)?.id ?? refTargetFor(db, getState().info, getState().sessions);
  if (!t) {
    showToast('この DB を使うプロジェクトの入力欄が開いていません。右クリック・長押しで AI を選ぶと新しいセッションを開けます。');
    return;
  }
  if ((host?.insertRefs ?? insertRefs)(t, ids).length === 0) showInfo('もう入っています');
  else if (host) showInfo('元のタブの入力欄に入れました');
}

/** メニューの項目（新しいセッション・入力欄・まとめて入れる・ID のコピー） */
export function refMenuItems({
  db,
  folder,
  id,
  refTarget,
  below = [],
}: {
  db: string;
  /** DB の候補に含まれていなければ先頭に加えるプロジェクト */
  folder: FolderEntry | undefined;
  id: string;
  /** 「入力欄に入れる」の入る先（useRefTarget） */
  refTarget: SessionSummary | null;
  /** 一緒に入れられる下の行（ツリーの子孫など） */
  below?: string[];
}): MenuItem[] {
  const items: MenuItem[] = [];
  const host = todoHost();
  if (host) refTarget = host.target(db);
  const info = getState().info;
  const targets = (info?.folders ?? []).filter(f => aidbDbFor(info, f.path) === db && !f.hidden);
  if (folder && !targets.some(f => f.agent === folder.agent && f.path === folder.path)) targets.unshift(folder);
  for (const target of targets) {
    items.push({
      label: `${AGENT_LABEL[target.agent]} で新しいセッション（${target.name}）`,
      onClick: () => void startWithRefs(target, [id]),
    });
  }
  if (refTarget) items.push({ label: `入力欄に入れる（→ ${refTarget.title}）`, onClick: () => refInto(db, [id]) });
  else {
    for (const s of !host && isTodoWindow() ? [] : sessionsForDb(db).slice(0, 3)) {
      items.push({
        label: `「${s.title}」の入力欄に入れる`,
        onClick: () => {
          (host?.insertRefs ?? insertRefs)(s.id, [id]);
          (host?.openSession ?? openSession)(s.id);
          if (host) window.opener.focus();
        },
      });
    }
  }
  if (below.length > 0 && (refTarget || folder)) {
    const all = [id, ...below];
    items.push({ label: `下の行もまとめて入れる（${all.length} 件）`, onClick: () => (refTarget ? refInto(db, all) : void startWithRefs(folder, all)) });
  }
  items.push({
    label: 'ID をコピー',
    onClick: () => void copyText(id).then((ok) => (ok ? showInfo(`${id} をコピーしました`) : showToast('コピーできませんでした'))),
  });
  return items;
}
