// 常駐部が保持するもの（待ち受け・保存先・設定監視・接続）の変更はプロセスごと入れ替える。
import fs from 'node:fs';
import path from 'node:path';
import { DEPLOY_OWNER_FILE, deployOwner, runningHubCommit, sleep } from './lib.mjs';

export const passive = f => /^(docs\/|scripts\/)|\.md$/.test(f);
export const webOnly = f => passive(f) || f.startsWith('packages/web/');
const stable = /^packages\/hub\/src\/(main|live-update|db|config|hub-log|local-runner|machines|machine-fs|access|session-token|autoconfig|redact)\.ts$/;

export function canReload(files, info) {
  return info?.liveUpdate?.version === 1 && info.liveUpdate.remaining > 0 && files.every(f => webOnly(f) ||
    (/^packages\/(driver-[^/]+|hub|shared)\/(src|test|fixtures)\//.test(f)
      && !stable.test(f) && !f.startsWith('packages/shared/src/')));
}

export function canPreviewWeb(files) {
  return !files.some(f => f.startsWith('packages/shared/src/') || /^packages\/hub\/src\/(api|server)\.ts$/.test(f));
}

// 本番の外の予約ファイルで依頼する。HTTP の管理用 API や任意のファイル名は受け付けない。
export async function requestSwitch(action, from, to, hash) {
  const file = path.join(path.dirname(DEPLOY_OWNER_FILE), 'live-request.json');
  const pid = process.pid;
  const until = Date.now() + (action === 'stop' ? 8000 : 30000);
  const tmp = file + '.' + pid;
  fs.writeFileSync(tmp, JSON.stringify({ pid, from, to, hash, until, action }));
  fs.renameSync(tmp, file);
  try {
    do {
      await sleep(500);
      let ack;
      try { ack = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'live-response.json'), 'utf8')); }
      catch { /* 応答前 */ }
      if (ack?.pid === pid && ack.until === until) {
        if (ack.result !== 'stopping' || action !== 'stop') return false;
        // タスクの親は Hub の終了を待っている。実際に終了した後でのみ起動し直す。
        for (let i = 0; i < 120; i++) {
          try { process.kill(ack.hubPid, 0); }
          catch (e) { return e.code === 'ESRCH'; }
          await sleep(250);
        }
        throw new Error('Hub の終了を確認できません');
      }
      if (action === 'reload' && await runningHubCommit() === to) return true;
    } while (Date.now() < until && (action === 'stop' || deployOwner(DEPLOY_OWNER_FILE) === pid));
    return false;
  } finally {
    fs.rmSync(file, { force: true });
  }
}
