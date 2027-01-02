// Hub の REST API
import { countBytes, previewQuery } from './traffic.ts';
import type { AgentKind, ModelInfo, SessionEvent, SlashCommand, UserAction } from '@agentpwa/shared';
import type {
  ProjectTarget, ProjectDeletePreview,
  AccessInfo,
  AidbRefSession,
  CreateProjectRequest,
  CreateSessionRequest,
  DeleteSessionResult,
  DirListing,
  FileInfo,
  FolderEntry,
  HubInfo,
  MachineEntry,
  MachineStatus,
  MentionItem,
  ProjectTag,
  ReorderProjectsRequest,
  SaveMachineRequest,
  SessionSummary,
  SessionOutput,
  UpdateAgentDefaultsRequest,
  UpdateNotifyRequest,
  DesktopNotifySettings,
  UpdateProjectRequest,
  UpdateSessionRequest,
  ViewerStoreValue,
} from '@agentpwa/hub/api';

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload) countBytes('httpOut', payload);
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: payload,
    credentials: 'same-origin',
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      const j = await res.json();
      msg = j.error ?? msg;
    } catch {
      msg = (await res.text().catch(() => '')) || msg;
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  addAcp: (name: string) => req<{ agent: AgentKind }>('POST', '/api/agents/acp', { name }),
  operations: (folder: FolderEntry, offset = 0, query = '', settings?: { enabled: string[]; sources: string[]; revision: string }, revokeCommand?: string) =>
    req<{ policy: import('@agentpwa/hub/api').OperationSettings; history?: import('@agentpwa/hub/api').OperationPage }>(
      'POST', '/api/project-operations', { path: folder.path, agent: folder.agent, offset, query, settings, revokeCommand }),
  rememberCommand: (id: string, requestId: string, remember: 'session' | 'project') =>
    req('POST', '/api/sessions/' + id + '/action', { type: 'approve', requestId, decision: 'allow', remember }),
  reviews: () => req<import('@agentpwa/hub/api').Delegation[]>('POST', '/api/delegations/review', {}),
  cancelDelegation: (id: string, key: string) => req('POST', '/api/delegations/' + id + '/cancel', { key }),
  claimDevice: (id: string, key: string, screen: 'desktop' | 'phone') =>
    req<{ receipt: string; expires: number }>('POST', '/api/delegations/' + id + '/claim', { key, screen }),
  report: (id: string, receipt: string, ok: boolean, result?: unknown) =>
    req('POST', '/api/delegations/' + id + '/report', { receipt, ok, result }),
  outputs: (id: string) => req<SessionOutput[]>('GET', '/api/sessions/' + id + '/outputs'),
  linkOutput: (id: string, path: string, db: string, todo: string) => req('POST','/api/sessions/' + id + '/outputs',{path, db, todo}),
  search: (id: string, q: string, kind: string, since: number, archived: boolean) =>
    req<{at: string; seq: number; path?: string; preview: string}[]>('POST', '/api/sessions/' + id + '/search', { q, kind, since, archived }),
  workspaceRepositories: (path: string) => req<string[]>('GET', '/api/workspace-repositories?' + new URLSearchParams({ path })),
  projectScope: (f: FolderEntry) => req<{scope: string}>('GET', '/api/project-scope?' + new URLSearchParams({path: f.path, agent: f.agent})),
  projectNotes: (f: FolderEntry) => req<{name:string; text:string; truncated:boolean}[]>('GET','/api/project-notes?' + new URLSearchParams({path:f.path,agent:f.agent})),
  info: () => req<HubInfo>('GET', '/api/info'),
  sessions: () => req<SessionSummary[]>('GET', '/api/sessions'),
  /** after より後のイベントを古い順に最大 limit 件（Hub の上限は 5000 件。続きは after をずらして取る） */
  events: (id: string, after: number, limit: number) => req<SessionEvent[]>('GET', `/api/sessions/${id}/events?after=${after}&limit=${limit}${previewQuery()}`),
  eventsBefore: (id: string, before: number, limit: number) => req<SessionEvent[]>('GET', `/api/sessions/${id}/events?before=${before}&limit=${limit}${previewQuery()}`),
  tool: (id: string, seq: number) => req<{ summary: string; output?: string }>('GET', `/api/sessions/${encodeURIComponent(id)}/tools/${seq}`),
  create: (body: CreateSessionRequest) => req<SessionSummary>('POST', '/api/sessions', body),
  sessionJobs: (id: string) => req<ProjectTag[]>('GET', `/api/sessions/${id}/jobs`),
  assignJob: (id: string, job: string) => req<{ job: string }>('POST', `/api/sessions/${id}/job`, { job }),
  resume: (id: string) => req<SessionSummary>('POST', `/api/sessions/${id}/resume`),
  stop: (id: string) => req<SessionSummary>('POST', `/api/sessions/${id}/stop`),
  /** 空のセッション（何も書き込まれていない）なら消す。書き込みがあれば何もしない */
  discard: (id: string) => req<{ removed: boolean }>('POST', `/api/sessions/${id}/discard`),
  read: (id: string, seq: number) => req<SessionSummary>('POST', `/api/sessions/${id}/read`, { seq }),
  action: (id: string, action: UserAction) => req<{ ok: true }>('POST', `/api/sessions/${id}/action`, action),
  /** 発言 messageId のターンの終わりまでを引き継ぐ、新しいセッションを作る（v11） */
  fork: (id: string, messageId: string) => req<SessionSummary>('POST', `/api/sessions/${id}/fork`, { messageId }),
  /** 入力欄のスラッシュコマンドの補完（Hub が CLI に聞くので、初回は数秒かかる） */
  commands: (id: string) => req<SlashCommand[]>('GET', `/api/sessions/${id}/commands`),
  /** AI で選べるモデルの一覧（v17）。Driver が対応していなければ null（Hub が CLI に聞くので、初回は数秒かかる） */
  models: (agent: AgentKind) => req<ModelInfo[] | null>('GET', `/api/agents/${agent}/models`),
  mentions: (id: string, q: string) => req<MentionItem[]>('GET', `/api/sessions/${id}/mentions?q=${encodeURIComponent(q)}`),
  /** aidb のレコードを入力欄の @ID で参照したセッション */
  aidbRefs: (db: string, id: string) => req<{ sessions: AidbRefSession[] }>('GET', `/api/aidb-refs/${encodeURIComponent(db)}/${encodeURIComponent(id)}`),
  /** 名前の変更とアーカイブ・解除（アーカイブすると Hub が動いているセッションを止める） */
  update: (id: string, patch: UpdateSessionRequest) => req<SessionSummary>('PATCH', `/api/sessions/${id}`, patch),
  /** 1件ずつ削除する（元に戻せない） */
  remove: (id: string) => req<DeleteSessionResult>('DELETE', `/api/sessions/${id}`),
  /** ルートフォルダ（このPCは projectRoots、SSH のマシンは roots）の下のサブフォルダ。path を省くとルートの一覧 */
  dirs: (path?: string, machine?: string) => {
    const q = new URLSearchParams();
    if (path) q.set('path', path);
    if (machine) q.set('machine', machine);
    const qs = q.toString();
    return req<DirListing>('GET', `/api/fs/dirs${qs ? `?${qs}` : ''}`);
  },
  /** SSH のマシンと接続状態 */
  machines: () => req<MachineStatus[]>('GET', '/api/machines'),
  /** SSH のマシンを追加する（同じ id なら置き換え。Hub が設定ファイルの machines に書く） */
  saveMachine: (body: SaveMachineRequest) => req<MachineEntry>('POST', '/api/machines', body),
  /** SSH のマシンを外す（そのマシンのプロジェクトが残っていれば外せない） */
  deleteMachine: (id: string) => req<{ ok: true }>('DELETE', `/api/machines/${encodeURIComponent(id)}`),
  /** プロジェクトを作る（Hub が設定ファイルの folders に書き足す） */
  phoneConnection: () => req<{url?: string; message: string}>('GET', '/api/phone-connection'),
  prepareDb: (path: string, template: string) => req<{db: string}>('POST', '/api/projects/aidb', { path, template }),
  archiveProject: (body: ProjectTarget & { archived: boolean }) => req<{ ok: true }>('POST', '/api/projects/archive', body),
  previewDelete: (body: ProjectTarget) => req<ProjectDeletePreview>('POST', '/api/projects/delete-preview', body),
  trashProject: (body: ProjectTarget & { confirm: string; revision: string }) => req<{ ok: true }>('POST', '/api/projects/trash', body),
  restoreProject: (id: string) => req<{ ok: true }>('POST', '/api/projects/restore', { id }),
  createProject: (body: CreateProjectRequest) => req<FolderEntry>('POST', '/api/projects', body),
  /** プロジェクトの並び順を変える（登録済みのプロジェクトのパスを、すべて新しい順で渡す） */
  reorderProjects: (body: ReorderProjectsRequest) => req<FolderEntry[]>('PUT', '/api/projects/order', body),
  /** プロジェクトの設定（いまは色だけ）を変える */
  updateProject: (body: UpdateProjectRequest) => req<FolderEntry>('PATCH', '/api/projects', body),
  /** AI ごとの既定のモデルとエフォートを変える（Hub が設定ファイルの agentDefaults に書く）。応答は両方の AI の既定 */
  updateAgentDefaults: (body: UpdateAgentDefaultsRequest) => req<HubInfo['agentDefaults']>('PATCH', '/api/agent-defaults', body),
  /** Hub のPCに直接出すデスクトップ通知の設定を変える（Hub が設定ファイルの desktopNotify に書く） */
  updateNotify: (body: UpdateNotifyRequest) => req<{ desktop: DesktopNotifySettings }>('PATCH', '/api/notify', body),
  /** Hub のPCに試しのデスクトップ通知を出す */
  testDesktopNotify: () => req<{ ok: true }>('POST', '/api/notify/test-desktop'),
  /** Tailscale ユーザーを許可する（設定ファイルの allowedUsers に書き足す） */
  enablePersonal: (login: string) => req<AccessInfo>('POST', '/api/access/personal', { login }),
  allowUser: (login: string) => req<AccessInfo>('POST', '/api/access/allow', { login }),
  /** 許可を取り消す（自分自身は取り消せない） */
  revokeUser: (login: string) => req<AccessInfo>('POST', '/api/access/revoke', { login }),
  /** 許可待ちの一覧から消す */
  dismissUser: (login: string) => req<AccessInfo>('POST', '/api/access/dismiss', { login }),
  /** ファイルビュワー: ファイルの情報（path は相対パスか絶対パス。プロジェクトの外は画像・HTML・Markdown など一般的な種類だけ） */
  fileInfo: (id: string, path: string) => req<FileInfo>('GET', `/api/sessions/${id}/file-info?path=${encodeURIComponent(path)}`),
  /** Hub の PC のエクスプローラー（Finder）で、そのファイルを選んだ状態のフォルダを開く（path は相対パスか絶対パス） */
  reveal: (id: string, path: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/reveal`, { path }),
  /** ビュワーの HTML が残すデータ（HTML のファイルごと。docs/architecture.md の 5.1「HTML の保存」） */
  viewerStoreGet: (id: string, path: string, key: string) =>
    req<ViewerStoreValue>('GET', `/api/sessions/${id}/viewer-store?path=${encodeURIComponent(path)}&key=${encodeURIComponent(key)}`),
  viewerStoreSet: (id: string, path: string, key: string, value: string | null) => req<ViewerStoreValue>('PUT', `/api/sessions/${id}/viewer-store`, { path, key, value }),
};
