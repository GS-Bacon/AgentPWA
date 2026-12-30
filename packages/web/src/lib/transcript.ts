// イベント列から、会話の表示用の項目を組み立てる。
import { progressMessageIds, type ApprovalDecision, type AttachmentInfo, type DriverEvent, type PeerSession, type PermissionMode, type SessionEvent, type SessionStatus } from '@agentpwa/shared';
import { MODE_LABEL } from './format.ts';
import { EFFORT_LABEL } from './models.ts';

type ApprovalEv = Extract<DriverEvent, { type: 'approval_request' }>;
type QuestionEv = Extract<DriverEvent, { type: 'question' }>;

export interface ToolItem {
  detailSeq?: number;
  toolId: string;
  name: string;
  summary: string;
  /** 対象ファイルのパス（ファイルビュワーで開く） */
  paths?: string[];
  state: 'running' | 'done' | 'failed';
  output?: string;
}

type WorkEntry =
  | { kind: 'assistant'; key: string; text: string; streaming: boolean }
  | { kind: 'tools'; key: string; tools: ToolItem[] };

export type Item =
  | { kind: 'peer_sent'; key: string; to: PeerSession; text: string; at: string }
  | {
      kind: 'user';
      key: string;
      text: string;
      attachments?: AttachmentInfo[];
      messageId: string;
      /** 送った時刻 */
      at: string;
      /** ここまで巻き戻せる・ここからフォークできる（v11） */
      rewindable: boolean;
    }
  | WorkEntry
  | { kind: 'work'; key: string; entries: WorkEntry[]; done: number; failed: number; previewText?: string; previewTool?: ToolItem }
  | { kind: 'approval'; key: string; req: ApprovalEv; at: string; decision?: ApprovalDecision }
  | { kind: 'question'; key: string; req: QuestionEv; at: string; resolved: boolean }
  /** サブエージェントを起動した行（中身はサブペインに出す。状態は SubagentInfo を見る） */
  | { kind: 'subagent'; key: string; toolId: string }
  /** 会話の圧縮（自動の圧縮・/compact）の区切り。at は圧縮が始まった時刻 */
  | {
      kind: 'compact';
      key: string;
      compactId: string;
      state: 'running' | 'done' | 'failed';
      at: string;
      trigger?: 'auto' | 'manual';
      preTokens?: number;
      postTokens?: number;
      summary?: string;
      error?: string;
    }
  | { kind: 'note'; key: string; text: string }
  | { kind: 'error'; key: string; text: string };

type SubagentEv = Extract<DriverEvent, { type: 'subagent' }>;

/** 許可・回答待ちから戻ったときも、今回の作業で最初に実行中になった時刻から数える。 */
export function workStartedAt(events: readonly SessionEvent[], statusSince: string): string {
  let start = statusSince;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== 'status') continue;
    if (ev.status === 'idle' || ev.status === 'error' || ev.status === 'stopped' || ev.status === 'starting') break;
    if (ev.status === 'running' && ev.at < start) start = ev.at;
  }
  return start;
}

/** 途中経過や中断の注記、次の発言の手前にある古い回答へは飛ばない。 */
export function latestAnswerKey(items: readonly Item[], status: SessionStatus): string | undefined {
  const last = items.at(-1);
  return status === 'idle' && last?.kind === 'assistant' && !last.streaming && last.text.trim() ? last.key : undefined;
}

export interface SubagentInfo {
  toolId: string;
  agentType?: string;
  description: string;
  prompt?: string;
  state: SubagentEv['state'];
  progress?: string;
  result?: string;
  /** サブエージェントの中の会話とツール */
  items: Item[];
  /** サブエージェントが使ったツールの toolId（許可要求がどのサブエージェントのものか調べるのに使う） */
  toolIds: Set<string>;
}

/** イベントが属するサブエージェント（起動したツールの toolId）。本流のものは undefined */
function parentOf(ev: SessionEvent): string | undefined {
  return ev.type === 'message' || ev.type === 'message_delta' || ev.type === 'tool' ? ev.parentToolId : undefined;
}

/** サブエージェントごとに、状態と中身をまとめる（起動した順） */
export function buildSubagents(events: SessionEvent[]): SubagentInfo[] {
  const subs = new Map<string, SubagentInfo>();
  const childEvents = new Map<string, SessionEvent[]>();
  for (const ev of events) {
    if (ev.type === 'subagent') {
      const prev = subs.get(ev.toolId);
      subs.set(ev.toolId, {
        toolId: ev.toolId,
        agentType: ev.agentType ?? prev?.agentType,
        description: ev.description || prev?.description || '',
        prompt: ev.prompt ?? prev?.prompt,
        state: ev.state,
        progress: ev.progress,
        result: ev.result ?? prev?.result,
        items: [],
        toolIds: prev?.toolIds ?? new Set(),
      });
      continue;
    }
    const parent = parentOf(ev);
    if (!parent) continue;
    const list = childEvents.get(parent) ?? [];
    list.push(ev);
    childEvents.set(parent, list);
  }
  const ids = new Set(subs.keys());
  for (const [toolId, list] of childEvents) {
    const s = subs.get(toolId);
    if (!s) continue;
    s.items = buildItems(list, { inner: true, subagentIds: ids });
    for (const ev of list) if (ev.type === 'tool') s.toolIds.add(ev.toolId);
  }
  return [...subs.values()];
}

/**
 * 本流の会話の項目を組み立てる。サブエージェントの中のイベント（parentToolId 付き）は除き、
 * サブエージェントを起動したツールは 'subagent' の行にする。
 * inner のときは、サブエージェントの中身として組み立てる（parentToolId で除かない。
 * サブエージェントの中から起動したサブエージェントは、subagentIds で渡す）。
 */
export function buildItems(events: SessionEvent[], opts: { inner?: boolean; subagentIds?: Set<string>; foldWork?: { running: boolean } } = {}): Item[] {
  const inner = opts.inner ?? false;
  const subagentIds = opts.subagentIds ?? new Set<string>();
  if (!opts.subagentIds) for (const ev of events) if (ev.type === 'subagent') subagentIds.add(ev.toolId);
  const items: Item[] = [];
  const msgIndex = new Map<string, number>();
  const toolIndex = new Map<string, { item: number; tool: number }>();
  const approvalIndex = new Map<string, number>();
  const questionIndex = new Map<string, number>();
  const compactIndex = new Map<string, number>();
  let mode: PermissionMode | undefined;
  /** 直前のモデルとエフォート（'model|effort'） */
  let model: string | undefined;

  const subagentShown = new Set<string>();
  /** ユーザーの発言の messageId → items の位置（巻き戻しで使う） */
  const userIndex = new Map<string, number>();

  for (const ev of events) {
    if (!inner && parentOf(ev)) continue;
    switch (ev.type) {
      case 'peer_sent':
        items.push({ kind: 'peer_sent', key: `sent${ev.seq}`, to: ev.to, text: ev.text, at: ev.at });
        break;
      case 'message': {
        if (ev.role === 'user') {
          userIndex.set(ev.messageId, items.length);
          items.push({ kind: 'user', key: `u${ev.seq}`, text: ev.text, attachments: ev.attachments, messageId: ev.messageId, at: ev.at, rewindable: ev.rewindable === true });
          break;
        }
        const i = msgIndex.get(ev.messageId);
        if (i !== undefined) items[i] = { kind: 'assistant', key: (items[i] as { key: string }).key, text: ev.text, streaming: false };
        else {
          msgIndex.set(ev.messageId, items.length);
          items.push({ kind: 'assistant', key: `a${ev.seq}`, text: ev.text, streaming: false });
        }
        break;
      }
      case 'message_delta': {
        const i = msgIndex.get(ev.messageId);
        if (i !== undefined) {
          const it = items[i] as Extract<Item, { kind: 'assistant' }>;
          items[i] = { ...it, text: it.text + ev.text };
        } else {
          msgIndex.set(ev.messageId, items.length);
          items.push({ kind: 'assistant', key: `a${ev.seq}`, text: ev.text, streaming: true });
        }
        break;
      }
      case 'tool': {
        if (subagentIds.has(ev.toolId)) {
          if (!subagentShown.has(ev.toolId)) {
            subagentShown.add(ev.toolId);
            items.push({ kind: 'subagent', key: `s${ev.seq}`, toolId: ev.toolId });
          }
          break;
        }
        const tool: ToolItem = { detailSeq: 'deferred' in ev && ev.deferred ? ev.seq : undefined, toolId: ev.toolId, name: ev.name, summary: ev.summary, paths: ev.paths, state: ev.state, output: ev.output };
        const pos = toolIndex.get(ev.toolId);
        if (pos) {
          const it = items[pos.item] as Extract<Item, { kind: 'tools' }>;
          // ここでは新しい配列を組み立て中。完成後の項目や前回の描画結果には触れない。
          const tools = it.tools;
          tools[pos.tool] = { ...tools[pos.tool], ...tool, paths: tool.paths ?? tools[pos.tool].paths, output: tool.output ?? tools[pos.tool].output };
          break;
        }
        const last = items[items.length - 1];
        if (last?.kind === 'tools') {
          toolIndex.set(ev.toolId, { item: items.length - 1, tool: last.tools.length });
          last.tools.push(tool);
        } else {
          toolIndex.set(ev.toolId, { item: items.length, tool: 0 });
          items.push({ kind: 'tools', key: `t${ev.seq}`, tools: [tool] });
        }
        break;
      }
      case 'approval_request': {
        const { sessionId: _s, seq: _q, at, ...req } = ev;
        approvalIndex.set(ev.requestId, items.length);
        items.push({ kind: 'approval', key: `p${ev.seq}`, req: req as ApprovalEv, at });
        break;
      }
      case 'approval_resolved': {
        const i = approvalIndex.get(ev.requestId);
        if (i !== undefined) items[i] = { ...(items[i] as Extract<Item, { kind: 'approval' }>), decision: ev.decision };
        break;
      }
      case 'question': {
        const { sessionId: _s, seq: _q, at, ...req } = ev;
        questionIndex.set(ev.requestId, items.length);
        items.push({ kind: 'question', key: `q${ev.seq}`, req: req as QuestionEv, at, resolved: false });
        break;
      }
      case 'question_resolved': {
        const i = questionIndex.get(ev.requestId);
        if (i !== undefined) items[i] = { ...(items[i] as Extract<Item, { kind: 'question' }>), resolved: true };
        break;
      }
      case 'rewound': {
        // 巻き戻した発言から後を消す（エージェントの文脈からも外れている）
        // （rewoundEvents を通したイベント列では、すでに消えている）
        const p = userIndex.get(ev.messageId);
        if (p !== undefined) {
          items.length = p;
          for (const m of [msgIndex, approvalIndex, questionIndex, userIndex, compactIndex]) for (const [k, i] of m) if (i >= p) m.delete(k);
          for (const [k, pos] of toolIndex) if (pos.item >= p) toolIndex.delete(k);
        }
        items.push({ kind: 'note', key: `r${ev.seq}`, text: 'ここまで巻き戻しました' });
        break;
      }
      case 'compact': {
        const i = compactIndex.get(ev.compactId);
        const prev = i !== undefined ? (items[i] as Extract<Item, { kind: 'compact' }>) : undefined;
        const next: Extract<Item, { kind: 'compact' }> = {
          kind: 'compact',
          key: prev?.key ?? `c${ev.seq}`,
          compactId: ev.compactId,
          // 終わった後に running へは戻さない
          state: prev && prev.state !== 'running' && ev.state === 'running' ? prev.state : ev.state,
          at: prev?.at ?? ev.at,
          trigger: ev.trigger ?? prev?.trigger,
          preTokens: ev.preTokens ?? prev?.preTokens,
          postTokens: ev.postTokens ?? prev?.postTokens,
          summary: ev.summary ?? prev?.summary,
          error: ev.error ?? prev?.error,
        };
        if (i !== undefined) items[i] = next;
        else {
          compactIndex.set(ev.compactId, items.length);
          items.push(next);
        }
        break;
      }
      case 'status':
        // 圧縮中のままプロセスが止まったもの（Hub の再起動など）は、途中で終わったことにする
        if (ev.status === 'stopped' || ev.status === 'error') {
          for (const i of compactIndex.values()) {
            const it = items[i];
            if (it?.kind === 'compact' && it.state === 'running') items[i] = { ...it, state: 'failed', error: it.error ?? '圧縮の途中で終わりました' };
          }
        }
        if (ev.reason) items.push({ kind: 'note', key: `n${ev.seq}`, text: ev.reason });
        else if (ev.status === 'stopped') items.push({ kind: 'note', key: `n${ev.seq}`, text: 'セッションを停止しました' });
        break;
      case 'error':
        items.push({ kind: 'error', key: `e${ev.seq}`, text: ev.message });
        break;
      case 'permission_mode':
        // 起動・再開のたびに同じモードが届くので、変わったときだけ出す
        if (mode !== undefined && ev.mode !== mode) items.push({ kind: 'note', key: `m${ev.seq}`, text: `権限モードを「${MODE_LABEL[ev.mode]}」にしました` });
        mode = ev.mode;
        break;
      case 'model': {
        // こちらも起動・再開のたびに届くので、変わったときだけ出す
        const next = `${ev.model ?? ''}|${ev.effort ?? ''}`;
        if (model !== undefined && next !== model) {
          const parts: string[] = [];
          const [prevModel, prevEffort] = model.split('|');
          if ((ev.model ?? '') !== prevModel) parts.push(`モデルを「${ev.model ?? '既定'}」`);
          if ((ev.effort ?? '') !== prevEffort) parts.push(`エフォートを「${ev.effort ? EFFORT_LABEL[ev.effort] : '既定'}」`);
          items.push({ kind: 'note', key: `md${ev.seq}`, text: `${parts.join('、')}にしました` });
        }
        model = next;
        break;
      }
      default:
        break;
    }
  }
  if (!opts.foldWork || inner) return items;
  // 発話・ツールの上書きがすべて済んでからまとめる。承認や質問、回答は必ず外に残す。
  const progress = new Set<number>();
  for (const id of progressMessageIds(events, opts.foldWork.running)) {
    const i = msgIndex.get(id);
    if (i !== undefined) progress.add(i);
  }
  const rows: Item[] = [];
  // 質問などで詳細が分かれても、直近の依頼の経過とツールをそれぞれ最新の1件だけ元の位置に残す。
  type Work = Extract<Item, { kind: 'work' }>;
  let latestText: { row: Work; text: string } | undefined;
  let latestTool: { row: Work; tool: ToolItem } | undefined;
  for (const [i, item] of items.entries()) {
    if (item.kind !== 'tools' && !(item.kind === 'assistant' && progress.has(i))) {
      if (item.kind === 'user') latestText = latestTool = undefined;
      // 許可済みの行は画面にも出ないので、詳細を分断しない。
      if (item.kind !== 'approval' || item.decision !== 'allow') rows.push(item);
      continue;
    }
    const previous = rows.at(-1);
    const work: Work = previous?.kind === 'work'
      ? previous : { kind: 'work', key: 'w' + item.key, entries: [], done: 0, failed: 0 };
    if (previous !== work) rows.push(work);
    work.entries.push(item);
    if (item.kind === 'tools') {
      for (const tool of item.tools) {
        if (tool.state === 'done') work.done++;
        if (tool.state === 'failed') work.failed++;
      }
      latestTool = { row: work, tool: item.tools[item.tools.length - 1] };
    } else if (item.text.trim()) latestText = { row: work, text: item.text };
  }
  if (latestText) latestText.row.previewText = latestText.text;
  if (latestTool) latestTool.row.previewTool = latestTool.tool;
  return rows;
}

/**
 * 組み立て直した項目のうち、前と中身が同じもの（key が同じで値も同じ）は前のオブジェクトを使う。
 * 返答の断片が届くたびに buildItems で全部を作り直しても、変わっていない行は React.memo で描き直さずに済む。
 */
export function reuseItems(prev: readonly Item[] | undefined, next: Item[]): Item[] {
  if (!prev || prev.length === 0) return next;
  const byKey = new Map<string, Item>();
  for (const it of prev) byKey.set(it.key, it);
  let changed = prev.length !== next.length;
  const out = next.map((it, i) => {
    const p = byKey.get(it.key);
    const keep = p !== undefined && sameValue(p, it, 6);
    if (!keep || prev[i] !== p) changed = true;
    return keep ? p : it;
  });
  // 何も変わっていなければ、配列も前のものを返す
  return changed ? out : (prev as Item[]);
}

/** 値として同じか（depth 段までのオブジェクト・配列をたどる） */
function sameValue(a: unknown, b: unknown, depth: number): boolean {
  if (a === b) return true;
  if (depth === 0 || typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i], depth - 1)) return false;
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth - 1)) return false;
  return true;
}

/**
 * 巻き戻し（rewound）を反映したイベント列（v11）。巻き戻した発言から rewound の直前までを除き、rewound は
 * その発言のあった位置に残す（「ここまで巻き戻しました」の表示に使う）。サブエージェントの一覧なども、これを使って数える。
 */
export function rewoundEvents(events: SessionEvent[]): SessionEvent[] {
  if (!events.some((e) => e.type === 'rewound')) return events;
  const out: SessionEvent[] = [];
  const userPos = new Map<string, number>();
  for (const ev of events) {
    if (ev.type === 'rewound') {
      const p = userPos.get(ev.messageId);
      if (p !== undefined) {
        out.length = p;
        for (const [id, i] of userPos) if (i >= p) userPos.delete(id);
      } else if (events[0].seq > 1) {
        // 巻き戻し先がまだ読み込んでいないページにある場合、ここまでの表示分はすべて対象。
        out.length = 0;
        userPos.clear();
      }
    } else if (ev.type === 'message' && ev.role === 'user') {
      userPos.set(ev.messageId, out.length);
    }
    out.push(ev);
  }
  return out;
}

export interface TranscriptSnapshot {
  events: SessionEvent[];
  running: boolean;
  items: Item[];
  subs: SubagentInfo[];
  tailKey?: string;
  rewound: boolean;
}

/** 同じ発話の続きだけなら、折りたたみ位置を保ったまま末尾だけを更新できる。 */
function appendText(prev: TranscriptSnapshot, extra: SessionEvent[]): Item[] | undefined {
  const last = prev.events.at(-1);
  if (!prev.tailKey || last?.type !== 'message_delta' || last.parentToolId) return;
  let text = '';
  for (const ev of extra) {
    if (ev.type !== 'message_delta' || ev.parentToolId || ev.messageId !== last.messageId || ev.phase !== last.phase) return;
    text += ev.text;
  }
  const row = prev.items.at(-1);
  const entry = row?.kind === 'work' ? row.entries.at(-1) : row;
  if (!row || entry?.kind !== 'assistant' || !entry.streaming || entry.key !== prev.tailKey) return;
  const updated = { ...entry, text: entry.text + text };
  const items = prev.items.slice(0, -1);
  if (row.kind === 'work') {
    // 空白だけの経過が初めて表示対象になる場合、以前の行のプレビューも変わり得る。
    if (!entry.text.trim()) return;
    items.push({ ...row, entries: [...row.entries.slice(0, -1), updated], previewText: updated.text });
  } else items.push(updated);
  return items;
}

/** ストアは末尾への追記、過去ページの前置、または全置換。境界が同じ追記だけを差分処理する。 */
export function transcriptSnapshot(raw: SessionEvent[], running: boolean, prev?: TranscriptSnapshot): TranscriptSnapshot {
  const length = prev?.events.length ?? 0;
  if (prev && length && prev.running === running && raw.length > length &&
      prev.events[0] === raw[0] && prev.events[length - 1] === raw[length - 1] && !prev.rewound) {
    const extra = raw.slice(length);
    const items = extra.every(e => e.type === 'context' || e.type === 'usage') ? prev.items : appendText(prev, extra);
    if (items) {
      return { ...prev, events: raw, items };
    }
  }
  const events = rewoundEvents(raw);
  const items = reuseItems(prev?.items, buildItems(events, { foldWork: { running } }));
  const last = events.at(-1);
  let tailKey: string | undefined;
  if (last?.type === 'message_delta' && !last.parentToolId) {
    let i = events.length - 1;
    while (i > 0) {
      const before = events[i - 1];
      if (before.type !== 'message_delta' || before.messageId !== last.messageId || before.parentToolId) break;
      i--;
    }
    tailKey = 'a' + events[i].seq;
  }
  return { events, running, items, subs: buildSubagents(events), tailKey, rewound: events !== raw };
}

/** unified diff を行ごとの種類に分ける */
export function diffLines(diff: string): { cls: string; text: string }[] {
  return diff.split('\n').map((text) => ({
    cls: text.startsWith('@@') ? 'l-hunk' : text.startsWith('+') && !text.startsWith('+++') ? 'l-add' : text.startsWith('-') && !text.startsWith('---') ? 'l-del' : '',
    text,
  }));
}
