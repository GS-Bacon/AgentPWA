// Hub の設定ファイル（マシンごと）。既定の場所は ~/.agentpwa/config.json。
// 環境変数 AGENTPWA_CONFIG で別のファイルを指定できる。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAcpProfiles, type AcpProfile } from './acp-config.ts';
import { isAcpKind, AGENT_KINDS, DEFAULT_AGENT, agentRecord, isAgentKind, DEFAULT_PERMISSION_MODE, EFFORT_LEVELS, PERMISSION_MODES, type AgentKind, type PermissionMode } from '@agentpwa/shared';
import type { TrashEntry, AgentDefaults, DesktopNotifySettings, FolderEntry, MachineEntry, MachineOsName, NoticeKind, ProjectColor, ProjectTag } from './api.ts';

export const MODEL_INVALID = 'モデル名が正しくありません（英数字と . _ - : [ ] だけ、100文字まで）';

/** モデル名（エイリアスか正式名）。CLI の引数に渡すので、使える文字を絞る */
export function isModelName(v: string): boolean {
  return /^[A-Za-z0-9._:[\]-]{1,100}$/.test(v);
}

/**
 * 設定ファイルの agentDefaults を確かめて、両方の AI をそろえた形にする（空の値は省く）。
 * 誤りがあれば、その説明の文字列を返す。
 */
export function normalizeAgentDefaults(value: unknown): Record<AgentKind, AgentDefaults> | string {
  const out: Record<AgentKind, AgentDefaults> = agentRecord(() => ({}));
  if (value === undefined || value === null) return out;
  if (typeof value !== 'object' || Array.isArray(value)) return 'agentDefaults は { "claude": { "model": …, "effort": … }, "codex": { … } } の形にしてください';
  for (const [agent, v] of Object.entries(value as Record<string, unknown>)) {
    if (isAcpKind(agent)) return 'ACP の既定値は CLI 側で設定してください';
    if (!isAgentKind(agent)) return `agentDefaults の AI は ${AGENT_KINDS.join(' / ')} にしてください: ${agent}`;
    if (v === undefined || v === null) continue;
    if (typeof v !== 'object' || Array.isArray(v)) return `agentDefaults.${agent} は { "model": …, "effort": … } の形にしてください`;
    const d = v as { model?: unknown; effort?: unknown; chrome?: unknown };
    const e: AgentDefaults = {};
    if (d.model !== undefined && d.model !== null && d.model !== '') {
      if (typeof d.model !== 'string' || !isModelName(d.model.trim())) return `agentDefaults.${agent}.model: ${MODEL_INVALID}`;
      e.model = d.model.trim();
    }
    if (d.effort !== undefined && d.effort !== null && d.effort !== '') {
      if (!EFFORT_LEVELS.includes(d.effort as never)) {
        return `agentDefaults.${agent}.effort は ${EFFORT_LEVELS.map((x) => `'${x}'`).join(' / ')} のどれかにしてください`;
      }
      e.effort = d.effort as AgentDefaults['effort'];
    }
    if (d.chrome !== undefined && d.chrome !== null && d.chrome !== false) {
      if (d.chrome !== true) return `agentDefaults.${agent}.chrome は true か false にしてください`;
      if (agent !== 'claude') return 'Claude in Chrome（agentDefaults.*.chrome）は claude だけで使えます';
      e.chrome = true;
    }
    out[agent as AgentKind] = e;
  }
  return out;
}

/** プロジェクトに付けられる色（api.ts の ProjectColor と同じ並び） */
export const PROJECT_COLORS: readonly ProjectColor[] = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];

/** # の候補の数と長さの上限 */
export const MAX_TAGS = 500;
const MAX_TAG_NAME = 64;
const MAX_TAG_DESCRIPTION = 200;

/**
 * # の候補を確かめて、そろえた形（名前は全角を半角にして前後の空白と先頭の # を除き、空の説明は省く）にする。
 * 誤りがあれば、その説明の文字列を返す。名前が重なったら後のものを捨てる。
 */
export function normalizeTags(value: unknown): ProjectTag[] | string {
  if (!Array.isArray(value)) return 'tags は { name, description? } の配列にしてください';
  if (value.length > MAX_TAGS) return `tags は ${MAX_TAGS} 件までにしてください`;
  const out: ProjectTag[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    const t = (typeof v === 'string' ? { name: v } : v) as { name?: unknown; description?: unknown } | null;
    if (typeof t?.name !== 'string') return `tags の name は文字列にしてください: ${JSON.stringify(v)}`;
    // 日本語入力で打った全角の英数字（Ｊ０１）は半角にそろえる
    const name = t.name.normalize('NFKC').trim().replace(/^#+/, '');
    if (!name || /[\s#＃]/.test(name) || name.length > MAX_TAG_NAME) {
      return `tags の name は空白と # を含まない ${MAX_TAG_NAME} 文字までの文字列にしてください: ${JSON.stringify(t.name)}`;
    }
    if (t.description !== undefined && t.description !== null && typeof t.description !== 'string') {
      return `tags の description は文字列にしてください: ${name}`;
    }
    const description = typeof t.description === 'string' ? t.description.trim().slice(0, MAX_TAG_DESCRIPTION) : '';
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(description ? { name, description } : { name });
  }
  return out;
}

/** プロジェクトのビュワーの URL の長さの上限 */
const MAX_VIEWER_URL = 4096;

/**
 * プロジェクトのビュワーの URL（folders の viewerUrl）を確かめて、そろえた形（URL の href）にする。
 * http(s) でない・読めない・ユーザー名やパスワードを含むときは null
 */
export function normalizeViewerUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (!t || t.length > MAX_VIEWER_URL) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  return u.href;
}

export interface HubConfig {
  acpAgents?: AcpProfile[];
  /** 待ち受けポート（127.0.0.1 固定） */
  port: number;
  /** 一覧に出すマシン名 */
  machineName: string;
  /** 許可する Tailscale ユーザー（Tailscale-User-Login の値。例: you@example.com） */
  allowedUsers: string[];
  personalOnly?: boolean;
  ownerLogin?: string;
  /** このPCのブラウザから http://127.0.0.1:<port> で直接開くのを許すか */
  allowLocalhost: boolean;
  /** セッションを起動してよいフォルダ（許可リスト）。画面から作ったプロジェクトもここに書き足す */
  folders: FolderEntry[];
  projectTrash?: TrashEntry[];
  /** 画面からプロジェクトを作ってよいルートフォルダ（絶対パス）。空なら画面からは作れない */
  projectRoots: string[];
  /** プロジェクトのフォルダのほかに、ファイルビュワーで開いてよいフォルダ（絶対パス）。パソコン版 Google ドライブは自動で加わる */
  viewerRoots?: string[];
  /** claude CLI のパス（省略時は PATH と ~/.local/bin を探す） */
  claudePath?: string;
  /** Codex タブの Driver。'fake' はフィクスチャを流すだけの表示確認用 */
  codex: 'fake' | 'driver';
  /** codex CLI のパス（省略時は PATH を探し、無ければ Codex デスクトップアプリのいまの版の codex.exe を使う） */
  codexPath?: string;
  /** SQLite などを置くフォルダ */
  dataDir: string;
  /**
   * AI ごとの既定のモデルとエフォート。新しいセッションで省いたとき（と、既定に戻したとき）に使う。
   * 省いた項目は CLI の既定。読み込み時に両方の AI をそろえる（テストなどで省いたときは、どちらも CLI の既定）
   */
  agentDefaults?: Record<AgentKind, AgentDefaults>;
  /**
   * このPC（local のマシン）の CLI を、このPCで常駐する Runner を通して起動するか（docs/architecture.md の 6.4
   * 「同じPCでの Runner」）。省略時は false（Hub が直接起動する。今までどおり）。Runner につながらなければ直接起動に戻る。
   * 変えたら Hub の再起動が必要
   */
  localRunner?: boolean;
  /** SSH でつなぐマシン（docs/architecture.md の 6.2、6.4）。folders の machine で指す。読み込み時に誤りのあるものは除く */
  machines?: MachineEntry[];
  /**
   * aidb の Todo（docs/architecture.md の 5.2）。token が無ければ使わない。
   * token は `aidb token create <名前> --role human --db A,B` で作る、使える DB を限定した人の権限のトークン。
   * ブラウザには出さず、Hub だけが持つ。url は Hub と同じPCの aidb サーバー（省略時は http://127.0.0.1:7621）
   */
  aidb?: AidbConfig;
  /**
   * Hub のPCに直接出すデスクトップ通知（docs/architecture.md の 5.3。いまは Windows のトーストだけ）。
   * 省略時は出さない。設定タブの「通知」から変えられる
   */
  desktopNotify?: DesktopNotifySettings;
}

/** 通知の種類（docs/architecture.md の 5.3） */
export const NOTICE_KINDS: readonly NoticeKind[] = ['approval', 'question', 'done', 'error', 'todo'];

/** 通知の種類の一覧を確かめる（正しくなければ誤りの説明）。重なりを除き、NOTICE_KINDS の順にそろえる */
export function normalizeNoticeKinds(value: unknown, label: string): NoticeKind[] | string {
  if (!Array.isArray(value) || value.some((v) => !NOTICE_KINDS.includes(v as NoticeKind))) {
    return `${label} は ${NOTICE_KINDS.map((k) => `'${k}'`).join(' / ')} の配列にしてください`;
  }
  return NOTICE_KINDS.filter((k) => value.includes(k));
}

/** desktopNotify を確かめる。誤りは警告にして出さない（Hub の起動は止めない） */
export function normalizeDesktopNotify(value: unknown, file: string): DesktopNotifySettings | undefined {
  if (value === undefined) return undefined;
  const v = value as Partial<DesktopNotifySettings> | null;
  const events = v && typeof v === 'object' ? (v.events === undefined ? [...NOTICE_KINDS] : normalizeNoticeKinds(v.events, 'desktopNotify.events')) : 'x';
  if (!v || typeof v !== 'object' || typeof v.enabled !== 'boolean' || typeof events === 'string') {
    console.warn(`[hub] 設定ファイル ${file} の desktopNotify は { "enabled": true, "events": [...] } の形にしてください（デスクトップ通知は出しません）`);
    return undefined;
  }
  return { enabled: v.enabled, events };
}

export interface AidbConfig {
  dbTokens?: Record<string, string>;
  token: string;
  url: string;
  /**
   * 人の名前（担当が人になったときに通知する。docs/architecture.md の 5.3）。
   * 省略時は、claude・codex・ai などに見えない名前を人とみなす
   */
  people?: string[];
}

/** aidb の DB 名（aidb の登録の名前。英数字と . _ - ） */
export const AIDB_DB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** aidb の設定を確かめる。使えないときは undefined（誤りは警告にして、Hub の起動は止めない） */
function normalizeAidb(value: unknown, file: string): AidbConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const a = value as Partial<AidbConfig>;
  const dbTokens = Object.fromEntries(Object.entries(a.dbTokens ?? {}).filter(([db,t]) => AIDB_DB_NAME.test(db) && typeof t === 'string' && t.trim()));
  const token = typeof a.token === 'string' ? a.token.trim() : '';
  if (!token && !Object.keys(dbTokens).length) {
    console.warn(`[hub] 設定ファイル ${file} の aidb には token（文字列）を書いてください（aidb の Todo は使いません）`);
    return undefined;
  }
  const url = typeof a.url === 'string' && a.url ? a.url.replace(/\/+$/, '') : 'http://127.0.0.1:7621';
  // トークンを送る先なので、このPCの aidb サーバーだけにする
  let host = '';
  try {
    const u = new URL(url);
    host = u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : '';
  } catch {
    /* 下で警告 */
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
    console.warn(`[hub] 設定ファイル ${file} の aidb の url は、このPCの aidb サーバー（http://127.0.0.1:<port>）にしてください（aidb の Todo は使いません）`);
    return undefined;
  }
  const people = Array.isArray(a.people) ? a.people.filter((p): p is string => typeof p === 'string' && !!p.trim()).slice(0, 100) : undefined;
  return { token, ...(Object.keys(dbTokens).length ? { dbTokens } : {}), url, ...(people?.length ? { people } : {}) };
}

export interface LoadedConfig {
  config: HubConfig;
  path: string;
  created: boolean;
}

export function defaultConfigPath(): string {
  return process.env.AGENTPWA_CONFIG || path.join(os.homedir(), '.agentpwa', 'config.json');
}

function defaults(configPath: string): HubConfig {
  return {
    port: 8787,
    machineName: os.hostname(),
    allowedUsers: [],
    allowLocalhost: true,
    folders: [],
    projectRoots: [],
    codex: 'fake',
    dataDir: path.dirname(configPath),
    agentDefaults: agentRecord(() => ({})),
    machines: [],
  };
}

const MACHINE_OS: readonly MachineOsName[] = ['linux', 'macos', 'windows'];

/** マシンの OS に合わせた path（Hub が Windows でも、Linux のマシンのパスは POSIX として扱う） */
export function pathApiFor(os: MachineOsName | undefined): path.PlatformPath {
  if (!os) return path;
  return os === 'windows' ? path.win32 : path.posix;
}

/** マシンの上のパスをそろえる（このPCなら path.resolve。ほかのマシンは区切りをそろえ、末尾の区切りを落とす） */
export function normalizeMachinePath(p: string, os: MachineOsName | undefined): string {
  if (!os) return path.resolve(p);
  const api = pathApiFor(os);
  const n = api.normalize(p);
  const root = api.parse(n).root;
  return n.length > root.length ? n.replace(/[\\/]+$/, '') : n;
}

/**
 * マシンの項目を確かめて、そろえた形にする。誤りがあれば、その説明の文字列を返す
 * （画面からの追加と、設定ファイルの読み込みで使う）
 */
export function normalizeMachine(value: unknown): MachineEntry | string {
  const m = value as Partial<MachineEntry> | null;
  if (!m || typeof m !== 'object') return 'マシンは { id, host, os, … } の形にしてください';
  if (typeof m.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(m.id) || m.id.toLowerCase() === 'local') {
    return `マシンの id は英数字と - _ の 32 文字まで（local 以外）にしてください: ${JSON.stringify(m.id)}`;
  }
  // ssh の引数に渡すので、- で始まるもの（オプションと取り違える）や空白は受け付けない
  if (typeof m.host !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._@:%-]{0,253}$/.test(m.host)) return `マシン ${m.id} の host が正しくありません: ${JSON.stringify(m.host)}`;
  if (!MACHINE_OS.includes(m.os as MachineOsName)) return `マシン ${m.id} の os は ${MACHINE_OS.map((o) => `'${o}'`).join(' / ')} のどれかにしてください`;
  const api = pathApiFor(m.os);
  const roots = m.roots ?? [];
  if (!Array.isArray(roots) || roots.some((r) => typeof r !== 'string' || !api.isAbsolute(r))) return `マシン ${m.id} の roots は、そのマシンの絶対パスの配列にしてください`;
  for (const k of ['name', 'claudePath', 'codexPath', 'runnerCommand', 'sshPath'] as const) {
    if (m[k] !== undefined && (typeof m[k] !== 'string' || !m[k])) return `マシン ${m.id} の ${k} は文字列にしてください`;
  }
  if (m.runnerCommand && /^-/.test(m.runnerCommand)) return `マシン ${m.id} の runnerCommand が正しくありません`;
  if (m.sshArgs !== undefined && (!Array.isArray(m.sshArgs) || m.sshArgs.some((a) => typeof a !== 'string'))) return `マシン ${m.id} の sshArgs は文字列の配列にしてください`;
  return {
    id: m.id,
    name: m.name?.trim() || m.id,
    host: m.host,
    os: m.os as MachineOsName,
    roots: roots.map((r) => normalizeMachinePath(r, m.os)),
    ...(m.claudePath ? { claudePath: m.claudePath } : {}),
    ...(m.codexPath ? { codexPath: m.codexPath } : {}),
    ...(m.runnerCommand ? { runnerCommand: m.runnerCommand } : {}),
    ...(m.sshPath ? { sshPath: m.sshPath } : {}),
    ...(m.sshArgs?.length ? { sshArgs: [...m.sshArgs] } : {}),
  };
}

function validate(c: HubConfig, file: string): HubConfig {
  const errors: string[] = [];
  if (!Number.isInteger(c.port) || c.port <= 0 || c.port > 65535) errors.push('port が不正です');
  if (c.personalOnly !== undefined && typeof c.personalOnly !== 'boolean') errors.push('personalOnly は真偽値です');
  if (c.ownerLogin !== undefined && typeof c.ownerLogin !== 'string') errors.push('ownerLogin は文字列です');
  if (!Array.isArray(c.allowedUsers)) errors.push('allowedUsers は配列にしてください');
  if (!Array.isArray(c.folders)) errors.push('folders は配列にしてください');
  // マシン: 誤りのあるものは警告して除く（マシンの設定の誤りで Hub が起動できなくならないように）
  const machines: MachineEntry[] = [];
  if (c.machines !== undefined && !Array.isArray(c.machines)) console.warn(`[hub] 設定ファイル ${file} の machines は配列にしてください（使いません）`);
  for (const raw of Array.isArray(c.machines) ? c.machines : []) {
    const m = normalizeMachine(raw);
    if (typeof m === 'string') console.warn(`[hub] 設定ファイル ${file} の machines の誤り（このマシンは使いません）: ${m}`);
    else if (machines.some((x) => x.id === m.id)) console.warn(`[hub] 設定ファイル ${file} の machines に同じ id が2つあります（後のものは使いません）: ${m.id}`);
    else machines.push(m);
  }
  c.machines = machines;
  if (c.projectTrash !== undefined && (!Array.isArray(c.projectTrash) || c.projectTrash.some((e) =>
    !e || typeof e.path !== 'string' || !/^[a-f0-9-]{36}$/.test(e.id) || typeof e.identity !== 'string'
    || !Array.isArray(e.folders) || e.folders.length === 0 || !Array.isArray(e.positions) || e.positions.length !== e.folders.length
    || !e.positions.every(Number.isSafeInteger) || e.folders.some((f) => typeof f?.path !== 'string'
      || (f.machine || 'local') !== (e.machine || 'local') || normFor(f.path, machineOsOf(c, e.machine)) !== normFor(e.path, machineOsOf(c, e.machine)))))) {
    errors.push('プロジェクトのごみ箱の記録が不正です');
  }
  // 知らないマシンのプロジェクトは警告して除く
  if (Array.isArray(c.folders)) {
    c.folders = c.folders.filter((f) => {
      if (!f?.machine || f.machine === 'local') return true;
      if (machines.some((m) => m.id === f.machine)) return true;
      console.warn(`[hub] 設定ファイル ${file} の folders のマシン ${f.machine} が machines にありません（このプロジェクトは使いません）: ${f.name ?? f.path}`);
      return false;
    });
  }
  for (const f of c.folders ?? []) {
    const api = pathApiFor(f ? machineOsOf(c, f.machine) : undefined);
    if (!f || typeof f.path !== 'string' || !api.isAbsolute(f.path)) errors.push(`folders のパスは絶対パスにしてください: ${JSON.stringify(f)}`);
  }
  if (!Array.isArray(c.projectRoots)) errors.push('projectRoots は配列にしてください');
  for (const r of c.projectRoots ?? []) {
    if (typeof r !== 'string' || !path.isAbsolute(r)) errors.push(`projectRoots は絶対パスにしてください: ${JSON.stringify(r)}`);
  }
  if (c.viewerRoots !== undefined && (!Array.isArray(c.viewerRoots) || c.viewerRoots.some((r) => typeof r !== 'string' || !path.isAbsolute(r)))) {
    errors.push('viewerRoots は絶対パスの配列にしてください');
  }
  if (c.acpAgents !== undefined) c.acpAgents = parseAcpProfiles(c.acpAgents);
  const agentDefaults = normalizeAgentDefaults(c.agentDefaults);
  if (typeof agentDefaults === 'string') errors.push(agentDefaults);
  else c.agentDefaults = agentDefaults;
  if (c.codex !== 'fake' && c.codex !== 'driver') errors.push("codex は 'fake' か 'driver' にしてください");
  if (c.codexPath !== undefined && typeof c.codexPath !== 'string') errors.push('codexPath は文字列にしてください');
  // Runner の設定の誤りで Hub が起動できなくならないよう、誤りは警告にして直接起動（今までどおり）にする
  if (c.localRunner !== undefined && typeof c.localRunner !== 'boolean') {
    console.warn(`[hub] 設定ファイル ${file} の localRunner は true か false にしてください。Runner は使いません`);
    c.localRunner = false;
  }
  if (errors.length) throw new Error(`設定ファイル ${file} の誤り:\n- ${errors.join('\n- ')}`);
  for (const f of c.folders ?? []) {
    const label = f.name ?? f.path;
    if (isAcpKind(f.agent) && (f.allowFullAuto || (f.defaultPermissionMode && f.defaultPermissionMode !== 'ask') ||
        f.workspace?.length || (f.machine && f.machine !== 'local'))) errors.push('ACP はこの PC の単一フォルダ・毎回確認のみです');
    if (f.agent !== undefined && !isAgentKind(f.agent)) errors.push(`folders の agent は ${AGENT_KINDS.join(' / ')} にしてください: ${label}`);
    if (f.allowFullAuto !== undefined && typeof f.allowFullAuto !== 'boolean') errors.push(`folders の allowFullAuto は true か false にしてください: ${label}`);
    if (f.defaultPermissionMode !== undefined && !PERMISSION_MODES.includes(f.defaultPermissionMode)) {
      errors.push(`folders の defaultPermissionMode は ${PERMISSION_MODES.map((m) => `'${m}'`).join(' / ')} のどれかにしてください: ${label}`);
    }
    if (f.color !== undefined && !PROJECT_COLORS.includes(f.color)) {
      errors.push(`folders の color は ${PROJECT_COLORS.map((c) => `'${c}'`).join(' / ')} のどれかにしてください: ${label}`);
    }
    if (f.workspace !== undefined) {
      const workspace = parseWorkspace(f.workspace);
      if (typeof workspace === 'string') errors.push(workspace);
      else if (workspace.length && f.agent !== 'codex') errors.push('追加フォルダは Codex のみ対応しています');
      else f.workspace = workspace;
    }
    if (f.tags !== undefined) {
      const tags = normalizeTags(f.tags);
      if (typeof tags === 'string') errors.push(`folders の ${tags}: ${label}`);
      else f.tags = tags;
    }
    if (f.scope !== undefined && (typeof f.scope !== 'string' || f.scope.trim().length > 400)) {
      errors.push(`folders の scope は400文字以内の文字列にしてください: ${label}`);
    }
    if (f.viewerUrl !== undefined) {
      const u = normalizeViewerUrl(f.viewerUrl);
      if (u === null) errors.push(`folders の viewerUrl は http(s) の URL にしてください: ${label}`);
      else f.viewerUrl = u;
    }
    if (f.archived !== undefined && typeof f.archived !== 'boolean') errors.push('folders の archived は true か false にしてください');
    if (f.hidden !== undefined && typeof f.hidden !== 'boolean') errors.push(`folders の hidden は true か false にしてください: ${label}`);
    if (f.aidb !== undefined && (typeof f.aidb !== 'object' || f.aidb === null || typeof f.aidb.db !== 'string' || !AIDB_DB_NAME.test(f.aidb.db))) {
      errors.push(`folders の aidb は { "db": "<aidb の DB 名>" } の形にしてください: ${label}`);
    }
    if (f.defaultPermissionMode === 'full_auto' && f.allowFullAuto !== true) {
      errors.push(`defaultPermissionMode を 'full_auto' にするには allowFullAuto: true が必要です: ${label}`);
    }
  }
  // 同じフォルダは AI ごとに1つまで（Claude と Codex で1つずつは登録できる）
  const seen = new Set<string>();
  for (const f of c.folders ?? []) {
    // マシンが違っても、同じパスと AI の組は1つまで（セッションのフォルダからプロジェクトを1つに決めるため）
    const key = `${f.agent ?? DEFAULT_AGENT}|${normFor(f.path, machineOsOf(c, f.machine))}`;
    if (seen.has(key)) errors.push(`folders に同じフォルダと AI の組が2つあります: ${f.name ?? f.path}（${f.agent ?? DEFAULT_AGENT}）`);
    seen.add(key);
  }
  if (errors.length) throw new Error(`設定ファイル ${file} の誤り:\n- ${errors.join('\n- ')}`);
  // agent を省略したプロジェクトは Claude、full_auto は許さない、既定の権限モードは DEFAULT_PERMISSION_MODE（自動承認）とする
  c.folders = c.folders.map((f) => ({
    name: f.name || pathApiFor(machineOsOf(c, f.machine)).basename(f.path),
    path: normalizeMachinePath(f.path, machineOsOf(c, f.machine)),
    agent: f.agent ?? DEFAULT_AGENT,
    allowFullAuto: f.allowFullAuto === true,
    defaultPermissionMode: isAcpKind(f.agent) ? 'ask' : f.defaultPermissionMode ?? DEFAULT_PERMISSION_MODE,
    ...(f.color ? { color: f.color } : {}),
    ...(f.workspace?.length ? { workspace: f.workspace } : {}),
    ...(f.tags?.length ? { tags: f.tags } : {}),
    ...(f.scope?.trim() ? { scope: f.scope.trim() } : {}),
    ...(f.viewerUrl ? { viewerUrl: f.viewerUrl } : {}),
    ...(f.archived === true ? { archived: true } : {}),
    ...(f.hidden === true ? { hidden: true } : {}),
    ...(f.machine && f.machine !== 'local' ? { machine: f.machine } : {}),
    ...(f.aidb ? { aidb: { db: f.aidb.db } } : {}),
  }));
  c.aidb = normalizeAidb(c.aidb, file);
  c.desktopNotify = normalizeDesktopNotify(c.desktopNotify, file);
  if (c.desktopNotify === undefined) delete c.desktopNotify;
  c.projectRoots = c.projectRoots.map((r) => path.resolve(r));
  return c;
}

/** 設定を読む。無ければ既定値で作る。 */
export function loadConfig(file = defaultConfigPath()): LoadedConfig {
  let created = false;
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const { dataDir: _d, ...base } = defaults(file);
    const initial = { ...base, personalOnly: true };
    fs.writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    created = true;
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HubConfig>;
  const config = validate({ ...defaults(file), ...raw }, file);
  if (process.env.AGENTPWA_PORT) config.port = Number(process.env.AGENTPWA_PORT);
  return { config, path: file, created };
}

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** マシンの OS（このPCなら undefined） */
export function machineOsOf(config: Pick<HubConfig, 'machines'>, machineId: string | undefined): MachineOsName | undefined {
  if (!machineId || machineId === 'local') return undefined;
  return config.machines?.find((m) => m.id === machineId)?.os;
}

/** マシンの項目（このPCなら undefined） */
export function findMachine(config: Pick<HubConfig, 'machines'>, machineId: string | undefined): MachineEntry | undefined {
  if (!machineId || machineId === 'local') return undefined;
  return config.machines?.find((m) => m.id === machineId);
}

/** パスを比べるための形（このPCは norm。ほかのマシンは OS に合わせ、Windows なら大文字小文字を区別しない） */
function normFor(p: string, os: MachineOsName | undefined): string {
  if (!os) return norm(p);
  const r = normalizeMachinePath(p, os);
  return os === 'windows' ? r.toLowerCase() : r;
}

/**
 * 許可リストに入っているフォルダなら、その項目を返す（完全一致のみ。サブフォルダは不可）。
 * 同じフォルダを Claude と Codex の両方のプロジェクトとして登録できるので、agent を渡すとその AI のプロジェクトだけを探す。
 * agent を省くと、そのフォルダの最初のプロジェクト。
 */
export function findAllowedFolder(config: HubConfig, cwd: string, agent?: AgentKind): FolderEntry | undefined {
  return config.folders.find((f) => {
    if (agent && f.agent !== agent) return false;
    const os = machineOsOf(config, f.machine);
    return normFor(f.path, os) === normFor(cwd, os);
  });
}

export function parseWorkspace(input: unknown): NonNullable<FolderEntry['workspace']> | string {
  if (!Array.isArray(input)) return '追加フォルダは配列で指定してください';
  const rows: NonNullable<FolderEntry['workspace']> = [];
  for (const entry of input) {
    const { name, path: dir, access } = entry ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\\/\x00-\x1f]/.test(name)
      || typeof dir !== 'string' || !dir.trim() || /[\x00-\x1f]/.test(dir)
      || (access !== 'read' && access !== 'write')) return '追加フォルダの表示名・パス・権限を確認してください';
    rows.push({ name: name.trim(), path: dir, access });
  }
  return rows;
}

/** プロジェクト（フォルダと AI の組）の既定の権限モード。full_auto が許可されていなければ使わない */
export function projectDefaultMode(config: HubConfig, cwd: string, agent: AgentKind): PermissionMode | undefined {
  const mode = findAllowedFolder(config, cwd, agent)?.defaultPermissionMode ?? DEFAULT_PERMISSION_MODE;
  return isModeAllowed(config, cwd, agent, mode) ? mode : undefined;
}

/**
 * このプロジェクト（フォルダと AI の組）のセッションで、その権限モードを使ってよいか。
 * full_auto は、許可リストで allowFullAuto: true にしたプロジェクトだけ。それ以外のモードは制限しない。
 */
export function isModeAllowed(config: HubConfig, cwd: string, agent: AgentKind, mode: PermissionMode): boolean {
  if (isAcpKind(agent)) return mode === 'ask';
  if (mode !== 'full_auto') return true;
  const f = findAllowedFolder(config, cwd, agent);
  return f?.allowFullAuto === true && !f.workspace?.length;
}

/**
 * 設定ファイルの変更を見張り、再起動なしで反映できる項目（acpAgents / folders / projectRoots / allowedUsers / allowLocalhost / machineName / agentDefaults / aidb / desktopNotify / viewerRoots）を
 * config に書き戻す。port・claudePath・codex・codexPath・dataDir・localRunner の変更は Hub の再起動が必要。
 */
export function watchConfig(file: string, config: HubConfig, onChange: (changed: boolean) => void): () => void {
  let timer: NodeJS.Timeout | null = null;
  // 中身が前に読んだときと同じなら読み直さない（保存し直しただけ・監視の通知が重なったとき）
  let lastText = readText(file);
  const reload = () => {
    try {
      const text = readText(file);
      if (text === lastText) return;
      const next = loadConfig(file).config;
      lastText = text;
      // Hub 自身が書き込んで、すでに反映してあるときは、各端末へもう一度知らせない（onChange の changed が false）
      const changed = reloadableKey(next) !== reloadableKey(config);
      config.acpAgents = next.acpAgents;
      config.folders = next.folders;
      config.projectTrash = next.projectTrash;
      config.projectRoots = next.projectRoots;
      config.allowedUsers = next.allowedUsers;
      config.personalOnly = next.personalOnly;
      config.ownerLogin = next.ownerLogin;
      config.allowLocalhost = next.allowLocalhost;
      config.machineName = next.machineName;
      config.agentDefaults = next.agentDefaults;
      config.machines = next.machines;
      config.aidb = next.aidb;
      config.desktopNotify = next.desktopNotify;
      config.viewerRoots = next.viewerRoots;
      if (changed) console.log(`[hub] 設定を読み直しました（フォルダ ${config.folders.length} 件）`);
      onChange(changed);
    } catch (e) {
      console.warn(`[hub] 設定を読み直せませんでした: ${(e as Error).message}`);
    }
  };
  // エディタはファイルを置き換えて保存することがあるので、フォルダごと見張る
  const watcher = fs.watch(path.dirname(file), (_ev, name) => {
    if (name && path.basename(file) !== name.toString()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(reload, 300);
  });
  return () => watcher.close();
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 再起動なしで反映する項目を、キーの順によらない文字列にする（読み直しで中身が変わったかを比べる） */
function reloadableKey(c: HubConfig): string {
  return stableJson([c.acpAgents, c.projectTrash, c.folders, c.projectRoots, c.allowedUsers, c.personalOnly, c.ownerLogin, c.allowLocalhost, c.machineName, c.agentDefaults, c.machines, c.aidb, c.desktopNotify, c.viewerRoots]);
}

export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, y]) => y !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}
