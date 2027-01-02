// Hub ⇔ Web の API で使う型（通知の判定だけ Web と実装を共有する）。
// Driver との契約（@agentpwa/shared）とは別に、Hub が Web に見せる形をここで決める。
import type { WorkspaceFolder, AgentKind, AuthCheck, DriverEvent, EffortLevel, PermissionMode, SessionEvent, SessionStatus } from '@agentpwa/shared';

export type ApprovalRequest = Extract<DriverEvent, { type: 'approval_request' }> & { at: string };
export type QuestionRequest = Extract<DriverEvent, { type: 'question' }> & { at: string };
export type UsageInfo = Extract<DriverEvent, { type: 'usage' }> & { receivedAt?: string };

/** 会話の圧縮（compact イベントをまとめたもの）。at は圧縮が始まった（最初のイベントの）時刻 */
export interface CompactInfo {
  compactId: string;
  state: 'running' | 'done' | 'failed';
  at: string;
  trigger?: 'auto' | 'manual';
  preTokens?: number;
  postTokens?: number;
}

/**
 * 表示の優先順位（docs/architecture.md「表示の優先順位」）。
 * 1 許可待ち / 2 質問待ち / 3 完了・未読 / 4 実行中 / 5 あとで返信 / 6 アイドル・停止
 * 「あとで返信」の印（laterSince）があるものは、許可待ちを除いて 5 に入れる。
 * 一覧では、ピン止め（pinned）したものを順位にかかわらず先に出す。
 */
export type Rank = 1 | 2 | 3 | 4 | 5 | 6;

/** ペイン用の短い概要。圧縮時の要約または依頼と、直近の返答を抜粋する。 */
export interface SessionOverview {
  topic?: string;
  summarized?: boolean;
  reply?: string;
}

export interface SessionOutput {
  path: string;
  at: string;
  answer?: number;
  todo?: string;
}

export interface SessionSummary {
  /** 依頼先確認を閉じたユーザー発言の連番。 */
  scopeDismissed?: number;
  job?: string;
  muteUntil?: number;
  overview?: SessionOverview;
  id: string;
  agent: AgentKind;
  title: string;
  cwd: string;
  folderName: string;
  machine: string;
  /** 現在のモデルとエフォート（Driver が送る model の値。省略はエージェントの既定） */
  model?: string;
  effort?: EffortLevel;
  /** 既定やエイリアスを解決した実際のモデルとエフォート（例: claude-opus-5-5 / medium）。Driver が分かったときだけ */
  resolvedModel?: string;
  resolvedEffort?: EffortLevel;
  /** 現在の権限モード（Driver が送る permission_mode の値） */
  permissionMode: PermissionMode;
  status: SessionStatus;
  statusReason?: string;
  /** 今の状態になった時刻（待ち時間の表示と並べ替えに使う） */
  statusSince: string;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  readSeq: number;
  /** 未読か（ターンが終わってまだ読んでいないか、「未読にする」で印を付けた） */
  unread: boolean;
  /** 「未読にする」で付けた印があるか（開いて既読にすると外れる） */
  markedUnread: boolean;
  /** ピン止め（一覧の先頭に出す） */
  pinned: boolean;
  /** 「あとで返信」の印を付けた時刻（印が無ければ省略）。ユーザーが送信・回答すると外れる */
  laterSince?: string;
  rank: Rank;
  /** 再開できるか（resume_token を受け取っているか） */
  resumable: boolean;
  /** Driver のプロセスが動いているか */
  live: boolean;
  archived: boolean;
  projectClosed?: 'archived' | 'removed';
  /** 何も書き込まれていない（空の）セッションか。空のまま画面で閉じると Hub が消す */
  empty: boolean;
  /** このセッションを作った AI のセッション（AI が Hub の API で作ったときだけ）。Web はこれを見て自動で開く */
  parentSessionId?: string;
  /** コンテキストの使用量（Driver が送る context の値）。windowTokens は上限が分かったときだけ */
  context?: Pick<Extract<DriverEvent, { type: 'context' }>, 'usedTokens' | 'windowTokens' | 'tokens' | 'totals'>;
  /**
   * 最新の会話の圧縮（Driver が送る compact の値。要約の本文は持たない）。ユーザーが次に送ると外れる。
   * 一覧と会話の下に「圧縮中」「圧縮しました」を出すのに使う
   */
  compact?: CompactInfo;
  /** 一覧に出す直近の動き（例: 'Edit src/api.ts'） */
  activity?: string;
  lastError?: string;
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
}

/**
 * プロジェクト（作業フォルダと AI の組）。使う AI はプロジェクトごとに固定する。
 * 同じフォルダを Claude と Codex の両方のプロジェクトとして登録できる（フォルダと AI の組で1つ）
 */
export interface FolderEntry {
  /** 担当範囲。未指定ならプロジェクト直下の説明文を使う。 */
  scope?: string;
  /** メインのほかに利用するフォルダ。空配列で解除。 */
  workspace?: WorkspaceFolder[];
  name: string;
  path: string;
  agent: AgentKind;
  /** 「すべて自動」（full_auto）を許すか。省略時は false（Hub が読み込み時に補う） */
  allowFullAuto?: boolean;
  /** 新しいセッションの既定の権限モード。省略時は 'auto'（DEFAULT_PERMISSION_MODE。Hub が読み込み時に補う） */
  defaultPermissionMode?: PermissionMode;
  /** プロジェクトの色（パレットの名前）。ペインの上部などを塗って見分けやすくする。省略時は色なし */
  color?: ProjectColor;
  /** 入力欄で # を打ったときに出す候補（例: 案件の記号 B01）。省略時は候補なし */
  tags?: ProjectTag[];
  /**
   * プロジェクトのビュワー（Web ページ。http(s) の URL）。左の一覧のプロジェクトの行のボタンで、ペインに開く。
   * 省略時はボタンを出さない
   */
  viewerUrl?: string;
  /**
   * 一覧に出さない（もう使わないプロジェクト）。セッションや Todo はそのまま残り、検索とあなたの番・実行中のセッションは出す。
   * 省略時は false
   */
  hidden?: boolean;
  /** 作業を停止して履歴だけを読める状態にする */
  archived?: boolean;
  /** フォルダがあるマシン（設定ファイルの machines の id）。省略時は Hub と同じPC（docs/architecture.md の 6.2） */
  machine?: string;
  /**
   * このプロジェクトの Todo に使う aidb の DB（docs/architecture.md の 5.2）。
   * 省略時は、プロジェクトのフォルダの .aidb が aidb の登録（~/.aidb/registry.json）にあればそれを使う。
   * DB をフォルダの外に置くプロジェクトは、ここに DB 名を書く。
   */
  aidb?: { db: string };
}

/** マシンの OS（パスの扱いに使う） */
export type MachineOsName = 'windows' | 'linux' | 'macos';

/**
 * SSH でつなぐマシン（設定ファイルの machines。docs/architecture.md の 6.2、6.4）。
 * Hub は `ssh -T <host> -- <runnerCommand> attach` で、そのマシンで常駐する Runner につなぐ
 */
export interface MachineEntry {
  /** 英数字と - _ だけ（folders の machine で指す。'local' は使えない） */
  id: string;
  /** 表示名。省略時は id */
  name: string;
  /** ~/.ssh/config の Host 名（user@host でもよい）。認証は鍵と ssh-agent だけ */
  host: string;
  os: MachineOsName;
  /** 画面からプロジェクトを作ってよいフォルダ（そのマシンの絶対パス）。空なら画面からは作れない */
  roots?: string[];
  /** claude CLI のパス（省略時は Runner が PATH とログインシェルから探す） */
  claudePath?: string;
  /** codex CLI のパス（省略時は Runner が PATH とシェルの設定から探す。nvm で入れたものも見つかる） */
  codexPath?: string;
  /** Runner のコマンド（省略時は agentpwa-runner） */
  runnerCommand?: string;
  /** ssh のパス（省略時は ssh） */
  sshPath?: string;
  /** ssh に足す引数（例: ["-p", "2222"]） */
  sshArgs?: string[];
}

/** マシンの接続状態（GET /api/machines） */
export interface MachineStatus {
  id: string;
  name: string;
  host: string;
  os: MachineOsName;
  roots: string[];
  /** 'connecting'（つないでいる・つなぎ直している）/ 'ready'（接続中）/ 'unavailable'（Runner のパッケージが無いなど） */
  state: 'connecting' | 'ready' | 'unavailable';
  /** Runner の版（つながったとき） */
  runnerVersion?: string;
  /** 最後に分かった問題（ssh のエラーなど） */
  error?: string;
  /** このマシンで使える AI（Codex は、Codex の Driver が起動役に対応しているときだけ） */
  agents: AgentKind[];
}

/**
 * このPCの Runner の接続状態（/api/info の localRunner。設定ファイルの localRunner が true のときだけ。docs/architecture.md の 6.4）。
 * 'ready'（Runner を通して起動）/ 'fallback'（つながらないため CLI を直接起動中）/ 'unavailable'（Runner のパッケージが無いなど。直接起動）
 */
export interface LocalRunnerStatus {
  state: 'ready' | 'fallback' | 'unavailable';
  /** Runner の版（つながっているとき） */
  runnerVersion?: string;
  /** つながらなくなった時刻（ミリ秒。fallback のとき。Hub の起動時からつながっていなければ起動した時刻） */
  since?: number;
  /** 最後に分かった問題（connect ENOENT など） */
  error?: string;
}

/** POST /api/machines の本文（マシンの追加・置き換え） */
export interface SaveMachineRequest {
  id: string;
  name?: string;
  host: string;
  os: MachineOsName;
  roots?: string[];
  claudePath?: string;
  codexPath?: string;
  runnerCommand?: string;
}

/** 入力欄の # の候補。選ぶと「#名前」が入力欄に入る */
export interface ProjectTag {
  /** # の後ろに入る名前（空白と # は使えない） */
  name: string;
  /** 候補の横に出す説明（任意） */
  description?: string;
}

/** プロジェクトに付けられる色（パレット）。実際の色は Web の PROJECT_COLOR_HEX で決める */
export type ProjectColor = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'pink' | 'gray';

/** AI ごとの既定のモデルとエフォート（設定ファイルの agentDefaults）。省いた項目は CLI の既定 */
export interface AgentDefaults {
  /** エイリアス（opus など）か正式名 */
  model?: string;
  effort?: EffortLevel;
  /**
   * Claude in Chrome（Chrome の拡張）をつなぐか（Claude だけ。このPCで起動するセッションに --chrome を付ける）。
   * 省略は false。変えたら、次に起動する claude プロセスから効く
   */
  chrome?: boolean;
}

/** PATCH /api/agent-defaults の本文。agent の既定を変える（null で外して CLI の既定に戻す。省いた項目は変えない） */
export interface UpdateAgentDefaultsRequest {
  agent: AgentKind;
  model?: string | null;
  effort?: EffortLevel | null;
  /** Claude in Chrome（Claude だけ。false か null で外す） */
  chrome?: boolean | null;
}

/** PATCH /api/projects の本文。path のプロジェクトの設定（追加フォルダ・色・# の候補・ビュワーの URL・非表示）を変える。省いた項目は変えない */
export interface UpdateProjectRequest {
  scope?: string | null;
  /** メインのほかに利用するフォルダ。空配列で解除。 */
  workspace?: WorkspaceFolder[];
  path: string;
  /** どの AI のプロジェクトか（同じフォルダを両方の AI で登録しているとき用。省くとそのフォルダの最初のプロジェクト） */
  agent?: AgentKind;
  /** 色（null で外す） */
  color?: ProjectColor | null;
  /** # の候補（空の配列か null で外す）。この順のまま保存する */
  tags?: ProjectTag[] | null;
  /** ビュワーの URL（http(s)。null か空文字で外す） */
  viewerUrl?: string | null;
  /** 一覧に出さない（false か null で出す）。画面からだけ変えられる（AI からは断る） */
  hidden?: boolean | null;
}

/** GET /api/sessions/:id/mentions?q= の応答の1件（入力欄の @ の候補） */
export interface MentionItem {
  /** メインからの相対パス、追加先は絶対パス（区切りは /。フォルダは末尾に / を付ける）。record のときはレコードの ID */
  path: string;
  /** record: プロジェクトに結び付いた aidb の DB のレコード（docs/architecture.md の 5.2「セッションからの参照」） */
  kind: 'file' | 'dir' | 'record';
  /** record: レコードの見出し */
  title?: string;
  /** record: コレクションの表示名 */
  collection?: string;
}

export interface AgentInfo {
  auth: AuthCheck;
  /** 表示確認用のフェイク Driver で動いているか */
  fake: boolean;
  /** ファイルを添付できるか（Driver の supportsAttachments） */
  attachments: boolean;
  /** スラッシュコマンドの一覧を出せるか（Driver の listCommands） */
  commands: boolean;
  /** モデルの一覧を出せるか（Driver の listModels。v17）。false なら Web は固定の一覧を出す */
  models: boolean;
  /** 送った発言まで巻き戻せるか（Driver の supportsRewind。v11） */
  rewind: boolean;
  /** 送った発言からフォークできるか（Driver の forkToken。v11） */
  fork: boolean;
}

export type ProjectTarget = Pick<FolderEntry, 'path' | 'machine' | 'agent'>;
export interface ProjectDeletePreview {
  path: string;
  machineName: string;
  folderName: string;
  projects: Pick<FolderEntry, 'agent' | 'name'>[];
  aidb: boolean;
  git: 'none' | 'dirty' | 'clean' | 'unknown';
  revision: string;
}

export interface TrashEntry {
  id: string;
  path: string;
  machine?: string;
  deletedAt: string;
  identity: string;
  folders: Partial<FolderEntry>[];
  positions: number[];
}

export interface HubInfo {
  acpPresets?: string[];
  projectScopes?: boolean;
  delegations?: boolean;
  projectTrash?: Pick<TrashEntry, 'id' | 'path' | 'machine' | 'deletedAt'>[];
  machine: string;
  /** Tailscale-User-Login（このPCから直接開いたときは undefined） */
  user?: string;
  folders: FolderEntry[];
  agents: Record<AgentKind, AgentInfo>;
  usage: Record<AgentKind, UsageInfo[]>;
  configPath: string;
  protocolVersion: number;
  /** 画面からプロジェクトを作ってよいルートフォルダ（設定ファイルの projectRoots）。空なら作れない */
  projectRoots: string[];
  /** アクセスの許可（設定タブの「アクセス」） */
  access: AccessInfo;
  /** AI ごとの既定のモデルとエフォート（設定ファイルの agentDefaults）。新しいセッションで省いたときに使う */
  agentDefaults: Record<AgentKind, AgentDefaults>;
  /** SSH でつなぐマシンと接続状態（docs/architecture.md の 6.2） */
  machines: MachineStatus[];
  /** このPCの Runner の接続状態。設定ファイルの localRunner が true のときだけ（false なら Runner を使わないので undefined） */
  localRunner?: LocalRunnerStatus;
  /** Hub が起動したときのリポジトリのコミット（分からなければ undefined）。夜の反映（scripts/nightly/deploy-hub.mjs）が、動いている版を知るのに使う */
  hubCommit?: string;
  /** セッションを保つ更新に対応する常駐部の版 */
  liveUpdate?: { version: number; remaining: number };
  /**
   * Hub が今配っている Web のビルドの印（index.html が読む assets の JS のファイル名。Web が未ビルドなら undefined）。
   * 画面は自分の印と比べ、違えば「新しい版があります」を出す
   */
  webBuild?: string;
  /** aidb の Todo（docs/architecture.md の 5.2）。設定ファイルに aidb のトークンが無ければ undefined */
  aidb?: AidbInfo;
  /** 通知（docs/architecture.md の 5.3）。Hub のPCに直接出すデスクトップ通知の設定 */
  notify: NotifyInfo;
  /**
   * ファイルのリンクの「エクスプローラーで表示」（POST /api/sessions/:id/reveal）で開くもの。
   * Hub が Windows ならエクスプローラー、macOS なら Finder。開けない PC では undefined
   */
  reveal?: 'explorer' | 'finder';
}

// ---- 通知（docs/architecture.md の 5.3） ----

/**
 * 通知の種類。approval: 許可待ち、question: 質問、done: 返答が終わった（未読）、error: エラーで止まった、
 * todo: aidb の Todo（人に聞くものができた・担当が人になった）
 */
export type NoticeKind = 'approval' | 'question' | 'done' | 'error' | 'todo';

export const NOTICE_KINDS: readonly NoticeKind[] = ['approval', 'question', 'done', 'error', 'todo'];

/** Hub が見つけた、知らせる出来事。WebSocket の notice・Web Push・デスクトップ通知で同じものを配る */
export { NoticeSchedule, readRules, allowedNotice, type NoticeRules } from './notice-rules.ts';

export interface Notice {
  requestId?: string;
  kind: NoticeKind;
  title: string;
  body: string;
  /** 押したときに開く画面（PWA の中の URL。セッションは /#/s/<id>、Todo は /#/t/<db>?…） */
  url: string;
  /** 同じ tag の通知は置き換える（セッションごと・Todo のレコードごと） */
  tag: string;
  /** セッションの出来事なら、そのセッション */
  sessionId?: string;
}

/** Hub のPCに直接出すデスクトップ通知（いまは Windows のトーストだけ。設定ファイルの desktopNotify） */
export interface DesktopNotifySettings {
  enabled: boolean;
  /** 知らせる種類 */
  events: NoticeKind[];
}

export interface NotifyInfo {
  /** Hub のPCでデスクトップ通知を出せるか（Hub が Windows で動いているときだけ） */
  desktopAvailable: boolean;
  desktop: DesktopNotifySettings;
}

/** PATCH /api/notify の本文（省いた項目は変えない） */
export interface UpdateNotifyRequest {
  desktop?: Partial<DesktopNotifySettings>;
}

// ---- aidb の Todo（docs/architecture.md の 5.2） ----

/** プロジェクトのフォルダと aidb の DB の結び付き（同じフォルダの Claude と Codex のプロジェクトは同じ DB） */
export interface AidbLink {
  /** プロジェクトのフォルダ（設定ファイルの folders の path） */
  path: string;
  db: string;
}

/** DB ごとの状態と件数。Hub が変更の通知（SSE）を受けるたびに数え直し、WebSocket の aidb_status で配る */
export interface AidbDbStatus {
  db: string;
  /** connecting: つないでいる、ok: 変更の通知を受けている、error: つながらない（Hub が少しずつ間を空けて試し直す） */
  state: 'connecting' | 'ok' | 'error';
  error?: string;
  /** 一覧の件数に使うコレクション（ui.order が最も小さいもの、無ければ workflow のある最初のもの） */
  collection?: string;
  /** collection の表示名 */
  label?: string;
  /** 残り（workflow の done 以外）の件数。workflow が無ければ全件 */
  remaining?: number;
  /** 人に聞くもの（ui.questions の条件に合い、done 以外）の件数。ui.questions が無ければ undefined */
  questions?: number;
}

export interface AidbInfo {
  links: AidbLink[];
  dbs: AidbDbStatus[];
}

export type AidbFieldType = 'text' | 'longtext' | 'number' | 'select' | 'multiselect' | 'list' | 'checkbox' | 'date' | 'relation' | 'url';

/** aidb の項目の定義（describe の fields。ai / human は aidb が補った権限） */
export interface AidbField {
  type: AidbFieldType;
  label?: string;
  description?: string;
  options?: string[];
  required?: boolean;
  default?: unknown;
  /** relation の先のコレクション */
  target?: string;
  /** relation で複数を指せるか */
  multiple?: boolean;
  ai: 'r' | 'rw';
  human: 'r' | 'rw';
}

export interface AidbWorkflow {
  status: string;
  open: string[];
  active: string;
  done: string[];
  assignee?: string;
  blocked_by?: string;
  sort?: string;
}

/**
 * スキーマの ui（表示のヒント。aidb の README の「画面へのヒント（ui）」）。全部省略でき、既定は AgentPWA が決める。
 * aidb が検査するので、項目名やコレクション名は実在する（children は別のコレクションを指すので、合わないこともある）。
 */
export interface AidbUiHint {
  /** 行の見出しにする text / longtext の項目。省略時は最初の required の text */
  title?: string;
  /** 既定で見せる列と順番（メタ項目も書ける）。省略時は全部 */
  columns?: string[];
  /** 親子に使う、自分のコレクションへの単数の relation */
  tree?: string;
  /** tree が無いときにまとめる項目（select / text / 単数の relation） */
  group_by?: string;
  /** 人に聞くものの条件（aidb の filter の JSON）。AgentPWA が done 以外の条件を足す */
  questions?: Record<string, unknown>;
  /** 各行の下に並べる、別のコレクションのレコード（via は相手の relation） */
  children?: { collection: string; via: string }[];
  /** コレクションの並び（小さいほど先） */
  order?: number;
  /** AgentPWA だけが読む設定（aidb は検査しない） */
  'x-agentpwa'?: Record<string, unknown>;
}

export interface AidbCollection {
  name: string;
  prefix: string;
  label?: string;
  description?: string;
  count: number;
  human_create: boolean;
  human_delete: boolean;
  fields: Record<string, AidbField>;
  workflow?: AidbWorkflow;
  ui?: AidbUiHint;
}

/** GET /api/aidb/<db>/describe の応答（aidb の describe そのまま） */
export interface AidbDescribe {
  db: string;
  collections: AidbCollection[];
  meta_fields: string[];
  schema_errors?: unknown[];
}

/** aidb のレコード（id・rev・作成と更新の日時と人のほかは、スキーマの項目） */
export interface AidbRecord {
  id: string;
  rev: number;
  created_at?: string;
  created_by?: string;
  updated_at?: string;
  updated_by?: string;
  [field: string]: unknown;
}

/**
 * aidb の Todo の、コレクションごとの見た目の好み（Hub に残し、全端末で共有する。docs/architecture.md の 5.2）。
 * 中身は Web が決める（Hub は形だけ確かめる）
 */
export interface AidbViewPrefs {
  /** 列の並び（項目名とメタ項目） */
  columns?: string[];
  /** 隠す列 */
  hidden?: string[];
  /** まとめ方（項目名。null はまとめない。省略は ui.group_by） */
  group?: string | null;
  /** 親子の字下げにするか（省略は ui.tree があればする） */
  tree?: boolean;
  /** ui.children のレコード（部品ツリーの下の Todo など）を混ぜるか（省略はする） */
  mixed?: boolean;
}

/** aidb の変更の通知（レコードの中身は含まない） */
export interface AidbChange {
  type: 'created' | 'updated' | 'deleted' | 'external' | 'schema';
  collection: string;
  id?: string;
  rev?: number;
  actor?: string;
  ts: string;
}

/**
 * GET /api/aidb-refs/:db/:id の応答の1件: そのレコードを入力欄の @ID で参照したセッション（docs/architecture.md の 5.2「セッションからの参照」）。
 * first は、そのセッションの最初の発言で参照した（「ここから始めた」）。at は最後に参照した時刻
 */
export interface AidbRefSession {
  outputs?: SessionOutput[];
  session: SessionSummary;
  first: boolean;
  at: string;
}

/** 許可されていないのに開こうとした Tailscale ユーザー（Hub のメモリだけに覚える） */
export interface PendingUser {
  /** Tailscale-User-Login */
  login: string;
  /** Tailscale-User-Name（表示名） */
  name?: string;
  /** 最後に開こうとした時刻 */
  lastSeen: string;
}

export interface AccessInfo {
  personalOnly?: boolean;
  /** 許可している Tailscale ユーザー（設定ファイルの allowedUsers） */
  allowedUsers: string[];
  /** 許可待ち（新しい順） */
  pending: PendingUser[];
}

/** POST /api/access/allow・/api/access/revoke・/api/access/dismiss の本文。応答は AccessInfo */
export interface AccessRequest {
  login: string;
}

/** ファイルビュワーでの表示のしかた（docs/architecture.md の 5.1） */
export type FileKind = 'html' | 'image' | 'pdf' | 'media' | 'markdown' | 'text' | 'binary';

/** GET /api/sessions/:id/file-info?path= の応答。中身は GET /files/<セッションID>/<path> で取る */
export interface FileInfo {
  /** プロジェクトのフォルダからの相対パス（区切りは /） */
  path: string;
  size: number;
  mtime: string;
  kind: FileKind;
  mime: string;
}

/**
 * GET /api/sessions/:id/viewer-store?path=&key= の応答と、PUT（本文は { path, key, value }）の応答。
 * ビュワーで開いた HTML が残すデータ（docs/architecture.md の 5.1「HTML の保存」）。value が null なら無い（消した）
 */
export interface ViewerStoreValue {
  key: string;
  value: string | null;
}

/**
 * POST /api/sessions/:id/view の本文（docs/architecture.md の 5.1「URL を開く」）。url か path のどちらか1つ。
 * url は http(s) の URL、path はセッションのプロジェクトのファイル（ビュワーで開けるもの）
 */
export interface ViewRequest {
  url?: string;
  path?: string;
}

/**
 * POST /api/sessions/:id/view の応答。screens はそのとき Hub につながっていた画面の数（0 なら誰にも届いていない）。
 * outdated はそのうち古い版の Web の画面の数（view を知らない版もあり、開かないことがある。ページを読み直すと新しい版になる）
 */
export interface ViewResponse {
  ok: true;
  screens: number;
  outdated: number;
}

/** GET /api/fs/dirs?path= の応答。path を省くとルートフォルダの一覧を返す */
export interface DirListing {
  /** 見ているフォルダ（ルートの一覧のときは undefined） */
  path?: string;
  /** 一つ上のフォルダ。ルートフォルダそのものを見ているときは undefined（ルートの一覧に戻る） */
  parent?: string;
  entries: DirEntry[];
}

export interface DirEntry {
  name: string;
  path: string;
  /** このフォルダをプロジェクトとして登録済みの AI（AI ごとに1つずつ登録できる。未登録なら空） */
  registeredAgents: AgentKind[];
}

/** PUT /api/projects/order の本文。登録済みのプロジェクト（フォルダと AI の組）を、すべて新しい順に並べる */
export interface ReorderProjectsRequest {
  projects: { path: string; agent: AgentKind }[];
}

/**
 * POST /api/projects の本文。作ったプロジェクトは設定ファイルの folders に書き足す。
 * - existing: 既存のフォルダ（path）をそのまま登録する
 * - new: 親フォルダ（path）の下に folderName のフォルダを作って登録する。gitInit で git init もする
 */
export interface CreateProjectRequest {
  /** existing: 既存のフォルダ / new: 新しいフォルダ（gitInit で git init も） / clone: url を path の下に git clone する */
  mode: 'existing' | 'new' | 'clone';
  /** existing はそのフォルダ、new と clone は作る場所（親フォルダ） */
  path: string;
  /** new と clone のフォルダ名（clone は省略時 URL から） */
  folderName?: string;
  gitInit?: boolean;
  /** clone する URL（https:// か git@host:path） */
  url?: string;
  /** フォルダがあるマシン（machines の id）。省略時はこのPC */
  machine?: string;
  /** 表示名。省略時はフォルダ名 */
  name?: string;
  agent: AgentKind;
  allowFullAuto?: boolean;
  defaultPermissionMode?: PermissionMode;
}

export interface CreateSessionRequest {
  job?: string;
  /** 画面からの作成用。認証と Driver の起動を待たずに starting のセッションを返す */
  background?: boolean;
  /**
   * どの AI のプロジェクトで始めるか（同じフォルダを両方の AI で登録しているとき用）。そのフォルダをこの AI で登録していなければ 403。
   * 省略時は、作成元のセッションと同じ AI のプロジェクトがあればそれ、なければそのフォルダの最初のプロジェクト
   */
  agent?: AgentKind;
  /** 許可リストのフォルダのパス（AI が作るときは省略でき、作成元のセッションと同じフォルダになる） */
  cwd: string;
  /** モデルとエフォート。省略は設定の既定（agentDefaults）、それも無ければエージェント（CLI）の既定。実行中も set_model で変えられる */
  model?: string;
  effort?: EffortLevel;
  /** 省略時はプロジェクトの既定（defaultPermissionMode、なければ DEFAULT_PERMISSION_MODE = 'auto'）。full_auto は許可したプロジェクトだけ */
  permissionMode?: PermissionMode;
  prompt?: string;
  title?: string;
}

/** PATCH /api/sessions/:id の本文。archived を変えるとき、動いているセッションは先に止める */
export interface UpdateSessionRequest {
  scopeDismissed?: number;
  muteUntil?: number;
  title?: string;
  archived?: boolean;
  /** ピン止めする・外す */
  pinned?: boolean;
  /** true で「未読にする」（印を付ける）、false で既読にする（最新まで読んだことにする） */
  unread?: boolean;
  /** true で「あとで返信」の印を付ける（既読にもする）、false で外す */
  later?: boolean;
}

/** DELETE /api/sessions/:id の応答 */
export interface DeleteSessionResult {
  ok: true;
  /** エージェント側の履歴（deleteHistory）を消せなかったときの理由。Hub の記録は消えている */
  historyError?: string;
}

/** WebSocket で Hub から Web へ送るメッセージ */
export const assistedActions = {
  attach: '会話でファイルを選んで添付',
  download: '会話でファイルを開いて端末に保存',
  clipboard: '会話でコピー・貼り付け',
  answer: '会話で質問に回答',
  approval: '会話で実行内容を確認し、本人が承認または拒否',
  interrupt: '会話で実行中の作業を中断',
  install: 'ブラウザからホーム画面に追加',
  login: '実行先で AI にログインし、設定で接続を確認',
  permission: 'ブラウザまたは OS の設定で通知を許可',
} as const;

export const projectOperations = ['todo', 'conversations', 'checks', 'layout'] as const;
export type ProjectOperation = typeof projectOperations[number];
export interface CommandGrant {
  id: string;
  rule: string[];
  sessionId?: string;
  mode: PermissionMode;
}
export interface OperationSettings {
  commands?: CommandGrant[];
  enabled: ProjectOperation[];
  sources: string[];
  targets: { key: string; name: string; path: string; agent: AgentKind }[];
  revision: string;
}
export interface OperationPage {
  items: AidbRecord[];
  total: number;
  pending: number;
  unavailable?: boolean;
}

export interface Delegation {
  /** 確認不要の処理は通常の会話に表示しない。 */
  automatic?: boolean;
  id: string;
  sessionId: string;
  operation: string;
  label: string;
  created: number;
  /** 端末の報告待ちと完了後の表示・共有の期限。確認待ち・予約には付けない。 */
  expires?: number;
  status: 'pending' | 'queued' | 'ready' | 'applying' | 'device' | 'applied' | 'denied' | 'canceled' | 'expired' | 'conflict' | 'failed' | 'unconfirmed';
  detail?: string;
  /** 本人の画面だけに送る。終了した依頼には残さない。 */
  review?: { key: string; before: unknown; input: Record<string, unknown> };
}

export type TrafficMode = 'normal' | 'saver' | 'ultra';
/** 保存データには加えず、Web への送信時だけ付ける。 */
export type DisplayEvent = SessionEvent & { deferred?: boolean };
export type SessionPatch = { id: string; changes: Partial<SessionSummary>; unset: (keyof SessionSummary)[] };

export type ServerMessage =
  | { type: 'delegations_changed' }
  /** 詳細の購読を開始した時点の末尾。履歴の取得と購読の行き違いを補う。 */
  | { type: 'stream_ready'; latest: Record<string, number> }
  | { type: 'hello'; sessions: SessionSummary[]; info: HubInfo; mode?: TrafficMode; cursor?: string; removed?: string[] }
  | { type: 'session'; session: SessionSummary; cursor?: string }
  | { type: 'session_patch'; patch: SessionPatch; cursor?: string }
  /** fromSeq から末尾までの連続区間。同じ区間の古い使用量・断片はまとめる。 */
  | { type: 'events'; events: DisplayEvent[]; fromSeq: number }
  /** セッションを削除したとき（各端末はペインを閉じ、件数を数え直す） */
  | { type: 'session_removed'; sessionId: string }
  /**
   * セッションのイベント。発話の断片（message_delta）は、続いたものを1件にまとめて送ることがある。
   * そのときの seq は最後の断片のもので、fromSeq に最初の断片の seq を入れる（Web は fromSeq で抜けを確かめる）
   */
  | { type: 'event'; event: SessionEvent; fromSeq?: number }
  | { type: 'usage'; agent: AgentKind; usage: UsageInfo[] }
  /** 設定ファイルが読み直されたとき */
  | { type: 'info'; info: HubInfo }
  /** aidb の DB の状態と件数が変わったとき（全部の DB の今の値） */
  | { type: 'aidb_status'; dbs: AidbDbStatus[] }
  /** aidb の DB のレコードが変わったとき（開いている Todo のペインが読み直す） */
  | { type: 'aidb_change'; db: string; change: AidbChange }
  /** aidb の DB の変更を送り直せなかったとき（開いている Todo のペインは全部読み直す） */
  | { type: 'aidb_reset'; db: string }
  /** aidb の Todo の見た目の好みが変わったとき（ほかの端末で変えたものも届く） */
  | { type: 'aidb_prefs'; db: string; collection: string; prefs: AidbViewPrefs | null }
  /** aidb のレコードを参照したセッションが増えたとき（開いている詳細が「セッション」の欄を読み直す） */
  | { type: 'aidb_refs'; db: string; ids: string[] }
  /** 知らせる出来事（docs/architecture.md の 5.3。画面の中のトーストと、Web Push を使わないブラウザの通知に使う） */
  | { type: 'notice'; notice: Notice }
  /** AI がセッションのビュワーのペインに URL・ファイルを開かせた（POST /api/sessions/:id/view）。url か path のどちらか */
  | { type: 'view'; sessionId: string; url?: string; path?: string };

/**
 * WebSocket で Web から Hub へ送るメッセージ（ほかの操作は REST で受ける）。
 * presence: この画面を見ているか（表示中でフォーカスがある）と、表示しているセッション。
 * Hub は、見ているセッションの出来事を知らせず、見ている端末（endpoint）には Web Push を送らない（画面の中のトーストで知らせる）
 */
export type ClientMessage =
  | { type: 'presence'; active: boolean; sessions: string[]; endpoint?: string }
  /**
   * stream: 購読するセッションを送るたびに置き換える。details 指定時は詳細全体を絞る。
   * 旧版は断片だけを絞る。未指定の接続には全部送る。
   */
  | { type: 'stream'; sessions: string[]; details?: boolean; hidden?: boolean };
