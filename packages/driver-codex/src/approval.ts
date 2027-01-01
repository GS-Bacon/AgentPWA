import type { Wire } from './rpc.ts';

// 接頭辞は実行先の他の作業フォルダにも効く。汎用ランタイム、任意コード、
// コマンド本文を含むシェル等をそのまま保存できないよう、用途が分かる形だけを扱う。
function scoped([program, ...args]: string[], projectOnly = false): boolean {
  const executable = program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  const name = (arg: string) => /^[\w][\w.-]*$/.test(arg);
  const script = (arg: string, ext: RegExp) => /^(?:[a-z]:[\\/]|\/)/i.test(arg) && ext.test(arg) &&
    !/[\\/](?:tmp|temp|\.\.)[\\/]/i.test(arg);
  const todo = (parts: string[]) => parts.length === 2 && name(parts[0]) && parts[1] === 'todo';
  switch (executable) {
    case 'cargo':
      return projectOnly && args.length === 1 && ['build', 'check', 'test', 'clippy'].includes(args[0]);
    case 'aidb':
      return args[0] === '--db' && name(args[1]) &&
        (args.length === 3 && ['prime', 'ready', 'describe'].includes(args[2]) ||
         args.length === 4 && ['ls', 'add'].includes(args[2]) && ['todo', 'comment'].includes(args[3]));
    case 'uv':
      return args[0] === 'run' && args[1] === '--no-sync' && todo(args.slice(2));
    case 'python':
    case 'python3': {
      const rest = args[0] === '-X' && args[1] === 'utf8' ? args.slice(2) : args;
      if (projectOnly && rest.length === 2 && rest[0] === '-m' && rest[1] === 'pytest') return true;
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
export function approvalPrefix(p: Wire, projectOnly = false): string[] | undefined {
  if ((p.kind != null && p.kind !== 'command') || p.networkApprovalContext || p.additionalPermissions) return;
  const rule = p.proposedExecpolicyAmendment;
  if (!Array.isArray(rule) || rule.length < 2 ||
      !rule.every(s => typeof s === 'string' && s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s)) || !scoped(rule, projectOnly)) return;
  if (p.availableDecisions != null && !p.availableDecisions.some((choice: Wire) => {
    const candidate = choice?.acceptWithExecpolicyAmendment?.execpolicy_amendment;
    return Array.isArray(candidate) && candidate.length === rule.length && rule.every((s, i) => s === candidate[i]);
  })) return;
  return rule;
}

/** Hub では、同じ候補が再提示され、単一のコマンドと確認できる場合だけ照合する。 */
export function commandRule(p: Wire, cwd: string): string[] | undefined {
  if (p.cwd !== cwd || typeof p.command !== 'string' || p.proposedNetworkPolicyAmendments?.length ||
      (p.environmentId != null && p.environmentId !== 'local') || p.additionalPermissions ||
      p.networkApprovalContext || (p.kind != null && p.kind !== 'command')) return;
  // シェルの解釈を推測しない。展開、連結、リダイレクトや改行などは個別に確認する。
  const literal = /^(?:[\p{L}\p{M}\p{N}_.:/@,+=-]+|"[\p{L}\p{M}\p{N}_.:/@, +=-]+"|'[^'\p{Cc}\p{Cf}]*')/u;
  let rest: string = p.command;
  // CLI の表示は /bin/bash -lc 'npm test' など。外側が単一の引用引数のときだけ取り出す。
  const wrapped = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh) -l?c (.*)$/u.exec(rest);
  if (wrapped) {
    const arg = wrapped[1];
    if (/^'[^']*'$/u.test(arg)) rest = arg.slice(1, -1);
    else if (/^"(?:[^"\\$\x60]|\\")*"$/u.test(arg)) rest = arg.slice(1, -1).replace(/\\"/g, '"');
    else return;
  }
  const words: string[] = [];
  while (rest) {
    const word = literal.exec(rest)?.[0];
    if (!word) return;
    words.push(/^["']/.test(word) ? word.slice(1, -1) : word);
    rest = rest.slice(word.length);
    if (rest && !rest.startsWith(' ')) return;
    rest = rest.replace(/^ +/, '');
  }
  if (!words.length) return;
  const rule = approvalPrefix(p, true);
  if (rule) return rule.every((arg, i) => words[i] === arg) ? rule : undefined;
  // 保存用の提案がないときは、会話中の許可が可能な定型コマンドそのものだけを扱う。
  if (p.proposedExecpolicyAmendment == null && (p.availableDecisions == null || p.availableDecisions.includes('acceptForSession'))
      && scoped(words, true) && !words.some(arg => /\.(?:py|[cm]?js|ps1)$/i.test(arg))) return words;
}
