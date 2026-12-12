import type { SlashCommand } from '@agentpwa/shared';
import type { RpcClient, Wire } from './rpc.ts';

const builtins: SlashCommand[] = [
  { name: 'model', description: 'モデルを切り替える', argumentHint: '<名前|default>' },
  { name: 'effort', description: '考える深さを切り替える', argumentHint: '<low|medium|high|xhigh|max|default>' },
];

/** 一覧も実行も、CLI が作業フォルダで有効と判断したスキルだけを使う。 */
export async function loadSkills(rpc: RpcClient, cwd: string): Promise<Wire[]> {
  const result = await rpc.request('skills/list', { cwds: [cwd], forceReload: true });
  const skills = new Map<string, Wire>();
  for (const entry of result.data ?? []) {
    if (entry.cwd !== cwd) continue;
    for (const skill of entry.skills ?? []) {
      if (skill.enabled !== true || typeof skill.name !== 'string' || !/^[^\s/#]+$/u.test(skill.name)
        || typeof skill.path !== 'string' || !skill.path || builtins.some((c) => c.name === skill.name)) continue;
      if (!skills.has(skill.name)) skills.set(skill.name, skill);
    }
  }
  return [...skills.values()];
}

export async function listCommands(rpc: RpcClient, cwd: string): Promise<SlashCommand[]> {
  const skills = await loadSkills(rpc, cwd);
  return [...builtins, ...skills.map((skill) => ({ name: skill.name,
    description: skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description,
  }))];
}

export function slashCommand(text: string) {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  return match ? { name: match[1], argument: match[2]?.trim() ?? '' } : undefined;
}
