import { t } from './lang.ts';
// 表示用の小さな関数
import { PERMISSION_MODES, type AgentKind, type PermissionMode } from '@agentpwa/shared';
import type { ProjectColor, SessionSummary } from '@agentpwa/hub/api';

export { AGENT_LABEL } from '@agentpwa/shared';
export const AGENT_COLOR: Record<AgentKind, string> = { claude: 'var(--claude)', codex: 'var(--codex)' };

/** プロジェクトの色（styles.css の :root のパレットを指す。並びは設定画面の並び） */
export const PROJECT_COLOR_VAR: Record<ProjectColor, string> = {
  red: 'var(--red)',
  orange: 'var(--orange)',
  yellow: 'var(--yellow)',
  green: 'var(--green)',
  teal: 'var(--teal)',
  blue: 'var(--blue)',
  purple: 'var(--purple)',
  pink: 'var(--pink)',
  gray: 'var(--gray)',
};
export const PROJECT_COLOR_LABEL: Record<ProjectColor, string> = {
  red: '赤', orange: 'オレンジ', yellow: '黄', green: '緑', teal: '青緑', blue: '青', purple: '紫', pink: 'ピンク', gray: 'グレー',
};
export const PROJECT_COLORS = Object.keys(PROJECT_COLOR_VAR) as ProjectColor[];

/** 一覧の見出し・枝線・タブで共有する色。未設定のときはグレーにそろえる。 */
export function projectListStyle(color?: ProjectColor): React.CSSProperties {
  return { '--project-color': PROJECT_COLOR_VAR[color ?? 'gray'] } as React.CSSProperties;
}

/**
 * プロジェクトの色で塗るヘッダーの style（左端の帯 + 背景をその色で薄く塗る）。色が無ければ空。
 * 文字が読めるように、背景は --bg-muted に 22% だけ混ぜる。
 */
export function projectHeadStyle(color: ProjectColor | undefined): React.CSSProperties {
  if (!color) return {};
  const c = PROJECT_COLOR_VAR[color];
  return { ...projectListStyle(color), background: `color-mix(in srgb, ${c} 22%, var(--bg-muted))`, boxSizing: 'border-box', borderLeft: `4px solid ${c}` };
}

export const MODE_LABEL: Record<PermissionMode, string> = {
  ask: t("毎回確認", "Ask each time"),
  auto_edit: t("編集は自動", "Allow edits"),
  auto: t("自動承認", "Auto review"),
  full_auto: t("すべて自動", "Allow everything"),
  plan: t("計画のみ", "Plan only"),
};

/** 権限モードの説明（メニューと新規セッションの画面で添える） */
export const MODE_NOTE: Partial<Record<PermissionMode, string>> = {
  ask: t("日常の会話・画面操作や継続許可した操作は確認を省きます", "Routine conversation and display actions and previously authorized operations run without confirmation."),
  auto: t("安全と判定した操作は確認せずに実行します", "Actions judged safe run without confirmation."),
  full_auto: t("すべての操作を確認せずに実行します", "All actions run without confirmation."),
};

/** Shift+Tab で次に切り替えるモード（PERMISSION_MODES の順。確認が要る full_auto は巡回に入れない） */
export function nextCycleMode(current: PermissionMode): PermissionMode {
  const n = PERMISSION_MODES.length;
  const i = PERMISSION_MODES.indexOf(current);
  for (let k = 1; k <= n; k++) {
    const m = PERMISSION_MODES[(i + k + n) % n];
    if (m !== 'full_auto') return m;
  }
  return current;
}

export interface StatusView {
  label: string;
  cls: string;
}

export function statusView(s: SessionSummary): StatusView {
  // 「後で読む」の印があるもの（許可待ちを除く）。印を付けた後に返答が届いていれば未読も添える
  if (s.laterSince && s.status !== 'waiting_approval') return s.unread ? { label: '後で読む・未読', cls: 'st-unread' } : { label: '後で読む', cls: 'st-later' };
  switch (s.status) {
    case 'waiting_approval':
      return { label: '許可待ち', cls: 'st-approval' };
    case 'waiting_input':
      return { label: t("質問", "Question"), cls: 'st-question' };
    case 'idle':
      // 「未読にする」で印を付けただけのもの（新しい返答は無い）は、ただの「未読」にする
      if (s.markedUnread) return { label: '未読', cls: 'st-unread' };
      return s.unread ? { label: '完了・未読', cls: 'st-unread' } : { label: 'アイドル', cls: 'st-idle' };
    case 'running':
      return { label: '作業中', cls: 'st-running' };
    case 'starting':
      return { label: '起動中', cls: 'st-running' };
    case 'error':
      return s.unread ? { label: 'エラー・未読', cls: 'st-unread' } : { label: 'エラー', cls: 'st-error' };
    case 'stopped':
      return s.unread ? { label: '停止・未読', cls: 'st-unread' } : { label: '停止', cls: 'st-idle' };
  }
}

/** 左一覧と会話ペインの番号は「後で読む」を付けても元の状態色を保つ。 */
export function paneStatus(s: SessionSummary): StatusView {
  return statusView(s.laterSince ? { ...s, laterSince: undefined } : s);
}

/** 経過時間（例: 4分 / 3時間 / 2日） */
export function elapsed(fromIso: string, now = Date.now(), style: 'long' | 'short' = 'long'): string {
  const short = style === 'short';
  const sec = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 1000));
  if (sec < 60) return sec + (short ? 's' : '秒');
  const min = Math.floor(sec / 60);
  if (min < 60) return min + (short ? 'm' : '分');
  const h = Math.floor(min / 60);
  if (h < 24) return h + (short ? 'h' : '時間');
  return Math.floor(h / 24) + (short ? 'd' : '日');
}

/** 一覧の右側に出す時間表示 */
export function timeLabel(s: SessionSummary, now = Date.now(), style: 'long' | 'short' = 'long'): string {
  const laterSince = s.rank === 5 ? s.laterSince : undefined;
  const from = s.rank <= 4 ? s.statusSince : laterSince ?? s.updatedAt;
  const label = elapsed(from, now, style);
  return style === 'long' && (s.rank === 3 || laterSince) ? `${label}前` : label;
}

/** 使用量の枠が次に戻る日時の表示（例: 「あと2時間 · 15:30」「あと5日 · 6(土) 15:00」） */
export function resetLabel(resetsAt: string | undefined, now = Date.now()): { short: string; full: string } | null {
  if (!resetsAt) return null;
  const at = new Date(resetsAt);
  const ms = at.getTime() - now;
  if (Number.isNaN(ms)) return null;
  const hm = at.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  const wd = '日月火水木金土'[at.getDay()];
  const sameDay = new Date(now).toDateString() === at.toDateString();
  const when = sameDay ? hm : `${at.getDate()}(${wd}) ${hm}`;
  const fullWhen = `${at.getMonth() + 1}/${at.getDate()}(${wd}) ${hm}`;
  if (ms <= 0) return { short: 'まもなく', full: `まもなく更新（${fullWhen}）` };
  const min = Math.floor(ms / 60_000);
  const left = min < 60 ? `${min}分` : min < 24 * 60 ? `${Math.floor(min / 60)}時間` : `${Math.floor(min / (24 * 60))}日`;
  const leftFull = min < 60 ? `${min}分` : min < 24 * 60 ? `${Math.floor(min / 60)}時間${min % 60}分` : `${Math.floor(min / (24 * 60))}日${Math.floor((min % (24 * 60)) / 60)}時間`;
  return { short: `あと${left} · ${when}`, full: `あと${leftFull}で更新（${fullWhen}）` };
}

export function shortPath(p: string): string {
  return p.replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~').replace(/^\/(home|Users)\/[^/]+/, '~');
}

/** セッションのフォルダの中のパスなら、フォルダからの相対パスにする（表示用） */
export function relPath(text: string, cwd: string): string {
  if (!cwd) return text;
  const norm = (s: string) => s.split('\\').join('/');
  const base = norm(cwd).replace(/\/+$/, '') + '/';
  const t = norm(text);
  const i = t.toLowerCase().indexOf(base.toLowerCase());
  if (i < 0) return text;
  return text.slice(0, i) + t.slice(i + base.length);
}

/** 実行中か（中断できる状態か）。入力欄の中断ボタンと Esc の中断で使う */
export function isRunning(s: SessionSummary): boolean {
  return s.status === 'running' || s.status === 'starting' || s.status === 'waiting_approval' || s.status === 'waiting_input';
}
