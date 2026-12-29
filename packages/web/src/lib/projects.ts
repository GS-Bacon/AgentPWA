// プロジェクト（作業フォルダ）ごとにセッションをまとめる。
// プロジェクトは Hub の設定ファイルの folders の順に並べ、使う AI はプロジェクトごとに固定（folders の agent）。
// 同じフォルダを Claude と Codex の両方のプロジェクトとして登録できるので、プロジェクトはフォルダと AI の組で見分ける。
// 設定から外れたフォルダのセッションは、最後に「登録外」としてまとめる。
// 個別にしまった会話と登録外の会話は一覧末尾へ。アーカイブ中のプロジェクトは配下に会話をまとめる。
// 非表示にしたプロジェクト（folders の hidden）は一覧に出さない。ただし、あなたの番・実行中のセッションがあれば、それだけを出す（listedProjects）。
import type { AgentKind } from '@agentpwa/shared';
import type { FolderEntry, HubInfo, ProjectColor, ProjectTag, SessionSummary } from '@agentpwa/hub/api';
import { sortedSessions, useStore } from './store.ts';

export interface Project {
  /** AI とパス（小文字）の組（URL やペインの記憶に使う）。projectKey で作る */
  key: string;
  name: string;
  path: string;
  /** このプロジェクトで使う AI */
  agent: AgentKind;
  /** プロジェクトの色（設定ファイルの folders の color） */
  color?: ProjectColor;
  /** プロジェクトのビュワーの URL（設定ファイルの folders の viewerUrl）。あれば一覧の行にビュワーのボタンを出す */
  viewerUrl?: string;
  /** 一覧に出さない（設定ファイルの folders の hidden）。もう使わないプロジェクト */
  hidden?: boolean;
  machine?: string;
  archived?: boolean;
  /** 設定ファイルの folders に入っているか（入っていなければ新しいセッションは始められない） */
  registered: boolean;
  /** 優先順位で並べ替え済み */
  sessions: SessionSummary[];
  /** あなたの番（許可待ち・質問・完了未読）の件数 */
  waiting: number;
  /** 最後に動いた時刻 */
  updatedAt?: string;
}

/** プロジェクト（フォルダと AI の組）を指すもの */
export interface ProjectRef {
  path: string;
  agent: AgentKind;
}

/** プロジェクト（フォルダと AI の組）のキー */
export function projectKey(path: string, agent: AgentKind): string {
  return `${agent}:${path.replace(/[\\/]+$/, '').toLowerCase()}`;
}

/** そのプロジェクトの項目か（パスの大文字・小文字と末尾の区切りは区別しない） */
export function isFolder(f: FolderEntry, path: string, agent: AgentKind): boolean {
  return projectKey(f.path, f.agent) === projectKey(path, agent);
}

export function buildProjects(info: HubInfo | null, sessions: Record<string, SessionSummary>): Project[] {
  const map = new Map<string, Project>();
  for (const f of info?.folders ?? []) {
    const key = projectKey(f.path, f.agent);
    map.set(key, { key, name: f.name, path: f.path, agent: f.agent, color: f.color, viewerUrl: f.viewerUrl, hidden: f.hidden, machine: f.machine, archived: f.archived, registered: true, sessions: [], waiting: 0 });
  }
  const extra: Project[] = [];
  for (const s of sortedSessions(sessions, undefined, true)) {
    if (s.archived && s.projectClosed !== 'archived') continue;
    const key = projectKey(s.cwd, s.agent);
    let p = map.get(key);
    if (!p) {
      p = { key, name: s.folderName || s.cwd, path: s.cwd, agent: s.agent, registered: false, sessions: [], waiting: 0 };
      map.set(key, p);
      extra.push(p);
    }
    if (!p.updatedAt || s.updatedAt > p.updatedAt) p.updatedAt = s.updatedAt;
    p.sessions.push(s);
    if (!s.archived && s.rank <= 3) p.waiting++;
  }
  const registered = [...map.values()].filter((p) => p.registered);
  extra.sort((a, b) => a.name.localeCompare(b.name));
  return [...registered, ...extra];
}

export interface SidebarEntry {
  project: Project;
  session: SessionSummary;
}

/** プロジェクト横断の2つのグループ。元のプロジェクトにも同じ行を残す。 */
export function sidebarGroups(projects: Project[]) {
  const later: SidebarEntry[] = [];
  const active: SidebarEntry[] = [];
  for (const project of projects) {
    for (const session of project.sessions) {
      if (session.archived || session.rank === 6) continue;
      const entry = { project, session };
      // 許可待ちは「後で読む」に入れても確認を見落とさないよう両方に出す。
      if (session.laterSince) later.push(entry);
      if (session.rank <= 4) active.push(entry);
    }
  }
  // Hub の順位どおり確認（許可・質問）、未読、進行中の順。同じ状態では待ちが長いものから出す。
  active.sort(({ session: a }, { session: b }) =>
    a.rank - b.rank || a.statusSince.localeCompare(b.statusSince) || a.id.localeCompare(b.id));
  // 後で読むは許可待ちを除き一律で順位 5。元の状態で同じ並びにし、既読は末尾に置く。
  const laterOrder = (s: SessionSummary) => {
    if (s.status === 'waiting_approval' || s.status === 'waiting_input') return 0;
    if (s.unread) return 1;
    if (s.status === 'running' || s.status === 'starting') return 2;
    return 3;
  };
  later.sort(({ session: a }, { session: b }) =>
    laterOrder(a) - laterOrder(b) || (a.laterSince ?? '').localeCompare(b.laterSince ?? '') || a.id.localeCompare(b.id));
  return { later, active };
}

/** 非表示のプロジェクトでも一覧に出すセッション（あなたの番・実行中）。見落とすと困るので隠さない */
export function shownWhenHidden(s: SessionSummary): boolean {
  return s.rank <= 4;
}

/**
 * 一覧に出すプロジェクト。非表示のプロジェクトは、あなたの番・実行中のセッションがあるときだけ、そのセッションだけで出す。
 * hiddenOnly: 逆に、出さなかった非表示のプロジェクト（セッションはすべて）
 */
export function listedProjects(projects: Project[]): { shown: Project[]; hiddenOnly: Project[] } {
  const shown: Project[] = [];
  const hiddenOnly: Project[] = [];
  for (const p of projects) {
    if (p.archived) continue;
    if (!p.hidden) {
      shown.push(p);
      continue;
    }
    const sessions = p.sessions.filter(shownWhenHidden);
    if (sessions.length) shown.push({ ...p, sessions });
    else hiddenOnly.push(p);
  }
  return { shown, hiddenOnly };
}

/** セッションが非表示のプロジェクトのもので、一覧に出さないものか（iPhone の「すべて」の一覧用） */
export function hiddenSession(info: HubInfo | null, s: SessionSummary): boolean {
  return !shownWhenHidden(s) && folderOf(info, s.cwd, s.agent)?.hidden === true;
}

/** アーカイブ済みのセッション（最近動いた順）。projectKey を渡すとそのプロジェクトのものだけ */
export function archivedSessions(sessions: Record<string, SessionSummary>, key?: string): SessionSummary[] {
  return Object.values(sessions)
    .filter((s) => s.archived && s.projectClosed !== 'archived' && (!key || projectKey(s.cwd, s.agent) === key))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

/** セッションのプロジェクト（フォルダと AI の組）の設定（許可リストの項目）。外れていれば undefined */
export function folderOf(info: HubInfo | null, cwd: string, agent: AgentKind): FolderEntry | undefined {
  return info?.folders.find((f) => isFolder(f, cwd, agent));
}

/** 見出しの色と案件名は、セッションと同じフォルダ・AI の設定を使う。 */
export function useSessionFolder(s: Pick<SessionSummary, 'cwd' | 'agent'> | undefined): FolderEntry | undefined {
  return useStore((st) => (s ? folderOf(st.info, s.cwd, s.agent) : undefined));
}

/**
 * フォルダで開いたもの（Todo のペイン）のプロジェクト。AI が分かればその AI のプロジェクト、
 * 分からないか登録が無ければ、同じフォルダの最初のプロジェクト
 */
export function folderByPath(info: HubInfo | null, path: string, agent?: AgentKind): FolderEntry | undefined {
  const same = info?.folders.filter((f) => f.path.toLowerCase() === path.toLowerCase()) ?? [];
  return same.find((f) => f.agent === agent) ?? same[0];
}

/** フォルダで開いたもの（Todo のペイン）のプロジェクトの色 */
export function useFolderColor(path: string, agent?: AgentKind): ProjectColor | undefined {
  return useStore((st) => folderByPath(st.info, path, agent)?.color);
}

const NO_TAGS: ProjectTag[] = [];

/**
 * セッションの入力欄の # の候補。そのプロジェクトに無ければ、同じフォルダの別の AI のプロジェクトの候補を使う
 * （どのプロジェクトでも複数の AI のセッションを作れるので）
 */
export function projectTags(info: HubInfo | null, s: { cwd: string; agent: AgentKind }): ProjectTag[] {
  const own = folderOf(info, s.cwd, s.agent)?.tags;
  if (own?.length) return own;
  return info?.folders.find((f) => isFolder(f, s.cwd, f.agent) && f.tags?.length)?.tags ?? NO_TAGS;
}

/** このセッションのプロジェクトで「すべて自動」を選べるか（最終的な判定は Hub がする） */
export function fullAutoAllowed(info: HubInfo | null, s: { cwd: string; agent: AgentKind }): boolean {
  const f = folderOf(info, s.cwd, s.agent);
  return f?.allowFullAuto === true && !f.workspace?.length;
}

export function findProject(projects: Project[], key: string): Project | undefined {
  return projects.find((p) => p.key === key);
}

/** 行の境界（先頭が 0、末尾が件数）を、移動元を抜いた後の挿入位置に直す。 */
export function projectDropIndex(from: number, boundary: number): number {
  return boundary > from ? boundary - 1 : boundary;
}
