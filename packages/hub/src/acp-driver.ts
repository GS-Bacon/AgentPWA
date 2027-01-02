// ACP v1。会話ごとに専用の標準入出力を持ち、履歴の再生中はイベントを再保存しない。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type ClientConnection, type RequestPermissionRequest,
  type RequestPermissionResponse, type SessionNotification, type LoadSessionResponse } from '@agentclientprotocol/sdk';
import type { AgentDriver, AgentKind, DriverEvent, StartOptions, UserAction } from '@agentpwa/shared';
import { startWithIdleRelease } from '@agentpwa/shared/idle';
import { acpEnv, checkAcpAuth, executable } from './acp-auth.ts';
import { acpId, type AcpProfile } from './acp-config.ts';

type Emit = (ev: DriverEvent) => void;
type Decide = (choice: 'allow' | 'deny' | 'cancel') => void;

export function createAcpDriver(profile: AcpProfile, native: Map<AgentKind, AgentDriver>): AgentDriver {
  const waiting = new Set<symbol>();
  const checkAuth = () => checkAcpAuth(profile, native);
  return {
    kind: acpId(profile), checkAuth,
    start(opts, emit) {
      return startWithIdleRelease(opts, emit, (options, publish) =>
        new AcpSession(profile, options, publish, checkAuth), undefined, undefined, undefined, waiting);
    },
  };
}

function automatic(value: unknown) {
  return typeof value === 'string' && /^(auto|full[-_]?auto|auto[-_]?edit|acceptEdits|bypassPermissions|yolo|danger-full-access|allow[-_]?all)$/i.test(value);
}

class AcpSession {
  private child?: ChildProcessWithoutNullStreams;
  private rpc?: ClientConnection;
  private sessionId = '';
  private loadable = false;

  // 接続先が自動許可を既定にしていても、確認なしで最初の依頼を送らない。
  private async confirmMode(result: LoadSessionResponse | void) {
    const mode = result?.configOptions?.find(o => o.category === 'mode' || o.id === 'mode');
    const current = mode?.currentValue ?? result?.modes?.currentModeId;
    if (!automatic(current)) return;
    if (mode) {
      const changed = await this.rpc!.agent.request('session/set_config_option', {
        sessionId: this.sessionId, configId: mode.id, value: 'default',
      });
      if (!changed.configOptions.some(o => o.id === mode.id && o.currentValue === 'default')) throw new Error();
    } else {
      await this.rpc!.agent.request('session/set_mode', { sessionId: this.sessionId, modeId: 'default' });
    }
  }

  private active = false;
  private ended = false;
  private cancelling = false;
  private cancelTimer?: NodeJS.Timeout;
  private approvals = new Map<string, Decide>();
  private tools = new Map<string, Extract<DriverEvent, { type: 'tool' }>>();
  private message = '';
  private messageId = randomUUID();

  constructor(private profile: AcpProfile, private opts: StartOptions, private emit: Emit,
    private checkAuth: AgentDriver['checkAuth']) {}

  private get prefix() {
    // 接続先を差し替えたとき、古い会話 ID を別のプログラムへ渡さない。
    return 'acp:' + createHash('sha256').update(JSON.stringify(this.profile)).digest('hex') + ':';
  }

  resumeOptions() {
    if (!this.loadable || this.active || this.ended || this.approvals.size) return;
    return { ...this.opts, initialPrompt: undefined, resumeToken: this.prefix + this.sessionId };
  }

  async start() {
    const { cwd, resumeToken, initialPrompt, permissionMode, workspace, model, effort } = this.opts;
    if (permissionMode !== 'ask' || workspace?.length || model || effort) throw new Error('ACP で未対応の起動設定です');
    if (resumeToken === 'acp:no-load') throw new Error('この ACP は再開できません。新しい会話を開始してください');
    if (resumeToken !== undefined && (!resumeToken.startsWith(this.prefix) || resumeToken === this.prefix)) {
      throw new Error('ACP 接続先が変わったため再開できません');
    }
    const auth = await this.checkAuth();
    if (!auth.ok || (auth.auth !== 'subscription' && auth.auth !== 'local')) throw new Error(auth.detail);
    const command = await executable(this.profile.command);
    if (this.ended) throw new Error('ACP は停止しています');
    const child = this.child = spawn(command, this.profile.args, { cwd, env: acpEnv(), windowsHide: true, stdio: 'pipe' });
    child.stderr.resume();
    const disconnected = () => this.finish('ACP との接続が切れました');
    child.on('error', disconnected);
    child.once('exit', disconnected);
    child.stdin.on('error', disconnected);
    child.stdout.on('error', disconnected);
    child.stderr.on('error', disconnected);
    const rpc = this.rpc = new ClientApp()
      .onRequest('session/request_permission', ({ params }) => this.permission(params))
      .onNotification('session/update', ({ params }) => this.update(params))
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
    void rpc.closed.then(disconnected, disconnected);
    const timer = setTimeout(() => rpc.close(), 30_000);
    let failure = 'ACP を初期化できません。PC で CLI のログインと設定を確認してください';
    try {
      const init = await rpc.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
        clientInfo: { name: 'AgentPWA', version: '1' } });
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error();
      this.loadable = init.agentCapabilities?.loadSession === true;
      let result: LoadSessionResponse | void;
      if (resumeToken) {
        failure = 'ACP の会話を再開できません。元の履歴は保持しています';
        if (!this.loadable) throw new Error();
        const sessionId = resumeToken.slice(this.prefix.length);
        result = await rpc.agent.request('session/load', { cwd, sessionId, mcpServers: [] });
        this.sessionId = sessionId;
      } else {
        const created = await rpc.agent.request('session/new', { cwd, mcpServers: [] });
        if (!created.sessionId) throw new Error();
        this.sessionId = created.sessionId;
        result = created;
      }
      failure = 'ACP の自動許可を解除できないため起動しません';
      await this.confirmMode(result);
      if (this.ended) throw new Error();
    } catch {
      this.finish();
      throw new Error(failure);
    } finally { clearTimeout(timer); }
    this.emit({ type: 'resume_token', token: this.loadable ? this.prefix + this.sessionId : 'acp:no-load' });
    this.emit({ type: 'permission_mode', mode: 'ask' });
    if (!this.loadable) this.emit({ type: 'error', fatal: false, message: 'この ACP は停止後の再開に対応していません' });
    if (initialPrompt) await this.send({ type: 'send', text: initialPrompt });
    else this.emit({ type: 'status', status: 'idle' });
  }

  private permission(req: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const once = req.options.filter(o => o.kind === 'allow_once');
    const allow = once.length === 1 ? once[0] : undefined;
    const deny = req.options.find(o => o.kind === 'reject_once' && req.options.filter(t => t.optionId === o.optionId).length === 1);
    if (!this.active || this.cancelling || req.sessionId !== this.sessionId || !allow || req.options.filter(o => o.optionId === allow.optionId).length !== 1) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    return new Promise(resolve => {
      const requestId = randomUUID();
      this.approvals.set(requestId, choice => {
        this.approvals.delete(requestId);
        const option = choice === 'allow' ? allow : choice === 'deny' ? deny : undefined;
        resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
        this.emit({ type: 'approval_resolved', requestId, decision: choice === 'allow' ? 'allow' : 'deny' });
        if (choice !== 'cancel' && !this.approvals.size) this.emit({ type: 'status', status: 'running' });
      });
      this.emit({ type: 'approval_request', requestId, kind: 'permission', choices: ['allow', 'deny'],
        title: req.toolCall.title || this.tools.get(req.toolCall.toolCallId)?.summary || 'ACP の操作を許可しますか？',
        command: req.toolCall.rawInput == null ? undefined : JSON.stringify(req.toolCall.rawInput).slice(0, 8000) });
      this.emit({ type: 'status', status: 'waiting_approval' });
    });
  }

  private flush() {
    if (!this.message) return;
    this.emit({ type: 'message', messageId: this.messageId, role: 'assistant', text: this.message });
    this.messageId = randomUUID();
    this.message = '';
  }

  private update({ sessionId, update: u }: SessionNotification) {
    if (sessionId !== this.sessionId || this.ended) return;
    if ((u.sessionUpdate === 'current_mode_update' && automatic(u.currentModeId)) ||
        (u.sessionUpdate === 'config_option_update' && u.configOptions.some(o =>
          (o.category === 'mode' || o.id === 'mode') && automatic(o.currentValue)))) {
      this.finish('ACP の自動許可への切り替えを検出したため停止しました');
      return;
    }
    if (!this.active) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      this.message += u.content.text;
      this.emit({ type: 'message_delta', messageId: this.messageId, text: u.content.text });
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      this.flush();
      const old = this.tools.get(u.toolCallId);
      const tool = { type: 'tool', toolId: old?.toolId ?? randomUUID(), name: u.kind ?? old?.name ?? 'ACP',
        summary: u.title ?? old?.summary ?? 'ACP',
        paths: u.locations?.map(l => l.path) ?? old?.paths,
        state: u.status === 'completed' ? 'done' : u.status === 'failed' ? 'failed' : u.status ? 'running' : old?.state ?? 'running',
      } as const;
      this.tools.set(u.toolCallId, tool);
      this.emit(tool);
    }
  }

  private endTurn() {
    this.active = false;
    clearTimeout(this.cancelTimer);
    for (const decide of this.approvals.values()) decide('cancel');
    this.flush();
    for (const tool of this.tools.values()) if (tool.state === 'running') this.emit({ ...tool, state: 'failed' });
    this.tools.clear();
  }

  async send(action: UserAction) {
    if (this.ended || !this.rpc) throw new Error('ACP は停止しています');
    if (action.type === 'approve') {
      const decide = this.approvals.get(action.requestId);
      if (!decide || (action.decision !== 'allow' && action.decision !== 'deny')) throw new Error('無効な ACP の承認です');
      return decide(action.decision);
    }
    if (action.type === 'interrupt') {
      if (!this.active || this.cancelling) return;
      this.cancelling = true;
      for (const decide of this.approvals.values()) decide('cancel');
      this.cancelTimer = setTimeout(() => this.finish('中断が応答しないため ACP を終了しました'), 10_000);
      return this.rpc.agent.notify('session/cancel', { sessionId: this.sessionId });
    }
    if (action.type !== 'send' || action.attachments?.length) throw new Error('この ACP では未対応の操作です');
    if (this.active) throw new Error('ACP の応答が終わってから送信してください');
    this.active = true;
    this.cancelling = false;
    this.emit({ type: 'message', role: 'user', messageId: randomUUID(), text: action.text });
    this.emit({ type: 'status', status: 'running' });
    void this.rpc.agent.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: action.text }] })
      .then(result => {
        if (this.ended) return;
        this.endTurn();
        if (!['end_turn', 'cancelled'].includes(result.stopReason)) {
          this.emit({ type: 'error', fatal: false, message: 'ACP の応答が終了しました（' + result.stopReason + '）' });
        }
        this.emit({ type: 'status', status: 'idle', reason: result.stopReason === 'cancelled' ? '中断しました' : undefined });
      }).catch(() => this.finish('ACP が送信に失敗しました。PC でログインと設定を確認してください'));
  }

  private finish(reason?: string) {
    if (this.ended) return;
    this.ended = true;
    this.endTurn();
    this.rpc?.close();
    const child = this.child;
    if (child && child.exitCode === null && !child.signalCode) {
      child.kill();
      const timer = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); }, 3000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
    if (this.sessionId) {
      if (reason) this.emit({ type: 'error', message: reason, fatal: true });
      this.emit({ type: 'status', status: 'stopped', reason: reason ?? (this.loadable ? undefined : 'この ACP は再開に対応していません') });
    }
  }

  async stop() { this.finish(); }
}
