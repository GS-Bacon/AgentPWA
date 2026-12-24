import { bundled, bundledAidb, checkBundledAidb } from './distribution.ts';
import { aidbEnv } from './redact.ts';
// aidb の Todo（docs/architecture.md の 5.2）。
// - プロジェクトのフォルダと aidb の DB を結び付ける（設定ファイルの folders の aidb、無ければフォルダの .aidb を aidb の登録から探す）
// - ブラウザからの読み書きを aidb サーバーへ中継する（トークンは Hub だけが持つ。結び付いた DB と決まったパスだけ）
// - DB ごとに変更の通知（SSE）を受け、WebSocket で画面へ流す。そのたびに一覧の件数（残り・人に聞くもの）を数え直す
// - aidb サーバーが止まっていれば（PC の再起動のあとなど）、`aidb start` で起動する
// SSH のマシンのプロジェクトは、いまは扱わない（aidb サーバーがそのマシンで動くため）。
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AidbChange, AidbCollection, AidbDbStatus, AidbDescribe, AidbInfo, AidbLink, AidbViewPrefs } from './api.ts';
import type { Store } from './db.ts';
import type { AidbConfig, HubConfig } from './config.ts';
import { AIDB_DB_NAME } from './config.ts';
import { markWork } from './stall-watch.ts';

/** 中継してよいパス（DB の下）。削除・スキーマの変更・claim・batch などは画面から使わないので通さない */
const ROUTES: { method: string; re: RegExp }[] = [
  { method: 'GET', re: /^describe$/ },
  { method: 'GET', re: /^c\/[^/]+$/ },
  { method: 'GET', re: /^c\/[^/]+\/ready$/ },
  { method: 'POST', re: /^c\/[^/]+$/ },
  { method: 'GET', re: /^r\/[^/]+$/ },
  { method: 'PATCH', re: /^r\/[^/]+$/ },
  { method: 'GET', re: /^history$/ },
];

/** 中継してよいクエリ */
const QUERY_KEYS = new Set(['filter', 'q', 'sort', 'limit', 'offset', 'fields', 'if_rev', 'id', 'collection']);

/** 画面から書いたときに aidb の履歴に残す名前（ロールは aidb がトークンから付ける。メールアドレスなどは git に入るので書かない） */
const ACTOR = 'agentpwa';

export interface AidbRelayResult {
  status: number;
  body: unknown;
}

export interface AidbHubOptions {
  /** aidb の登録（既定は AIDB_HOME か ~/.aidb の registry.json） */
  registryPath?: string;
  /** 試験用 */
  fetch?: typeof fetch;
  /** つながらないときに試し直す間隔の最小と最大（ミリ秒） */
  retryMs?: [number, number];
  /** 登録を読み直す間隔（ミリ秒。0 なら読み直さない） */
  rescanMs?: number;
  /** つながらない（待ち受けが無い）ときに aidb サーバーを起動する（main.ts が startAidbServer を渡す。省略時は起動しない） */
  startServer?: () => Promise<void>;
  /** 起動を試す間隔の最小（ミリ秒。起動できないときに何度も試さないため） */
  startIntervalMs?: number;
  /** aidb サーバーの返事を待つ時間（ミリ秒）。読み出し（GET）と書き込み */
  timeoutMs?: { read: number; write: number };
  /** 時間切れがこの回数続いたら「応答なし」とし、stallMs の間は待たずに 503 を返す */
  stallAfter?: number;
  stallMs?: number;
  /** 「応答なし」の間に回復を確かめる間隔の最小（ミリ秒） */
  probeMs?: number;
}

/** 返事を待つ時間の既定。読み出しは短めにする（ふだんは数秒で返る。書き込みは二重にしないよう長めに待つ） */
const TIMEOUT_MS = { read: 10_000, write: 15_000 };

/** 返事を待ちきれなかった（AbortSignal.timeout の時間切れ）か */
export function isTimeout(e: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (x: unknown): boolean => {
    if (!x || typeof x !== 'object' || seen.has(x)) return false;
    seen.add(x);
    const o = x as { name?: unknown; cause?: unknown };
    return o.name === 'TimeoutError' || walk(o.cause);
  };
  return walk(e);
}

const STALLED_MESSAGE = 'aidb サーバーが応答しません。しばらくしてから読み直してください';

/**
 * このPCの aidb サーバーを `aidb start` で起動する（aidb は起動したサーバーが答えるまで待ってから終わる）。
 * サーバーは aidb が切り離して起動するので、Hub が終わっても残る
 */
export async function startAidbServer(timeoutMs = 30_000, url?: string): Promise<void> {
  if (bundled) await checkBundledAidb(url);
  return new Promise((resolve, reject) => {
    // aidb は npm の全体に入れたコマンド（Windows では aidb.cmd）なので、シェルを通して探す。引数は固定
    const opts = { windowsHide: true, env: aidbEnv(), stdio: 'ignore' as const };
    const child = bundled ? spawn(process.execPath, [bundledAidb, 'start'], opts) : spawn('aidb start', { ...opts, shell: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    // close ではなく exit で終わりとみなす（起動したサーバーが出力の口を持ち続けても待たないように）
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`aidb start が終了コード ${code ?? signal} で終わりました`));
    });
  });
}

/** 接続を断られた（待ち受けが無い＝aidb サーバーが止まっている）か。fetch の誤りは cause に入る（localhost なら複数の宛先の AggregateError） */
export function isRefused(e: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (x: unknown): boolean => {
    if (!x || typeof x !== 'object' || seen.has(x)) return false;
    seen.add(x);
    const o = x as { code?: unknown; cause?: unknown; errors?: unknown };
    if (o.code === 'ECONNREFUSED') return true;
    if (walk(o.cause)) return true;
    return Array.isArray(o.errors) && o.errors.some(walk);
  };
  return walk(e);
}

function defaultRegistryPath(): string {
  return path.join(path.resolve(process.env.AIDB_HOME || path.join(os.homedir(), '.aidb')), 'registry.json');
}

function normPath(p: string): string {
  const r = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function aidbError(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

/** SSE の本文を読み、1件ずつ渡す（event / data / id だけを扱う） */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (e: { event: string; data: string; id?: string }) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      let id: string | undefined;
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const k = c < 0 ? line : line.slice(0, c);
        const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (k === 'event') event = v;
        else if (k === 'data') data.push(v);
        else if (k === 'id') id = v;
      }
      if (data.length > 0 || id !== undefined) onEvent({ event, data: data.join('\n'), id });
    }
  }
}

/** 一覧の件数に使うコレクション: ui.order が最も小さいもの。無ければ workflow のある最初のもの、それも無ければ最初のもの */
export function defaultCollection(d: AidbDescribe): AidbCollection | undefined {
  const cs = d.collections ?? [];
  const ordered = cs.filter((c) => typeof c.ui?.order === 'number').sort((a, b) => (a.ui!.order as number) - (b.ui!.order as number));
  return ordered[0] ?? cs.find((c) => c.workflow) ?? cs[0];
}

/** workflow の done 以外の条件（workflow が無ければ undefined） */
export function notDoneFilter(c: AidbCollection): Record<string, unknown> | undefined {
  return c.workflow ? { [c.workflow.status]: { nin: c.workflow.done } } : undefined;
}

/** 知らせること（docs/architecture.md の 5.3。Hub が Web Push で送る） */
export interface AidbNotice {
  db: string;
  kind: 'question' | 'assigned';
  collection: string;
  id: string;
  title: string;
  /** assigned のときの担当 */
  assignee?: string;
}

/** 担当の名前が AI のものか（設定の aidb.people があれば、そこに無い名前は人ではないとみなす） */
export function isPersonName(name: string, people?: string[]): boolean {
  const n = name.trim();
  if (!n) return false;
  if (people?.length) return people.some((p) => p.trim().toLowerCase() === n.toLowerCase());
  return !/(^ai$|^ai[:_-]|claude|codex|gpt|agent|bot\b)/i.test(n);
}

/** 一度に送る通知の上限（AI がまとめて足したときに、通知が並びすぎないように） */
const MAX_NOTICES = 5;

/** DB 1つの変更の通知を受け続ける */
class DbWatcher {
  status: AidbDbStatus;
  private stopped = false;
  private abort: AbortController | null = null;
  private ticket: string | undefined;
  private lastEventId: string | undefined;
  private retry: number;
  /** schema の比べ・数え直しに使う describe（中継の読み込みでは書き換えない。比べる前に新しいものが入ると、変わったことに気付けないため） */
  private describe: AidbDescribe | undefined;
  /**
   * 画面からの describe の中継に返す、手元の describe（AP-92MS）。
   * schema の比べで読んだもの・中継で読んだものを入れ、レコードの変更（件数が変わる）・external・reset で捨てる
   */
  private served: AidbDescribe | undefined;
  /** 中継の describe の読み込み（同時に来た分はこれを待つ） */
  // 同じ一覧を複数のペインから読む間だけ共有する。通知が生きている間は完了後も最長 1 秒。
  private lists = new Map<string, { promise: Promise<AidbRelayResult>; until: number }>();
  private describeLoad: Promise<AidbRelayResult> | null = null;
  /** 捨てるたびに増やす（捨てる前に始めた読み込みの結果を手元に入れないため） */
  private servedGen = 0;
  /** schema の比べの途中 */
  private schemaChecking = false;
  private countTimer: NodeJS.Timeout | null = null;
  /** schema の通知を受けて、describe を読み直して比べるまでの待ち */
  private schemaTimer: NodeJS.Timeout | null = null;
  /** まだ比べていない schema の通知（続けて届いたら最後のもの） */
  private schemaPending: AidbChange | undefined;
  /** 変更の通知を受けている（ready が届いてから切れるまで） */
  private live = false;
  /** 前の数え直しが失敗した（つなぎ直したときに数え直す） */
  private countFailed = false;
  /** 数え直しが失敗したときに試し直すまでの間（ミリ秒） */
  private countRetry: number;
  private wake: (() => void) | null = null;
  /** 前に数えたときの、人に聞くもの（undefined なら、まだ知らない＝最初は知らせない） */
  private questionIds: Set<string> | undefined;
  /** 前に数えたときの、担当（id → 名前） */
  private assignees: Map<string, string> | undefined;
  /** 最近の変更をした人（id → actor。human: のものは自分で変えたので知らせない） */
  private actors = new Map<string, string>();

  constructor(
    readonly db: string,
    private hub: AidbHub,
  ) {
    this.status = { db, state: 'connecting' };
    this.retry = hub.retryMs[0];
    this.countRetry = hub.retryMs[0];
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.wake?.();
    if (this.countTimer) clearTimeout(this.countTimer);
    if (this.schemaTimer) clearTimeout(this.schemaTimer);
  }

  /** 間を空けずにつなぎ直す（設定のトークンが変わったときなど） */
  reconnect(): void {
    this.live = false;
    this.dropServed();
    this.ticket = undefined;
    this.retry = this.hub.retryMs[0];
    this.abort?.abort();
    this.wake?.();
  }

  /** 中継に返す describe を捨てる（進行中の読み込みの結果も入れない） */
  invalidateLists(): void {
    this.lists.clear();
  }

  readList(path: string): Promise<AidbRelayResult> {
    const previous = this.lists.get(path);
    if (previous && previous.until > Date.now()) return previous.promise;
    this.lists.delete(path);
    let length = Infinity;
    const promise = this.hub.call(this.db, 'GET', path, undefined, n => { length = n; });
    if (this.lists.size >= 16) this.lists.delete(this.lists.keys().next().value!);
    const entry = { promise, until: Infinity };
    this.lists.set(path, entry);
    const expire = () => {
      if (this.lists.get(path) === entry) this.lists.delete(path);
    };
    promise.then(result => {
      if (result.status !== 200 || !this.live || this.stopped || length > 64_000) return expire();
      entry.until = Date.now() + 1000;
      setTimeout(expire, 1000).unref();
    }, expire);
    return promise;
  }

  private dropServed(): void {
    this.invalidateLists();
    this.served = undefined;
    this.servedGen++;
    this.describeLoad = null;
  }

  /**
   * 画面からの describe（クエリなし）。通知を受けていて手元にあれば aidb サーバーへ送らずに返す。
   * 無ければ、同時に来た分の読み込みを 1 本にまとめる（結果は全員に同じものを返す）
   */
  readDescribe(): Promise<AidbRelayResult> {
    const fresh = this.live && !this.schemaPending && !this.schemaChecking;
    if (fresh && this.served) return Promise.resolve({ status: 200, body: this.served });
    if (this.describeLoad) return this.describeLoad;
    const gen = this.servedGen;
    const p = this.hub.call(this.db, 'GET', 'describe').then((r) => {
      if (r.status === 200 && gen === this.servedGen && !this.stopped && !this.schemaPending && !this.schemaChecking) this.served = r.body as AidbDescribe;
      return r;
    });
    const clear = () => {
      if (this.describeLoad === p) this.describeLoad = null;
    };
    p.then(clear, clear);
    this.describeLoad = p;
    return p;
  }

  private setStatus(patch: Partial<AidbDbStatus>): void {
    const next = { ...this.status, ...patch };
    if (patch.state && patch.state !== 'error') delete next.error;
    if (JSON.stringify(next) === JSON.stringify(this.status)) return;
    this.status = next;
    this.hub.statusChanged();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        if (!this.ticket) {
          const r = await this.hub.call(this.db, 'POST', 'events/ticket');
          if (r.status !== 200) throw new Error(errorText(r));
          this.ticket = (r.body as { ticket: string }).ticket;
        }
        this.abort = new AbortController();
        const q = new URLSearchParams({ ticket: this.ticket });
        if (this.lastEventId) q.set('last_event_id', this.lastEventId);
        const res = await this.hub.fetchImpl(`${this.hub.base()}/api/db/${encodeURIComponent(this.db)}/events?${q}`, {
          headers: { accept: 'text/event-stream' },
          signal: this.abort.signal,
        });
        if (res.status === 401 || res.status === 403) {
          // チケットは aidb の再起動で使えなくなる。取り直す
          this.ticket = undefined;
          throw new Error(`変更の通知を受けられません（${res.status}）`);
        }
        if (!res.ok || !res.body) throw new Error(`変更の通知を受けられません（${res.status}）`);
        await readSse(res.body, (e) => this.onSse(e));
        if (!this.stopped) throw new Error('aidb サーバーとの接続が切れました');
      } catch (e) {
        this.live = false;
        this.dropServed();
        if (this.stopped) break;
        // 通知を受けている途中で aidb サーバーが止まったとき（チケットはあるので call を通らない）。起動できたらすぐつなぎ直す
        if (isRefused(e) && (await this.hub.ensureServer())) {
          if (this.stopped) break;
          this.retry = this.hub.retryMs[0];
          continue;
        }
        const msg = (e as Error).name === 'AbortError' ? '' : (e as Error).message;
        if (msg) this.setStatus({ state: 'error', error: friendly(msg) });
        await new Promise<void>((r) => {
          const t = setTimeout(r, this.retry);
          this.wake = () => {
            clearTimeout(t);
            r();
          };
        });
        this.wake = null;
        this.retry = Math.min(this.retry * 2, this.hub.retryMs[1]);
      }
    }
  }

  private onSse(e: { event: string; data: string; id?: string }): void {
    markWork(`aidb の通知 ${e.event}`);
    if (e.id) this.lastEventId = e.id;
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(e.data || '{}') as Record<string, unknown>;
    } catch {
      /* 壊れた通知は中身なしとして扱う */
    }
    if (e.event === 'ready') {
      this.retry = this.hub.retryMs[0];
      this.live = true;
      this.setStatus({ state: 'ok' });
      // つながった時点の件数（切れていたあいだの変更は change か reset で届く）。前の数え直しが失敗していれば数え直す
      if (this.status.remaining === undefined || this.countFailed) this.scheduleCount(0);
    } else if (e.event === 'change') {
      const change: AidbChange = {
        type: data.type as AidbChange['type'],
        collection: String(data.collection ?? ''),
        ...(typeof data.id === 'string' ? { id: data.id } : {}),
        ...(typeof data.rev === 'number' ? { rev: data.rev } : {}),
        ...(typeof data.actor === 'string' ? { actor: data.actor } : {}),
        ts: String(data.ts ?? new Date().toISOString()),
      };
      if (change.type === 'schema') {
        // aidb は登録の読み直し（約 15 秒ごと）のたびに、中身が変わっていなくても schema を送ってくる。
        // describe を読み直して前のものと比べ、変わったときだけ画面へ流す（続けて届いたものはまとめて 1 回読む）
        this.invalidateLists();
        this.schemaPending = change;
        // 比べ終わるまで、中継は手元の describe を返さない（進行中の読み込みも共有しない）
        this.servedGen++;
        this.describeLoad = null;
        this.scheduleSchemaCheck();
        return;
      }
      if (change.type === 'external') this.describe = undefined;
      // レコードが変わると describe の件数（collections[].count）が変わる
      this.dropServed();
      if (change.id && change.actor) {
        this.actors.set(change.id, change.actor);
        if (this.actors.size > 500) this.actors.delete(this.actors.keys().next().value as string);
      }
      this.hub.emit('change', this.db, change);
      this.scheduleCount();
    } else if (e.event === 'reset') {
      this.describe = undefined;
      this.dropServed();
      this.hub.emit('reset', this.db);
      this.scheduleCount(0);
    }
  }

  private scheduleSchemaCheck(ms = 300): void {
    if (this.schemaTimer) clearTimeout(this.schemaTimer);
    this.schemaTimer = setTimeout(() => {
      this.schemaTimer = null;
      void this.checkSchema();
    }, ms);
  }

  /** describe を読み直し、前と同じなら捨てる。違う・比べられないときは今までどおり change を流して数え直す */
  private async checkSchema(): Promise<void> {
    const change = this.schemaPending;
    this.schemaPending = undefined;
    if (!change || this.stopped) return;
    const before = this.describe;
    let same = false;
    this.schemaChecking = true;
    let r: AidbRelayResult;
    try {
      r = await this.hub.call(this.db, 'GET', 'describe');
    } finally {
      this.schemaChecking = false;
    }
    if (this.stopped) return;
    this.dropServed();
    if (r.status === 200) {
      const next = r.body as AidbDescribe;
      same = before !== undefined && sameSchema(before, next);
      this.describe = next;
      // 比べている間に次の schema が届いていれば、その比べが終わるまで入れない
      if (!this.schemaPending) this.served = next;
    } else {
      this.describe = undefined;
    }
    if (same) {
      this.hub.emit('schema-same', this.db);
      return;
    }
    this.hub.emit('change', this.db, change);
    this.scheduleCount();
  }

  /**
   * 変更が続けて届いても、数え直しは少し待って1回にまとめる。
   * 失敗したら（PC のスタンバイからの復帰で問い合わせがタイムアウトしたときなど）、次の変更を待たずに間を空けて試し直す。
   * 成功したら、変更の通知を受けている限りエラーの表示を消す
   */
  scheduleCount(ms = 300): void {
    if (this.countTimer) clearTimeout(this.countTimer);
    this.countTimer = setTimeout(() => {
      this.countTimer = null;
      void this.count().then(
        () => {
          this.countFailed = false;
          this.countRetry = this.hub.retryMs[0];
        },
        (e: Error) => {
          if (this.stopped) return;
          this.countFailed = true;
          this.setStatus({ state: 'error', error: friendly(e.message) });
          // 通知が切れているあいだは、つなぎ直したとき（ready）に数え直す
          if (!this.live) return;
          this.scheduleCount(this.countRetry);
          this.countRetry = Math.min(this.countRetry * 2, this.hub.retryMs[1]);
        },
      );
    }, ms);
  }

  private async count(): Promise<void> {
    if (this.stopped) return;
    if (!this.describe) {
      const r = await this.hub.call(this.db, 'GET', 'describe');
      if (r.status !== 200) throw new Error(errorText(r));
      this.describe = r.body as AidbDescribe;
    }
    const c = defaultCollection(this.describe);
    if (!c) {
      this.setStatus({ ...(this.live ? { state: 'ok' as const } : {}), collection: undefined, label: undefined, remaining: 0, questions: undefined });
      return;
    }
    const total = async (filter: Record<string, unknown> | undefined): Promise<number> => {
      const q = new URLSearchParams({ limit: '0' });
      if (filter) q.set('filter', JSON.stringify(filter));
      const r = await this.hub.call(this.db, 'GET', `c/${encodeURIComponent(c.name)}?${q}`);
      if (r.status !== 200) throw new Error(errorText(r));
      return Number((r.body as { total?: number }).total ?? 0);
    };
    const list = async (filter: Record<string, unknown> | undefined, fields: string[]): Promise<{ items: Record<string, unknown>[]; total: number }> => {
      const q = new URLSearchParams({ limit: '1000', fields: fields.join(',') });
      if (filter) q.set('filter', JSON.stringify(filter));
      const r = await this.hub.call(this.db, 'GET', `c/${encodeURIComponent(c.name)}?${q}`);
      if (r.status !== 200) throw new Error(errorText(r));
      const b = r.body as { items?: Record<string, unknown>[]; total?: number };
      return { items: b.items ?? [], total: Number(b.total ?? 0) };
    };
    const notDone = notDoneFilter(c);
    const remaining = await total(notDone);
    const qf = c.ui?.questions;
    const tk = titleOf(c);
    const notices: AidbNotice[] = [];
    let questions: number | undefined;
    if (qf) {
      // 人に聞くものの ID を覚えておき、増えたものを知らせる（最初に数えたときは覚えるだけ）
      const qs = await list(notDone ? { and: [qf, notDone] } : qf, tk ? [tk] : []);
      questions = qs.total;
      const ids = new Set(qs.items.map((r) => String(r.id)));
      if (this.questionIds) {
        for (const r of qs.items) {
          const id = String(r.id);
          if (!this.questionIds.has(id) && !this.actors.get(id)?.startsWith('human:')) notices.push({ db: this.db, kind: 'question', collection: c.name, id, title: tk ? String(r[tk] ?? id) : id });
        }
      }
      this.questionIds = ids;
    }
    const ak = c.workflow?.assignee;
    if (ak && c.fields[ak]) {
      // 担当が人になったもの（AI が変えたとき）を知らせる
      const all = await list(notDone, [ak, ...(tk ? [tk] : [])]);
      const now = new Map(all.items.map((r) => [String(r.id), typeof r[ak] === 'string' ? (r[ak] as string) : '']));
      if (this.assignees) {
        for (const r of all.items) {
          const id = String(r.id);
          const name = now.get(id) ?? '';
          const before = this.assignees.get(id);
          if (!name || name === before || !isPersonName(name, this.hub.people())) continue;
          if (this.actors.get(id)?.startsWith('human:')) continue;
          notices.push({ db: this.db, kind: 'assigned', collection: c.name, id, title: tk ? String(r[tk] ?? id) : id, assignee: name });
        }
      }
      this.assignees = now;
    }
    for (const n of notices.slice(0, MAX_NOTICES)) this.hub.emit('notify', n);
    if (notices.length > MAX_NOTICES) console.log(`[hub] aidb の通知が多いので ${notices.length - MAX_NOTICES} 件を省きました（${this.db}）`);
    this.setStatus({ ...(this.live ? { state: 'ok' as const } : {}), collection: c.name, label: c.label || c.name, remaining, questions });
  }
}

/** スキーマが同じか（コレクションごとのレコードの数 count は、レコードの増減で変わるので比べない） */
export function sameSchema(a: AidbDescribe, b: AidbDescribe): boolean {
  const strip = (d: AidbDescribe) => JSON.stringify({ ...d, collections: d.collections.map(({ count: _count, ...c }) => c) });
  return strip(a) === strip(b);
}

/** 見出しの項目（ui.title、無ければ最初の required の text、それも無ければ最初の text） */
function titleOf(c: AidbCollection): string | undefined {
  if (c.ui?.title && c.fields[c.ui.title]) return c.ui.title;
  const entries = Object.entries(c.fields);
  return entries.find(([, f]) => f.type === 'text' && f.required)?.[0] ?? entries.find(([, f]) => f.type === 'text')?.[0];
}

function errorText(r: AidbRelayResult): string {
  const e = (r.body as { error?: { message?: string } | string } | undefined)?.error;
  return (typeof e === 'string' ? e : e?.message) || `aidb の応答 ${r.status}`;
}

function friendly(msg: string): string {
  if (/ECONNREFUSED|fetch failed/i.test(msg)) return 'aidb サーバーにつながりません（aidb start で起動してください）';
  return msg;
}

/** 見た目の好みの大きさの上限（JSON の文字数） */
export const MAX_AIDB_PREFS = 20_000;
const COLLECTION_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** 見た目の好みを Hub に残す場所（ビュワーの保存の表を借りる。file は aidb:<DB>、key はコレクション） */
function prefsFile(db: string): string {
  return `aidb:${db}`;
}

/** 見た目の好みを確かめる。正しくなければ誤りの説明 */
export function checkAidbPrefs(v: unknown): AidbViewPrefs | null | string {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return 'prefs はオブジェクトにしてください';
  const p = v as Record<string, unknown>;
  const strs = (x: unknown) => x === undefined || (Array.isArray(x) && x.length <= 500 && x.every((s) => typeof s === 'string' && s.length <= 100));
  if (!strs(p.columns) || !strs(p.hidden)) return 'columns と hidden は項目名の配列にしてください';
  if (p.group !== undefined && p.group !== null && (typeof p.group !== 'string' || p.group.length > 100)) return 'group は項目名か null にしてください';
  if (p.tree !== undefined && typeof p.tree !== 'boolean') return 'tree は true か false にしてください';
  if (p.mixed !== undefined && typeof p.mixed !== 'boolean') return 'mixed は true か false にしてください';
  const out: AidbViewPrefs = {};
  if (p.columns) out.columns = p.columns as string[];
  if (p.hidden) out.hidden = p.hidden as string[];
  if (p.group !== undefined) out.group = p.group as string | null;
  if (p.tree !== undefined) out.tree = p.tree as boolean;
  if (p.mixed !== undefined) out.mixed = p.mixed as boolean;
  if (JSON.stringify(out).length > MAX_AIDB_PREFS) return '見た目の好みが大きすぎます';
  return out;
}

/** プロジェクトと aidb の DB の結び付き・中継・変更の通知 */
export class AidbHub extends EventEmitter {
  readonly fetchImpl: typeof fetch;
  readonly retryMs: [number, number];
  private registryPath: string;
  private watchers = new Map<string, DbWatcher>();
  private linkList: AidbLink[] = [];
  private lastToken: string | undefined;
  private rescan: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private startServer: (() => Promise<void>) | undefined;
  private startIntervalMs: number;
  /** 起動中（同時に来た分はこれを待つ） */
  private starting: Promise<boolean> | null = null;
  /** 前に起動を試した時刻 */
  private lastStart = 0;
  /** 前に試した起動ができたか */
  private lastStartOk = false;
  private timeoutMs: { read: number; write: number };
  private stallAfter: number;
  private stallMs: number;
  /** 続いた時間切れの回数（返事が来たら 0 に戻す） */
  private timeouts = 0;
  /** この時刻までは「応答なし」として、aidb サーバーに送らずに 503 を返す */
  private stalledUntil = 0;
  /** 回復の確かめ（同時に 1 本だけ） */
  private probing: Promise<void> | null = null;
  private lastProbe = 0;
  private probeMs: number;

  constructor(
    private config: HubConfig,
    opts: AidbHubOptions = {},
  ) {
    super();
    // WebSocket の接続ごとにリスナーを足す（server.ts の /ws）。画面と端末が増えると 10 本を超えるので上限を外す
    this.setMaxListeners(0);
    this.fetchImpl = opts.fetch ?? fetch;
    this.retryMs = opts.retryMs ?? [1000, 30_000];
    this.registryPath = opts.registryPath ?? defaultRegistryPath();
    this.startServer = opts.startServer;
    this.startIntervalMs = opts.startIntervalMs ?? 60_000;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    this.stallAfter = opts.stallAfter ?? 2;
    this.stallMs = opts.stallMs ?? 30_000;
    this.probeMs = opts.probeMs ?? 5_000;
    const rescanMs = opts.rescanMs ?? 30_000;
    // DB があとから aidb に登録されたときにも気付けるよう、登録をときどき読み直す
    if (rescanMs > 0) {
      this.rescan = setInterval(() => this.sync(), rescanMs);
      this.rescan.unref?.();
    }
  }

  private get settings(): AidbConfig | undefined {
    return this.config.aidb;
  }

  base(): string {
    return this.settings?.url ?? 'http://127.0.0.1:7621';
  }

  /** 人の名前（設定の aidb.people。担当が人になったかの判断に使う） */
  people(): string[] | undefined {
    return this.settings?.people;
  }

  /** 通知を押したときに開く画面（PWA の中の URL）と、そのプロジェクトの名前 */
  noticeTarget(n: AidbNotice): { url: string; project: string } {
    const link = this.linkList.find((l) => l.db === n.db);
    const folder = link ? this.config.folders.find((f) => normPath(f.path) === normPath(link.path)) : undefined;
    const q = new URLSearchParams({ path: link?.path ?? '', ...(folder ? { agent: folder.agent } : {}), coll: n.collection, id: n.id });
    return { url: `/#/t/${encodeURIComponent(n.db)}?${q}`, project: folder?.name ?? n.db };
  }

  /** aidb の登録（DB 名 → .aidb のパス）。読めなければ空 */
  private registry(): Record<string, string> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.registryPath, 'utf8')) as { dbs?: Record<string, string> };
      return raw.dbs && typeof raw.dbs === 'object' ? raw.dbs : {};
    } catch {
      return {};
    }
  }

  /** プロジェクトのフォルダと DB の結び付き（このPCのプロジェクトだけ） */
  computeLinks(): AidbLink[] {
    if (!this.settings) return [];
    const byDir = new Map<string, string>();
    for (const [name, p] of Object.entries(this.registry())) {
      if (typeof p !== 'string' || !AIDB_DB_NAME.test(name)) continue;
      // 登録のパスは .aidb のフォルダ。その親がプロジェクトのフォルダ
      byDir.set(normPath(path.basename(p).toLowerCase() === '.aidb' ? path.dirname(p) : p), name);
    }
    const out: AidbLink[] = [];
    const seen = new Set<string>();
    for (const f of this.config.folders) {
      if (f.machine) continue;
      const key = normPath(f.path);
      if (seen.has(key)) continue;
      const db = this.config.folders.find(other => !other.machine && normPath(other.path) === key && other.aidb)?.aidb?.db ?? byDir.get(key);
      if (!db) continue;
      seen.add(key);
      out.push({ path: f.path, db });
    }
    return out;
  }

  /** 結び付きを作り直し、増えた DB の通知を受け始め、減った DB をやめる。設定が変わったときと、ときどき呼ぶ */
  sync(): void {
    const links = this.computeLinks();
    const changedLinks = JSON.stringify(links) !== JSON.stringify(this.linkList);
    this.linkList = links;
    const dbs = new Set(links.map((l) => l.db));
    const tokens = JSON.stringify([this.base(), this.settings?.token, this.settings?.dbTokens]);
    const tokenChanged = tokens !== this.lastToken;
    this.lastToken = tokens;
    let changed = changedLinks;
    for (const [db, w] of this.watchers) {
      if (!dbs.has(db)) {
        w.stop();
        this.watchers.delete(db);
        changed = true;
      } else if (tokenChanged) w.reconnect();
    }
    for (const db of dbs) {
      if (!this.watchers.has(db)) {
        this.watchers.set(db, new DbWatcher(db, this));
        changed = true;
      }
    }
    if (changedLinks) this.emit('links');
    if (changed) this.statusChanged();
  }

  info(): AidbInfo | undefined {
    if (!this.settings) return undefined;
    return { links: this.linkList, dbs: this.statuses() };
  }

  statuses(): AidbDbStatus[] {
    return [...this.watchers.values()].map((w) => w.status);
  }

  /** 状態の変化を少しまとめて知らせる */
  statusChanged(): void {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.emit('status', this.statuses());
    }, 50);
  }

  /** DB を結び付けたプロジェクトのフォルダ（プロジェクトの HTML を探す場所） */
  linkPath(db: string): string | undefined {
    return this.linkList.find((l) => l.db === db)?.path;
  }

  isLinked(db: string): boolean {
    return this.linkList.some((l) => l.db === db);
  }

  /** プロジェクトのフォルダに結び付いた DB（無ければ undefined） */
  dbForPath(folder: string): string | undefined {
    if (!this.settings) return undefined;
    const key = normPath(folder);
    return this.linkList.find((l) => normPath(l.path) === key)?.db;
  }

  /**
   * aidb サーバーが止まっているとき（PC の再起動のあとなど。aidb は自分では常駐しない）に起動する。起動できたら true。
   * 同時に何本来ても 1 回にまとめ、startIntervalMs より短い間隔では起動し直さない
   * （その間は前の結果を返す。起動の直前に断られた分が、起動のあとで送り直せるように）
   */
  ensureServer(): Promise<boolean> {
    if (this.starting) return this.starting;
    if (!this.startServer || !this.settings) return Promise.resolve(false);
    if (Date.now() - this.lastStart < this.startIntervalMs) return Promise.resolve(this.lastStartOk);
    this.lastStart = Date.now();
    console.log('[hub] aidb サーバーにつながらないので起動します');
    const p = this.startServer().then(
      () => {
        console.log('[hub] aidb サーバーを起動しました');
        return (this.lastStartOk = true);
      },
      (e: Error) => {
        console.warn(`[hub] aidb サーバーを起動できませんでした: ${e.message}`);
        return (this.lastStartOk = false);
      },
    );
    this.starting = p;
    void p.then(() => {
      if (this.starting === p) this.starting = null;
    });
    return p;
  }

  /** aidb サーバーを呼ぶ（Hub の中で使う。sub は DB の下のパスとクエリ） */
  async call(db: string, method: string, sub: string, body?: unknown, received?: (length: number) => void): Promise<AidbRelayResult> {
    const s = this.settings;
    if (!s) return { status: 503, body: aidbError('aidb_disabled', 'Hub の設定ファイルに aidb のトークンがありません') };
    const token = s.token || (s.dbTokens && Object.hasOwn(s.dbTokens, db) ? s.dbTokens[db] : undefined);
    if (!token) return { status: 403, body: aidbError('aidb_no_access', 'DB の権限がありません。設定から接続してください') };
    // 時間切れが続いている間は待たせない（同時に来た要求がそれぞれ時間切れまで待つのを防ぐ）。裏で回復を確かめる
    if (Date.now() < this.stalledUntil) {
      this.probe(s.url);
      return { status: 503, body: aidbError('aidb_timeout', STALLED_MESSAGE) };
    }
    const send = () =>
      this.fetchImpl(`${s.url}/api/db/${encodeURIComponent(db)}/${sub}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-aidb-actor': ACTOR,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(method === 'GET' ? this.timeoutMs.read : this.timeoutMs.write),
      });
    let res: Response;
    try {
      res = await send();
    } catch (e) {
      // 時間切れは送り直さない（書き込みが届いているかもしれない）。続いたら「応答なし」にする
      if (isTimeout(e)) return this.onTimeout();
      // 断られた（何も届いていない）ときだけ、起動して 1 回送り直す（書き込みが二重にならないように）
      if (!isRefused(e) || !(await this.ensureServer())) return { status: 502, body: aidbError('aidb_unreachable', friendly((e as Error).message)) };
      try {
        res = await send();
      } catch (e2) {
        return { status: 502, body: aidbError('aidb_unreachable', friendly((e2 as Error).message)) };
      }
    }
    this.recovered();
    const text = await res.text();
    received?.(text.length);
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = aidbError('bad_response', text.slice(0, 200));
    }
    return { status: res.status, body: parsed };
  }

  /** 時間切れを 1 回数える。stallAfter 回続いたら stallMs の間「応答なし」にする */
  private onTimeout(): AidbRelayResult {
    this.timeouts++;
    if (this.timeouts >= this.stallAfter && Date.now() >= this.stalledUntil) {
      this.stalledUntil = Date.now() + this.stallMs;
      console.warn(`[hub] aidb サーバーの時間切れが ${this.timeouts} 回続いたので、${Math.round(this.stallMs / 1000)} 秒は待たずに断ります`);
    }
    return { status: 503, body: aidbError('aidb_timeout', STALLED_MESSAGE) };
  }

  /** 返事が来た。「応答なし」を解く */
  private recovered(): void {
    if (this.stalledUntil) console.log('[hub] aidb サーバーが応答するようになりました');
    this.timeouts = 0;
    this.stalledUntil = 0;
  }

  /** 「応答なし」の間に、軽い要求（/api/health。認証なし）で回復を確かめる */
  private probe(base: string): void {
    if (this.probing || Date.now() - this.lastProbe < this.probeMs) return;
    this.lastProbe = Date.now();
    const p = this.fetchImpl(`${base}/api/health`, { signal: AbortSignal.timeout(3_000) })
      .then(async (res) => {
        await res.body?.cancel().catch(() => {});
        if (res.ok) this.recovered();
      })
      .catch(() => {})
      .finally(() => {
        if (this.probing === p) this.probing = null;
      });
    this.probing = p;
  }

  /** ブラウザからの読み書きを中継する。結び付いた DB と、決まったパス・クエリだけ */
  async relay(db: string, method: string, sub: string, query: Record<string, unknown>, body?: unknown): Promise<AidbRelayResult> {
    if (!this.settings) return { status: 503, body: aidbError('aidb_disabled', 'Hub の設定ファイルに aidb のトークンがありません') };
    if (!this.isLinked(db)) return { status: 404, body: aidbError('db_not_linked', `プロジェクトに結び付いた DB ではありません: ${db}`) };
    const parts = sub.split('/').filter(Boolean);
    const clean = parts.join('/');
    if (parts.some((p) => p === '.' || p === '..') || !ROUTES.some((r) => r.method === method && r.re.test(clean))) {
      return { status: 404, body: aidbError('not_allowed', `中継しない操作です: ${method} ${clean}`) };
    }
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (QUERY_KEYS.has(k) && typeof v === 'string') q.set(k, v);
    // describe は、通知を受けている DB なら手元のものを返し、無ければ同時に来た分を 1 本にまとめる（AP-92MS）
    // 設定の変更から再同期までの間、古い接続権限で得た結果は共有しない。
    const current = JSON.stringify([this.base(), this.settings.token, this.settings.dbTokens]);
    const watcher = current === this.lastToken ? this.watchers.get(db) : undefined;
    if (method === 'GET' && clean === 'describe' && !q.size && watcher) return watcher.readDescribe();
    q.sort();
    const path = parts.map(encodeURIComponent).join('/') + (q.size ? `?${q}` : '');
    if (method === 'GET') {
      if (watcher && clean.startsWith('c/')) return watcher.readList(path);
      return this.call(db, method, path);
    }
    watcher?.invalidateLists();
    try {
      return await this.call(db, method, path, body ?? {});
    } finally {
      this.watchers.get(db)?.invalidateLists();
    }
  }

  /** コレクションの見た目の好み（無ければ null） */
  readPrefs(store: Store, db: string, collection: string): { status: number; body: unknown } {
    if (!this.isLinked(db)) return { status: 404, body: aidbError('db_not_linked', `プロジェクトに結び付いた DB ではありません: ${db}`) };
    if (!COLLECTION_NAME.test(collection)) return { status: 400, body: aidbError('bad_request', 'コレクションの名前が正しくありません') };
    const raw = store.viewerValue(prefsFile(db), collection);
    let prefs: AidbViewPrefs | null = null;
    try {
      prefs = raw ? (JSON.parse(raw) as AidbViewPrefs) : null;
    } catch {
      prefs = null;
    }
    return { status: 200, body: { prefs } };
  }

  /** コレクションの見た目の好みを残し、全端末に知らせる（null で消す） */
  writePrefs(store: Store, db: string, collection: string, value: unknown): { status: number; body: unknown } {
    if (!this.isLinked(db)) return { status: 404, body: aidbError('db_not_linked', `プロジェクトに結び付いた DB ではありません: ${db}`) };
    if (!COLLECTION_NAME.test(collection)) return { status: 400, body: aidbError('bad_request', 'コレクションの名前が正しくありません') };
    const prefs = checkAidbPrefs(value);
    if (typeof prefs === 'string') return { status: 400, body: aidbError('bad_request', prefs) };
    store.setViewerValue(prefsFile(db), collection, prefs ? JSON.stringify(prefs) : null);
    this.emit('prefs', db, collection, prefs);
    return { status: 200, body: { prefs } };
  }

  close(): void {
    if (this.rescan) clearInterval(this.rescan);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    for (const w of this.watchers.values()) w.stop();
    this.watchers.clear();
  }
}
