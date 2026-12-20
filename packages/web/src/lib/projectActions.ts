import type { ProjectTarget, TrashEntry } from '@agentpwa/hub/api';
import { api } from './api.ts';
import { askConfirm, run, showToast } from './store.ts';
import { askText } from './textPrompt.ts';
import { AGENT_LABEL } from './format.ts';

type Project = ProjectTarget & { name: string; archived?: boolean };

function target({ path, agent, machine }: Project): ProjectTarget {
  return { path, agent, machine };
}

export async function toggleArchive(p: Project) {
  if (!p.archived && !(await askConfirm({
    title: 'プロジェクトをアーカイブ',
    body: [p.name + '（' + AGENT_LABEL[p.agent] + '）', '実行中のセッションを停止します。フォルダと会話履歴は残り、解除すると元の一覧に戻ります。'],
    confirmLabel: 'アーカイブ',
  }))) return;
  if (await run(() => api.archiveProject({ ...target(p), archived: !p.archived }))) {
    showToast(p.archived ? 'アーカイブを解除しました' : 'プロジェクトをアーカイブしました');
  }
}

export async function deleteProject(p: Project) {
  const ref = target(p);
  const preview = await run(() => api.previewDelete(ref));
  if (!preview) return;
  const { folderName, revision, projects, git, aidb } = preview;
  const confirm = await askText({
    title: 'プロジェクトを削除',
    body: [
      preview.machineName + ' ／ ' + preview.path,
      ...projects.map((x) => x.name + '（' + AGENT_LABEL[x.agent] + '）'),
      ...(projects.length > 1 ? ['共有するすべてのプロジェクトが対象です。'] : []),
      ...(aidb ? ['.aidb 内の Todo データも移動します。'] : []),
      ...(git === 'dirty' ? ['未コミットの変更があります。'] : git === 'unknown' ? ['Git の変更状態を確認できません。'] : []),
      '全セッションを停止し、登録を外してフォルダごと AgentPWA のごみ箱へ移動します。履歴は閲覧でき、設定から復元できます。ディスク容量は空きません。',
    ],
    label: '確認のため「' + folderName + '」と入力してください',
    requiredValue: folderName,
    confirmLabel: 'ごみ箱に移動',
  });
  if (confirm === folderName && await run(() => api.trashProject({ ...ref, confirm, revision }))) showToast('設定のごみ箱へ移動しました');
}

export async function restoreProject(e: Pick<TrashEntry, 'id' | 'path'>) {
  if (!(await askConfirm({ title: 'プロジェクトを復元', body: [e.path, '元の場所にフォルダを戻し、共有していた登録も復元します。'], confirmLabel: '復元' }))) return;
  if (await run(() => api.restoreProject(e.id))) showToast('プロジェクトを復元しました');
}
