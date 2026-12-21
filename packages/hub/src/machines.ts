// SSH でつなぐマシン（docs/architecture.md の 6.2、6.4）。
// マシンごとに `ssh -T <host> -- agentpwa-runner attach` を1本張り、そのマシンで常駐する Runner に CLI を起動させる。
// つながらなくても Hub は動き続け、裏でつなぎ直す。Runner のパッケージが無ければ、マシンは使えない（unavailable）。
import { AGENT_KINDS, type AgentDriver, type AgentKind } from '@agentpwa/shared';
import { createClaudeDriver } from '@agentpwa/driver-claude';
import type * as RunnerModule from '@agentpwa/runner';
import type { MachineEntry, MachineStatus } from './api.ts';
import type { HubConfig } from './config.ts';
import { remoteFs, type MachineFs } from './machine-fs.ts';

type RunnerClient = InstanceType<typeof RunnerModule.RunnerClient>;

/**
 * Codex の Driver（packages/driver-codex、Codex 担当）のうち、SSH 先で使う部分。
 * SUPPORTS_LAUNCHER が true の版だけが、起動役（launcher）と添付ファイルの置き場所を受け取る。
 * それより前の版に launcher を渡すと、無視してこのPCで codex を起動してしまうので使わない
 */
export interface CodexDriverModule {
  SUPPORTS_LAUNCHER?: boolean;
  createCodexDriver: (options: { codexPath?: string; launcher?: unknown; attachments?: unknown }) => AgentDriver;
}

interface Conn {
  entry: MachineEntry;
  /** 設定が変わったかを見分ける */
  key: string;
  client: RunnerClient;
  drivers: Partial<Record<AgentKind, AgentDriver>>;
  fs: MachineFs;
  lastError?: string;
}

export interface MachineManagerOptions {
  /** Hub の URL（Hub の API の中継で、SSH 先からのリクエストを送る先） */
  hubUrl: string;
  /** そのセッションのプロジェクトのマシン（中継で届いたリクエストが、そのマシンのセッションからかを確かめる） */
  machineOfSession: (sessionId: string) => string | undefined;
  /** セッションの合言葉（session-token.ts）。中継で Hub に送るリクエストに X-AgentPWA-Token として付ける */
  sessionToken?: (sessionId: string) => string;
  /** 接続状態が変わった（画面に知らせる） */
  onChange?: () => void;
  log?: (msg: string) => void;
  /** 試験用: Runner のモジュールを差し替える */
  runnerModule?: typeof RunnerModule;
  /** 試験用: Codex の Driver のモジュールを差し替える（null で使わない） */
  codexModule?: CodexDriverModule | null;
}

function keyOf(m: MachineEntry): string {
  return JSON.stringify(m);
}

/** ssh の引数（BatchMode でパスワードやホスト鍵の確認を求められたら失敗させ、ServerAlive で切断を早く知る） */
export function sshArgs(m: MachineEntry): string[] {
  return [
    '-T',
    '-o', 'BatchMode=yes',
    // 相手が止まっているときに ssh が自分で失敗し、理由（Connection timed out など）を stderr に残すように（hello の待ち 10 秒より短く）
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...(m.sshArgs ?? []),
    m.host,
    '--',
    m.runnerCommand || 'agentpwa-runner',
    'attach',
  ];
}

/** SSH のマシンにつなぎ直すまでの間（ミリ秒。最後の値を繰り返す） */
export const MACHINE_BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000];

export class MachineManager {
  private mod: typeof RunnerModule | null = null;
  private claudeFactory = createClaudeDriver;
  private codexMod: CodexDriverModule | null = null;
  private loadError: string | undefined;
  private conns = new Map<string, Conn>();
  private readonly log: (msg: string) => void;

  constructor(
    private readonly config: HubConfig,
    private readonly options: MachineManagerOptions,
  ) {
    this.log = options.log ?? ((m) => console.log(`[hub] ${m}`));
  }

  /** 設定のマシンにつなぎ始める */
  async start(): Promise<void> {
    if ((this.config.machines ?? []).length === 0 && !this.options.runnerModule) return this.sync();
    await this.load();
    this.sync();
  }

  private async load(): Promise<void> {
    if (this.mod || this.loadError) return;
    await this.loadCodex();
    if (this.options.runnerModule) {
      this.mod = this.options.runnerModule;
      return;
    }
    try {
      this.mod = await import('@agentpwa/runner');
    } catch (e) {
      this.loadError = `Runner のパッケージを読み込めません: ${(e as Error).message}`;
      this.log(`${this.loadError}（SSH のマシンは使えません）`);
    }
  }

  /** Codex の Driver を読む。起動役に対応していない版や、読めないときは、SSH 先では Codex を使わない */
  private async loadCodex(): Promise<void> {
    if (this.options.codexModule !== undefined) {
      this.codexMod = this.options.codexModule?.SUPPORTS_LAUNCHER === true ? this.options.codexModule : null;
      return;
    }
    try {
      const mod = (await import('@agentpwa/driver-codex')) as CodexDriverModule;
      if (mod.SUPPORTS_LAUNCHER === true) this.codexMod = mod;
      else this.log('Codex の Driver が起動役に対応していないため、SSH のマシンでは Codex を使いません');
    } catch {
      /* Codex の Driver が無い環境では、SSH のマシンでは Claude だけ */
    }
  }

  /** 設定に合わせて、つなぐマシンを増やしたり減らしたりする（設定の読み直しのたびに呼ぶ） */
  sync(): void {
    const want = new Map((this.config.machines ?? []).map((m) => [m.id, m]));
    // 接続を閉じた・作ったときだけ各端末へ知らせる（設定の読み直しのたびに info を送り直さない）
    let changed = false;
    for (const [id, c] of this.conns) {
      const m = want.get(id);
      if (!m || keyOf(m) !== c.key) {
        c.client.close();
        this.conns.delete(id);
        changed = true;
        this.log(`マシン ${c.entry.name} との接続を閉じました`);
      }
    }
    if ((this.config.machines ?? []).length > 0 && !this.mod && !this.loadError) {
      void this.load().then(() => this.sync());
      return;
    }
    if (!this.mod) {
      if (changed) this.options.onChange?.();
      return;
    }
    for (const m of want.values()) {
      if (this.conns.has(m.id)) continue;
      this.connect(m);
      changed = true;
    }
    if (changed) this.options.onChange?.();
  }

  private makeDrivers(m: MachineEntry, client: RunnerClient, claude: typeof createClaudeDriver, codex: CodexDriverModule | null) {
    const { launcher, attachments } = this.mod!.createRemoteRunnerLauncher(client, { os: m.os, name: m.name });
    return {
      claude: claude({ launcher, attachments, ...(m.claudePath ? { claudePath: m.claudePath } : {}) }),
      codex: codex?.createCodexDriver({ codexPath: m.codexPath || 'codex', launcher, attachments }),
    };
  }

  /** SSH 接続は残し、次の起動で使う Driver だけを作り直す。 */
  replaceDrivers(claude: typeof createClaudeDriver, codex: CodexDriverModule): void {
    const next = codex.SUPPORTS_LAUNCHER === true ? codex : null;
    const updates = [...this.conns.values()].map(c => [c, this.makeDrivers(c.entry, c.client, claude, next)] as const);
    this.claudeFactory = claude;
    this.codexMod = next;
    this.options.codexModule = next;
    for (const [conn, drivers] of updates) conn.drivers = drivers;
  }

  private connect(m: MachineEntry): void {
    const mod = this.mod!;
    const conn = {} as Conn;
    const client = new mod.RunnerClient({
      transport: mod.commandTransport(m.sshPath || 'ssh', sshArgs(m), (text) => {
        const t = text.trim();
        if (t) conn.lastError = t.split('\n').slice(-2).join('\n').slice(0, 300);
      }),
      log: (msg) => {
        if (/つなげません|応答が無い|切れました/.test(msg)) conn.lastError = conn.lastError ?? msg;
        this.log(`マシン ${m.name}: ${msg}`);
      },
      onHttp: (req) => this.relay(m.id, req),
      // 相手が止まっている・眠っているあいだに ssh を起こし続けないよう、30 秒の先も延ばす（使おうとしたときは retryNow ですぐ試す）
      backoffMs: MACHINE_BACKOFF_MS,
    });

    Object.assign(conn, {
      entry: m,
      key: keyOf(m),
      client,
      drivers: this.makeDrivers(m, client, this.claudeFactory, this.codexMod),
      fs: remoteFs(client, m),
    });
    client.on('ready', () => {
      conn.lastError = undefined;
      this.options.onChange?.();
    });
    client.on('disconnected', () => this.options.onChange?.());
    this.conns.set(m.id, conn);
    client.start();
  }

  /** Hub の API の中継（SSH 先の CLI から届いたリクエストを、Hub 自身に送る） */
  private async relay(machineId: string, req: RunnerModule.RelayedRequest): Promise<RunnerModule.RelayedResponse> {
    // 送り元は、そのリクエストを送った CLI のセッションに決める（AI が別のセッションになりすませないように）
    if (!req.sessionId || this.options.machineOfSession(req.sessionId) !== machineId) {
      return { status: 403, contentType: 'text/plain; charset=utf-8', body: 'このマシンのセッションからのリクエストではありません' };
    }
    const method = req.method.toUpperCase();
    const headers: Record<string, string> = { 'x-agentpwa-session': req.sessionId };
    // Runner が合言葉（AGENTPWA_HUB_TOKEN）を確かめ済みなので、Hub にはそのセッションの合言葉を付けて送る
    const token = this.options.sessionToken?.(req.sessionId);
    if (token) headers['x-agentpwa-token'] = token;
    if (req.contentType) headers['content-type'] = req.contentType;
    const res = await fetch(this.options.hubUrl + req.path, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : req.body,
    });
    return { status: res.status, contentType: res.headers.get('content-type') ?? undefined, body: await res.text() };
  }

  /** そのマシンの Driver（マシンが無い・その AI に対応していなければ undefined） */
  driverFor(machineId: string, agent: AgentKind): AgentDriver | undefined {
    const c = this.conns.get(machineId);
    return c?.drivers[agent];
  }

  fsFor(machineId: string): MachineFs | undefined {
    return this.conns.get(machineId)?.fs;
  }

  /** そのマシンで使える AI */
  agentsOf(machineId: string): AgentKind[] {
    const c = this.conns.get(machineId);
    if (!c) return [];
    return AGENT_KINDS.filter((agent) => c.drivers[agent]);
  }

  /** つながっているか。つながっていなければ、つなぎ直しを待たずに試す（フォルダの参照など、使おうとしたとき） */
  ready(machineId: string): boolean {
    const c = this.conns.get(machineId);
    if (c && !c.client.ready) c.client.retryNow();
    return c?.client.ready === true;
  }

  status(): MachineStatus[] {
    return (this.config.machines ?? []).map((m) => {
      const c = this.conns.get(m.id);
      const base = { id: m.id, name: m.name, host: m.host, os: m.os, roots: m.roots ?? [], agents: this.agentsOf(m.id) };
      if (!c) return { ...base, state: 'unavailable' as const, ...(this.loadError ? { error: this.loadError } : {}) };
      return {
        ...base,
        state: c.client.ready ? ('ready' as const) : ('connecting' as const),
        ...(c.client.version ? { runnerVersion: c.client.version } : {}),
        ...(!c.client.ready && c.lastError ? { error: c.lastError } : {}),
      };
    });
  }

  close(): void {
    for (const c of this.conns.values()) c.client.close();
    this.conns.clear();
  }
}
