// 停止前に検査済みの配信物を用意し、起動を確認するまで元の配信物を保持する。
import { checkSource, setWebCommit, stageRelease, verifyDeployment, webCommit } from './deploy-guard.mjs';
import { ensureDeps, git } from './lib.mjs';

export async function restartRelease(tree, { from, to, lockChanged, log, notes, stop, start, stopCandidate }) {
  const web = webCommit(tree, from);
  const stage = stageRelease(tree, to, ['hub', 'web'], log);
  let stopped = false;
  try {
    // 準備中に配信先が変更された場合も、稼働中の Hub は止めない。
    verifyDeployment(tree, from, log);
    stopped = await stop();
    if (!stopped) return;
  } finally {
    if (!stopped) stage.finish();
  }

  let starting = false;
  try {
    git(tree, 'merge', '-q', '--ff-only', to);
    setWebCommit(tree, to, to);
    if (lockChanged) ensureDeps(tree, log);
    stage.install();
    verifyDeployment(tree, to, log);
    starting = true;
    if (!await start(to)) throw new Error('新版の稼働を確認できません');
  } catch (e) {
    notes.push(e.message);
    if (starting && !await stopCandidate()) {
      notes.push('使用中のため切り戻しを保留');
      stage.finish();
      return 'failed';
    }
    log('更新に失敗したため、停止前の配信ファイルに戻す');
    stage.finish(true);
    const head = git(tree, 'rev-parse', 'HEAD');
    if (head !== from) {
      checkSource(tree, to);
      git(tree, 'reset', '-q', '--keep', from);
    }
    setWebCommit(tree, from, web);
    if (lockChanged) ensureDeps(tree, log);
    verifyDeployment(tree, from, log);
    if (await start(from)) return 'rolled_back';
    notes.push('旧版の稼働を確認できません。Hub の起動ログを確認してください');
    return 'failed';
  }
  stage.finish();
  return 'restarted';
}
