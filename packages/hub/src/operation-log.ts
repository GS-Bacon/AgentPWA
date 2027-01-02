// 委任した操作を、依頼元の会話のツールログ1行にまとめて表示する。
// Driver は操作の成否を知らない（応答があれば完了として送る）ので、Hub が結果をツールイベントに反映する。
import type { Delegation } from './api.ts';
import type { DriverEvent, SessionEventData } from '@agentpwa/shared';

type ToolEvent = Extract<DriverEvent, { type: 'tool' }>;
type Status = Delegation['status'];
/** 行に結び付けた操作。1つのコマンドから複数の操作を依頼できる */
export interface LoggedOperation { id?: string; label: string; status: Status; detail?: string }
export interface ToolLine { ev: ToolEvent; ops: LoggedOperation[]; shown?: string }
/** セッション ID → ツール ID → 行。世代の切り替えでそのまま引き継ぐので、値だけを持つ */
export type ToolLines = Map<string, Map<string, ToolLine>>;

const NATIVE = 'agentpwa_operation';
const SHELL = new Set(['Bash', 'PowerShell', 'commandExecution', 'exec_command']);
export const OPERATION_TOOL = 'AgentPWA';

const waiting: Partial<Record<Status, string>> = {
  pending: '権限の確認待ち', queued: '作業終了後に反映予定', ready: '対象端末の接続待ち',
};
const bad: Partial<Record<Status, string>> = {
  failed: '失敗', conflict: '競合', denied: '拒否', canceled: '取消', expired: '期限切れ', unconfirmed: '結果未確認',
};
const settled = (op: LoggedOperation) => op.status === 'applied' || !!bad[op.status];

function describe({ label, status, detail }: LoggedOperation): string {
  const note = bad[status] ? bad[status] + (detail ? ': ' + detail : '') : waiting[status];
  return note ? label + ' — ' + note : label;
}

function render({ ev, ops }: ToolLine): ToolEvent {
  if (!ops.length) return ev;
  const summary = ops.map(describe).join(' / ');
  const failed = ops.some(op => bad[op.status]);
  return {
    ...ev,
    name: OPERATION_TOOL,
    summary,
    state: ev.state === 'done' && failed ? 'failed' : ev.state,
    // 狭い画面では要約が途切れるので、出力の無い失敗も展開して理由を読めるようにする
    ...(failed && !ev.output && { output: summary }),
    // シェルから依頼したときは、実行したコマンドを展開した中で確かめられるようにする
    ...(SHELL.has(ev.name) && { output: [ev.summary, ev.output].filter(Boolean).join('\n\n') }),
  };
}

const key = (ev: ToolEvent) => JSON.stringify([ev.state, ev.summary]);

/** Driver のイベントを記録する前に通す。操作に結び付いたツールだけを書き換える */
export function logToolEvent(lines: ToolLines, id: string, ev: DriverEvent): DriverEvent {
  // 巻き戻した行や、止まったセッションの終わらない行を後から書き足さない
  if (ev.type === 'rewound') lines.delete(id);
  if (ev.type === 'status' && (ev.status === 'stopped' || ev.status === 'error')) {
    for (const [toolId, line] of lines.get(id) ?? []) if (line.ev.state === 'running') lines.get(id)!.delete(toolId);
  }
  if (ev.type !== 'tool' || (ev.name !== NATIVE && !SHELL.has(ev.name))) return ev;
  const own = lines.get(id) ?? new Map<string, ToolLine>();
  lines.set(id, own);
  const line = own.get(ev.toolId) ?? { ev, ops: [] };
  line.ev = { ...ev, output: ev.output ?? line.ev.output };
  if (ev.state !== 'running' && line.ops.every(settled)) own.delete(ev.toolId);
  else own.set(ev.toolId, line);
  if (!own.size) lines.delete(id);
  if (!line.ops.length) return ev;
  const next = render(line);
  line.shown = key(next);
  return next;
}

/**
 * 受け付けた操作を、実行中のツールの行に結び付ける。呼び出しの ID は Hub に渡らないため、
 * まだ結び付いていない行のうち古いものを選ぶ。シェルは候補を1つに絞れないときは結び付けない。
 */
export function bindOperation(lines: ToolLines, id: string, native: boolean, op: LoggedOperation): void {
  const running = [...lines.get(id)?.values() ?? []].filter(l => l.ev.state === 'running' && (l.ev.name === NATIVE) === native);
  const named = running.filter(l => l.ev.summary.includes('/api/delegations'));
  const line = native ? running.find(l => !l.ops.length)
    : named.find(l => !l.ops.length) ?? named.at(-1) ?? (running.length === 1 ? running[0] : undefined);
  line?.ops.push(op);
}

/** 操作の状態を、結び付けた行（結果の確認を含む）に写す */
export function updateOperation(lines: ToolLines, { id, sessionId, label, status, detail }: Delegation): void {
  for (const { ops } of lines.get(sessionId)?.values() ?? []) {
    for (const op of ops) if (op.id === id) Object.assign(op, { label, status, detail });
  }
}

/** 表示が変わった行のイベントを返す。ツールの終了後に結果が決まった操作も、同じ行を更新する */
export function changedLines(lines: ToolLines, id: string): SessionEventData[] {
  const own = lines.get(id);
  if (!own) return [];
  const out: SessionEventData[] = [];
  for (const [toolId, line] of own) {
    if (!line.ops.length) continue;
    const next = render(line);
    if (key(next) !== line.shown) {
      line.shown = key(next);
      out.push(next);
    }
    if (line.ev.state !== 'running' && line.ops.every(settled)) own.delete(toolId);
  }
  if (!own.size) lines.delete(id);
  return out;
}
