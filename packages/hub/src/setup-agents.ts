import type { BuiltinAgent, AuthCheck } from '@agentpwa/shared';
import { editConfig } from './projects.ts';

export type Selection = BuiltinAgent | 'both';

export function setupSelection(arg: string | undefined, driver: boolean): Selection {
  if (!arg) return driver ? 'both' : 'claude';
  if (arg === 'claude' || arg === 'codex' || arg === 'both') return arg;
  throw new Error('--ai=claude / --ai=codex / --ai=both を指定してください');
}

export async function diagnoseAgents(choice: Selection, check: (agent: BuiltinAgent) => Promise<AuthCheck>) {
  const result: Partial<Record<BuiltinAgent, AuthCheck>> = {};
  for (const agent of ['claude', 'codex'] as const) {
    if (choice !== 'both' && choice !== agent) continue;
    try {
      const auth = await check(agent);
      result[agent] = { ...auth, ok: auth.ok && auth.auth === 'subscription' };
    } catch {
      result[agent] = { ok: false, auth: 'unknown', detail: 'CLI を起動できません。実行ファイルと PATH を確認してください' };
    }
  }
  return result;
}

// 対話または --ai で明示的に選ばれ、本人のログインを確認できた場合だけ有効にする。
export async function enableCodex(file: string, auth?: AuthCheck) {
  if (!auth?.ok || auth.auth !== 'subscription') return;
  await editConfig(file, raw => {
    if (raw.codex === 'driver') return false;
    raw.codex = 'driver';
    return true;
  });
}
