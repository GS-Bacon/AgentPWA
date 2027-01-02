// セッションの状態管理（純粋関数）。保存や配信からは切り離して単体テストする。
import type { AgentKind, EffortLevel, PermissionMode, SessionEvent, SessionStatus } from '@agentpwa/shared';
import type { ApprovalRequest, CompactInfo, QuestionRequest, Rank, SessionSummary } from './api.ts';

export interface SessionRecord {
  id: string;
  agent: AgentKind;
  title: string;
  /** 名前を指定せずに新規作成したときだけ true。登録・手動変更後と旧データは自動命名しない。 */
  titlePending?: boolean;
  cwd: string;
  folderName: string;
  model?: string;
  effort?: EffortLevel;
  /** 既定やエイリアスを解決した実際の値（Driver が分かったときだけ） */
  resolvedModel?: string;
  resolvedEffort?: EffortLevel;
  permissionMode: PermissionMode;
  status: SessionStatus;
  statusReason?: string;
  statusSince: string;
  createdAt: string;
  updatedAt: string;
  resumeToken?: string;
  lastSeq: number;
  /** ユーザーが読んだ位置（seq） */
  readSeq: number;
  /** 最後にターンが終わった（idle になった）位置。readSeq より後なら「完了・未読」 */
  turnEndSeq: number;
  archived: boolean;
  /**
   * 一度でも書き込まれたか（最初の指示・送信・名前の変更）。false のままのセッションは「空」とみなし、
   * 画面で閉じたときや保護期間後の Hub 起動時に消す。古い記録には無いので、読み込み時に補う（normalizeRecord）
   */
  started: boolean;
  /** 画面から作った会話は、この時刻まで再起動時の空会話の削除を保留する。本文・添付は端末内。 */
  draftUntil?: number;
  /** ピン止め（一覧の先頭に出す）。古い記録には無い */
  pinned?: boolean;
  job?: string;
  muteUntil?: number;
  scopeDismissed?: number;
  /** ユーザーが「未読にする」で付けた印。既読にすると外れる。古い記録には無い */
  markedUnread?: boolean;
  /** ユーザーが「あとで返信」の印を付けた時刻。ユーザーが送信・回答する、外す、「未読にする」で外れる。古い記録には無い */
  laterSince?: string;
  /** このセッションを作った AI のセッション（AI が Hub の API で作ったときだけ） */
  parentSessionId?: string;
  /** コンテキストの使用量（Driver が送った最新の context） */
  context?: SessionSummary['context'];
  /** 最新の会話の圧縮（ユーザーが次に送るまで残す。古い記録には無い） */
  compact?: CompactInfo;
  overview?: SessionSummary['overview'];
  activity?: string;
  lastError?: string;
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  /**
   * Hub の再起動で作業の途中で止まり、Hub が落ち着いたら自動で再開する印（recoverAfterRestart が付ける）。
   * status のイベント（人の送信・再開・停止での起動や停止）が届いたら外れる。古い記録には無い
   */
  autoResume?: boolean;
  /** ターンを終えないまま自動で再開した回数（再起動を繰り返す作業で、再開し続けないため）。ターンが終わったら外れる */
  autoResumeCount?: number;
  /** 作業中に人が中断を押した印（その返事が届く前に Hub が止まっても、自動で再開しないため）。止まったら外れる */
  interruptRequested?: boolean;
}

/** ターンを終えないまま自動で再開する回数の上限 */
export const AUTO_RESUME_MAX = 2;

const ACTIVE: SessionStatus[] = ['starting', 'running', 'waiting_approval', 'waiting_input'];
/** ここから idle に戻ったらターン終了とみなす（starting → idle は起動しただけなので含めない） */
const WORKING: SessionStatus[] = ['running', 'waiting_approval', 'waiting_input'];

export function newRecord(p: {
  id: string;
  agent: AgentKind;
  title: string;
  cwd: string;
  folderName: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  now: string;
  started: boolean;
  parentSessionId?: string;
}): SessionRecord {
  return {
    ...p,
    status: 'starting',
    statusSince: p.now,
    createdAt: p.now,
    updatedAt: p.now,
    lastSeq: 0,
    readSeq: 0,
    turnEndSeq: 0,
    archived: false,
    pendingApprovals: [],
    pendingQuestions: [],
  };
}

function oneLine(s: string, n = 80): string {
  const line = s.split('\n').find((l) => l.trim()) ?? '';
  return line.length > n ? line.slice(0, n - 1) + '…' : line;
}

/** イベントを1件適用した新しいレコードを返す。 */
export function applyEvent(rec: SessionRecord, ev: SessionEvent): SessionRecord {
  const r: SessionRecord = { ...rec, lastSeq: Math.max(rec.lastSeq, ev.seq), updatedAt: ev.at };
  switch (ev.type) {
    case 'status': {
      if (ev.status !== rec.status) {
        r.status = ev.status;
        r.statusSince = ev.at;
        // 作業中から idle に戻ったらターン終了（完了・未読の対象）
        if (ev.status === 'idle' && WORKING.includes(rec.status)) r.turnEndSeq = ev.seq;
      }
      r.statusReason = ev.reason;
      // 自動で再開する印は、その後に状態が変わったら（人の操作での起動・停止を含む）外す
      delete r.autoResume;
      if (ev.status === 'idle' && WORKING.includes(rec.status)) delete r.autoResumeCount;
      if (ev.status === 'idle' || ev.status === 'stopped' || ev.status === 'error') delete r.interruptRequested;
      if (ev.status === 'stopped' || ev.status === 'idle') {
        r.pendingApprovals = [];
        r.pendingQuestions = [];
      }
      if (ev.status === 'running') r.lastError = undefined;
      // プロセスが止まったのに圧縮中のままのもの（Hub の再起動など）は、途中で終わったことにする
      if ((ev.status === 'stopped' || ev.status === 'error') && rec.compact?.state === 'running') r.compact = { ...rec.compact, state: 'failed' };
      break;
    }
    case 'approval_request': {
      const { sessionId: _s, seq: _q, ...rest } = ev;
      r.pendingApprovals = [...rec.pendingApprovals.filter((a) => a.requestId !== ev.requestId), rest];
      r.activity = oneLine(ev.command ? `${ev.title}: ${ev.command}` : ev.title);
      break;
    }
    case 'approval_resolved':
      r.pendingApprovals = rec.pendingApprovals.filter((a) => a.requestId !== ev.requestId);
      break;
    case 'question': {
      const { sessionId: _s, seq: _q, ...rest } = ev;
      r.pendingQuestions = [...rec.pendingQuestions.filter((q) => q.requestId !== ev.requestId), rest];
      r.activity = oneLine(ev.prompt);
      break;
    }
    case 'question_resolved':
      r.pendingQuestions = rec.pendingQuestions.filter((q) => q.requestId !== ev.requestId);
      break;
    case 'resume_token':
      r.resumeToken = ev.token;
      break;
    case 'permission_mode':
      // Driver が報告した「現在のモード」。次に起動・再開するときもこの値を渡す
      r.permissionMode = ev.mode;
      break;
    case 'model':
      // Driver が報告した「現在のモデルとエフォート」。次に起動・再開するときもこの値を渡す
      r.model = ev.model;
      r.effort = ev.effort;
      r.resolvedModel = ev.resolvedModel;
      r.resolvedEffort = ev.resolvedEffort;
      break;
    case 'context':
      // 上限が届かなかったとき（プロセスを起動し直した直後など）は、前の上限を使う
      r.context = {
        usedTokens: ev.usedTokens, windowTokens: ev.windowTokens ?? rec.context?.windowTokens,
        ...(ev.tokens && { tokens: ev.tokens }), ...(ev.totals && { totals: ev.totals }),
      };
      break;
    case 'compact': {
      const prev = rec.compact?.compactId === ev.compactId ? rec.compact : undefined;
      r.compact = {
        compactId: ev.compactId,
        state: prev && prev.state !== 'running' && ev.state === 'running' ? prev.state : ev.state,
        at: prev?.at ?? ev.at,
        trigger: ev.trigger ?? prev?.trigger,
        preTokens: ev.preTokens ?? prev?.preTokens,
        postTokens: ev.postTokens ?? prev?.postTokens,
      };
      if (r.compact.state === 'running') r.activity = '会話を圧縮しています…';
      else if (!prev || prev.state === 'running') r.activity = r.compact.state === 'done' ? '会話を圧縮しました' : '会話を圧縮できませんでした';
      break;
    }
    case 'tool':
      r.activity = oneLine(`${ev.name} ${ev.summary}`);
      break;
    case 'message':
      if (ev.role === 'assistant') r.activity = oneLine(ev.text);
      // 最初の指示なしで始めたセッションは、最初のユーザー発言を名前にする
      else {
        r.started = true;
        // ユーザーが次に送ったら、前の圧縮の印は外す（圧縮中のものは残す）
        if (rec.compact && rec.compact.state !== 'running') r.compact = undefined;
        if (rec.title === DEFAULT_TITLE && rec.titlePending !== false) r.title = titleFromPrompt(ev.text);
      }
      break;
    case 'error':
      r.lastError = ev.message;
      break;
    default:
      break;
  }
  return r;
}

/**
 * 巻き戻し（rewound）を反映したイベント列。巻き戻した発言から rewound までのイベントと、rewound 自体を除く。
 * フォークで会話を写すときに使う（Web の表示は transcript.ts が同じ規則で組み立てる）。
 */
export function effectiveEvents<T extends SessionEvent>(events: T[]): T[] {
  const out: T[] = [];
  const userPos = new Map<string, number>();
  for (const ev of events) {
    if (ev.type === 'rewound') {
      const p = userPos.get(ev.messageId);
      if (p === undefined) continue;
      out.length = p;
      for (const [id, i] of userPos) if (i >= p) userPos.delete(id);
      continue;
    }
    if (ev.type === 'message' && ev.role === 'user') userPos.set(ev.messageId, out.length);
    out.push(ev);
  }
  return out;
}

/** 何も書き込まれていない（空の）セッションか */
export function isEmptySession(rec: Pick<SessionRecord, 'started'>): boolean {
  return !rec.started;
}

/** 保存済みの記録を今の形にそろえる（started が無い古い記録は、名前が既定のままなら空とみなす） */
export function normalizeRecord(rec: SessionRecord): SessionRecord {
  if (typeof rec.started === 'boolean') return rec;
  return { ...rec, started: rec.title !== DEFAULT_TITLE };
}

/** 未読か: ターンが終わってまだ読んでいない（idle のとき）か、ユーザーが「未読にする」で印を付けた */
export function isUnread(rec: Pick<SessionRecord, 'status' | 'turnEndSeq' | 'readSeq' | 'markedUnread'>): boolean {
  return Boolean(rec.markedUnread) || (rec.status === 'idle' && rec.turnEndSeq > rec.readSeq);
}

export function rankOf(rec: SessionRecord): Rank {
  if (rec.status === 'waiting_approval') return 1;
  // 「あとで返信」の印があるものは、許可待ち以外は「あとで」にまとめる（AI の返答が届いても上に戻さない）
  if (rec.laterSince) return 5;
  switch (rec.status) {
    case 'waiting_input':
      return 2;
    case 'idle':
      return isUnread(rec) ? 3 : 6;
    case 'running':
    case 'starting':
      return 4;
    default:
      // 停止・エラーでも、「未読にする」で印を付けたものは未読に入れる
      return isUnread(rec) ? 3 : 6;
  }
}

/**
 * 並べ替えの比較関数。
 * ピン止めしたものを先に出す。ピン止めの中と残りの中では、それぞれ順位の小さい順。同じ順位の中では待ちが長い順（statusSince の古い順）。
 * ただし 5（あとで返信）は印を付けた順、6（アイドル・停止）は「待ち」ではないので最近動いた順にする。
 */
export function compareRecords(a: SessionRecord, b: SessionRecord): number {
  if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra !== rb) return ra - rb;
  if (ra === 5) return (a.laterSince ?? '').localeCompare(b.laterSince ?? '') || a.id.localeCompare(b.id);
  if (ra === 6) return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  return a.statusSince.localeCompare(b.statusSince) || a.id.localeCompare(b.id);
}

export function sortRecords(list: SessionRecord[]): SessionRecord[] {
  return [...list].sort(compareRecords);
}

/** 既読にする。seq を省略すると最新まで読んだことにする。「未読にする」の印も外す。 */
export function markRead(rec: SessionRecord, seq?: number): SessionRecord {
  const target = Math.min(seq ?? rec.lastSeq, rec.lastSeq);
  if (target <= rec.readSeq && !rec.markedUnread) return rec;
  return { ...rec, readSeq: Math.max(rec.readSeq, target), markedUnread: false };
}

/** 「未読にする」の印を付ける（開いて既読にするまで、一覧で未読として扱う）。「あとで返信」の印は外す */
export function markUnread(rec: SessionRecord): SessionRecord {
  if (rec.markedUnread && !rec.laterSince) return rec;
  return { ...clearLater(rec), markedUnread: true };
}

/** 「あとで返信」の印を付ける（既読にもする）。付いていれば時刻は変えない */
export function markLater(rec: SessionRecord, now = new Date().toISOString()): SessionRecord {
  const read = markRead(rec);
  return read.laterSince ? read : { ...read, laterSince: now };
}

/** 「あとで返信」の印を外す */
export function clearLater(rec: SessionRecord): SessionRecord {
  if (!rec.laterSince) return rec;
  const { laterSince: _, ...rest } = rec;
  return rest;
}

/**
 * Hub の起動時に、前回の Hub で動いていたセッションを整える。
 * 子プロセスは Hub と一緒に終わっているので、作業中だったものは stopped にする。
 * idle のものはそのまま（次の送信で resume_token から再開する）。
 * 状態を変えた場合は、記録すべき status イベント（seq/at なし）と、Hub が落ち着いたら自動で再開するか（autoResume）を返す。
 * 自動で再開するのは、AI が作業していた（running）ものだけ。人が中断を押したもの・人の返答を待っていたもの・
 * 起動の途中だったもの・ターンを終えずに AUTO_RESUME_MAX 回再開したものは再開しない。
 */
export function recoverAfterRestart(rec: SessionRecord): { status: SessionStatus; reason: string; autoResume: boolean } | null {
  // 予期しない終了や手動の再起動では、返答待ちのまま CLI が止まることがある。
  // CLI が待っていた問い・承認は CLI と一緒に消えるので、続け方を理由に書く
  if (rec.status === 'waiting_input' || rec.status === 'waiting_approval') {
    const what = rec.status === 'waiting_input' ? '問い' : '承認の要求';
    return { status: 'stopped', reason: `Hub の再起動で中断されました。答えを待っていた${what}は取り消されたので、続けるには返信してください`, autoResume: false };
  }
  if (rec.status === 'running' && !rec.interruptRequested && !rec.archived) {
    if ((rec.autoResumeCount ?? 0) >= AUTO_RESUME_MAX) {
      return { status: 'stopped', reason: `Hub の再起動で中断されました。自動での再開が ${AUTO_RESUME_MAX} 回続いたので、自動では再開しません。続けるには返信してください`, autoResume: false };
    }
    return { status: 'stopped', reason: 'Hub の再起動で中断されました。Hub が落ち着いたら自動で再開します', autoResume: true };
  }
  if (ACTIVE.includes(rec.status)) {
    return { status: 'stopped', reason: 'Hub の再起動で中断されました', autoResume: false };
  }
  // 前の Hub で自動で再開する前に、また再起動したもの（印が残っている stopped）は、印のまま次の Hub で再開する
  return null;
}

export function toSummary(rec: SessionRecord, extra: { machine: string; live: boolean }): SessionSummary {
  return {
    id: rec.id,
    agent: rec.agent,
    title: rec.title,
    cwd: rec.cwd,
    folderName: rec.folderName,
    machine: extra.machine,
    model: rec.model,
    effort: rec.effort,
    resolvedModel: rec.resolvedModel,
    resolvedEffort: rec.resolvedEffort,
    permissionMode: rec.permissionMode,
    status: rec.status,
    statusReason: rec.statusReason,
    statusSince: rec.statusSince,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    lastSeq: rec.lastSeq,
    readSeq: rec.readSeq,
    unread: isUnread(rec),
    markedUnread: Boolean(rec.markedUnread),
    pinned: Boolean(rec.pinned),
    ...(rec.job ? { job: rec.job } : {}),
    ...(rec.scopeDismissed ? { scopeDismissed: rec.scopeDismissed } : {}),
    ...(rec.muteUntil ? { muteUntil: rec.muteUntil } : {}),
    laterSince: rec.laterSince,
    rank: rankOf(rec),
    resumable: Boolean(rec.resumeToken) && !(rec.agent.startsWith('acp-') && rec.resumeToken === 'acp:no-load'),
    live: extra.live,
    archived: rec.archived,
    empty: isEmptySession(rec),
    parentSessionId: rec.parentSessionId,
    context: rec.context,
    compact: rec.compact,
    overview: rec.overview,
    activity: rec.activity,
    lastError: rec.lastError,
    pendingApprovals: rec.pendingApprovals,
    pendingQuestions: rec.pendingQuestions,
  };
}

/** セッション名の既定値: 最初の指示の1行目 */
export const DEFAULT_TITLE = '新しいセッション';

export function titleFromPrompt(prompt: string | undefined): string {
  const t = oneLine(prompt ?? '', 40);
  return t || DEFAULT_TITLE;
}
