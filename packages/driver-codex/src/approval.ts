import type { Wire } from './rpc.ts';

// 接頭辞は実行先の他の作業フォルダにも効く。汎用ランタイム、任意コード、
// コマンド本文を含むシェル等をそのまま保存できないよう、用途が分かる形だけを扱う。
function scoped([program, ...args]: string[]): boolean {
  const executable = program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  const name = (arg: string) => /^[\w][\w.-]*$/.test(arg);
  const script = (arg: string, ext: RegExp) => /^(?:[a-z]:[\\/]|\/)/i.test(arg) && ext.test(arg) &&
    !/[\\/](?:tmp|temp|\.\.)[\\/]/i.test(arg);
  const todo = (parts: string[]) => parts.length === 2 && name(parts[0]) && parts[1] === 'todo';
  switch (executable) {
    case 'aidb':
      return args[0] === '--db' && name(args[1]) &&
        (args.length === 3 && ['prime', 'ready', 'describe'].includes(args[2]) ||
         args.length === 4 && ['ls', 'add'].includes(args[2]) && ['todo', 'comment'].includes(args[3]));
    case 'uv':
      return args[0] === 'run' && args[1] === '--no-sync' && todo(args.slice(2));
    case 'python':
    case 'python3': {
      const rest = args[0] === '-X' && args[1] === 'utf8' ? args.slice(2) : args;
      return rest[0] === '-m' ? todo(rest.slice(1)) :
        script(rest[0], /\.py$/i) && rest.slice(1).every(name);
    }
    case 'node':
      return script(args[0], /\.[cm]?js$/i) && args.slice(1).every(name);
    case 'pwsh':
    case 'powershell': {
      const rest = args[0] === '-NoProfile' ? args.slice(1) : args;
      return rest[0] === '-File' && script(rest[1], /\.ps1$/i) && rest.slice(2).every(name);
    }
    case 'npm':
      return args.length === 1 && args[0] === 'test' ||
        args.length === 2 && args[0] === 'run' && /^(?:check|test|build|lint)(?::[\w-]+)*$/.test(args[1]);
    case 'dotnet':
      return args.length === 1 && ['build', 'test'].includes(args[0]);
    default:
      return false;
  }
}

/** CLI が提示した保存可能な候補だけを返す。表示用コマンドの分割や候補の短縮はしない。 */
export function approvalPrefix(p: Wire): string[] | undefined {
  if ((p.kind != null && p.kind !== 'command') || p.networkApprovalContext || p.additionalPermissions) return;
  const rule = p.proposedExecpolicyAmendment;
  if (!Array.isArray(rule) || rule.length < 2 ||
      !rule.every(s => typeof s === 'string' && s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s)) || !scoped(rule)) return;
  if (p.availableDecisions != null && !p.availableDecisions.some((choice: Wire) => {
    const candidate = choice?.acceptWithExecpolicyAmendment?.execpolicy_amendment;
    return Array.isArray(candidate) && candidate.length === rule.length && rule.every((s, i) => s === candidate[i]);
  })) return;
  return rule;
}
