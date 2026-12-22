// Claude 用 Driver: ユーザーがログイン済みの claude CLI をヘッドレス（-p + stream-json）で動かす。
// Claude Agent SDK と API キーは使わない（サブスクリプションの枠で動かすため）。
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EFFORT_LEVELS, type AgentDriver, type AuthCheck, type DriverEvent, type DriverSession, type EffortLevel, type ModelInfo, type SlashCommand, type StartOptions } from '@agentpwa/shared';
import { createLocalAttachmentStore, type AttachmentStore } from './attachments.ts';
import { checkClaudeAuth, detectApiKeyEnv } from './auth.ts';
import { createLocalLauncher, pathFor, type ProcessLauncher } from './launcher.ts';
import { probeControl } from './probe.ts';
import { forkPoint, formatResumeToken, parseResumeToken, parseTranscript, projectDirName, transcriptPath } from './history.ts';
import { ClaudeSession } from './session.ts';

export { checkClaudeAuth, mapAuthMethod, detectApiKeyEnv } from './auth.ts';
export { StreamMapper } from './mapper.ts';
export { buildPrompt, summarizeTool, sessionAllowKey, toClaudePermissionMode, fromClaudePermissionMode } from './permissions.ts';
export { buildUserContent, createLocalAttachmentStore, safeFileName, type AttachmentStore } from './attachments.ts';
export { createLocalLauncher, pathFor, type ProcessLauncher, type LaunchedProcess, type LaunchSpec, type MachineOs, type RunResult } from './launcher.ts';

export interface ClaudeDriverOptions {
  /** claude CLI のパス。省略時は PATH と ~/.local/bin を探す（local のとき） */
  claudePath?: string;
  /** 子プロセスの起動役。省略時はこのPC（local） */
  launcher?: ProcessLauncher;
  env?: NodeJS.ProcessEnv;
  /** 既定のモデルとエフォートが実際に何になるかを CLI に聞くか（省略時は聞く） */
  resolveDefaults?: boolean;
  /** 画像以外の添付ファイルの置き場所。省略時は local ならこのPCの一時フォルダ、それ以外は画像だけ受け付ける */
  attachments?: AttachmentStore;
  /** 返答待ちのまま使われなかったプロセスを終わらせるまでの時間（ミリ秒、0 で終わらせない）。省略時は空きメモリに応じた長さ（shared の adaptiveIdleMs） */
  idleTimeoutMs?: number;
  /**
   * Claude in Chrome をつなぐか（プロセスを起動するたびに聞く。true で --chrome）。Chrome の拡張は CLI と同じPCで
   * 動くので、このPCで起動するとき（local）だけ使う。省略時は CLI に任せる（-p ではつながらない）
   */
  chrome?: () => boolean;
  /** 旧版（MCP の許可サーバー）の名残。使わない */
  nodePath?: string;
}

/** claude CLI の場所を探す（PATH → ~/.local/bin）。 */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const d of dirs) {
    const p = path.join(d, exe);
    if (fs.existsSync(p)) return p;
  }
  return exe;
}

export { projectDirName, parseResumeToken, formatResumeToken, forkPoint, rewindPoint, parseTranscript } from './history.ts';

/** initialize の応答の commands を SlashCommand に直す。内部用（__ で始まる名前）は除く */
export function parseCommands(v: unknown): SlashCommand[] {
  if (!Array.isArray(v)) return [];
  const out: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const c of v as Record<string, unknown>[]) {
    const name = typeof c?.name === 'string' ? c.name.replace(/^\//, '') : '';
    if (!name || name.startsWith('__') || seen.has(name)) continue;
    seen.add(name);
    const cmd: SlashCommand = { name };
    if (typeof c.description === 'string' && c.description) cmd.description = c.description;
    if (typeof c.argumentHint === 'string' && c.argumentHint) cmd.argumentHint = c.argumentHint;
    out.push(cmd);
  }
  return out;
}

/**
 * initialize の応答の models を ModelInfo にする（v17）。
 * - default（CLI の既定）は出さない（Web が「既定」を自分で足す）。指す正式名と同じものを指すエイリアスに isDefault を付ける
 * - エイリアス（opus など）は版が変わるので「Opus（最新）」のような名前にし、解決先の正式名（claude-opus-5-5 など）が
 *   一覧に無ければ、版を固定する選択肢としてエイリアスのすぐ後ろに足す（表示名は CLI の displayName「Opus 5.5」）
 * - overflow（古い版など）は more にする（Web は後ろに回す）
 * - supportsEffort が無いものはエフォートを選べない（空の配列）。共有型に無い段階は捨てる
 */
export function parseModels(v: unknown): ModelInfo[] {
  if (!Array.isArray(v)) return [];
  const items = (v as Record<string, unknown>[]).filter((m) => m && typeof m.value === 'string' && m.value);
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : undefined);
  const efforts = (m: Record<string, unknown>): EffortLevel[] => {
    if (m.supportsEffort !== true) return [];
    const levels = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [];
    return EFFORT_LEVELS.filter((e) => levels.includes(e));
  };
  const def = items.find((m) => m.value === 'default');
  const defaultModel = def ? str(def.resolvedModel) : undefined;
  const values = new Set(items.map((m) => m.value as string));
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  const push = (info: ModelInfo) => {
    if (seen.has(info.value)) return;
    seen.add(info.value);
    out.push(info);
  };
  for (const m of items) {
    const value = m.value as string;
    if (value === 'default') continue;
    const display = str(m.displayName) ?? value;
    const resolved = str(m.resolvedModel);
    const alias = !value.startsWith('claude-') && !!resolved && resolved !== value;
    const info: ModelInfo = { value, label: display };
    const description = str(m.description);
    if (description) info.description = description;
    info.efforts = efforts(m);
    if (m.overflow === true) info.more = true;
    if (alias) {
      // 「Opus 5.5」→「Opus（最新）」。形が違う名前はそのまま
      const family = /^(.+?)\s+\d+(?:\.\d+)*$/.exec(display)?.[1];
      info.label = family ? `${family}（最新）` : display;
      info.resolvedModel = resolved;
    }
    if (defaultModel && !out.some((x) => x.isDefault) && (alias ? resolved === defaultModel : value === defaultModel)) info.isDefault = true;
    push(info);
    if (alias && !values.has(resolved!)) {
      const pinned: ModelInfo = { value: resolved!, label: display, efforts: info.efforts };
      if (description) pinned.description = description;
      if (info.more) pinned.more = true;
      push(pinned);
    }
  }
  return out;
}

export function createClaudeDriver(options: ClaudeDriverOptions = {}): AgentDriver {
  const env = options.env ?? process.env;
  const launcher = options.launcher ?? createLocalLauncher();
  // Hub と同じPCで起動するか（起動役を渡さないときと、このPCの Runner を通す起動役のとき）
  const local = !options.launcher || options.launcher.local === true;
  const claudePath = options.claudePath || (local ? findClaude(env) : 'claude');
  // SSH 先などでは、Hub のPCに保存したファイルを CLI から読めないので、画像以外は受け付けない
  const attachments = options.attachments ?? (local ? createLocalAttachmentStore() : undefined);

  // CLAUDE_CONFIG_DIR は local のときだけ見る（ssh 先の環境変数は分からない）
  const configDir = local && env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : undefined;
  // 巻き戻しとフォークは、会話の記録（jsonl）を読める起動役のときだけ
  const canRewind = typeof launcher.readText === 'function';

  return {
    kind: 'claude',
    supportsAttachments: true,
    supportsRewind: canRewind,
    checkAuth(): Promise<AuthCheck> {
      return checkClaudeAuth(launcher, claudePath, env);
    },
    async start(opts: StartOptions, emit: (event: DriverEvent) => void): Promise<DriverSession> {
      // API キー（従量課金）の環境変数があれば、Hub の認証の確かめの結果に関わらず起動しない。
      // Hub はセッションの作成で直前の確かめの結果を使い回すことがあるので、ここで毎回確かめる（CLI は起動しない）
      const keyVar = detectApiKeyEnv(env);
      if (keyVar) throw new Error(`${keyVar} が設定されています。従量課金を避けるため起動しません`);
      const session = new ClaudeSession(opts, emit, { launcher, claudePath, env, resolveDefaults: options.resolveDefaults ?? true, attachments, configDir, rewind: canRewind, idleTimeoutMs: options.idleTimeoutMs, ...(local && options.chrome ? { chrome: options.chrome } : {}) });
      await session.init();
      return session;
    },
    async listCommands(cwd: string): Promise<SlashCommand[]> {
      // initialize の応答に、その作業フォルダで使えるコマンド（組み込み・スキル・.claude/commands）が入っている
      const res = await probeControl({ launcher, claudePath, env }, cwd, [], { subtype: 'initialize' });
      return parseCommands(res.commands);
    },
    async listModels(cwd: string): Promise<ModelInfo[]> {
      // initialize の応答に、CLI の /model と同じモデルの一覧（エイリアス・古い版・モデルごとのエフォート）が入っている
      const res = await probeControl({ launcher, claudePath, env }, cwd, [], { subtype: 'initialize' });
      return parseModels(res.models);
    },
    async deleteHistory(target: { cwd: string; resumeToken: string }): Promise<void> {
      const ref = parseResumeToken(target.resumeToken);
      if (!ref) throw new Error('resume_token の形式が正しくありません');
      // まだ起動していないフォーク・巻き戻し（|fork）の session_id は元のセッションのものなので消さない
      if (!ref.sessionId || ref.fork) return;
      const p = pathFor(launcher.os);
      const dir = p.join(configDir || p.join(await launcher.homeDir(), '.claude'), 'projects', projectDirName(target.cwd));
      // 会話の記録（<id>.jsonl）と、サブエージェントなどの記録を置く同名のフォルダ
      await launcher.remove([p.join(dir, `${ref.sessionId}.jsonl`), p.join(dir, ref.sessionId)]);
    },
    forkToken: canRewind
      ? async (target) => {
          const ref = parseResumeToken(target.resumeToken);
          if (!ref?.sessionId) throw new Error('フォークできる会話がありません');
          const text = await launcher.readText!(await transcriptPath(launcher, configDir, target.cwd, ref.sessionId));
          if (text === null) throw new Error('claude CLI の会話の記録が見つかりません');
          // 発言が最後のターンなら、元のセッションと同じ位置（途中から始める予定ならその位置）まで引き継ぐ
          const at = forkPoint(parseTranscript(text), target.messageId) ?? ref.at;
          return formatResumeToken({ sessionId: ref.sessionId, at, fork: true });
        }
      : undefined,
  };
}
