import type { DriverEvent } from '@agentpwa/shared';
import { toolEvent } from './mapping.ts';
import type { Wire } from './rpc.ts';

type Agent = { toolId: string; description: string; state: 'running' | 'done' | 'failed' | 'stopped';
  agentType?: string; prompt?: string; result?: string; progress?: string };

/** 子スレッドを本流と分けて扱う。サブエージェントを新しく起動する処理は持たない。 */
export class Subagents {
  private agents = new Map<string, Agent>();
  private messages = new Map<string, { text: string; parentToolId: string }>();
  constructor(private emit: (event: DriverEvent) => void, private subscribe: (threadId: string) => void) {}

  has(threadId: string) { return this.agents.has(threadId); }
  get running() { return [...this.agents.values()].some((agent) => agent.state === 'running'); }

  private update(threadId: string, patch: Partial<Omit<Agent, 'toolId'>>) {
    const old = this.agents.get(threadId);
    const agent: Agent = { toolId: `subagent:${threadId}`, description: 'サブエージェント', state: 'running', ...old, ...patch };
    // 遅れて届いた開始・進捗の通知で、確定した終了状態を巻き戻さない。
    if (old && old.state !== 'running') agent.state = old.state;
    if (agent.state !== 'running') agent.progress = undefined;
    if (old && Object.keys(agent).every((key) => agent[key as keyof Agent] === old[key as keyof Agent])) return;
    this.agents.set(threadId, agent);
    if (!old && agent.state === 'running') this.subscribe(threadId);
    this.emit({ type: 'subagent', ...agent });
    this.emit({ type: 'tool', toolId: agent.toolId, name: agent.agentType ?? 'subagent', summary: agent.description,
      state: agent.state === 'running' ? 'running' : agent.state === 'failed' || agent.state === 'stopped' ? 'failed' : 'done' });
  }

  /** 親スレッドで届く起動・待機の情報から、子の ID と状態を結び付ける。 */
  observe(method: string, params: Wire, rootThreadId: string | undefined) {
    if (method === 'thread/started') {
      const thread = params.thread;
      if (thread?.parentThreadId && (thread.parentThreadId === rootThreadId || this.has(thread.parentThreadId))) {
        this.update(thread.id, { agentType: thread.agentRole ?? undefined,
          description: thread.name || thread.agentNickname || thread.preview || 'サブエージェント' });
      }
    }
    if (!['item/started', 'item/completed'].includes(method)) return;
    if (params.threadId && params.threadId !== rootThreadId && !this.has(params.threadId)) return;
    const item = params.item;
    if (item?.type === 'subAgentActivity') {
      if (typeof item.agentThreadId !== 'string' || item.agentThreadId === rootThreadId) return;
      const patch: Partial<Agent> = {};
      if (item.kind === 'started') { patch.state = 'running'; patch.description = item.agentPath || 'サブエージェント'; }
      else if (item.kind === 'interacted') patch.state = 'running';
      else if (item.kind === 'interrupted') patch.state = 'stopped';
      else if (item.kind === 'completed') patch.state = 'done';
      this.update(item.agentThreadId, patch);
    }
    if (item?.type !== 'collabAgentToolCall') return;
    for (const threadId of item.receiverThreadIds ?? []) {
      if (threadId === rootThreadId) continue;
      const patch: Partial<Agent> = {};
      if (item.tool === 'spawnAgent' && item.prompt) {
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
      } else if (item.tool === 'closeAgent' && method === 'item/completed' && item.status !== 'failed') patch.state = 'stopped';
      if (patch.state && patch.state !== 'running') patch.progress = undefined;
      this.update(threadId, patch);
    }
  }

  /** 本流の activeTurn や context を子の通知で上書きしない。 */
  receive(method: string, p: Wire) {
    const agent = this.agents.get(p.threadId);
    if (!agent) return;
    const parentToolId = agent.toolId;
    if (method === 'item/agentMessage/delta') {
      this.messages.set(p.itemId, { text: (this.messages.get(p.itemId)?.text ?? '') + p.delta, parentToolId });
      this.emit({ type: 'message_delta', messageId: p.itemId, text: p.delta, parentToolId });
      this.update(p.threadId, { progress: '返答を作成中' });
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item;
      const done = method === 'item/completed';
      if (done && item.type === 'agentMessage') {
        this.messages.delete(item.id);
        this.emit({ type: 'message', role: 'assistant', messageId: item.id, text: item.text, parentToolId });
        // 完了が先に届いた場合も、後から受け取った報告を反映する。
        this.update(p.threadId, { result: item.text });
      } else {
        const event = toolEvent(item, done);
        if (event?.type === 'tool') {
          this.emit({ ...event, parentToolId });
          if (!done) this.update(p.threadId, { progress: event.summary });
        }
      }
    } else if (method === 'turn/started') {
      this.update(p.threadId, { state: 'running', progress: undefined });
    } else if (method === 'turn/completed') {
      this.flush(parentToolId);
      this.update(p.threadId, { state: p.turn.status === 'interrupted' ? 'stopped' : p.turn.status === 'failed' ? 'failed' : 'done',
        progress: undefined });
    } else if (method === 'error' && !p.willRetry) {
      this.update(p.threadId, { state: 'failed', progress: undefined });
    }
  }

  private flush(parentToolId?: string) {
    for (const [messageId, message] of this.messages) {
      if (parentToolId && message.parentToolId !== parentToolId) continue;
      this.emit({ type: 'message', role: 'assistant', messageId, ...message });
      this.messages.delete(messageId);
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
