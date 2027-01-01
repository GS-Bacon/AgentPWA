// CLI の外で実行する Hub 操作。セッションから判定やフックの指定を受け取らない。
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { PERMISSION_MODES } from '@agentpwa/shared';
import type { Delegation, SessionSummary } from './api.ts';
import { isModeAllowed, type HubConfig } from './config.ts';
import { catalog } from './operation-catalog.ts';

type Decision = 'allow' | 'ask' | 'deny' | 'unknown';

// ホスト管理の実行ファイルに正規化済みの対象を標準入力で渡す。終了コードだけでは許可しない。
function runHook(file: string, input: { scope: string; [key: string]: unknown }): Promise<Decision> {
  if (!isAbsolute(file)) return Promise.resolve('unknown');
  return new Promise<Decision>(resolve => {
    const child = execFile(file, [], { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true },
      (err, stdout) => {
        if (!err) {
          try {
            const { decision, scope } = JSON.parse(stdout);
            if (scope === input.scope && (decision === 'allow' || decision === 'ask' || decision === 'deny')) {
              return resolve(decision);
            }
          } catch { /* 不明な応答は拒否する */ }
        }
        resolve('unknown');
      });
    if (!child.stdin) return resolve('unknown');
    child.stdin.on('error', () => resolve('unknown'));
    child.stdin.end(JSON.stringify(input) + '\n');
  }).catch(() => 'unknown' as const);
}

export async function permission(config: HubConfig, session: SessionSummary, row: Delegation, scope: string, scoped?: boolean): Promise<Decision> {
  const { id, agent, cwd, machine, permissionMode: mode } = session;
  const { operation, review } = row;
  const { input, before } = review!;
  const read = catalog[operation].read || operation === 'device.read';
  if (!PERMISSION_MODES.includes(mode)) return 'unknown';
  if (!isModeAllowed(config, cwd, agent, mode) || (mode === 'plan' && !read)) return 'deny';
  const hook = process.env.AGENTPWA_DELEGATION_HOOK;
  if (hook !== undefined) {
    const result = await runHook(hook, { scope, sessionId: id, agent, cwd, machine, mode, operation, read, input, before });
    if (result !== 'allow') return result;
  }

  // 連携 DB を AI 権限で扱う専用操作だけは、毎回確認でもプロジェクトの継続許可を使う。
  // 計画モードの書き込みと実行先の制限は上で判定済み。
  if (scoped && (operation === 'project.todo' || operation === 'project.saveTodo')) return 'allow';

  // 管理権限の付与や実行先の変更は自動化しない。通常の本人確認に限る。
  if (mode === 'ask' || operation.startsWith('access.') || operation === 'machine.save' || operation === 'machine.delete'
    || input.type === 'set_permission_mode' || input.allowFullAuto === true || input.permissionMode === 'full_auto'
    || input.defaultPermissionMode === 'full_auto') return 'ask';
  if (scoped !== undefined) return scoped && mode !== 'plan' ? 'allow' : 'ask';
  if (hook !== undefined) return 'allow';

  // 他の会話・プロジェクトや追加の権限には、ファイル編集の許可を流用しない。
  if (input.id === id && operation === 'session.mentions') return 'allow';
  if (mode === 'plan') return 'ask';
  if (operation === 'session.update' && input.id === id && input.archived === undefined) return 'allow';
  if (operation === 'project.update' && input.path === cwd && input.agent === agent) return 'allow';
  if (operation === 'session.action' && input.type === 'set_model' && input.id === id) return 'allow';
  if (operation === 'device.settings' || operation === 'device.open' && input.sessionId === id) return 'allow';
  return 'ask';
}
