// ACP 接続先は PC の設定だけから読み、プロジェクトやセッションからコマンドを受け取らない。
import path from 'node:path';
import { isAcpKind, type AcpKind } from '@agentpwa/shared';

export const presets = {
  Gemini: ['gemini', '--acp'],
  OpenCode: ['opencode', 'acp'],
  Codex: ['codex-acp'],
  Claude: ['claude-agent-acp'],
} as const;

export interface AcpProfile {
  name: string;
  command: string;
  args: string[];
  /** 任意の実行ファイルでは、本人が用意した課金経路の判定を必須にする。 */
  checkAuth?: string;
}

export function acpId(profile: AcpProfile): AcpKind {
  return `acp-${profile.name}`;
}

export function preset(name: unknown): AcpProfile | undefined {
  if (typeof name !== 'string' || !Object.hasOwn(presets, name)) return;
  const [command, ...args] = presets[name as keyof typeof presets];
  return { name, command, args };
}

export function parseAcpProfiles(input: unknown): AcpProfile[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 32) throw new Error('acpAgents は32件以下の配列にしてください');
  const seen = new Set<string>();
  return input.map(item => {
    const p = typeof item === 'string' ? preset(item) : item;
    if (!p || typeof p.name !== 'string' || !isAcpKind(acpId(p)) || seen.has(p.name.toLowerCase())) {
      throw new Error('ACP の名前は重複しない40文字以内の英数字・日本語・ピリオド・ハイフン・下線にしてください');
    }
    seen.add(p.name.toLowerCase());
    const builtIn = preset(p.name);
    if (builtIn && p.command === builtIn.command && JSON.stringify(p.args ?? []) === JSON.stringify(builtIn.args) && !p.checkAuth) return builtIn;
    if (typeof p.command !== 'string' || !path.isAbsolute(p.command) || typeof p.checkAuth !== 'string' || !path.isAbsolute(p.checkAuth) ||
        !Array.isArray(p.args ?? []) || (p.args ?? []).some((v: unknown) => typeof v !== 'string' || v.includes('\0'))) {
      throw new Error('独自 ACP には command・checkAuth の絶対パスと args の文字列配列が必要です');
    }
    return { name: p.name, command: p.command, args: p.args ?? [], checkAuth: p.checkAuth };
  });
}
