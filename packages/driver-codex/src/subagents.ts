import type { DriverEvent } from '@agentpwa/shared';
import { toolEvent } from './mapping.ts';
import type { Wire } from './rpc.ts';

type Agent = { toolId: string; description: string; state: 'running' | 'done' | 'failed' | 'stopped';
  agentType?: string; prompt?: string; result?: string; progress?: string; parentToolId?: string };

/** 子の依頼ごとに表示を分ける。同じ表示の終了状態は巻き戻さない。 */
export class Subagents {
  private agents = new Map<string, Agent>();
  private observations = new Map<string, string>();
  private turns = new Map<string, Agent>();
  private completedTurns = new Set<string>();
  private completedItems = new Set<string>();
  private liveThreads = new Set<string>();
  private liveTargets = new Set<string>();
  private messages = new Map<string, { messageId: string; text: string; parentToolId: string }>();
  constructor(private emit: (event: DriverEvent) => void, private subscribe: (threadId: string) => void) {}

  has(threadId: string) { return this.agents.has(threadId); }
  get running() { return [...this.agents.values()].some((agent) => agent.state === 'running'); }

  private publish(agent: Agent) {
    const { parentToolId, ...event } = agent;
    this.emit({ type: 'subagent', ...event });
    this.emit({ type: 'tool', toolId: agent.toolId, name: agent.agentType ?? 'subagent', summary: agent.description,
      ...(parentToolId ? { parentToolId } : {}),
      state: agent.state === 'running' ? 'running' : agent.state === 'failed' || agent.state === 'stopped' ? 'failed' : 'done' });
  }

  private update(threadId: string, patch: Partial<Omit<Agent, 'toolId'>>, launchId?: string) {
    const old = this.agents.get(threadId);
    const fresh = !!old && old.state !== 'running' && !!launchId;
    if (fresh) this.flush(old.toolId);
    const next: Agent = { toolId: fresh ? `subagent:${threadId}:${launchId}` : `subagent:${threadId}`,
      description: 'サブエージェント', state: 'running',
      ...(fresh ? { agentType: old.agentType, parentToolId: old.parentToolId } : old), ...patch };
    if (old && !fresh && old.state !== 'running') next.state = old.state;
    if (next.state !== 'running') {
      next.progress = undefined;
      this.flush(next.toolId);
    }
    if (old && Object.keys(next).every((key) => next[key as keyof Agent] === old[key as keyof Agent])) return old;
    // 同じ依頼を参照する turn は、進捗を更新しても同じオブジェクトを参照する。
    const agent = old && !fresh ? Object.assign(old, next) : next;
    this.agents.set(threadId, agent);
    this.publish(agent);
    if (!old) this.subscribe(threadId);
    return agent;
  }

  /** 親の起動・待機・追加依頼と、子スレッドを対応付ける。 */
  observe(method: string, params: Wire, rootThreadId: string | undefined, history = false) {
    if (method === 'thread/started') {
      const thread = params.thread;
      if (thread?.id !== rootThreadId && thread?.parentThreadId &&
        (thread.parentThreadId === rootThreadId || this.has(thread.parentThreadId))) {
        if (!history) this.liveTargets.add(thread.id);
        this.update(thread.id, { agentType: thread.agentRole ?? undefined,
          parentToolId: this.agents.get(thread.parentThreadId)?.toolId,
          description: thread.name || thread.agentNickname || thread.preview || 'サブエージェント' });
      }
    }
    if (!['item/started', 'item/completed'].includes(method)) return;
    if (!rootThreadId || params.threadId !== rootThreadId && !this.has(params.threadId)) return;
    const item = params.item;
    const parentToolId = this.agents.get(params.threadId)?.toolId;
    const apply = (threadId: string, patch: Partial<Agent>, launch: boolean) => {
      if (typeof threadId !== 'string' || !threadId || threadId === rootThreadId || threadId === params.threadId) return;
      // 購読の間に届いた新しい通知を、取得中だった履歴で上書きしない。
      if (history && this.liveTargets.has(threadId)) return;
      if (!history) this.liveTargets.add(threadId);
      const key = JSON.stringify([params.threadId, item.id, threadId]);
      const old = this.agents.get(threadId);
      const previous = this.observations.get(key);
      if (previous && previous !== old?.toolId) return;
      const first = launch && !previous;
      const agent = this.update(threadId, { parentToolId: old ? old.parentToolId : parentToolId, ...patch }, first ? item.id : undefined);
      this.observations.set(key, agent.toolId);
    };
    if (item?.type === 'subAgentActivity') {
      const patch: Partial<Agent> = {};
      if (item.kind === 'started') { patch.state = 'running'; patch.description = item.agentPath || 'サブエージェント'; }
      else if (item.kind === 'interacted') patch.state = 'running';
      else if (item.kind === 'interrupted') patch.state = 'stopped';
      else if (item.kind === 'completed') patch.state = 'done';
      // interacted は同じ依頼の途中でも届くため、これだけで新しい依頼を作らない。
      apply(item.agentThreadId, patch, false);
    }
    if (item?.type !== 'collabAgentToolCall') return;
    for (const threadId of item.receiverThreadIds ?? []) {
      const patch: Partial<Agent> = {};
      const launch = ['spawnAgent', 'sendInput', 'resumeAgent', 'followupTask'].includes(item.tool) && item.status !== 'failed';
      if (launch && item.prompt) {
        patch.prompt = item.prompt;
        patch.description = item.prompt.split(/\r?\n/u)[0].slice(0, 160);
      }
      const status = item.agentsStates?.[threadId];
      if (status) {
        patch.state = agentState(status.status);
        if (status.message) {
          if (patch.state === 'running') patch.progress = status.message;
          else patch.result = status.message;
        }
      } else if (['closeAgent', 'interruptAgent'].includes(item.tool) && method === 'item/completed' && item.status !== 'failed') patch.state = 'stopped';
      apply(threadId, patch, launch);
    }
  }

  /** 履歴の本文は子の最新ターンだけ復元する。本流の過去の発話は再配信しない。 */
  restore(threadId: string, turns: Wire[], rootThreadId: string) {
    for (const turn of turns) for (const item of turn.items ?? []) {
      this.observe(item.status === 'inProgress' ? 'item/started' : 'item/completed', { threadId, turnId: turn.id, item }, rootThreadId, true);
    }
    if (threadId === rootThreadId || !this.has(threadId) || this.liveThreads.has(threadId)) return;
    const latest = turns.at(-1);
    if (!latest) return;
    for (const turn of turns) if (turn.status !== 'inProgress') {
      const key = JSON.stringify([threadId, turn.id]);
      this.completedTurns.add(key);
      this.turns.set(key, this.agents.get(threadId)!);
    }
    const p = { threadId, turn: latest };
    if (latest.status === 'inProgress') this.receive('turn/started', p, true);
    else this.turns.set(JSON.stringify([threadId, latest.id]), this.agents.get(threadId)!);
    for (const item of latest.items ?? []) this.receive(item.status === 'inProgress' ? 'item/started' : 'item/completed', { threadId, turnId: latest.id, item }, true);
    if (latest.status !== 'inProgress') this.receive('turn/completed', p, true);
  }

  /** 本流の activeTurn や context を子の通知で上書きしない。 */
  receive(method: string, p: Wire, history = false) {
    let agent = this.agents.get(p.threadId);
    if (!agent) return;
    if (!history) this.liveThreads.add(p.threadId);
    const turnKey = JSON.stringify([p.threadId, p.turn?.id ?? p.turnId]);
    if (method === 'turn/started') {
      if (this.completedTurns.has(turnKey)) return;
      agent = this.turns.get(turnKey) ?? this.update(p.threadId, { state: 'running', progress: undefined }, p.turn.id)!;
      this.turns.set(turnKey, agent);
    } else agent = this.turns.get(turnKey) ?? agent;
    const parentToolId = agent.toolId;
    const itemKey = JSON.stringify([p.threadId, p.itemId ?? p.item?.id]);
    if (method === 'item/agentMessage/delta') {
      if (this.completedItems.has(itemKey)) return;
      this.messages.set(itemKey, { messageId: p.itemId, text: (this.messages.get(itemKey)?.text ?? '') + p.delta, parentToolId });
      this.emit({ type: 'message_delta', messageId: p.itemId, text: p.delta, parentToolId });
      if (agent === this.agents.get(p.threadId)) this.update(p.threadId, { progress: '返答を作成中' });
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item;
      if (this.completedItems.has(itemKey)) return;
      const done = method === 'item/completed';
      if (done) this.completedItems.add(itemKey);
      if (done && item.type === 'agentMessage') {
        this.messages.delete(itemKey);
        this.emit({ type: 'message', role: 'assistant', messageId: item.id, text: item.text, parentToolId });
        if (agent === this.agents.get(p.threadId)) this.update(p.threadId, { result: item.text });
      } else {
        const event = toolEvent(item, done);
        if (event?.type === 'tool') {
          this.emit({ ...event, parentToolId });
          if (!done && agent === this.agents.get(p.threadId)) this.update(p.threadId, { progress: event.summary });
        }
      }
    } else if (method === 'turn/completed') {
      this.completedTurns.add(turnKey);
      this.turns.set(turnKey, agent);
      this.flush(parentToolId);
      if (agent === this.agents.get(p.threadId)) {
        this.update(p.threadId, { state: p.turn.status === 'interrupted' ? 'stopped' : p.turn.status === 'failed' ? 'failed' : 'done', progress: undefined });
      }
    } else if (method === 'error' && !p.willRetry) {
      this.flush(parentToolId);
      if (agent === this.agents.get(p.threadId)) this.update(p.threadId, { state: 'failed', progress: undefined });
    }
  }

  private flush(parentToolId?: string) {
    for (const [key, message] of this.messages) {
      if (parentToolId && message.parentToolId !== parentToolId) continue;
      this.emit({ type: 'message', role: 'assistant', ...message });
      this.messages.delete(key);
    }
  }

  stop() {
    this.flush();
    for (const [threadId, agent] of this.agents) {
      if (agent.state === 'running') this.update(threadId, { state: 'stopped', progress: undefined });
    }
  }
}

function agentState(status: string): Agent['state'] {
  return status === 'completed' ? 'done' : ['errored', 'notFound'].includes(status) ? 'failed'
    : ['interrupted', 'shutdown'].includes(status) ? 'stopped' : 'running';
}
