// セッション管理: Driver の起動・停止・再開、イベントの採番・保存・配信。
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import os from 'node:os';
import { acpId } from './acp-config.ts';
import { createAcpDriver } from './acp-driver.ts';
import { isAcpKind, DEFAULT_PERMISSION_MODE, EFFORT_LEVELS, PERMISSION_MODES, formatHandoffs, formatPeerMessage, type AgentDriver, type AgentKind, type Attachment, type AuthCheck, type DriverEvent, type DriverSession, type EffortLevel, type ModelInfo, type PermissionMode, type SessionEvent, type SessionEventData, type SlashCommand, type UserAction } from '@agentpwa/shared';
import type { AidbDescribe, CreateSessionRequest, DeleteSessionResult, ProjectTag, SessionSummary, UpdateSessionRequest, UsageInfo } from './api.ts';
import { findAllowedFolder, isModeAllowed, isModelName, projectDefaultMode, MODEL_INVALID, type HubConfig } from './config.ts';
import { targetOf, validateWorkspace, type ProjectDeps } from './projects.ts';
import { automaticScope, scopeGuide } from './project-scope.ts';
import { buildHubGuide } from './hub-guide.ts';
import type { FolderEntry } from './api.ts';
import { StepTimer } from './hub-log.ts';
import { SessionTokens } from './session-token.ts';
import { EVENTS_PAGE, type Store } from './db.ts';
import { restoreOverview, updateOverview } from './overview.ts';
import { markWork } from './stall-watch.ts';
import { changedLines, logToolEvent, type ToolLines } from './operation-log.ts';
import { applyEvent, clearLater, effectiveEvents, isEmptySession, markLater, markRead, markUnread, newRecord, normalizeRecord, recoverAfterRestart, sortRecords, titleFromPrompt, toSummary, type SessionRecord } from './state.ts';

/** フォークで新しいセッションに写すイベント（会話の表示に要るもの） */
const FORK_COPY = new Set<SessionEventData['type']>(['message', 'peer_sent', 'tool', 'approval_request', 'approval_resolved', 'question', 'question_resolved']);

// Driver が send 中に発行するユーザー発言と、その送信の添付だけを対応付ける。
// 同じセッションへの同名・同サイズの並行送信も、完了順やファイル名では区別できない。
const sending = new AsyncLocalStorage<{ id: string; files: Attachment[] }>();
const CHAT_IMAGE = /^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;

/** ターンの途中（作業中・許可待ち・質問待ち・起動中） */
function isTurnActive(rec: { status: string }): boolean {
  return rec.status === 'starting' || rec.status === 'running' || rec.status === 'waiting_approval' || rec.status === 'waiting_input';
}

/** このPCのプログラムがセッションの外から送った発言の先頭に付ける段落（hub-guide.ts で AI に伝える） */
export const LOCAL_PROGRAM_HEAD = '[AgentPWA] このPCのプログラム（どのセッションでもないもの）から Hub の API で届いたメッセージです。ユーザーの発言ではありません。';

export function formatLocalProgramMessage(text: string): string {
  return `${LOCAL_PROGRAM_HEAD}\n\n${text}`;
}

/** Hub の再起動で止まったセッションを自動で再開するときに送る発言 */
export const AUTO_RESUME_TEXT = [
  '[AgentPWA] Hub の再起動で、このセッションの作業が途中で止まりました。Hub が起動し直したので、Hub が自動で再開しています（ユーザーの発言ではありません）。',
  '',
  '止まる前にしていた作業の続きをしてください。止まったときに実行中だったコマンドやツールの結果は受け取れていないので、必要なら確かめ直してから進めてください。作業がすでに終わっていたなら、そのことを短く伝えて終えてください。',
].join('\n');

/** Hub の起動から、止まったセッションを自動で再開し始めるまでの時間（Hub が落ち着くのを待つ。反映の切り戻しの確かめより長く） */
export const AUTO_RESUME_DELAY_MS = 30_000;
/** 自動で再開するセッションどうしの間（CLI を一度に起動しない） */
const AUTO_RESUME_GAP_MS = 3_000;

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** 失敗の種類を表す固定の文。外部コマンドの出力やパスは入れない（会話のツールログに出る） */
    public readonly reason?: string,
  ) {
    super(message);
  }
}

/** aidb のレコードの参照を扱うもの（aidb-refs.ts の AidbRefs） */
export interface AidbRefsHook {
  dbOf?(cwd: string): string | undefined;
  describe?(db: string): Promise<AidbDescribe | null>;
  expand(cwd: string, text: string): Promise<{ text: string; db?: string; ids: string[] }>;
  record(db: string, ids: string[], sessionId: string, first: boolean, at: string): void;
}

const AUTH_CACHE_MS = 60_000;
/**
 * セッションの起動前は、ok の結果ならこれまで古くても待たずに使う（Claude は裏で取り直す）。超えたら取り直しを待つ。
 * codex は Driver の起動（driver-codex の CodexSession.start）が毎回 CLI の中で認証方式と ChatGPT ログインを確かめ、
 * 違えば起動しないので、長く使ってよい（セッションの作成は 10 分以上あくことが多く、そのたびに 1〜2 秒待っていた）。
 * claude は Driver の起動で API キーの環境変数しか確かめない（ログインの方式は auth status でしか分からない）ので短くする
 */
const AUTH_START_STALE_MS: Record<AgentKind, number> = {
  claude: 10 * 60_000,
  codex: 12 * 60 * 60_000,
};
/**
 * ツールの出力（tool の output）とサブエージェントの報告（subagent の result）の上限（文字数）。
 * どの Driver から来ても、これを超える分は保存・配信の前に切る（driver-claude は自分で 4000 文字に切っている）
 */
export const TOOL_OUTPUT_MAX = 16_000;
/**
 * セッション本体の保存をまとめて遅らせるイベント（ツールの進み具合・使用量など）。
 * 変わるのは一覧の「いまの作業」・更新時刻・使用量だけで、落ちても次のイベントや再起動後の処理で戻るもの。
 * 発言・許可要求・状態・再開用の ID などは、これまでどおりイベントと一緒にすぐ保存する
 */
const DEFERRED_SAVE = new Set<SessionEventData['type']>(['tool', 'subagent', 'context', 'usage']);
/** 遅らせた保存を書き出すまでの時間 */
const DEFERRED_SAVE_MS = 1000;

/** 会話の圧縮の要約（compact の summary）の上限（文字数）。Claude の要約はふつう 1〜2 万文字 */
const COMPACT_SUMMARY_MAX = 40_000;

/** 長すぎる出力を切る（driver-claude の truncate と同じ書き方） */
function capText(s: string | undefined, n = TOOL_OUTPUT_MAX): string | undefined {
  return s !== undefined && s.length > n ? s.slice(0, n) + `\n…（${s.length - n} 文字省略）` : s;
}

/** 保存・配信の前に、大きすぎる中身を切る */
function capEvent(ev: SessionEventData): SessionEventData {
  if (ev.type === 'tool' && ev.output !== undefined && ev.output.length > TOOL_OUTPUT_MAX) return { ...ev, output: capText(ev.output) };
  if (ev.type === 'subagent' && ev.result !== undefined && ev.result.length > TOOL_OUTPUT_MAX) return { ...ev, result: capText(ev.result) };
  if (ev.type === 'compact' && ev.summary !== undefined && ev.summary.length > COMPACT_SUMMARY_MAX) return { ...ev, summary: capText(ev.summary, COMPACT_SUMMARY_MAX) };
  return ev;
}
/** スラッシュコマンドの一覧を覚えておく時間（スキルを足したときなどは、この時間で反映される） */
const COMMANDS_CACHE_MS = 5 * 60_000;
/** モデルの一覧を覚えておく時間（CLI の更新でしか変わらないので長め） */
const MODELS_CACHE_MS = 60 * 60_000;

const FULL_AUTO_DENIED = '「すべて自動」は、このプロジェクトでは許可されていません（追加フォルダがなく、allowFullAuto: true の場合だけ使えます）';

export interface SessionManagerEvents {
  session: [SessionSummary, SessionEvent?];
  /** セッションを削除した */
  removed: [string];
  event: [SessionEvent];
  /** Driver から届いたツールイベント（ツールログ用に書き換える前のもの） */
  tool: [string, Extract<DriverEvent, { type: 'tool' }>];
  usage: [AgentKind, UsageInfo[]];
  config: [];
}

export class SessionManager extends EventEmitter<SessionManagerEvents> {
  private records = new Map<string, SessionRecord>();
  // 起動済みの Driver は所有者の参照だけを保持する。世代の切り替えは同期的で、イベントの再送は不要。
  projectOperation?: (id: string, payload: unknown) => Promise<unknown>;
  checkCommandGrant?: (id: string, rule: string[], mode: PermissionMode) => Promise<boolean>;
  private destination = {
    checkCommandGrant: (id: string, rule: string[], mode: PermissionMode) => this.checkCommandGrant?.(id, rule, mode) ?? Promise.resolve(false),
    projectOperation: (id: string, payload: unknown) => this.projectOperation!(id, payload),
    receive: (id: string, ev: DriverEvent) => this.onDriverEvent(id, ev),
    registerTitle: (id: string, title: string) => this.registerTitle(id, title),
  };
  private live = new Map<string, DriverSession>();
  delegations = new Map<string, import('./delegations.ts').PendingOperation>();
  /** 委任した操作に結び付けるツールログの行（operation-log.ts） */
  toolLines: ToolLines = new Map();
  private workspaceAtStart = new WeakMap<DriverSession, string>();
  workspaceTarget?: ProjectDeps['targetFor'];

  private dispatches = new Map<string, number>();

  private delivering = new Set<string>();
  private starting = new Map<string, Promise<DriverSession>>();
  private usage = new Map<AgentKind, Map<string, UsageInfo>>();
  private authCache = new Map<string, { at: number; value: AuthCheck }>();
  /** 取り直し中の認証の確かめ（同じものを何本も起動しないよう共有する） */
  private authLoads = new Map<string, Promise<AuthCheck>>();
  private authTokens = new Map<string, object>();
  /** `${agent}|${cwd}` → スラッシュコマンドの一覧 */
  private commandCache = new Map<string, { at: number; value: SlashCommand[] }>();
  private commandLoads = new Map<string, Promise<SlashCommand[]>>();
  /** AI ごとのモデルの一覧（Driver の listModels） */
  private modelCache = new Map<AgentKind, { at: number; value: ModelInfo[] }>();
  private modelLoads = new Map<AgentKind, Promise<ModelInfo[] | null>>();
  private shuttingDown = false;
  /** 本体の保存を遅らせているセッション（DEFERRED_SAVE） */
  private dirty = new Set<string>();
  private saveTimer: NodeJS.Timeout | null = null;
  /** Hub の再起動で止まったセッションの自動の再開（scheduleAutoResume） */
  private autoResumeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: Store,
    private readonly drivers: Map<AgentKind, AgentDriver>,
    private readonly config: HubConfig,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    super();
    // WebSocket の接続ごとにリスナーを足す（server.ts の /ws）。画面と端末が増えると 10 本を超えるので上限を外す
    this.setMaxListeners(0);
    this.syncAgents();
  }

  /** 新規起動の接続先だけを更新。稼働中の会話は元のオブジェクトを使い続ける。 */
  private profiles = new Map<AgentKind, string>();
  private syncAgents() {
    const next = new Map((this.config.acpAgents ?? []).map(p => [acpId(p), p]));
    for (const key of this.drivers.keys()) {
      if (isAcpKind(key) && !next.has(key)) {
        this.profiles.delete(key);
        this.drivers.delete(key);
        this.authCache.delete(key);
      }
    }
    for (const [id, profile] of next) {
      const fingerprint = JSON.stringify(profile);
      if (this.profiles.get(id) === fingerprint) continue;
      this.profiles.set(id, fingerprint);
      this.authCache.delete(id);
      this.drivers.set(id, createAcpDriver(profile, this.drivers));
    }
  }

  /** 旧版の稼働中に新版を準備する。ここではイベントの宛先を変えない。 */
  inherit(previous: SessionManager): void {
    this.records = previous.records;
    this.live = previous.live;
    this.workspaceAtStart = previous.workspaceAtStart ?? new WeakMap();
    this.dispatches = previous.dispatches ?? new Map();
    this.delivering = previous.delivering;
    this.usage = previous.usage;
    this.closed = previous.closed;
    this.tokens = previous.tokens;
    this.destination = previous.destination;
  }

  canSwitch(restart = false): boolean {
    if (this.starting.size || this.changing.size || this.shuttingDown) return false;
    return !restart || ![...this.records.values()].some(isTurnActive);
  }

  /** 新版の検査後に実行する。保留中の質問・承認を含め、同じ DriverSession を使い続ける。 */
  takeOver(previous: SessionManager): void {
    this.delegations = previous.delegations ?? new Map();
    this.toolLines = previous.toolLines ?? new Map();
    if (!previous.canSwitch() || previous.destination !== this.destination) throw new Error('切り替えの準備中です');
    previous.shuttingDown = true;
    if (previous.autoResumeTimer) clearTimeout(previous.autoResumeTimer);
    previous.flushSaves();
    this.destination.receive = (id, ev) => this.onDriverEvent(id, ev);
    this.destination.projectOperation = (id, payload) => this.projectOperation!(id, payload);
    this.destination.checkCommandGrant = (id, rule, mode) => this.checkCommandGrant?.(id, rule, mode) ?? Promise.resolve(false);
    this.destination.registerTitle = (id, title) => this.registerTitle(id, title);
    this.scheduleAutoResume();
  }

  /** 保存済みのセッションを読み込み、前回の Hub で作業中だったものを stopped にする。 */
  init(): void {
    markWork('セッションの読み込み');
    for (const loaded of this.store.loadSessions()) {
      const rec = normalizeRecord(loaded);
      // 前回、何も書き込まれないまま残った空のセッションは消す
      if (isEmptySession(rec) && (rec.draftUntil ?? 0) <= Date.parse(this.now())) {
        this.store.deleteSession(rec.id);
        continue;
      }
      if (!rec.overview) {
        rec.overview = restoreOverview(this.store.overviewEvents(rec.id));
        this.store.saveSession(rec);
      }
      rec.lastSeq = Math.max(rec.lastSeq, this.store.maxSeq(rec.id));
      this.records.set(rec.id, rec);
      const closed = this.projectState(rec);
      if (closed) this.closed.set(rec.id, closed);
      const fix = recoverAfterRestart(rec);
      if (fix) {
        this.record(rec.id, { type: 'status', status: fix.status, reason: fix.reason });
        // status のイベントで印は外れるので、記録した後に付ける
        if (fix.autoResume && !closed) this.patchRecord(rec.id, { autoResume: true });
      }
      if (closed) this.cancelAutoResume(rec.id);
    }
  }

  /**
   * Hub の再起動で作業の途中で止まったセッション（印 autoResume）を、delayMs 後（Hub が落ち着いてから）に
   * 1 件ずつ再開する。main.ts が待ち受けを始めた後に呼ぶ。それまでに人が送信・再開・停止・アーカイブしたものは再開しない
   */
  scheduleAutoResume(delayMs = AUTO_RESUME_DELAY_MS, gapMs = AUTO_RESUME_GAP_MS): void {
    if (this.autoResumeTimer) clearTimeout(this.autoResumeTimer);
    if (![...this.records.values()].some((r) => r.autoResume)) return;
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null;
      void this.runAutoResume(gapMs);
    }, delayMs);
    this.autoResumeTimer.unref?.();
  }

  /** 印の付いたセッションを古い順に 1 件ずつ再開する（テストから直接呼ぶ） */
  async runAutoResume(gapMs = AUTO_RESUME_GAP_MS): Promise<string[]> {
    const ids = [...this.records.values()]
      .filter((r) => r.autoResume)
      .sort((a, b) => a.statusSince.localeCompare(b.statusSince))
      .map((r) => r.id);
    const done: string[] = [];
    for (const [i, id] of ids.entries()) {
      if (this.shuttingDown) break;
      if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs).unref?.());
      if (this.shuttingDown) break;
      if (await this.autoResumeOne(id)) done.push(id);
    }
    return done;
  }

  private async autoResumeOne(id: string): Promise<boolean> {
    const rec = this.records.get(id);
    if (!rec?.autoResume) return false;
    // 待っている間に人が触ったもの（起動・停止で印は外れる。アーカイブは印が残るのでここで見る）は再開しない
    if (rec.archived || rec.status !== 'stopped' || this.live.has(id) || this.starting.has(id)) {
      this.patchRecord(id, { autoResume: undefined });
      return false;
    }
    const count = (rec.autoResumeCount ?? 0) + 1;
    this.patchRecord(id, { autoResume: undefined, autoResumeCount: count });
    try {
      const s = await this.ensureLive(id);
      await s.send({ type: 'send', text: AUTO_RESUME_TEXT });
      console.log(`[hub] Hub の再起動で止まったセッション ${id} を自動で再開しました（${count} 回目）`);
      return true;
    } catch (e) {
      // 起動の失敗は startDriver が記録している。送れなかったときは理由を残す
      if (this.live.has(id)) this.record(id, { type: 'error', message: `自動での再開に失敗しました: ${(e as Error).message}`, fatal: false });
      console.warn(`[hub] セッション ${id} を自動で再開できませんでした: ${(e as Error).message}`);
      return false;
    }
  }

  /** 自動で再開する印を外す（人が止めた・中断した・アーカイブしたとき）。外したら true */
  private cancelAutoResume(id: string): boolean {
    const rec = this.records.get(id);
    if (!rec?.autoResume) return false;
    this.patchRecord(id, { autoResume: undefined });
    return true;
  }

  /** イベントにしないセッション本体の値を書き換えて保存・配信する（undefined の項目は消す） */
  private patchRecord(id: string, patch: Partial<SessionRecord>): void {
    const rec = this.records.get(id);
    if (!rec) return;
    const next: SessionRecord = { ...rec, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k];
    this.records.set(id, next);
    this.store.saveSession(next);
    this.emit('session', this.summary(next));
  }

  /** プロジェクトの状態は個別のアーカイブとは別に扱う。解除しても元々しまっていた会話は開かない。 */
  private changing = new Set<FolderEntry>();
  private closed = new Map<string, SessionSummary['projectClosed']>();

  private async checkWorkspace(folder: FolderEntry) {
    await validateWorkspace(folder, targetOf({ config: this.config, targetFor: this.workspaceTarget }, folder.machine));
  }

  private usesWorkspace(rec: SessionRecord, session: DriverSession) {
    return this.workspaceAtStart.has(session) || !!findAllowedFolder(this.config, rec.cwd, rec.agent)?.workspace?.length;
  }

  private async checkLiveWorkspace(rec: SessionRecord, session: DriverSession) {
    const f = findAllowedFolder(this.config, rec.cwd, rec.agent);
    if (!f) throw new HttpError(409, 'プロジェクトの登録を確認してください');
    if (f.workspace?.length) await this.checkWorkspace(f);
    this.requireActive(rec);
    const current = findAllowedFolder(this.config, rec.cwd, rec.agent);
    if (session !== this.live.get(rec.id) || this.workspaceAtStart.get(session) !== JSON.stringify(current?.workspace)) {
      throw new HttpError(409, 'フォルダ設定が変わりました。会話を停止してから再開してください');
    }
  }

  private isChanging(folder: FolderEntry): boolean {
    return [...this.changing].some((f) => f.agent === folder.agent && f.machine === folder.machine && f.path === folder.path);
  }

  private projectState(rec: SessionRecord): SessionSummary['projectClosed'] {
    const f = findAllowedFolder(this.config, rec.cwd, rec.agent);
    return !f ? 'removed' : f.archived ? 'archived' : undefined;
  }

  private requireActive(rec: SessionRecord): void {
    const f = findAllowedFolder(this.config, rec.cwd, rec.agent);
    if (!f || f.archived || this.isChanging(f)) throw new HttpError(409, 'プロジェクトが利用できません。設定で登録・アーカイブ状態を確認してください');
  }

  busy(id: string): boolean {
    return isTurnActive(this.mustGet(id)) || this.starting.has(id) || this.dispatches.has(id);
  }

  projectBusy(f: FolderEntry): boolean {
    return [...this.records.values()].some(r =>
      findAllowedFolder(this.config, r.cwd, r.agent) === f && this.busy(r.id));
  }

  workspaceState(id: string) {
    const rec = this.mustGet(id);
    const folder = findAllowedFolder(this.config, rec.cwd, rec.agent);
    const session = this.live.get(id);
    const mode = rec.permissionMode;
    const current = !!session && this.workspaceAtStart.get(session) === JSON.stringify(folder?.workspace);
    return {
      supported: rec.agent === 'codex', mode, current, configured: folder?.workspace ?? [],
      effective: current ? (folder?.workspace ?? []).map(w => ({
        ...w, access: mode === 'plan' ? 'read' : mode === 'ask' && w.access === 'write' ? 'ask' : w.access,
      })) : null,
    };
  }

  /** 対象を先にロック。起動中の Driver も停止を待ち、失敗したら移動しない。 */
  async changeProjects(folders: FolderEntry[], change: () => Promise<void>, idleOnly = false): Promise<void> {
    for (const f of folders) this.changing.add(f);
    try {
      const affected = [...this.records.values()].filter(r => {
        const f = findAllowedFolder(this.config, r.cwd, r.agent);
        return f && this.isChanging(f);
      });
      if (idleOnly && affected.some(r => this.busy(r.id))) {
        throw new HttpError(409, 'このプロジェクトの作業・承認・質問が終わってから追加フォルダを変更してください');
      }
      for (const rec of affected) {
        if (this.starting.has(rec.id) || this.live.has(rec.id)) await this.halt(rec.id);
      }
      await change();
    } finally {
      for (const f of folders) this.changing.delete(f);
    }
  }

  /** 手動の設定変更も全端末へ反映。起動時は最初の一覧に状態を含める。 */
  private syncProjectState(): void {
    for (const rec of this.records.values()) {
      const state = this.projectState(rec);
      if (this.closed.get(rec.id) === state) continue;
      if (state) {
        this.closed.set(rec.id, state);
        this.cancelAutoResume(rec.id);
        if (this.live.has(rec.id) || this.starting.has(rec.id)) {
          void this.halt(rec.id).catch((e) => console.error('[hub] プロジェクトの停止失敗', e));
        }
      } else {
        this.closed.delete(rec.id);
      }
      this.emit('session', this.summary(rec));
    }
  }

  // ---- 参照 ----

  /** 保存先（ビュワーの HTML が残すデータを server.ts から読み書きするのに使う） */
  get storage(): Store {
    return this.store;
  }

  list(): SessionSummary[] {
    return sortRecords([...this.records.values()]).map((r) => this.summary(r));
  }

  lastSeq(id: string): number | undefined {
    return this.records.get(id)?.lastSeq;
  }

  get(id: string): SessionSummary {
    return this.summary(this.mustGet(id));
  }

  /** afterSeq より後のイベントを seq 順に、最大 limit 件（EVENTS_PAGE まで）。limit 件ちょうど返ったら続きがありうる */
  events(id: string, afterSeq: number, limit: number = EVENTS_PAGE, before?: number): SessionEvent[] {
    this.mustGet(id);
    const n = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), EVENTS_PAGE) : EVENTS_PAGE;
    if (before !== undefined) {
      if (!Number.isSafeInteger(before) || before < 1 || afterSeq !== 0) throw new HttpError(400, '履歴の開始位置が不正です');
      return this.store.eventsBefore(id, before, n);
    }
    return this.store.eventsAfter(id, afterSeq, n);
  }

  usageOf(agent: AgentKind): UsageInfo[] {
    return [...(this.usage.get(agent)?.values() ?? [])];
  }

  /**
   * セッションの作業フォルダで使えるスラッシュコマンド（入力欄の補完用）。
   * CLI を起動して聞くので時間がかかる。AI と作業フォルダごとに覚えておき、同時の問い合わせは1回にまとめる。
   * Driver が対応していなければ空。
   */
  async commands(id: string): Promise<SlashCommand[]> {
    const rec = this.mustGet(id);
    if (this.projectState(rec)) return [];
    const driver = this.driverFor(rec.agent, rec.cwd);
    if (!driver?.listCommands) return [];
    const key = `${rec.agent}|${rec.cwd}`;
    const cached = this.commandCache.get(key);
    if (cached && Date.now() - cached.at < COMMANDS_CACHE_MS) return cached.value;
    const inflight = this.commandLoads.get(key);
    if (inflight) return inflight;
    const p = driver
      .listCommands(rec.cwd)
      .then((value) => {
        this.commandCache.set(key, { at: Date.now(), value });
        return value;
      })
      .catch((e: unknown) => {
        // 前に取れた一覧があれば、古くてもそれを使う
        if (cached) return cached.value;
        throw new HttpError(502, `コマンドの一覧を取得できませんでした: ${(e as Error).message}`);
      })
      .finally(() => this.commandLoads.delete(key));
    this.commandLoads.set(key, p);
    return p;
  }

  /**
   * AI で選べるモデルの一覧（v17。Web のモデルとエフォートのメニュー用）。
   * CLI を起動して聞くので、取れた一覧は AI ごとに DB にも残す（Hub の再起動のあとも待たずに返す）。
   * 1 時間より古い一覧は、それをすぐ返しつつ裏で取り直す。何も残っていないときだけ取れるまで待つ。
   * 同時の問い合わせは 1 回にまとめる。Driver が対応していなければ null（Web は固定の一覧を出す）。
   * このPCの Driver に聞く（SSH 先のマシンには聞かない）
   */
  async models(agent: AgentKind): Promise<ModelInfo[] | null> {
    const driver = this.drivers.get(agent);
    if (!driver?.listModels) return null;
    const cached = this.modelCache.get(agent) ?? this.loadSavedModels(agent);
    if (cached && Date.now() - cached.at < MODELS_CACHE_MS) return cached.value;
    const load = this.loadModels(agent, driver.listModels.bind(driver), cached);
    if (!cached) return load;
    // 古い一覧はすぐ返す。取り直しの失敗は前の一覧のままにする
    load.catch(() => {});
    return cached.value;
  }

  /** DB に残したモデルの一覧を読む（壊れていれば無いものとする） */
  private loadSavedModels(agent: AgentKind): { at: number; value: ModelInfo[] } | undefined {
    try {
      const raw = this.store.cacheValue(`models:${agent}`);
      if (!raw) return undefined;
      const saved = JSON.parse(raw) as { at?: unknown; value?: unknown };
      const value = cleanModels(saved.value);
      if (typeof saved.at !== 'number' || !value.length) return undefined;
      const entry = { at: saved.at, value };
      this.modelCache.set(agent, entry);
      return entry;
    } catch {
      return undefined;
    }
  }

  private loadModels(
    agent: AgentKind,
    listModels: NonNullable<AgentDriver['listModels']>,
    cached: { at: number; value: ModelInfo[] } | undefined,
  ): Promise<ModelInfo[] | null> {
    const inflight = this.modelLoads.get(agent);
    if (inflight) return inflight;
    // CLI を起動する作業フォルダ: その AI のこのPCのプロジェクトのどれか（無ければホームフォルダ）
    const cwd = this.config.folders.find((f) => f.agent === agent && !f.machine && !f.archived)?.path ?? os.homedir();
    const p = listModels(cwd)
      .then((list) => {
        const value = cleanModels(list);
        const entry = { at: Date.now(), value };
        this.modelCache.set(agent, entry);
        if (value.length) {
          try {
            this.store.setCacheValue(`models:${agent}`, JSON.stringify(entry));
          } catch (e) {
            console.warn(`[hub] モデルの一覧を保存できませんでした: ${(e as Error).message}`);
          }
        }
        return value;
      })
      .catch((e: unknown) => {
        // 前に取れた一覧があれば、古くてもそれを使う
        if (cached) return cached.value;
        throw new HttpError(502, `モデルの一覧を取得できませんでした: ${(e as Error).message}`);
      })
      .finally(() => this.modelLoads.delete(agent));
    this.modelLoads.set(agent, p);
    return p;
  }

  /** Driver が対応している機能（Web が添付ボタンやコマンドの補完を出すかに使う） */
  features(agent: AgentKind): { attachments: boolean; commands: boolean; models: boolean; rewind: boolean; fork: boolean } {
    const d = this.drivers.get(agent);
    return {
      attachments: d?.supportsAttachments === true,
      commands: typeof d?.listCommands === 'function',
      models: typeof d?.listModels === 'function',
      rewind: d?.supportsRewind === true,
      fork: typeof d?.forkToken === 'function',
    };
  }

  /**
   * SSH 先のマシンのプロジェクトの Driver を選ぶ役（main.ts が MachineManager から渡す）。
   * そのフォルダが SSH 先のマシンのプロジェクトなら { machine, driver }（その AI に未対応なら driver は undefined）、このPCなら null
   */
  private remoteResolver: ((agent: AgentKind, cwd: string) => { machine: string; name: string; driver: AgentDriver | undefined } | null) | null = null;

  setRemoteResolver(fn: (agent: AgentKind, cwd: string) => { machine: string; name: string; driver: AgentDriver | undefined } | null): void {
    this.remoteResolver = fn;
  }

  /**
   * セッションの合言葉（X-AgentPWA-Token。session-token.ts）。main.ts が dataDir の秘密の値で作り直す。
   * 省略時はこの Hub の中だけの値（テスト用）
   */
  private tokens = new SessionTokens();
  setSessionTokens(tokens: SessionTokens): void {
    this.tokens = tokens;
  }

  /** セッションの合言葉（Hub の説明に書いて AI に伝える値） */
  sessionToken(id: string): string {
    return this.tokens.token(id);
  }

  /** X-AgentPWA-Session と X-AgentPWA-Token の組が合っているか */
  verifySessionToken(id: string, token: string | undefined): boolean {
    return this.tokens.verify(id, token);
  }

  /** aidb のレコードの参照（入力欄の @ID）を扱うもの（aidb-refs.ts）。無ければ送る文をそのまま渡す */
  private refs: AidbRefsHook | null = null;
  setAidbRefs(refs: AidbRefsHook | null): void {
    this.refs = refs;
  }

  /** 送る文の @ID に読み方の段落を足す。aidb につながらないなどで失敗しても、送るのは止めない */
  private async expandRefs(cwd: string, text: string): Promise<{ text: string; db?: string; ids: string[] }> {
    if (!this.refs) return { text, ids: [] };
    try {
      return await this.refs.expand(cwd, text);
    } catch {
      return { text, ids: [] };
    }
  }

  /** そのセッション（AI と作業フォルダ）の Driver。SSH 先のマシンのプロジェクトなら、そのマシンの Driver */
  private driverFor(agent: AgentKind, cwd: string): AgentDriver | undefined {
    const r = this.remoteResolver?.(agent, cwd);
    if (r) return r.driver;
    return this.drivers.get(agent);
  }

  /** SSH 先のマシンのプロジェクトなら、そのマシンの ID と表示名 */
  remoteMachineOf(agent: AgentKind, cwd: string): { machine: string; name: string } | null {
    const r = this.remoteResolver?.(agent, cwd);
    return r ? { machine: r.machine, name: r.name } : null;
  }

  /** そのセッションのマシン（このPCなら undefined）。Hub の API の中継で、送り元を確かめるのに使う */
  machineOfSession(id: string): string | undefined {
    const rec = this.records.get(id);
    return rec ? (this.remoteMachineOf(rec.agent, rec.cwd)?.machine ?? undefined) : undefined;
  }

  /**
   * 認証の確かめ。結果は AUTH_CACHE_MS のあいだ覚えておく。
   * allowStale なら、期限が切れていても前の結果をすぐ返し、裏で取り直す（画面の表示用。
   * claude CLI の起動を待つと 1 秒以上かかるため）。セッションの起動前の確かめでは使わない。
   */
  async checkAuth(agent: AgentKind, force = false, cwd?: string, opts: { allowStale?: boolean } = {}): Promise<AuthCheck> {
    const remote = cwd ? this.remoteResolver?.(agent, cwd) : null;
    const driver = remote ? remote.driver : this.drivers.get(agent);
    if (!driver) {
      return { ok: false, auth: 'unknown', detail: remote ? `マシン「${remote.name}」では ${agent} をまだ使えません` : `${agent} の Driver がありません` };
    }
    const cacheKey = remote ? `${agent}@${remote.machine}` : agent;
    if (force) return this.loadAuth(cacheKey, driver, true);
    const cached = this.authCache.get(cacheKey);
    if (cached && Date.now() - cached.at < AUTH_CACHE_MS) return cached.value;
    const load = this.loadAuth(cacheKey, driver, false);
    if (cached && opts.allowStale) {
      load.catch(() => {});
      return cached.value;
    }
    return load;
  }

  /**
   * セッションを起動する前（作成・止まっているセッションの再開）の認証の確かめ。
   * AUTH_START_STALE_MS（AI ごと）以内に ok（API キー方式でない）と確かめていれば、AUTH_CACHE_MS を過ぎていても
   * それを使って起動し、Claude の場合は裏で次回用に取り直す。
   * 結果が無い・それより古い・ok でないときは、今までどおり取り直しを待つ（設定の読み直しの後は期限切れにしてあるので待つ）。
   * API キーの環境変数は、Driver の start が CLI を起動せずに毎回確かめて断る（driver-claude の createClaudeDriver）。
   */
  private authBeforeStart(agent: AgentKind, cwd: string): Promise<AuthCheck> {
    // SSH 先のマシンのプロジェクトなら、そのマシンの Driver とキャッシュ（agent@machine）を使う（checkAuth と同じ選び方）
    const remote = this.remoteResolver?.(agent, cwd);
    const driver = remote ? remote.driver : this.drivers.get(agent);
    const cacheKey = remote ? `${agent}@${remote.machine}` : agent;
    const cached = this.authCache.get(cacheKey);
    if (driver && cached && Date.now() - cached.at < (AUTH_START_STALE_MS[agent] ?? 0) && cached.value.ok && cached.value.auth !== 'api_key') {
      // Codex は起動した CLI で毎回設定とログインを検査する。認証専用の CLI を並べて起動しない。
      if (agent !== 'codex') this.loadAuth(cacheKey, driver, false).catch(() => {});
      return Promise.resolve(cached.value);
    }
    // 同時作成時の初回検査は共有する。明示的な再確認は従来どおり独立して実行する。
    return agent === 'codex' && driver ? this.loadAuth(cacheKey, driver, false) : this.checkAuth(agent, true, cwd);
  }

  /** Driver に認証を確かめさせて覚える。force でなければ取り直し中のものに相乗りする */
  private loadAuth(cacheKey: string, driver: AgentDriver, force: boolean): Promise<AuthCheck> {
    const pending = this.authLoads.get(cacheKey);
    if (pending && !force) return pending;
    const token = {};
    const run = async (): Promise<AuthCheck> => {
      let value: AuthCheck;
      try {
        value = await driver.checkAuth();
      } catch (e) {
        value = { ok: false, auth: 'unknown', detail: (e as Error).message };
      }
      // 途中で設定が読み直された（キャッシュが消された）・force で取り直されたときは、古い結果で上書きしない
      if (this.authTokens.get(cacheKey) === token) {
        this.authCache.set(cacheKey, { at: Date.now(), value });
        this.authTokens.delete(cacheKey);
        this.authLoads.delete(cacheKey);
      }
      return value;
    };
    this.authTokens.set(cacheKey, token);
    const p = run();
    // run が同期的に終わっていたら（Driver がすぐ返したとき）、もう片付いているので登録しない
    if (this.authTokens.get(cacheKey) === token) this.authLoads.set(cacheKey, p);
    return p;
  }

  /** 認証の確かめを裏で済ませておく（Hub の起動直後の最初の画面で待たないように） */
  warmAuth(agents: readonly AgentKind[]): void {
    for (const a of agents) this.checkAuth(a).catch(() => {});
  }

  /** 設定ファイルが読み直されたことを Web に知らせる */
  notifyConfigChanged(): void {
    this.syncAgents();
    this.syncProjectState();
    // 認証の結果は消さずに期限切れにする（画面の表示は前の結果をすぐ使い、裏で取り直す。セッションの起動前は取り直しを待つ）
    for (const [k, v] of this.authCache) this.authCache.set(k, { at: 0, value: v.value });
    this.authLoads.clear();
    this.authTokens.clear();
    this.commandCache.clear();
    // モデルの一覧も期限切れにするだけ（次の問い合わせで前の一覧を返しつつ取り直す）
    for (const [k, v] of this.modelCache) this.modelCache.set(k, { at: 0, value: v.value });
    // full_auto の許可を外されたプロジェクトで動いているセッションは「毎回確認」に戻す
    for (const [id, s] of this.live) {
      const rec = this.records.get(id);
      if (rec && !isModeAllowed(this.config, rec.cwd, rec.agent, rec.permissionMode)) {
        s.send({ type: 'set_permission_mode', mode: 'ask' }).catch(() => {});
      }
    }
    this.emit('config');
  }

  // ---- 操作 ----

  /**
   * セッションを作る。parentSessionId は、AI が Hub の API で作ったときの作成元のセッション
   * （Driver が子プロセスに渡した AGENTPWA_SESSION_ID）。作成元があれば、cwd を省いたときは作成元と同じフォルダにする。
   * from.localProgram は、このPCのプログラムがセッションの外から作ったとき（server.ts の「名乗らないこのPCのプログラム」）。
   * 作成元が「すべて自動」でないときと同じく、「すべて自動」のセッションは作れない。
   */
  async create(req: CreateSessionRequest, parentSessionId?: string, from: { localProgram?: boolean } = {}): Promise<SessionSummary> {
    const parent = parentSessionId ? this.records.get(parentSessionId) : undefined;
    if (parentSessionId && !parent) throw new HttpError(400, '作成元のセッションが見つかりません');
    const cwd = req.cwd || parent?.cwd || '';
    // プロジェクトはフォルダと AI の組（同じフォルダを Claude と Codex の両方で登録できる）。
    // agent を省いたときは、作成元と同じ AI のプロジェクトがあればそれ、なければそのフォルダの最初のプロジェクト
    const folder = req.agent
      ? findAllowedFolder(this.config, cwd, req.agent)
      : ((parent && findAllowedFolder(this.config, cwd, parent.agent)) || findAllowedFolder(this.config, cwd));
    if (!folder) {
      if (req.agent && findAllowedFolder(this.config, cwd)) throw new HttpError(403, `このフォルダは ${req.agent} のプロジェクトとして登録されていません`);
      throw new HttpError(403, 'このフォルダは許可リストに入っていません');
    }
    if (folder.archived || this.isChanging(folder)) throw new HttpError(409, 'プロジェクトを利用できません');
    const agent = folder.agent;
    const driver = this.driverFor(agent, folder.path);
    if (!driver) {
      const remote = this.remoteMachineOf(agent, folder.path);
      throw new HttpError(400, remote ? `マシン「${remote.name}」では ${agent} をまだ使えません` : `${agent} の Driver がありません`);
    }
    if (isAcpKind(agent) && ((req.permissionMode && req.permissionMode !== 'ask') || req.model || req.effort)) {
      throw new HttpError(400, 'ACP は毎回確認と CLI 既定のモデルのみです');
    }
    const permissionMode = isAcpKind(agent) ? 'ask' : req.permissionMode ?? (folder.workspace?.length && folder.defaultPermissionMode === 'full_auto' ? 'ask' : folder.defaultPermissionMode) ?? DEFAULT_PERMISSION_MODE;
    if (!PERMISSION_MODES.includes(permissionMode)) throw new HttpError(400, '権限モードが正しくありません');
    if (!isModeAllowed(this.config, folder.path, agent, permissionMode)) throw new HttpError(403, FULL_AUTO_DENIED);
    // AI が作るセッションは、作成元より確認を減らせない（「すべて自動」は作成元も「すべて自動」のときだけ）
    if (parent && permissionMode === 'full_auto' && parent.permissionMode !== 'full_auto') {
      throw new HttpError(403, '作成元のセッションが「すべて自動」でないため、「すべて自動」のセッションは作れません');
    }
    if (!parent && from.localProgram && permissionMode === 'full_auto') {
      throw new HttpError(403, 'このPCのプログラム（セッションの外）からは、「すべて自動」のセッションは作れません。画面から作ってください');
    }
    // モデルとエフォートを省いたときは、設定の既定（agentDefaults）。それも無ければ CLI の既定
    const defaults = this.config.agentDefaults?.[agent] ?? {};
    const model = req.model?.trim() || defaults.model;
    if (model !== undefined && !isModelName(model)) throw new HttpError(400, MODEL_INVALID);
    if (req.effort !== undefined && !EFFORT_LEVELS.includes(req.effort)) throw new HttpError(400, 'エフォートが正しくありません');
    const effort = req.effort ?? defaults.effort;
    const prompt = req.prompt && !parent && !from.localProgram ? this.todoCommand(cwd, req.prompt) : req.prompt;
    const timing = new StepTimer();
    // 起動結果まで待つ呼び出しでは、従来どおり認証失敗時にセッションを残さない。
    if (!req.background) {
      await this.requireAuth(agent, folder.path);
      timing.lap('認証');
      const current = findAllowedFolder(this.config, cwd, agent);
      if (!current || current.archived || current.machine !== folder.machine || this.isChanging(folder)) throw new HttpError(409, 'プロジェクトの設定が変わりました');
    }
    const now = this.now();
    const rec = newRecord({
      id: randomUUID(),
      agent,
      title: req.title?.trim() || titleFromPrompt(req.prompt),
      cwd: folder.path,
      folderName: folder.name,
      model,
      effort,
      permissionMode,
      now,
      // 最初の指示か名前があれば、空のセッションではない
      started: Boolean(req.prompt?.trim() || req.title?.trim()),
      parentSessionId: parent?.id,
    });
    rec.titlePending = !isAcpKind(agent) && !req.title?.trim();
    if (req.job) rec.job = req.job;
    // 端末が圏外のまま最初の指示を書いている可能性がある。明示的に閉じた場合の破棄は従来どおり。
    if (req.background && !rec.started) rec.draftUntil = Date.parse(now) + 30 * 86400000;
    this.records.set(rec.id, rec);
    this.store.saveSession(rec);
    const initial = this.summary(rec);
    this.emit('session', initial);
    const startup = this.startDriver(rec.id, { prompt: prompt?.trim(), authChecked: !req.background, timing }).finally(() => {
      timing.lap('Driver の起動');
      timing.warnIfSlow(`セッションの作成（${agent}）`);
    });
    if (req.background) {
      // 起動失敗は startDriver が会話に記録し、画面に配信する。
      startup.catch(() => {});
      return initial;
    }
    await startup;
    return this.get(rec.id);
  }

  /** 止まっているセッションを再開する（resume_token があれば続きから）。 */
  async resume(id: string): Promise<SessionSummary> {
    const rec = this.mustGet(id);
    this.requireActive(rec);
    if (rec.archived) throw new HttpError(409, 'アーカイブ済みのセッションです。アーカイブを解除してから再開してください');
    await this.ensureLive(id);
    return this.get(id);
  }

  /** 止める。空のセッション（何も書き込まれていない）は、止めずにそのまま消す */
  async stop(id: string): Promise<SessionSummary> {
    this.mustGet(id);
    this.cancelAutoResume(id);
    await this.halt(id);
    const sum = this.get(id);
    await this.discardIfEmpty(id);
    return sum;
  }

  /**
   * 空のセッション（何も書き込まれていない）なら消す。画面でペインを閉じた・別のセッションに切り替えたときに Web が呼ぶ。
   * 書き込みがあれば何もしない。消したら true
   */
  async discardIfEmpty(id: string): Promise<boolean> {
    const rec = this.records.get(id);
    if (!rec || !isEmptySession(rec)) return false;
    await this.remove(id);
    return true;
  }

  /** 受信側にはイベントも送らず、起動・割り込み・既読の変更をしない。 */
  handoff(id: string, sender: string, topic: string, text: string): void {
    if (topic.length > 80 || !topic.trim() || /[\r\n]/.test(topic) || Array.from(topic).length > 40 ||
        text.length > 400 || !text.trim() || Array.from(text).length > 200 || text.split(/\r\n?|\n/).length > 2) {
      throw new HttpError(400, '話題は1行40字、本文は2行200字以内で指定してください');
    }
    topic = topic.trim();
    text = text.trim();
    const rec = this.mustGet(id);
    this.requireActive(rec);
    if (rec.archived) throw new HttpError(409, 'アーカイブ済みのセッションです');
    if (isEmptySession(rec)) throw new HttpError(409, '未開始のセッションには申し送りできません');
    const from = this.peerSender(id, sender);
    if (!this.store.putHandoff(id, { from, topic, text })) {
      throw new HttpError(409, '申し送りは宛先ごとに10件までです。既存の話題を更新するかTodoに記録してください');
    }
    this.record(sender, { type: 'peer_sent', to: { sessionId: id, title: rec.title, agent: rec.agent },
      text: `次回の申し送り（${topic}）${text}` });
  }

  private peerSender(id: string, sender: string) {
    const from = this.records.get(sender);
    if (!from) throw new HttpError(400, '送り元のセッションが見つかりません');
    if (from.id === id) throw new HttpError(400, '自分のセッションには送れません');
    return { sessionId: from.id, title: from.title, agent: from.agent };
  }

  /**
   * 操作を Driver に渡す。fromSessionId は、AI が Hub の API で別のセッションから送ったときの送り元
   * （X-AgentPWA-Session）。送り元があれば send だけを受け付け、送り元を先頭に書いた本文にして渡す（v13）。
   * from.localProgram は、このPCのプログラムがセッションの外から送ったとき。send だけを受け付け、
   * ユーザーの発言と取り違えないよう、そのことを書いた段落を先頭に付ける。
   */
  async action(id: string, action: UserAction, fromSessionId?: string, from: { localProgram?: boolean; beginDispatch?: () => void } = {}): Promise<void> {
    const rec = this.mustGet(id);
    this.requireActive(rec);
    if (!fromSessionId && from.localProgram) {
      if (action.type !== 'send') throw new HttpError(403, 'このPCのプログラム（セッションの外）からは send だけを送れます');
      if (action.attachments?.length) throw new HttpError(403, 'このPCのプログラム（セッションの外）からはファイルを添付できません');
      action = { type: 'send', text: formatLocalProgramMessage(action.text) };
    }
    let sentText: string | undefined;
    if (fromSessionId) {
      const from = this.peerSender(id, fromSessionId);
      if (action.type !== 'send') throw new HttpError(400, 'ほかのセッションからは send だけを送れます');
      if (action.attachments?.length) throw new HttpError(400, 'ほかのセッションからはファイルを添付できません');
      sentText = action.text;
      action = { type: 'send', text: formatPeerMessage(from, action.text) };
    }
    if (isAcpKind(rec.agent) && (action.type === 'set_permission_mode' || action.type === 'set_model')) {
      throw new HttpError(400, 'ACP の設定は CLI 側で変更してください');
    }
    if (action.type === 'set_permission_mode') return this.setPermissionMode(id, action.mode);
    if (action.type === 'set_model') return this.setModel(id, action);
    if (action.type === 'send' && action.attachments?.length && !this.driverFor(rec.agent, rec.cwd)?.supportsAttachments) {
      throw new HttpError(400, `${rec.agent} のセッションでは、まだファイルを添付できません`);
    }
    const withNotes = action.type === 'send' && !from.localProgram && !action.text.trimStart().startsWith('/');
    if (action.type === 'send' && !fromSessionId && !from.localProgram) action = { ...action, text: this.todoCommand(rec.cwd, action.text) };
    const first = isEmptySession(rec);
    const timing = new StepTimer();
    const pending = this.starting.get(id);
    if (pending && action.type === 'send') {
      // 送信後すぐに画面を閉じても、起動待ちの指示を空のセッションと一緒に消さない。
      if (first) this.patchRecord(id, { started: true });
      await pending;
      timing.lap('Driver の起動');
    }
    // @ID（aidb のレコードの参照）があれば読み方の段落を足す。最初の発言で参照したら「ここから始めた」
    const refs = action.type === 'send' && action.text ? await this.expandRefs(rec.cwd, action.text) : undefined;
    if (refs) timing.lap('参照');
    if (refs && action.type === 'send') action = { ...action, text: refs.text };
    if (action.type === 'rewind') {
      if (!this.driverFor(rec.agent, rec.cwd)?.supportsRewind) throw new HttpError(400, `${rec.agent} のセッションでは巻き戻せません`);
      if (isTurnActive(rec)) throw new HttpError(409, '作業中は巻き戻せません。中断してから巻き戻してください');
      if (!this.isRewindable(id, action.messageId)) throw new HttpError(400, 'この発言には巻き戻せません');
    }
    // 人が中断を押したら、その返事（idle）が届く前に Hub が止まっても自動で再開しない。止まっているなら自動の再開を取り消す
    if (action.type === 'interrupt' && !fromSessionId) {
      if (this.cancelAutoResume(id)) return;
      if (isTurnActive(rec) && !rec.interruptRequested) this.patchRecord(id, { interruptRequested: true });
    }
    if (action.type === 'send' && rec.interruptRequested) this.patchRecord(id, { interruptRequested: undefined });
    let s = this.live.get(id);
    if (!s) {
      if (action.type === 'interrupt') return;
      if (action.type !== 'send' && action.type !== 'rewind') throw new HttpError(409, 'セッションが動いていません。再開してから操作してください');
      if (rec.archived) throw new HttpError(409, 'アーカイブ済みのセッションです。アーカイブを解除してから操作してください');
      try {
        s = await this.ensureLive(id);
      } catch (e) {
        timing.lap('Driver の起動');
        timing.warnIfSlow(`操作（${rec.agent} の ${action.type}）`);
        throw e;
      }
      timing.lap('Driver の起動');
    }
    if (action.type !== 'interrupt' && this.usesWorkspace(rec, s)) {
      await this.checkLiveWorkspace(rec, s);
    }
    // 起動・参照展開を待つ間の取消を反映する。ここから Driver に渡すまで await しない。
    from.beginDispatch?.();
    // 参照の展開後に添える。受け渡し中に別の発言が届いても同じ申し送りを付けない。
    const batch = withNotes && !this.delivering.has(id) ? this.store.handoffs(id) : undefined;
    this.dispatches.set(id, (this.dispatches.get(id) ?? 0) + 1);
    try {
      this.requireActive(rec);
      if (batch?.through && action.type === 'send') {
        this.delivering.add(id);
        action = { ...action, text: formatHandoffs(action.text, batch.notes) };
      }
      if (action.type === 'send' && action.attachments?.length) {
        const context = { id, files: action.attachments };
        try {
          await sending.run(context, () => s.send(action));
        } finally {
          // Driver が起動した非同期処理に大きな本文を残さない。
          context.files = [];
        }
      } else {
        await s.send(action);
      }
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    } finally {
      const remaining = (this.dispatches.get(id) ?? 1) - 1;
      if (remaining) this.dispatches.set(id, remaining);
      else this.dispatches.delete(id);
      if (batch?.through) this.delivering.delete(id);
      timing.lap('Driver への受け渡し');
      timing.warnIfSlow(`操作（${rec.agent} の ${action.type}）`);
    }
    // 後処理の失敗を発言自体の失敗と扱うと、画面からの再送が二重に届く。
    if (batch?.through) {
      try { this.store.ackHandoffs(id, batch.through); }
      catch { console.warn('[hub] 受け渡した申し送りの削除に失敗しました'); }
    }
    // 相手の Driver が受け付けたときだけ、送り元にも案内の段落を付ける前の本文を残す。
    if (fromSessionId && sentText !== undefined) {
      this.record(fromSessionId, { type: 'peer_sent', to: { sessionId: id, title: rec.title, agent: rec.agent }, text: sentText });
    }
    if (refs?.db) this.refs?.record(refs.db, refs.ids, id, first, this.now());
    // ユーザーが送信・回答したら「あとで返信」の印を外す（ほかのセッションの AI から届いたものでは外さない）
    if (!fromSessionId && !from.localProgram && (action.type === 'send' || action.type === 'answer')) this.dropLater(id);
  }

  private dropLater(id: string): void {
    const rec = this.records.get(id);
    if (!rec?.laterSince) return;
    const next = clearLater(rec);
    this.records.set(id, next);
    this.store.saveSession(next);
    this.emit('session', this.summary(next));
  }

  /**
   * 権限モードを切り替える。full_auto は許可したプロジェクトだけで、それ以外は Driver に渡さずに拒否する。
   * 動いていないセッションは Hub が覚えておき、次に起動・再開するときに渡す。
   */
  private async setPermissionMode(id: string, mode: PermissionMode): Promise<void> {
    const rec = this.mustGet(id);
    if (!PERMISSION_MODES.includes(mode)) throw new HttpError(400, '権限モードが正しくありません');
    if (!isModeAllowed(this.config, rec.cwd, rec.agent, mode)) throw new HttpError(403, FULL_AUTO_DENIED);
    let s = this.live.get(id);
    if (!s) {
      const pending = this.starting.get(id);
      if (pending) s = await pending.catch(() => undefined);
    }
    if (!s) {
      if (rec.permissionMode !== mode) this.record(id, { type: 'permission_mode', mode });
      return;
    }
    try {
      // 反映できたら Driver が permission_mode を送る。できなければ error（fatal: false）が届き、モードは変わらない
      if (this.usesWorkspace(rec, s)) await this.checkLiveWorkspace(rec, s);
      await s.send({ type: 'set_permission_mode', mode });
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
  }

  /**
   * モデルとエフォートを切り替える（省略は変えない、null は既定に戻す）。
   * 既定は設定の既定（agentDefaults）で、それも無ければ CLI の既定。
   * 動いていないセッションは Hub が覚えておき、次に起動・再開するときに渡す。
   */
  private async setModel(id: string, action: Extract<UserAction, { type: 'set_model' }>): Promise<void> {
    const rec = this.mustGet(id);
    const defaults = this.config.agentDefaults?.[rec.agent] ?? {};
    const a: Extract<UserAction, { type: 'set_model' }> = { type: 'set_model' };
    if (action.model !== undefined) {
      const m = action.model?.trim() || defaults.model || null;
      if (m !== null && !isModelName(m)) throw new HttpError(400, MODEL_INVALID);
      a.model = m;
    }
    if (action.effort !== undefined) {
      if (action.effort !== null && !EFFORT_LEVELS.includes(action.effort)) throw new HttpError(400, 'エフォートが正しくありません');
      a.effort = action.effort ?? defaults.effort ?? null;
    }
    let s = this.live.get(id);
    if (!s) {
      const pending = this.starting.get(id);
      if (pending) s = await pending.catch(() => undefined);
    }
    if (!s) {
      const model = a.model === undefined ? rec.model : a.model ?? undefined;
      const effort = a.effort === undefined ? rec.effort : a.effort ?? undefined;
      const ev: DriverEvent = { type: 'model' };
      if (model) ev.model = model;
      if (effort) ev.effort = effort;
      // 設定が変わらなければ、解決済みの値はそのまま使える（変わったら次の起動で Driver が調べ直す）
      if (model === rec.model && effort === rec.effort) {
        if (rec.resolvedModel) ev.resolvedModel = rec.resolvedModel;
        if (rec.resolvedEffort) ev.resolvedEffort = rec.resolvedEffort;
      }
      this.record(id, ev);
      return;
    }
    try {
      // 反映できたら Driver が model を送る。できなければ error（fatal: false）が届き、設定は変わらない
      if (this.usesWorkspace(rec, s)) await this.checkLiveWorkspace(rec, s);
      await s.send(a);
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
  }

  /** 巻き戻し・フォークの対象にできる発言か（Driver が rewindable を付けた、巻き戻されていないユーザーの発言） */
  private isRewindable(id: string, messageId: string): boolean {
    return effectiveEvents(this.store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER)).some(
      (e) => e.type === 'message' && e.role === 'user' && e.messageId === messageId && e.rewindable === true,
    );
  }

  /**
   * フォーク（v11）: 発言 messageId のターンの終わりまでの会話を引き継ぐ、新しいセッションを作る。
   * 会話の記録（表示用のイベント）を写し、Driver が返した resumeToken を持たせる。起動は最初の送信まで待つ。
   * 元のセッションは変えない。ターンの途中（まだ終わっていない最後のターン）からはフォークできない。
   */
  async fork(id: string, messageId: string): Promise<SessionSummary> {
    const src = this.mustGet(id);
    this.requireActive(src);
    const driver = this.driverFor(src.agent, src.cwd);
    if (!driver?.forkToken) throw new HttpError(400, `${src.agent} のセッションはフォークできません`);
    if (!src.resumeToken) throw new HttpError(409, 'フォークできる会話がありません');
    const events = effectiveEvents(this.store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER));
    const at = events.findIndex((e) => e.type === 'message' && e.role === 'user' && e.messageId === messageId);
    const target = events[at];
    if (!target || target.type !== 'message' || !target.rewindable) throw new HttpError(400, 'この発言からはフォークできません');
    const next = events.findIndex((e, i) => i > at && e.type === 'message' && e.role === 'user');
    if (next < 0 && isTurnActive(src)) throw new HttpError(409, 'このターンはまだ終わっていません。終わってからフォークしてください');
    let token: string;
    try {
      token = await driver.forkToken({ cwd: src.cwd, resumeToken: src.resumeToken, messageId });
    } catch (e) {
      throw new HttpError(409, `フォークできませんでした: ${(e as Error).message}`);
    }
    this.requireActive(src);
    const now = this.now();
    const rec = newRecord({
      id: randomUUID(),
      agent: src.agent,
      title: `${src.title}（フォーク）`.slice(0, 100),
      cwd: src.cwd,
      folderName: src.folderName,
      model: src.model,
      effort: src.effort,
      permissionMode: src.permissionMode,
      now,
      started: true,
    });
    if (src.job) rec.job = src.job;
    this.records.set(rec.id, rec);
    this.store.saveSession(rec);
    // 会話の表示に要るものだけ写す（状態や断片は写さない）
    for (const e of events.slice(0, next < 0 ? events.length : next)) {
      if (!FORK_COPY.has(e.type)) continue;
      // 時刻は元のまま（送った時刻の表示に使う）
      const { sessionId: _s, seq: _q, at, ...ev } = e;
      this.record(rec.id, ev, at, id);
    }
    this.record(rec.id, { type: 'resume_token', token });
    this.record(rec.id, { type: 'permission_mode', mode: src.permissionMode });
    const model: DriverEvent = { type: 'model' };
    if (src.model) model.model = src.model;
    if (src.effort) model.effort = src.effort;
    if (src.resolvedModel) model.resolvedModel = src.resolvedModel;
    if (src.resolvedEffort) model.resolvedEffort = src.resolvedEffort;
    this.record(rec.id, model);
    // 動いていない（次の送信で起動する）。idle にすると、写した許可要求なども残らない
    this.record(rec.id, { type: 'status', status: 'idle', reason: `「${src.title}」からフォークしました` });
    return this.get(rec.id);
  }

  read(id: string, seq?: number): SessionSummary {
    const rec = this.mustGet(id);
    const next = markRead(rec, seq);
    if (next !== rec) {
      this.records.set(id, next);
      this.store.saveSession(next);
      this.emit('session', this.summary(next));
    }
    return this.summary(next);
  }

  /** 左一覧と同じく DB の表記を優先し、同じ記号の説明はプロジェクトの候補から取る。 */
  async projectJobs(cwd: string, agent?: AgentKind): Promise<ProjectTag[]> {
    const folder = findAllowedFolder(this.config, cwd, agent);
    if (!folder) return [];
    const db = this.refs?.dbOf?.(folder.path);
    const schema = db ? await this.refs?.describe?.(db).catch(() => null) : null;
    const jobs = new Map<string, ProjectTag>();
    for (const collection of schema?.collections ?? []) {
      for (const name of collection.fields.job?.options ?? []) {
        if (typeof name === 'string' && name.trim() && name.length <= 64 && !/[\r\n]/.test(name) && !jobs.has(name.toLowerCase())) {
          jobs.set(name.toLowerCase(), { name });
        }
      }
    }
    for (const tag of folder.tags ?? []) {
      const key = tag.name.toLowerCase();
      jobs.set(key, { ...tag, name: jobs.get(key)?.name ?? tag.name });
    }
    return [...jobs.values()];
  }

  async resolveJob(cwd: string, agent: AgentKind | undefined, value: unknown): Promise<string> {
    if (typeof value !== 'string' || !value.trim() || value.length > 64 || /[\r\n]/.test(value)) {
      throw new HttpError(400, '案件を確認してください');
    }
    const jobs = await this.projectJobs(cwd, agent);
    const job = jobs.find(j => j.name.toLowerCase() === value.trim().toLowerCase());
    if (!job) throw new HttpError(400, 'プロジェクトの案件候補にありません');
    return job.name;
  }

  /** 候補の取得中に別の端末や AI が決めた案件を上書きしない。 */
  async registerJob(id: string, value: unknown): Promise<{ job: string }> {
    const before = this.mustGet(id);
    const job = await this.resolveJob(before.cwd, before.agent, value);
    const rec = this.mustGet(id);
    this.requireActive(rec);
    if (rec.archived || !rec.started || rec.cwd !== before.cwd) throw new HttpError(409, 'この会話には案件を設定できません');
    if (rec.job && rec.job.toLowerCase() !== job.toLowerCase()) throw new HttpError(409, 'すでに別の案件が設定されています');
    if (!rec.job) this.patchRecord(id, { job });
    return { job: rec.job ?? job };
  }

  /** 初回の自動命名。通常の改名と同じ経路で保存・配信し、遅れて届いた候補は無視する。 */
  async registerTitle(id: string, title: unknown): Promise<boolean> {
    const rec = this.mustGet(id);
    if (!rec.titlePending || !rec.started || rec.archived) return false;
    if (typeof title !== 'string' || !title.trim() || Array.from(title.trim()).length > 40 ||
        /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(title) ||
        title.includes(this.tokens.token(id))) {
      throw new HttpError(400, 'タイトルは40文字以内の1行で指定してください');
    }
    // Windows の curl が引数の日本語だけを「?」に置換すると、英数字が残る場合もある。
    if (/^[?\s]+$|\?{3,}|\uFFFD/u.test(title)) {
      throw new HttpError(400, 'タイトルが文字化けしています。JSON は UTF-8 の標準入力から送ってください');
    }
    await this.update(id, { title });
    return true;
  }

  /** 旧版で全て「?」になった自動名を一度だけ復元する。手動で名前を付け直した後は再処理しない。 */
  repairLegacyTitles(): void {
    const key = 'migration:curl-auto-title';
    if (this.store.cacheValue(key)) return;
    for (const rec of this.records.values()) {
      if (rec.titlePending !== false || rec.archived || !/^\?{3,40}$/.test(rec.title)) continue;
      // 初回の登録が成功したコマンドだけを対象にする。記録のコマンドは実行しない。
      for (const ev of this.store.eventsAfter(rec.id, 0, 50)) {
        if (ev.type !== 'tool' || ev.name !== 'Bash' || ev.state !== 'done' || ev.parentToolId ||
            !ev.output?.startsWith('{"registered":true}')) continue;
        const post = /^curl -sS -X POST "http:\/\/127\.0\.0\.1:\d+\/api\/sessions\/([^/"]+)\/auto-title" /.exec(ev.summary);
        if (!post || post[1] !== rec.id) continue;
        const body = ev.summary.slice(post[0].length).replace(/^(?:-H "[^"]*" )+/, '');
        const title = /^--data-binary '\{"title":"([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+)"\}'/u.exec(body)?.[1];
        if (!title || Array.from(title).length !== rec.title.length) continue;
        this.patchRecord(rec.id, { title });
        break;
      }
    }
    this.store.setCacheValue(key, 'done');
  }

  /**
   * 名前の変更、アーカイブ・解除、ピン止め、未読・既読、あとで返信の切り替え。
   * アーカイブするときは、動いているセッション（stopped 以外）を先に止める。解除しても stopped のままで、
   * 次に送信したときに resume_token で再開する。
   */
  async update(id: string, patch: UpdateSessionRequest): Promise<SessionSummary> {
    const first = this.mustGet(id);
    if (patch.archived === true) this.cancelAutoResume(id);
    if (patch.archived === false) this.requireActive(first);
    if (patch.archived === true && !first.archived) await this.halt(id);
    const rec = this.mustGet(id);
    let next: SessionRecord = { ...rec };
    if (typeof patch.title === 'string' && patch.title.trim()) {
      next.title = patch.title.trim().slice(0, 100);
      next.titlePending = false;
      // 名前を付けたら、空のセッションとしては消さない
      next.started = true;
    }
    if (typeof patch.archived === 'boolean') next.archived = patch.archived;
    if (patch.scopeDismissed !== undefined && Number.isSafeInteger(patch.scopeDismissed) &&
        patch.scopeDismissed > 0 && patch.scopeDismissed <= rec.lastSeq) next.scopeDismissed = patch.scopeDismissed;
    if (patch.muteUntil !== undefined) next.muteUntil = patch.muteUntil || undefined;
    if (typeof patch.pinned === 'boolean') next.pinned = patch.pinned;
    if (patch.unread === true) next = markUnread(next);
    else if (patch.unread === false) next = markRead(next);
    if (patch.later === true) next = markLater(next);
    else if (patch.later === false) next = clearLater(next);
    this.records.set(id, next);
    this.store.saveSession(next);
    const sum = this.summary(next);
    // 空のセッションはアーカイブせずに消す
    if (next.archived && isEmptySession(next)) {
      await this.remove(id);
      return sum;
    }
    this.emit('session', sum);
    return sum;
  }

  /**
   * セッションを1件削除する（元に戻せない。一括削除は作らない）。
   * 動いていれば止め、Hub の記録（セッションとイベント）を消してから、Driver が対応していればエージェント側の履歴も消す。
   * エージェント側の削除に失敗しても Hub 側の削除は取り消さず、理由を historyError で返す。
   */
  async remove(id: string): Promise<DeleteSessionResult> {
    this.mustGet(id);
    await this.halt(id);
    const rec = this.mustGet(id);
    this.records.delete(id);
    this.closed.delete(id);
    this.live.delete(id);
    this.store.deleteSession(id);
    this.toolLines.delete(id);
    this.emit('removed', id);
    const driver = this.driverFor(rec.agent, rec.cwd);
    if (!this.projectState(rec) && driver?.deleteHistory && rec.resumeToken) {
      try {
        await driver.deleteHistory({ cwd: rec.cwd, resumeToken: rec.resumeToken });
      } catch (e) {
        return { ok: true, historyError: (e as Error).message || String(e) };
      }
    }
    return { ok: true };
  }

  /** Hub の終了時: 子プロセスを止める。状態は書き換えない（次の起動時に recoverAfterRestart が整える）。 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.autoResumeTimer) clearTimeout(this.autoResumeTimer);
    this.autoResumeTimer = null;
    await Promise.allSettled(this.starting.values());
    this.flushSaves();
    await Promise.allSettled([...this.live.values()].map((s) => s.stop()));
    this.live.clear();
  }

  // ---- 内部 ----

  private mustGet(id: string): SessionRecord {
    const rec = this.records.get(id);
    if (!rec) throw new HttpError(404, 'セッションが見つかりません');
    return rec;
  }

  /** 起動中なら起動を待ってから、動いているセッションを止める。終わったら必ず stopped にする。 */
  private async halt(id: string): Promise<void> {
    const pending = this.starting.get(id);
    if (pending) await pending.catch(() => {});
    const s = this.live.get(id);
    if (s) {
      try {
        await s.stop();
      } finally {
        this.live.delete(id);
      }
    }
    const rec = this.records.get(id);
    if (rec && rec.status !== 'stopped') this.record(id, { type: 'status', status: 'stopped' });
  }

  private summary(rec: SessionRecord): SessionSummary {
    // SSH 先のマシンのプロジェクトなら、そのマシンの表示名
    const machine = this.remoteMachineOf(rec.agent, rec.cwd)?.name ?? this.config.machineName;
    const summary = toSummary(rec, { machine, live: this.live.has(rec.id) });
    const projectClosed = this.projectState(rec);
    return projectClosed ? { ...summary, archived: true, projectClosed } : summary;
  }

  private async ensureLive(id: string): Promise<DriverSession> {
    const s = this.live.get(id);
    if (s) {
      const rec = this.mustGet(id);
      if (this.usesWorkspace(rec, s)) await this.checkLiveWorkspace(rec, s);
      return s;
    }
    const pending = this.starting.get(id);
    if (pending) return pending;
    return this.startDriver(id);
  }

  private async requireAuth(agent: AgentKind, cwd: string): Promise<void> {
    const auth = await this.authBeforeStart(agent, cwd);
    if (!auth.ok || auth.auth === 'api_key') throw new HttpError(409, auth.detail ?? '認証を確認できないため起動しません');
  }

  async projectScope(folder: FolderEntry): Promise<string> {
    if (folder.scope) return folder.scope;
    // 未接続のマシンや低速なドライブの応答で起動を止めない。
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { fs } = targetOf({ config: this.config, targetFor: this.workspaceTarget }, folder.machine);
      return await Promise.race([
        automaticScope(folder, fs),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve(folder.name), 1500); }),
      ]);
    } catch {
      return folder.name;
    } finally {
      clearTimeout(timer);
    }
  }

  /** DB が遅いときは起動を待たせず、AI に候補の取得方法を案内する。 */
  private async guideJobs(rec: SessionRecord): Promise<ProjectTag[] | null> {
    if (rec.job || !process.env.AGENTPWA_HUB_URL) return [];
    if (!this.refs?.dbOf?.(rec.cwd)) return this.projectJobs(rec.cwd, rec.agent);
    return Promise.race([
      this.projectJobs(rec.cwd, rec.agent),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 300).unref()),
    ]);
  }

  private workGuide(rec: SessionRecord): string {
    const db = this.refs?.dbOf?.(rec.cwd);
    const tag = findAllowedFolder(this.config, rec.cwd, rec.agent)?.tags?.find(t => t.name.toLowerCase() === rec.job?.toLowerCase());
    const context = rec.job ? '\nこの会話の案件は ' + JSON.stringify({ job: rec.job, name: tag?.description, db }) + ' です。開始・再開後もこの案件を対象にしてください。' : '';
    return context + '\n作成した成果物を回答で渡すときは「成果物：[ファイル名](相対パス)」と書いてください。読み取っただけの資料や一時ファイルは含めません。';
  }

  private todoCommand(cwd: string, text: string): string {
    if (!/^\/todo(?:\s|$)/.test(text)) return text;
    const db = this.refs?.dbOf?.(cwd);
    if (!db) throw new HttpError(400, 'このプロジェクトには AIDB が接続されていません');
    return 'aidb の DB ' + db + ' の Todo に、重複を確認して次の課題を登録し、番号を返してください。\n' +
      (text.slice(5).trim() || '直前の会話で挙がった未解決の課題。対象が不明なら登録前に確認してください。');
  }

  /** Codex の発言前の ID はプロセス終了後に使えない。名前だけでも started になるため記録を確認する。 */
  private resumeTokenFor(rec: SessionRecord): string | undefined {
    const token = rec.resumeToken;
    if (rec.agent !== 'codex' || !token || rec.turnEndSeq || !rec.lastSeq) return token;
    // 起動・設定・終了以外の記録や欠番があれば元の履歴を守る。長い会話を一括で読み込まない。
    let seq = 0;
    while (seq < rec.lastSeq) {
      const events = this.store.eventsAfter(rec.id, seq, 16);
      if (!events.length) return token;
      for (const ev of events) {
        if (ev.seq !== ++seq) return token;
        if (ev.type === 'status') {
          if (!['starting', 'idle', 'stopped', 'error'].includes(ev.status)) return token;
        } else if (!['resume_token', 'permission_mode', 'model', 'usage', 'error'].includes(ev.type)) return token;
      }
    }
    return undefined;
  }

  private startDriver(id: string, creation?: { prompt?: string; authChecked: boolean; timing: StepTimer }): Promise<DriverSession> {
    const rec = this.mustGet(id);
    this.requireActive(rec);
    const driver = this.driverFor(rec.agent, rec.cwd);
    const remote = this.remoteMachineOf(rec.agent, rec.cwd);
    if (!driver) throw new HttpError(400, remote ? `マシン「${remote.name}」では ${rec.agent} をまだ使えません` : `${rec.agent} の Driver がありません`);
    const p = (async () => {
      // 認証・参照の解決から同じ起動処理を共有し、準備中の送信や停止が別の Driver を起動しないようにする。
      if (!creation?.authChecked) {
        if (creation) await setImmediate();
        try {
          await this.requireAuth(rec.agent, rec.cwd);
        } catch (e) {
          if (creation) {
            this.record(id, { type: 'error', message: (e as Error).message, fatal: true });
            this.record(id, { type: 'status', status: 'error' });
          }
          throw e;
        }
        creation?.timing.lap('認証');
      }
      // 認証済みの同じフォルダで、参照本文と案件候補は独立して取得できる。
      const scopeFolder = findAllowedFolder(this.config, rec.cwd, rec.agent);
      if (!scopeFolder) throw new HttpError(409, 'プロジェクトが登録されていません');
      const [refs, jobs, scope] = await Promise.all([
        creation?.prompt ? this.expandRefs(rec.cwd, creation.prompt) : undefined,
        this.guideJobs(rec),
        this.projectScope(scopeFolder),
      ]);
      if (refs || jobs === null || jobs.length) creation?.timing.lap('参照と案件候補');
      const current = this.mustGet(id);
      const guide = { titlePending: current.titlePending, jobs: current.job ? [] : jobs };
      if (this.shuttingDown) throw new HttpError(503, 'Hub を終了しています');
      // 設定の変更で full_auto の許可が外れたプロジェクトでは、Driver に full_auto を渡さない
      let permissionMode = rec.permissionMode;
      if (!isModeAllowed(this.config, rec.cwd, rec.agent, permissionMode)) {
        permissionMode = 'ask';
        this.record(id, { type: 'error', message: '「すべて自動」はこのプロジェクトで許可されていないため、「毎回確認」で起動します', fatal: false });
        this.record(id, { type: 'permission_mode', mode: permissionMode });
      }
      // 起動中に Driver が致命的なエラーを伝えていれば、同じ失敗をもう一度記録しない
      const destination = this.destination;
      let fatalReported = false;
      let session: DriverSession;
      try {
        this.requireActive(rec);
        const folder = findAllowedFolder(this.config, rec.cwd, rec.agent)!;
        if (folder.workspace?.length) await this.checkWorkspace(folder);
        this.requireActive(rec);
        const workspace = folder.workspace;
        const workspaceGuide = workspace?.length ? [
          '', '## ワークスペース（現在の設定。過去の会話より優先）',
          'メイン（開始位置） ' + JSON.stringify({ name: folder.name, path: rec.cwd }),
          ...workspace.map(w => '追加 ' + JSON.stringify(w)),
          'read は読み取り専用。メインと write は編集モードでのみ書き込み可能。計画は読み取りのみ、毎回確認では編集に承認が必要。制限を回避しない。',
          '追加先のリンクは絶対パスを使い、表示名も添える。Git の差分・コミット先は各リポジトリの作業ディレクトリで個別に確認する。追加登録は一括コミット・公開の許可ではない。',
        ].join('\n') : '';
        session = await driver.start(
          {
            sessionId: id,
            ...(workspace?.length ? { workspace } : {}),
            cwd: rec.cwd,
            model: rec.model,
            effort: rec.effort,
            permissionMode,
            defaultPermissionMode: projectDefaultMode(this.config, rec.cwd, rec.agent),
            initialPrompt: refs?.text,
            resumeToken: this.resumeTokenFor(rec),
            ...(rec.agent === 'codex' ? { checkCommandGrant: (rule: string[], mode: PermissionMode) =>
              destination.checkCommandGrant(id, rule, mode) } : {}),
            ...(rec.agent === 'codex' && this.projectOperation
              ? { projectOperation: (payload: unknown) => destination.projectOperation(id, payload) } : {}),
            ...(rec.agent === 'codex' && current.titlePending && process.env.AGENTPWA_HUB_URL
              ? { registerTitle: (title: string) => destination.registerTitle(id, title) } : {}),
            // SSH 先では、Hub の API は Runner の中継（AGENTPWA_HUB_URL）を通し、合言葉（AGENTPWA_HUB_TOKEN）を付ける
            hubGuide: isAcpKind(rec.agent) ? undefined : ((remote
              ? buildHubGuide(process.env.AGENTPWA_HUB_URL ? '$AGENTPWA_HUB_URL' : undefined, id, rec.agent, { ...guide, relayed: true })
              : buildHubGuide(process.env.AGENTPWA_HUB_URL, id, rec.agent, { ...guide, token: this.tokens.token(id), cwd: rec.cwd })) ?? '') + this.workGuide(current) + workspaceGuide + scopeGuide(folder, folder.scope ?? scope),
          },
          (ev) => {
            if (ev.type === 'error' && ev.fatal) fatalReported = true;
            destination.receive(id, ev);
          },
        );
        if (workspace?.length) this.workspaceAtStart.set(session, JSON.stringify(workspace));
      } catch (e) {
        if (!fatalReported) this.record(id, { type: 'error', message: `起動できませんでした: ${(e as Error).message}`, fatal: true });
        this.record(id, { type: 'status', status: 'error' });
        throw new HttpError(500, (e as Error).message);
      }
      this.live.set(id, session);
      // Driver が最後の状態を送った時点ではまだ live が false なので、起動完了も知らせる。
      this.emit('session', this.get(id));
      if (refs?.db) this.refs?.record(refs.db, refs.ids, id, true, rec.createdAt);
      return session;
    })();
    this.starting.set(id, p);
    p.finally(() => this.starting.delete(id)).catch(() => {});
    return p;
  }

  private onDriverEvent(id: string, ev: DriverEvent): void {
    if (this.shuttingDown) return;
    if (ev.type === 'status' && ev.status === 'stopped') this.live.delete(id);
    if (ev.type === 'usage') {
      const rec = this.records.get(id);
      if (rec) {
        const m = this.usage.get(rec.agent) ?? new Map<string, UsageInfo>();
        m.set(ev.label, { ...ev, receivedAt: this.now() });
        this.usage.set(rec.agent, m);
        this.emit('usage', rec.agent, [...m.values()]);
      }
    }
    this.record(id, logToolEvent(this.toolLines, id, ev));
    if (ev.type === 'tool') this.emit('tool', id, ev);
  }

  /** 委任した操作の状態を、依頼元のツールログの行に反映する */
  refreshToolLines(id: string): void {
    if (this.shuttingDown) return;
    for (const ev of changedLines(this.toolLines, id)) this.record(id, ev);
  }

  /** 遅らせているセッション本体の保存を書き出す（Hub の終了時と、DEFERRED_SAVE_MS ごと） */
  flushSaves(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.dirty.size === 0) return;
    const recs = [...this.dirty].map((id) => this.records.get(id)).filter((r): r is SessionRecord => !!r);
    this.dirty.clear();
    try {
      this.store.saveSessions(recs);
    } catch (e) {
      // 保存先を閉じたあと（テストの後片付けなど）は書けない。イベントは保存済みで、再起動時に lastSeq は戻る
      console.warn(`[hub] セッションの保存に失敗しました: ${(e as Error).message}`);
    }
  }

  /** イベントに seq と時刻（省略時は今）を付けて保存・適用・配信する。 */
  private record(id: string, ev0: SessionEventData, at?: string, forkFrom?: string): void {
    markWork(`イベントの記録 ${ev0.type}`);
    const rec = this.records.get(id);
    if (!rec) return;
    const ev = capEvent(ev0);
    const full = { ...ev, sessionId: id, seq: rec.lastSeq + 1, at: at ?? this.now() } as SessionEvent;
    let images: Map<string, Buffer> | undefined;
    if (!forkFrom && full.type === 'message' && full.role === 'user' && full.attachments) {
      const context = sending.getStore();
      const files = context?.id === id ? context.files : undefined;
      full.attachments = full.attachments.map(({ name, size, mimeType }, i) => {
        const file = files?.[i];
        const info = { name, size, mimeType };
        if (!file || !CHAT_IMAGE.test(mimeType) || file.mimeType.toLowerCase() !== mimeType || file.name !== name) return info;
        const bytes = Buffer.from(file.data, 'base64');
        if (!size || bytes.length !== size) return info;
        const imageId = randomUUID();
        (images ??= new Map()).set(imageId, bytes);
        return { ...info, imageId };
      });
    }
    const next = applyEvent(rec, full);
    next.overview = ev.type === 'rewound'
      ? restoreOverview(this.store.overviewEvents(id), ev.messageId)
      : updateOverview(rec.overview ?? {}, ev);
    this.records.set(id, next);
    // 断片はセッション本体の保存を省く（再起動時は events の最大 seq から lastSeq を戻す）。
    // ツールの進み具合などは本体の保存をまとめて遅らせ、それ以外はイベントと同じトランザクションですぐ保存する
    if (ev.type === 'message_delta') this.store.recordEvent(full, null);
    else if (DEFERRED_SAVE.has(ev.type)) {
      this.store.recordEvent(full, null);
      this.dirty.add(id);
      if (!this.saveTimer) {
        this.saveTimer = setTimeout(() => this.flushSaves(), DEFERRED_SAVE_MS);
        this.saveTimer.unref?.();
      }
    } else {
      this.dirty.delete(id);
      this.store.recordEvent(full, next, images, forkFrom);
    }
    this.emit('event', full);
    if (ev.type !== 'message_delta' || rec.status !== next.status) this.emit('session', this.summary(next), full);
  }
}

/**
 * Driver が返したモデルの一覧を確かめてそろえる。Hub が使える名前（isModelName）でないもの・重なるものを除き、
 * エフォートは共有型のもの（EFFORT_LEVELS の順）だけにする
 */
export function cleanModels(list: unknown): ModelInfo[] {
  if (!Array.isArray(list)) return [];
  const isEffort = (e: unknown): e is EffortLevel => typeof e === 'string' && (EFFORT_LEVELS as readonly string[]).includes(e);
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const m of list as Partial<ModelInfo>[]) {
    if (!m || typeof m.value !== 'string' || !isModelName(m.value) || seen.has(m.value)) continue;
    seen.add(m.value);
    const item: ModelInfo = { value: m.value, label: typeof m.label === 'string' && m.label.trim() ? m.label.trim() : m.value };
    if (typeof m.description === 'string' && m.description) item.description = m.description;
    if (typeof m.resolvedModel === 'string' && m.resolvedModel && m.resolvedModel !== m.value) item.resolvedModel = m.resolvedModel;
    if (Array.isArray(m.efforts)) item.efforts = EFFORT_LEVELS.filter((e) => m.efforts!.includes(e));
    if (isEffort(m.defaultEffort)) item.defaultEffort = m.defaultEffort;
    if (m.isDefault === true) item.isDefault = true;
    if (m.more === true) item.more = true;
    out.push(item);
  }
  return out;
}
