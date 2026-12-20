// Hub と Runner の間でやりとりする枠（JSON を1行ずつ）。docs/architecture.md の 6.4「通信」。
//
// - 最初に Hub 側が auth（合言葉）と hello を送り、Runner が hello を返す。ここまでは通し番号なし。
// - その後の枠（req / in / eof / kill と res / out / err / exit / perr）には、向きごとに 1 から数える通し番号 s と、
//   相手から受け取った最後の番号 a を付ける。送った側は、相手が a で受け取ったと返すまで控えを持ち、
//   つなぎ直したら相手の受け取った番号の続きから送り直す（Eternal Terminal と同じ考え方）。
// - ack / ping / pong / fatal は通し番号なし。

/** Hub と Runner の間の約束の版。互換性を壊す変更で上げる */
export const RUNNER_PROTOCOL = 1;
/** Runner の版（表示用） */
export const RUNNER_VERSION = '0.1.0';

export type RunnerOs = 'windows' | 'linux' | 'macos';

export interface AuthFrame {
  t: 'auth';
  token: string;
}

export interface ClientHello {
  t: 'hello';
  v: number;
  /** つなぐのが初めて（Hub が起動し直した）なら true。Runner は前の Hub の CLI を終わらせて、最初からやり直す */
  fresh: boolean;
  /** 前につないだ Runner の ID（Runner が起動し直したかを見分ける） */
  instance?: string;
  /** Runner から受け取った最後の通し番号 */
  recv: number;
}

export interface RunnerHello {
  t: 'hello';
  v: number;
  version: string;
  /** Runner が起動するたびに変わる ID */
  instance: string;
  os: RunnerOs;
  /** Runner のマシンのホームフォルダと一時フォルダ（Hub が添付ファイルの置き場所などを決めるのに使う） */
  homeDir: string;
  tmpDir: string;
  /** Hub から受け取った最後の通し番号 */
  recv: number;
  /** Hub が持っている状態（チャンネルと送り直しの控え）が使えないとき true。Hub はチャンネルをすべて失ったものとして扱う */
  reset: boolean;
}

export interface AckFrame {
  t: 'ack';
  a: number;
}
export interface PingFrame {
  t: 'ping';
}
export interface PongFrame {
  t: 'pong';
}
export interface FatalFrame {
  t: 'fatal';
  /** 'auth'（合言葉が違う）/ 'version'（版が合わない）/ 'not-running'（attach が Runner につなげない）など */
  error: string;
  message: string;
}

/** CLI の起動の指定 */
export interface SpawnArgs {
  ch: number;
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  /** 'replace' は env をそのまま使う（同じPC）。'merge' は Runner の環境変数に env を重ねる（SSH 先） */
  envMode: 'replace' | 'merge';
  /** merge のとき、Runner の環境変数から消すもの（API キーなど） */
  unset?: string[];
  /**
   * Hub の API の中継を使わせるか（SSH 先）。true なら Runner は CLI ごとの合言葉を作り、
   * AGENTPWA_HUB_URL（Runner の中継）と AGENTPWA_HUB_TOKEN を渡す
   */
  hubRelay?: boolean;
}

/** ファイルの種類と大きさ */
export interface StatValue {
  type: 'file' | 'dir' | 'other';
  size: number;
  mtimeMs: number;
}

export interface DirEntryValue {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
}

export interface RunArgs {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  envMode?: 'replace' | 'merge';
  unset?: string[];
  timeoutMs?: number;
}

export interface RunResult {
  /** 終了コード。コマンドが見つからないときは -1 */
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunnerInfo {
  os: RunnerOs;
  homeDir: string;
  version: string;
  instance: string;
  pid: number;
}

export interface ChannelInfo {
  ch: number;
  pid?: number;
  command: string;
  startedAt: string;
}

/** 制御用の要求（req の op と args、res の value） */
export interface RunnerOps {
  spawn: { args: SpawnArgs; value: { pid?: number } };
  run: { args: RunArgs; value: RunResult };
  info: { args: Record<string, never>; value: RunnerInfo };
  list: { args: Record<string, never>; value: ChannelInfo[] };
  remove: { args: { paths: string[] }; value: null };
  readText: { args: { path: string }; value: string | null };
  /** シンボリックリンクを解決した実パス（無ければ ENOENT） */
  projectIdentity: { args: { path: string }; value: string };
  moveProject: { args: import('./trash.ts').TrashMove; value: null };
  realpath: { args: { path: string }; value: string };
  stat: { args: { path: string }; value: StatValue };
  /** フォルダの中身（名前と種類） */
  readdir: { args: { path: string }; value: DirEntryValue[] };
  /** フォルダを1つ作る（親は作らない。既にあれば EEXIST） */
  mkdir: { args: { path: string }; value: null };
  /** ファイルの一部か全部を base64 で返す（end は含む。1回 16MB まで） */
  readFile: { args: { path: string; start?: number; end?: number }; value: string };
  /** 添付ファイルの置き場所（<tmp>/agentpwa-attachments/<sessionId>）を作ってパスを返す。続く枠より先に終える */
  tempDir: { args: { sessionId: string }; value: string };
  /** 添付ファイルを置き場所に書き、パスを返す。続く枠（CLI への指示）より先に書き終える */
  writeTemp: { args: { sessionId: string; sub: string; name: string; data: string }; value: string };
}
export type RunnerOp = keyof RunnerOps;

/** 1回の readFile で返せる大きさ */
export const MAX_READ_BYTES = 16 * 1024 * 1024;

/** Hub → Runner（通し番号つき） */
export type ClientMsg =
  | { t: 'req'; id: number; op: RunnerOp; args: unknown }
  | { t: 'in'; ch: number; d: string }
  | { t: 'eof'; ch: number }
  | { t: 'kill'; ch: number; sig?: string | number }
  | { t: 'httpres'; id: number; status: number; contentType?: string; body: string };

/** Runner → Hub（通し番号つき） */
export type RunnerMsg =
  | { t: 'res'; id: number; ok: true; value: unknown }
  | { t: 'res'; id: number; ok: false; error: string; code?: string }
  | { t: 'out'; ch: number; d: string }
  | { t: 'err'; ch: number; d: string }
  | { t: 'exit'; ch: number; code: number | null; signal: string | null }
  | { t: 'perr'; ch: number; message: string }
  /** Hub の API の中継。sessionId は、そのリクエストを送った CLI のセッション（Hub はこれを送り元とみなす） */
  | { t: 'http'; id: number; ch: number; sessionId?: string; method: string; path: string; contentType?: string; body: string };

/** 通し番号つきの枠の共通部分 */
export interface Sequenced {
  s: number;
  a: number;
}

export function currentOs(): RunnerOs {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}
