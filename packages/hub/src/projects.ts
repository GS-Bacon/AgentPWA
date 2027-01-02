// 画面からのプロジェクト作成（このPCと、SSH のマシン。docs/architecture.md の 6.3）。
// フォルダはルートフォルダ（このPCは設定ファイルの projectRoots、SSH のマシンは machines の roots）の下に限る。
// 作ったプロジェクトは設定ファイルの folders に書き足す（保存先を SQLite に移すのはフェーズ3）。
// SSH のマシンのフォルダは、Runner に頼んで見る・作る（machine-fs.ts）。
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isAcpKind, AGENT_KINDS, DEFAULT_AGENT, agentRecord, isAgentKind, DEFAULT_PERMISSION_MODE, PERMISSION_MODES, type AgentKind } from '@agentpwa/shared';
import type { AgentDefaults, CreateProjectRequest, DesktopNotifySettings, DirListing, FolderEntry, ProjectTag, UpdateNotifyRequest } from './api.ts';
import { findAllowedFolder, parseWorkspace, normalizeAgentDefaults, normalizeNoticeKinds, normalizeTags, normalizeViewerUrl, NOTICE_KINDS, PROJECT_COLORS, type HubConfig } from './config.ts';
import { localFs, type MachineFs } from './machine-fs.ts';
import { HttpError } from './sessions.ts';

/** フォルダを見る・作る先（このPCか SSH のマシン） */
export interface FsTarget {
  fs: MachineFs;
  /** ルートフォルダ（そのマシンの絶対パス） */
  roots: string[];
  /** SSH のマシンの id（このPCなら undefined） */
  machine?: string;
}

export function localTarget(config: HubConfig): FsTarget {
  return { fs: localFs, roots: config.projectRoots };
}

function normWith(p: string, ci: boolean): string {
  return ci ? p.toLowerCase() : p;
}

/** child が root と同じか、その下にあるか（どちらも実パスで渡す）。api と ci はマシンの OS に合わせる */
export function isInside(root: string, child: string, api: path.PlatformPath = path, ci = process.platform === 'win32'): boolean {
  const rel = api.relative(normWith(root, ci), normWith(child, ci));
  return rel === '' || (!rel.startsWith('..') && !api.isAbsolute(rel));
}

async function realDir(t: FsTarget, p: string): Promise<string> {
  let real: string;
  try {
    real = await t.fs.realpath(p);
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOTCONN') throw new HttpError(503, (e as Error).message);
    throw new HttpError(404, `フォルダが見つかりません: ${p}`);
  }
  const st = await t.fs.stat(real);
  if (st.type !== 'dir') throw new HttpError(400, `フォルダではありません: ${p}`);
  return real;
}

/** ルートフォルダの実パス（存在しないルートは除く） */
async function realRoots(t: FsTarget): Promise<{ root: string; real: string }[]> {
  const out: { root: string; real: string }[] = [];
  for (const root of t.roots) {
    try {
      out.push({ root, real: await t.fs.realpath(root) });
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOTCONN') throw new HttpError(503, (e as Error).message);
      /* 無いルートは見せない */
    }
  }
  return out;
}

/**
 * パスを実パスにして（シンボリックリンクを解決して）、どれかのルートの下にあることを確かめる。
 * 戻り値は実パスと、それを含むルートの実パス。
 */
export async function resolveInsideRoots(config: HubConfig, p: string, t: FsTarget = localTarget(config)): Promise<{ real: string; root: string }> {
  if (t.roots.length === 0) {
    throw new HttpError(
      400,
      t.machine
        ? '画面からプロジェクトを作るには、設定ファイルの machines の roots にルートフォルダを書いてください'
        : '画面からプロジェクトを作るには、設定ファイルの projectRoots にルートフォルダを書いてください',
    );
  }
  const api = t.fs.path;
  if (typeof p !== 'string' || !api.isAbsolute(p)) throw new HttpError(400, 'フォルダは絶対パスで指定してください');
  const real = await realDir(t, t.machine ? api.normalize(p) : path.resolve(p));
  if (/(^|[\\/])\.agentpwa-trash-/i.test(real)) throw new HttpError(403, 'ごみ箱の中は登録できません');
  const root = (await realRoots(t)).find((r) => isInside(r.real, real, api, t.fs.caseInsensitive));
  if (!root) throw new HttpError(403, `ルートフォルダの外のフォルダは使えません: ${p}`);
  return { real, root: root.real };
}

/** 設定時と起動時に同じ検査を行う。保存後に別の場所へのリンクになったパスは追わない。 */
export async function validateWorkspace(folder: FolderEntry, t: FsTarget) {
  const rows = folder.workspace ?? [];
  if (!rows.length) return;
  if (folder.agent !== 'codex' || folder.machine !== t.machine) throw new HttpError(400, '同じ実行環境の Codex のみ対応しています');
  const { path: api, caseInsensitive: ci } = t.fs;
  const names = new Set([folder.name.trim().toLowerCase()]);
  const main = await realDir(t, folder.path);
  const dirs = [main];
  const roots = await realRoots(t);
  const overlaps = (a: string, b: string) => {
    const rel = api.relative(normWith(a, ci), normWith(b, ci));
    return rel !== '..' && !rel.startsWith('..' + api.sep) && !api.isAbsolute(rel);
  };
  const same = (a: string, b: string) => normWith(api.normalize(a), ci) === normWith(api.normalize(b), ci);
  if (!same(main, folder.path)) throw new HttpError(403, 'メインにはリンクを経由しない実パスを使ってください');
  for (const row of rows) {
    const name = row.name.toLowerCase();
    if (names.has(name)) throw new HttpError(400, 'フォルダの表示名が重複しています');
    names.add(name);
    if (!api.isAbsolute(row.path) || /^[\\/]{2}/.test(row.path) || api.normalize(row.path) !== row.path) {
      throw new HttpError(400, '追加先は同じマシンの絶対パスを指定してください');
    }
    if (!roots.some(root => isInside(root.real, row.path, api, ci)) || /(^|[\\/])\.agentpwa-trash-/i.test(row.path)) {
      throw new HttpError(403, '許可されたルート内のフォルダを選んでください');
    }
    const real = await realDir(t, row.path);
    if (!same(real, row.path)) throw new HttpError(403, '追加先にはリンクを経由しない実パスを使ってください');
    if (dirs.some(dir => overlaps(dir, real) || overlaps(real, dir))) {
      throw new HttpError(400, '同じフォルダや親子関係にあるフォルダは併用できません');
    }
    dirs.push(real);
  }
}

/** 表示用。登録した直下だけを調べ、worktree の .git ファイルも対象にする。リンク先やファイルの内容は使わない。 */
export async function workspaceRepositories(folder: FolderEntry, t: FsTarget): Promise<string[]> {
  if (!folder.workspace?.length) return [];
  await validateWorkspace(folder, t);
  const repositories: string[] = [];
  for (const row of [folder, ...folder.workspace]) {
    // SSH 先でも大量のファイル名を転送せず、目印だけ確認する。
    const marker = t.fs.path.join(row.path, '.git');
    try {
      const real = await t.fs.realpath(marker);
      if (normWith(real, t.fs.caseInsensitive) !== normWith(marker, t.fs.caseInsensitive)) continue;
      const { type } = await t.fs.stat(marker);
      if (type === 'dir' || type === 'file') repositories.push(row.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return repositories;
}

/** そのマシンで、そのフォルダをプロジェクトとして登録済みの AI */
function registeredAgents(config: HubConfig, t: FsTarget, dir: string): AgentKind[] {
  return [...new Set(config.folders.map(f => f.agent))].filter((a) => {
    const f = findAllowedFolder(config, dir, a);
    return f !== undefined && (f.machine ?? undefined) === t.machine;
  });
}

/** フォルダの中のサブフォルダを並べる。p を省くとルートフォルダの一覧 */
export async function listDirs(config: HubConfig, p?: string, t: FsTarget = localTarget(config)): Promise<DirListing> {
  const api = t.fs.path;
  if (!p) {
    const roots = await realRoots(t);
    return { entries: roots.map((r) => ({ name: r.root, path: r.real, registeredAgents: registeredAgents(config, t, r.real) })) };
  }
  const { real, root } = await resolveInsideRoots(config, p, t);
  let dirents: { name: string; type: string }[];
  try {
    dirents = await t.fs.readdir(real);
  } catch (e) {
    throw new HttpError(403, `フォルダを読めません: ${(e as Error).message}`);
  }
  const entries = dirents
    // 隠しフォルダ（.git など）と Windows のシステムフォルダ（$RECYCLE.BIN など）は出さない。
    // シンボリックリンクは外に出られるので一覧に出さない（パスを直接指定した場合も resolveInsideRoots で弾く）
    .filter((d) => d.type === 'dir' && !d.name.startsWith('.') && !d.name.startsWith('$'))
    .map((d) => {
      const full = api.join(real, d.name);
      return { name: d.name, path: full, registeredAgents: registeredAgents(config, t, full) };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const parent = normWith(root, t.fs.caseInsensitive) !== normWith(real, t.fs.caseInsensitive) ? api.dirname(real) : undefined;
  return { path: real, parent, entries };
}

/** 新しく作るフォルダの名前として使えるか（区切り文字や Windows で使えない文字を含まない） */
export function validFolderName(name: string): boolean {
  if (!name || name !== name.trim() || name.length > 200) return false;
  if (name === '.' || name === '..' || name.endsWith('.')) return false;
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return false;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) return false;
  return true;
}

/**
 * git clone の URL として受け付けるか（https / ssh / git@host:path。- で始まるもの（オプションと取り違える）や
 * ローカルのパス・ext:: などの危ない形式は受け付けない）
 */
export function validCloneUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 500 || /\s/.test(url) || url.startsWith('-')) return false;
  return /^(https:\/\/|ssh:\/\/|git:\/\/)[^\s]+$/.test(url) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url);
}

/** clone の URL から、フォルダ名の既定（最後の部分から .git を除いたもの） */
export function cloneFolderName(url: string): string {
  const last = url.replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '';
  return last.replace(/\.git$/i, '');
}

export interface ProjectDeps {
  config: HubConfig;
  configPath: string;
  /** その AI が、そのマシン（省略時はこのPC）で使えるか（CLI があってログイン済みか） */
  agentAvailable: (agent: AgentKind, machine?: string) => Promise<boolean>;
  /** マシンのフォルダを見る・作る先（無いマシンなら HttpError を投げる） */
  targetFor?: (machine: string) => FsTarget;
  /** 委任時は設定の更新待ちと非同期のパス検査を終えた後にも許可を再確認する。 */
  checkApproval?: () => void;
  changeWorkspace?: (folder: FolderEntry, save: () => Promise<void>) => Promise<void>;
  /** 設定が変わったことを各端末に知らせる */
  onChanged: () => void;
}

/** そのマシン（省略・'local' はこのPC）のフォルダを見る・作る先 */
export function targetOf(deps: Pick<ProjectDeps, 'config' | 'targetFor'>, machine: unknown): FsTarget {
  if (machine === undefined || machine === null || machine === '' || machine === 'local') return localTarget(deps.config);
  if (typeof machine !== 'string' || !deps.targetFor) throw new HttpError(400, 'マシンが正しくありません');
  return deps.targetFor(machine);
}

// 設定ファイルへの書き込みを1件ずつにする
let queue: Promise<unknown> = Promise.resolve();

export function inConfigQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch(() => undefined);
  return run;
}

export function createProject(deps: ProjectDeps, body: Partial<CreateProjectRequest>): Promise<FolderEntry> {
  const run = queue.then(() => doCreate(deps, body));
  queue = run.catch(() => undefined);
  return run;
}

async function doCreate(deps: ProjectDeps, b: Partial<CreateProjectRequest>): Promise<FolderEntry> {
  const { config } = deps;
  if (b.mode !== 'existing' && b.mode !== 'new' && b.mode !== 'clone') throw new HttpError(400, '作り方（mode）が正しくありません');
  if (!b.agent || !isAgentKind(b.agent)) throw new HttpError(400, '使う AI を選んでください');
  if (isAcpKind(b.agent) && (b.allowFullAuto || (b.defaultPermissionMode && b.defaultPermissionMode !== 'ask') ||
      (b.machine && b.machine !== 'local'))) throw new HttpError(400, 'ACP はこの PC の毎回確認のみです');
  if (b.defaultPermissionMode !== undefined && !PERMISSION_MODES.includes(b.defaultPermissionMode)) throw new HttpError(400, '既定の権限モードが正しくありません');
  if (b.allowFullAuto !== undefined && typeof b.allowFullAuto !== 'boolean') throw new HttpError(400, 'allowFullAuto が正しくありません');
  if (b.defaultPermissionMode === 'full_auto' && b.allowFullAuto !== true) throw new HttpError(400, '既定を「すべて自動」にするには、「すべて自動」を許可してください');
  if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 100)) throw new HttpError(400, '名前が正しくありません');
  if (typeof b.path !== 'string') throw new HttpError(400, 'フォルダを指定してください');
  const t = targetOf(deps, b.machine);
  const api = t.fs.path;
  if (!(await deps.agentAvailable(b.agent, t.machine))) throw new HttpError(400, `${b.agent} はこのマシンで使えません（CLI が無いか、ログインしていません）`);

  const checkReserved = (dir: string) => {
    if (/^\.agentpwa-trash-/i.test(api.basename(dir)) || config.projectTrash?.some((e) =>
      e.machine === t.machine && api.relative(e.path, dir) === '')) {
      throw new HttpError(409, 'ごみ箱にあるプロジェクトを先に復元してください');
    }
  };
  let dir: string;
  if (b.mode === 'existing') {
    dir = (await resolveInsideRoots(config, b.path, t)).real;
    checkReserved(dir);
  } else {
    if (b.mode === 'clone' && !validCloneUrl(b.url)) throw new HttpError(400, 'clone する URL が正しくありません（https:// か git@host:path の形）');
    const folderName = typeof b.folderName === 'string' && b.folderName ? b.folderName : b.mode === 'clone' ? cloneFolderName(b.url as string) : '';
    if (!validFolderName(folderName)) throw new HttpError(400, `フォルダ名に使えない文字が含まれています: ${folderName}`);
    const parent = (await resolveInsideRoots(config, b.path, t)).real;
    dir = api.join(parent, folderName);
    checkReserved(dir);
    if (findAllowedFolder(config, dir, b.agent)) throw new HttpError(409, `すでに ${b.agent} のプロジェクトとして登録済みです: ${dir}`);
    if (b.mode === 'clone') {
      // clone は、無いフォルダに作らせる（既にあれば失敗させる）
      const exists = await t.fs.stat(dir).then(
        () => true,
        () => false,
      );
      if (exists) throw new HttpError(409, `同じ名前のフォルダがすでにあります: ${dir}`);
      // 認証を聞かれて止まらないように、対話を切る（非公開のリポジトリは、そのマシンの git に鍵などを設定しておく）
      const r = await t.fs.run('git', ['-c', 'core.sshCommand=ssh -o BatchMode=yes', 'clone', '--', b.url as string, dir], parent, 10 * 60_000, { GIT_TERMINAL_PROMPT: '0' });
      if (r.code !== 0) {
        const detail = (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-3).join('\n');
        throw new HttpError(400, `git clone に失敗しました${detail ? `: ${detail}` : ''}`);
      }
    } else {
      try {
        await t.fs.mkdir(dir); // recursive にしない（既にあれば失敗させる）
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        throw new HttpError(code === 'EEXIST' ? 409 : 500, code === 'EEXIST' ? `同じ名前のフォルダがすでにあります: ${dir}` : `フォルダを作れません: ${(e as Error).message}`);
      }
      if (b.gitInit) {
        const r = await t.fs.run('git', ['init'], dir, 30_000);
        // フォルダは作れたので、登録は続ける（git init はあとから自分でできる）
        if (r.code !== 0) console.warn(`[hub] git init に失敗しました（${dir}）: ${r.stderr.trim()}`);
      }
    }
  }
  // 同じフォルダでも、別の AI のプロジェクトとしてなら登録できる
  if (findAllowedFolder(config, dir, b.agent)) throw new HttpError(409, `すでに ${b.agent} のプロジェクトとして登録済みです: ${dir}`);

  const entry: FolderEntry = {
    name: b.name?.trim() || api.basename(dir),
    path: dir,
    agent: b.agent,
    allowFullAuto: b.allowFullAuto === true,
    defaultPermissionMode: isAcpKind(b.agent) ? 'ask' : b.defaultPermissionMode ?? DEFAULT_PERMISSION_MODE,
    ...(t.machine ? { machine: t.machine } : {}),
  };
  await appendFolderToConfig(deps.configPath, entry);
  // 監視による読み直しを待たずに反映する（読み直しでも同じ内容になる）
  config.folders = [...config.folders, entry];
  deps.onChanged();
  return entry;
}

/** 設定ファイルの folders に1件書き足す。ほかの項目はそのまま残す */
export async function appendFolderToConfig(configPath: string, entry: FolderEntry): Promise<void> {
  const raw = JSON.parse(await fs.promises.readFile(configPath, 'utf8')) as Record<string, unknown>;
  const folders = Array.isArray(raw.folders) ? raw.folders : [];
  const item: Record<string, unknown> = { name: entry.name, path: entry.path, agent: entry.agent };
  if (entry.allowFullAuto) item.allowFullAuto = true;
  if (entry.defaultPermissionMode && entry.defaultPermissionMode !== DEFAULT_PERMISSION_MODE) item.defaultPermissionMode = entry.defaultPermissionMode;
  if (entry.machine) item.machine = entry.machine;
  raw.folders = [...folders, item];
  await writeConfig(configPath, raw);
}

/**
 * プロジェクトの並び順を変える（設定ファイルの folders の順を入れ替える）。
 * projects には登録済みのプロジェクト（フォルダと AI の組）をすべて、新しい順に並べて渡す。
 * 過不足があれば（別の端末で増減したときなど）409 で断る。
 */
export function reorderProjects(deps: ProjectDeps, projects: unknown): Promise<FolderEntry[]> {
  const run = queue.then(() => doReorder(deps, projects));
  queue = run.catch(() => undefined);
  return run;
}

/** パスを突き合わせるときの形（末尾の区切りなどをそろえる） */
const pathKey = (p: string) => normWith(path.resolve(p), process.platform === 'win32');
/** プロジェクト（フォルダと AI の組）を突き合わせるときの形。設定ファイルで agent を省いたものは claude */
const projectKey = (p: string, agent: unknown) => `${agent ?? DEFAULT_AGENT}|${pathKey(p)}`;
/** 設定ファイルの folders の生の項目のキー（パスが正しくなければ undefined） */
function rawKey(item: unknown): string | undefined {
  const it = item as { path?: unknown; agent?: unknown } | null;
  return typeof it?.path === 'string' && (path.isAbsolute(it.path) || path.win32.isAbsolute(it.path)) ? projectKey(it.path, it.agent) : undefined;
}

async function doReorder(deps: ProjectDeps, projects: unknown): Promise<FolderEntry[]> {
  const { config } = deps;
  const ok = (x: unknown): x is { path: string; agent: AgentKind } => {
    const o = x as { path?: unknown; agent?: unknown } | null;
    return typeof o?.path === 'string' && path.isAbsolute(o.path) && isAgentKind(o.agent);
  };
  if (!Array.isArray(projects) || !projects.every(ok)) throw new HttpError(400, 'projects は { path, agent } の配列にしてください');
  const keys = projects.map((p) => projectKey(p.path, p.agent));
  const current = new Map(config.folders.map((f) => [projectKey(f.path, f.agent), f]));
  if (new Set(keys).size !== keys.length || keys.length !== current.size || !keys.every((k) => current.has(k))) {
    throw new HttpError(409, 'プロジェクトの一覧が変わっています。画面を読み直してから、もう一度並べ替えてください');
  }
  const raw = JSON.parse(await fs.promises.readFile(deps.configPath, 'utf8')) as Record<string, unknown>;
  const items: unknown[] = Array.isArray(raw.folders) ? raw.folders : [];
  const rank = new Map(keys.map((k, i) => [k, i]));
  const rankOf = (item: unknown) => {
    const k = rawKey(item);
    return k !== undefined ? (rank.get(k) ?? keys.length) : keys.length;
  };
  // 設定ファイルの各項目は書かれたまま（既定値を書き足さない）で、順だけ入れ替える。並べ替えは安定
  raw.folders = items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => rankOf(a.item) - rankOf(b.item) || a.i - b.i)
    .map((x) => x.item);
  await writeConfig(deps.configPath, raw);
  // 監視による読み直しを待たずに反映する
  config.folders = keys.map((k) => current.get(k)!);
  deps.onChanged();
  return config.folders;
}

/**
 * プロジェクトの設定（追加フォルダ・色・# の候補・ビュワーの URL・非表示）を変える。
 * （null や空の配列なら消す。本文で省いた項目は変えない）。ほかの項目は書かれたまま残す。
 */
export function updateProject(deps: ProjectDeps, body: unknown): Promise<FolderEntry> {
  const run = queue.then(() => doUpdate(deps, body));
  queue = run.catch(() => undefined);
  return run;
}

async function doUpdate(deps: ProjectDeps, body: unknown): Promise<FolderEntry> {
  const { config } = deps;
  const b = (body ?? {}) as { path?: unknown; agent?: unknown; color?: unknown; tags?: unknown; scope?: unknown; viewerUrl?: unknown; hidden?: unknown; workspace?: unknown };
  if (typeof b.path !== 'string' || !(path.isAbsolute(b.path) || path.win32.isAbsolute(b.path))) throw new HttpError(400, 'プロジェクトのフォルダを絶対パスで指定してください');
  if (b.agent !== undefined && !isAgentKind(b.agent)) throw new HttpError(400, 'agent が正しくありません');
  if (b.scope === undefined && b.color === undefined && b.tags === undefined && b.viewerUrl === undefined && b.hidden === undefined && b.workspace === undefined) {
    throw new HttpError(400, '変える項目（color・tags・viewerUrl・hidden・workspace・scope のどれか）を指定してください');
  }
  if (b.hidden !== undefined && b.hidden !== null && typeof b.hidden !== 'boolean') throw new HttpError(400, 'hidden は true か false にしてください');
  // 非表示。false か null で外す
  const hidden = b.hidden === undefined ? undefined : b.hidden === true;
  if (b.color !== undefined && b.color !== null && !PROJECT_COLORS.includes(b.color as never)) {
    throw new HttpError(400, `色は ${PROJECT_COLORS.join(' / ')} のどれか（外すときは null）にしてください`);
  }
  if (b.scope != null && (typeof b.scope !== 'string' || b.scope.trim().length > 400)) {
    throw new HttpError(400, '担当範囲は400文字以内で指定してください');
  }
  const color = b.color as FolderEntry['color'] | null | undefined;
  let tags: ProjectTag[] | undefined;
  if (b.tags !== undefined) {
    const t = b.tags === null ? [] : normalizeTags(b.tags);
    if (typeof t === 'string') throw new HttpError(400, t);
    tags = t;
  }
  // ビュワーの URL。null か空文字で外す（'' にする）
  let viewerUrl: string | undefined;
  if (b.viewerUrl !== undefined) {
    if (b.viewerUrl === null || (typeof b.viewerUrl === 'string' && !b.viewerUrl.trim())) viewerUrl = '';
    else {
      const u = normalizeViewerUrl(b.viewerUrl);
      if (u === null) throw new HttpError(400, 'viewerUrl は http(s) の URL（外すときは null）にしてください');
      viewerUrl = u;
    }
  }
  // agent を省いたときは、そのフォルダの最初のプロジェクト
  const folder = findAllowedFolder(config, b.path, b.agent as AgentKind | undefined);
  const index = folder ? config.folders.indexOf(folder) : -1;
  if (!folder || index < 0) throw new HttpError(404, `登録されていないプロジェクトです: ${b.path}`);
  const key = projectKey(folder.path, folder.agent);

  const raw = JSON.parse(await fs.promises.readFile(deps.configPath, 'utf8')) as Record<string, unknown>;
  const items: unknown[] = Array.isArray(raw.folders) ? raw.folders : [];
  const item = items.find((it) => rawKey(it) === key) as Record<string, unknown> | undefined;
  if (!item) throw new HttpError(409, 'プロジェクトの一覧が変わっています。画面を読み直してから、もう一度変えてください');
  const { color: oldColor, tags: oldTags, viewerUrl: oldViewerUrl, hidden: oldHidden, ...rest } = config.folders[index];
  const nextColor = color === undefined ? oldColor : (color ?? undefined);
  const nextTags = tags === undefined ? oldTags : tags;
  const nextViewerUrl = viewerUrl === undefined ? oldViewerUrl : viewerUrl;
  const nextHidden = hidden === undefined ? oldHidden === true : hidden;
  if (b.scope !== undefined) {
    const scope = typeof b.scope === 'string' ? b.scope.trim() : '';
    if (scope) item.scope = rest.scope = scope;
    else { delete item.scope; delete rest.scope; }
  }
  if (b.workspace !== undefined) {
    const rows = parseWorkspace(b.workspace);
    if (typeof rows === 'string') throw new HttpError(400, rows);
    if (rows.length) {
      await validateWorkspace({ ...folder, workspace: rows }, targetOf(deps, folder.machine));
      item.workspace = rest.workspace = rows;
    } else {
      delete item.workspace;
      delete rest.workspace;
    }
  }
  if (color !== undefined) {
    if (color) item.color = color;
    else delete item.color;
  }
  if (tags !== undefined) {
    if (tags.length > 0) item.tags = tags;
    else delete item.tags;
  }
  if (viewerUrl !== undefined) {
    if (viewerUrl) item.viewerUrl = viewerUrl;
    else delete item.viewerUrl;
  }
  if (hidden !== undefined) {
    if (hidden) item.hidden = true;
    else delete item.hidden;
  }
  const entry: FolderEntry = {
    ...rest,
    ...(nextColor ? { color: nextColor } : {}),
    ...(nextTags?.length ? { tags: nextTags } : {}),
    ...(nextViewerUrl ? { viewerUrl: nextViewerUrl } : {}),
    ...(nextHidden ? { hidden: true } : {}),
  };
  const save = async () => {
    deps.checkApproval?.();
    await writeConfig(deps.configPath, raw);
    config.folders = config.folders.map((f, i) => (i === index ? entry : f));
    deps.onChanged();
  };
  deps.checkApproval?.();
  if (b.workspace !== undefined && deps.changeWorkspace) await deps.changeWorkspace(folder, save);
  else await save();
  return entry;
}

/**
 * AI ごとの既定のモデルとエフォートを変える（設定ファイルの agentDefaults）。
 * null や空文字なら外して CLI の既定に戻す。本文で省いた項目は変えない。応答は両方の AI の既定
 */
export async function updateAgentDefaults(deps: ProjectDeps, body: unknown): Promise<Record<AgentKind, AgentDefaults>> {
  const b = (body ?? {}) as { agent?: unknown; model?: unknown; effort?: unknown; chrome?: unknown };
  if (!isAgentKind(b.agent)) throw new HttpError(400, `agent は ${AGENT_KINDS.join(' / ')} にしてください`);
  const agent = b.agent;
  if (b.model === undefined && b.effort === undefined && b.chrome === undefined) throw new HttpError(400, '変える項目（model・effort・chrome）を指定してください');
  const cur = deps.config.agentDefaults?.[agent] ?? {};
  const next = { ...cur } as Record<string, unknown>;
  if (b.model !== undefined) next.model = b.model;
  if (b.effort !== undefined) next.effort = b.effort;
  if (b.chrome !== undefined) next.chrome = b.chrome;
  // 確かめるついでに、空の値を省いた形にそろえる
  const checked = normalizeAgentDefaults({ [agent]: next });
  if (typeof checked === 'string') throw new HttpError(400, checked);
  const value = checked[agent];
  await editConfig(deps.configPath, (raw) => {
    const all = raw.agentDefaults && typeof raw.agentDefaults === 'object' && !Array.isArray(raw.agentDefaults) ? { ...(raw.agentDefaults as Record<string, unknown>) } : {};
    if (Object.keys(value).length > 0) all[agent] = value;
    else delete all[agent];
    if (Object.keys(all).length > 0) raw.agentDefaults = all;
    else delete raw.agentDefaults;
    return true;
  });
  // 監視による読み直しを待たずに反映する
  deps.config.agentDefaults = { ...(deps.config.agentDefaults ?? agentRecord(() => ({}))), [agent]: value };
  deps.onChanged();
  return deps.config.agentDefaults;
}

/**
 * Hub のPCに直接出すデスクトップ通知の設定を変える（設定ファイルの desktopNotify。UpdateNotifyRequest）。
 * 本文で省いた項目は変えない。応答は変えたあとの設定
 */
export async function updateDesktopNotify(deps: ProjectDeps, body: unknown): Promise<DesktopNotifySettings> {
  const d = ((body ?? {}) as UpdateNotifyRequest).desktop;
  if (!d || typeof d !== 'object') throw new HttpError(400, 'desktop を指定してください');
  const cur = deps.config.desktopNotify ?? { enabled: false, events: [...NOTICE_KINDS] };
  const next: DesktopNotifySettings = { ...cur };
  if (d.enabled !== undefined) {
    if (typeof d.enabled !== 'boolean') throw new HttpError(400, 'desktop.enabled は true か false にしてください');
    next.enabled = d.enabled;
  }
  if (d.events !== undefined) {
    const events = normalizeNoticeKinds(d.events, 'desktop.events');
    if (typeof events === 'string') throw new HttpError(400, events);
    next.events = events;
  }
  await editConfig(deps.configPath, (raw) => {
    raw.desktopNotify = next;
    return true;
  });
  deps.config.desktopNotify = next;
  deps.onChanged();
  return next;
}

/**
 * 設定ファイルを読んで fn で書き換え、fn が true を返したときだけ保存する（ほかの書き込みと1件ずつ順に行う）。
 * 書かれた項目はそのまま残し、既定値を書き足さない。
 */
export function editConfig(configPath: string, fn: (raw: Record<string, unknown>) => boolean): Promise<boolean> {
  const run = queue.then(async () => {
    const raw = JSON.parse(await fs.promises.readFile(configPath, 'utf8')) as Record<string, unknown>;
    if (!fn(raw)) return false;
    await writeConfig(configPath, raw);
    return true;
  });
  queue = run.catch(() => undefined);
  return run;
}

/** 設定ファイルを書き換える。一時ファイルに書いてから置き換える */
export async function writeConfig(configPath: string, raw: Record<string, unknown>): Promise<void> {
  const tmp = `${configPath}.${randomUUID()}.tmp`;
  const file = await fs.promises.open(tmp, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(raw, null, 2) + '\n'); }
    finally { await file.close(); }
    await fs.promises.rename(tmp, configPath);
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw error;
  }
}
