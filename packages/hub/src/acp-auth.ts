import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentDriver, AgentKind, AuthCheck } from '@agentpwa/shared';
import type { AcpProfile } from './acp-config.ts';

// プロジェクト内の同名ファイルやシェルの展開を使わない。
export async function executable(command: string): Promise<string> {
  const dirs = path.isAbsolute(command) ? [''] : (process.env.PATH ?? '').split(path.delimiter).filter(d => path.isAbsolute(d));
  for (const dir of dirs) {
    const file = dir ? path.join(dir, command + (process.platform === 'win32' ? '.exe' : '')) : command;
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch { /* 次の探索先 */ }
  }
  throw new Error('ACP の実行ファイルが見つかりません');
}

export function acpEnv() {
  // Hub の合言葉・外部サービスのキー・起動オプションを引き継がない。
  const names = /^(PATH|HOME|USER|LOGNAME|LANG|LC_\w+|TMPDIR|TMP|TEMP|SYSTEMROOT|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_(CONFIG|DATA|CACHE|STATE)_HOME|CODEX_HOME|CLAUDE_CONFIG_DIR)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => names.test(key)));
}

export async function checkAcpAuth(p: AcpProfile, native: Map<AgentKind, AgentDriver>): Promise<AuthCheck> {
  const unknown: AuthCheck = { ok: false, auth: 'unknown', detail: 'ログインと課金経路を確認できません。PC で設定を確認してください' };
  const key: AuthCheck = { ok: false, auth: 'api_key', detail: 'API キー経由の起動はできません' };
  const ok: AuthCheck = { ok: true, auth: 'subscription', detail: 'ACP · ログイン設定を確認済み' };
  try { await executable(p.command); } catch { return { ...unknown, detail: 'PC に ACP コマンドが見つかりません' }; }
  try {
    if (p.checkAuth) {
      const { stdout } = await promisify(execFile)(p.checkAuth, [p.command, ...p.args], {
        cwd: homedir(), env: acpEnv(), timeout: 8000, maxBuffer: 1024, windowsHide: true,
      });
      if (stdout.trim() === 'api_key') return key;
      if (stdout.trim() === 'local') return { ok: true, auth: 'local', detail: 'ACP · ローカル実行' };
      return stdout.trim() === 'subscription' ? ok : unknown;
    }
    if (p.command === 'codex-acp' || p.command === 'claude-agent-acp') {
      const result = await native.get(p.command === 'codex-acp' ? 'codex' : 'claude')?.checkAuth();
      return result?.auth === 'api_key' ? key : result?.ok && result.version !== 'fake' && result.auth === 'subscription' ? ok : unknown;
    }
    if (p.command === 'gemini') {
      if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI) return key;
      const root = path.join(homedir(), '.gemini');
      const settings = JSON.parse(await readFile(path.join(root, 'settings.json'), 'utf8'));
      if (settings.security?.auth?.selectedType !== 'oauth-personal') return unknown;
      const creds = JSON.parse(await readFile(path.join(root, 'oauth_creds.json'), 'utf8'));
      if (!creds?.refresh_token && !creds?.access_token) return unknown;
      return ok;
    }
    if (p.command === 'opencode') {
      const root = process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');
      const accounts = Object.values(JSON.parse(await readFile(path.join(root, 'opencode', 'auth.json'), 'utf8'))) as { type?: string; access?: string; refresh?: string }[];
      if (accounts.some(a => a?.type === 'api')) return key;
      if (accounts.length && accounts.every(a => a?.type === 'oauth' && (a.access || a.refresh))) return ok;
    }
  } catch { /* 診断には認証ファイルの内容・コマンド出力を含めない */ }
  return unknown;
}
