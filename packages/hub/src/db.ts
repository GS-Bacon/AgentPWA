// SQLite への保存（Node 組み込みの node:sqlite を使う。ネイティブモジュールのビルドが要らない）。
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Handoff, SessionEvent } from '@agentpwa/shared';
import type { SessionRecord } from './state.ts';
import { noteSync } from './stall-watch.ts';

/** GET /api/sessions/:id/events が1回に返すイベントの上限（これより多いときは after をずらして続きを取る） */
export const EVENTS_PAGE = 5000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  message_id TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS events_delta ON events (session_id, message_id) WHERE type = 'message_delta';
CREATE TABLE IF NOT EXISTS chat_images (
  session_id TEXT NOT NULL, image_id TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (session_id, image_id)
);
CREATE TABLE IF NOT EXISTS send_receipts (
  session_id TEXT NOT NULL, token TEXT NOT NULL, accepted INTEGER NOT NULL,
  PRIMARY KEY (session_id, token)
);
CREATE TABLE IF NOT EXISTS handoffs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL,
  topic TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(recipient, sender, topic)
);
CREATE TABLE IF NOT EXISTS output_links (
  session_id TEXT NOT NULL, db TEXT NOT NULL, path TEXT NOT NULL, rid TEXT NOT NULL,
  PRIMARY KEY (session_id, db, path)
);
CREATE INDEX IF NOT EXISTS output_todo ON output_links(db,rid);
CREATE TABLE IF NOT EXISTS viewer_store (
  file TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (file, key)
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS aidb_refs (
  db TEXT NOT NULL,
  rid TEXT NOT NULL,
  session_id TEXT NOT NULL,
  first INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (db, rid, session_id)
);
CREATE INDEX IF NOT EXISTS aidb_refs_session ON aidb_refs (session_id);
CREATE TABLE IF NOT EXISTS operation_outbox (
  event TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hub_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export class Store {
  private db: DatabaseSync;
  private stmts;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this.stmts = timeStatements({
      upsertSession: this.db.prepare(
        'INSERT INTO sessions (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      ),
      allSessions: this.db.prepare('SELECT data FROM sessions'),
      insertEvent: this.db.prepare('INSERT OR REPLACE INTO events (session_id, seq, type, message_id, data) VALUES (?, ?, ?, ?, ?)'),
      deleteDeltas: this.db.prepare("DELETE FROM events WHERE session_id = ? AND type = 'message_delta' AND message_id = ?"),
      // 検索に使わないツール出力や差分をメモリに展開しない。
      searchable: this.db.prepare(`SELECT CASE WHEN type='tool' THEN json_object(
        'type',type,'name',json_extract(data,'$.name'),'state',json_extract(data,'$.state'),'paths',json_extract(data,'$.paths'),'at',json_extract(data,'$.at'),'seq',seq)
        ELSE data END AS data FROM events WHERE session_id=? AND type IN ('tool','message','rewound') ORDER BY seq`),
      eventsAfter: this.db.prepare('SELECT data FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
      eventsBefore: this.db.prepare('SELECT data FROM events WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
      overviewEvents: this.db.prepare("SELECT data FROM events WHERE session_id = ? AND type IN ('message', 'compact', 'rewound') ORDER BY seq DESC"),
      maxSeq: this.db.prepare('SELECT MAX(seq) AS m FROM events WHERE session_id = ?'),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE id = ?'),
      handoffs: this.db.prepare('SELECT seq, data FROM handoffs WHERE recipient = ? ORDER BY seq'),
      putHandoff: this.db.prepare('INSERT OR REPLACE INTO handoffs(recipient,sender,topic,data) VALUES (?,?,?,?)'),
      ackHandoffs: this.db.prepare('DELETE FROM handoffs WHERE recipient = ? AND seq <= ?'),
      deleteEvents: this.db.prepare('DELETE FROM events WHERE session_id = ?'),
      pushAll: this.db.prepare('SELECT data FROM push_subs ORDER BY updated_at'),
      pushSet: this.db.prepare(
        'INSERT INTO push_subs (endpoint, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      ),
      pushDelete: this.db.prepare('DELETE FROM push_subs WHERE endpoint = ?'),
      viewerGet: this.db.prepare('SELECT value FROM viewer_store WHERE file = ? AND key = ?'),
      viewerSet: this.db.prepare(
        'INSERT INTO viewer_store (file, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(file, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ),
      viewerDelete: this.db.prepare('DELETE FROM viewer_store WHERE file = ? AND key = ?'),
      viewerCount: this.db.prepare('SELECT COUNT(*) AS n FROM viewer_store WHERE file = ? AND key <> ?'),
      refAdd: this.db.prepare(
        'INSERT INTO aidb_refs (db, rid, session_id, first, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(db, rid, session_id) DO UPDATE SET first = MAX(first, excluded.first), at = excluded.at',
      ),
      refList: this.db.prepare('SELECT session_id, first, at FROM aidb_refs WHERE db = ? AND rid = ? ORDER BY at DESC'),
      refDeleteSession: this.db.prepare('DELETE FROM aidb_refs WHERE session_id = ?'),
      enqueue: this.db.prepare('INSERT INTO operation_outbox (event, project, data) VALUES (?, ?, ?)'),
      pending: this.db.prepare('SELECT data FROM operation_outbox ORDER BY rowid LIMIT 50'),
      pendingCount: this.db.prepare('SELECT count(*) AS n FROM operation_outbox WHERE project = ?'),
      acknowledge: this.db.prepare('DELETE FROM operation_outbox WHERE event IN (SELECT value FROM json_each(?))'),
      cacheGet: this.db.prepare('SELECT value FROM hub_cache WHERE key = ?'),
      cacheSet: this.db.prepare(
        'INSERT INTO hub_cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ),
    });
  }

  /** セッションとそのイベントをすべて消す（元に戻せない） */
  deleteSession(sessionId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM output_links WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM send_receipts WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM chat_images WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM handoffs WHERE recipient=? OR sender=?').run(sessionId, sessionId);
      this.stmts.deleteEvents.run(sessionId);
      this.stmts.deleteSession.run(sessionId);
      this.stmts.refDeleteSession.run(sessionId);
    });
  }

  /** 同一の送り元と話題は最新だけを残す。更新にも新しい連番を振る。 */
  putHandoff(id: string, note: Handoff): boolean {
    const pending = this.handoffs(id).notes;
    if (pending.length >= 10 && !pending.some(n => n.from.sessionId === note.from.sessionId && n.topic === note.topic)) return false;
    this.stmts.putHandoff.run(id, note.from.sessionId, note.topic, JSON.stringify(note));
    return true;
  }

  handoffs(id: string): { notes: Handoff[]; through: number } {
    const rows = this.stmts.handoffs.all(id) as { seq: number; data: string }[];
    return { notes: rows.map(r => JSON.parse(r.data) as Handoff), through: rows.at(-1)?.seq ?? 0 };
  }

  ackHandoffs(id: string, through: number): void {
    this.stmts.ackHandoffs.run(id, through);
  }

  /** aidb のレコードの参照（入力欄の @ID）を、送ったセッションと一緒に覚える。first は最初の発言で送ったか */
  addAidbRefs(db: string, ids: readonly string[], sessionId: string, first: boolean, at: string): void {
    this.transaction(() => {
      for (const id of ids) this.stmts.refAdd.run(db, id, sessionId, first ? 1 : 0, at);
    });
  }

  /** そのレコードを参照したセッション（新しい順） */
  aidbRefs(db: string, id: string): { sessionId: string; first: boolean; at: string }[] {
    return (this.stmts.refList.all(db, id) as { session_id: string; first: number; at: string }[]).map((r) => ({ sessionId: r.session_id, first: r.first === 1, at: r.at }));
  }

  loadSessions(): SessionRecord[] {
    return (this.stmts.allSessions.all() as { data: string }[]).map((r) => JSON.parse(r.data) as SessionRecord);
  }

  saveSession(rec: SessionRecord): void {
    this.stmts.upsertSession.run(rec.id, JSON.stringify(rec), rec.updatedAt);
  }

  insertEvent(ev: SessionEvent): void {
    const messageId = ev.type === 'message_delta' ? ev.messageId : null;
    this.stmts.insertEvent.run(ev.sessionId, ev.seq, ev.type, messageId, JSON.stringify(ev));
    // 完成版のメッセージが来たら、同じ messageId の断片は不要になるので消す
    if (ev.type === 'message') this.stmts.deleteDeltas.run(ev.sessionId, ev.messageId);
  }

  /**
   * イベントを1件保存し、rec があればセッション本体も同じトランザクションで保存する（書き込みを1回にまとめる）。
   * 断片（message_delta）だけのときは、1文なのでトランザクションを張らない。
   */
  recordEvent(ev: SessionEvent, rec: SessionRecord | null, images?: Map<string, Buffer>, forkFrom?: string): void {
    if (!rec && ev.type !== 'message') {
      this.insertEvent(ev);
      return;
    }
    this.transaction(() => {
      if (ev.type === 'message' && ev.role === 'user') {
        for (const { imageId, mimeType } of ev.attachments ?? []) {
          if (!imageId) continue;
          if (forkFrom) {
            // フォーク元が削除されても、この発言の画像は残す。
            this.db.prepare('INSERT INTO chat_images SELECT ?, image_id, mime, data FROM chat_images WHERE session_id=? AND image_id=?')
              .run(ev.sessionId, forkFrom, imageId);
          } else {
            const data = images?.get(imageId);
            if (data) this.db.prepare('INSERT INTO chat_images VALUES (?, ?, ?, ?)').run(ev.sessionId, imageId, mimeType, data);
          }
        }
      }
      this.insertEvent(ev);
      if (rec) this.saveSession(rec);
    });
  }

  chatImage(sessionId: string, imageId: string) {
    return this.db.prepare('SELECT mime, data FROM chat_images WHERE session_id=? AND image_id=?')
      .get(sessionId, imageId) as { mime: string; data: Uint8Array } | undefined;
  }

  /** セッション本体をまとめて保存する（あとでまとめて書くことにしたもの） */
  saveSessions(recs: readonly SessionRecord[]): void {
    if (recs.length === 0) return;
    this.transaction(() => {
      for (const r of recs) this.saveSession(r);
    });
  }

  /** 概要に必要な履歴だけを末尾からたどる。ツールの出力や断片は読まない。 */
  *overviewEvents(sessionId: string): Generator<SessionEvent> {
    for (const row of this.stmts.overviewEvents.iterate(sessionId)) yield JSON.parse(row.data as string) as SessionEvent;
  }

  eventsAfter(sessionId: string, afterSeq: number, limit = EVENTS_PAGE): SessionEvent[] {
    return (this.stmts.eventsAfter.all(sessionId, afterSeq, limit) as { data: string }[]).map((r) => JSON.parse(r.data) as SessionEvent);
  }

  /** 直前のページを末尾から探す。確定済みの断片が消えて seq が飛んでも件数がずれない。 */
  eventsBefore(sessionId: string, before: number, limit: number): SessionEvent[] {
    const rows = this.stmts.eventsBefore.all(sessionId, before, limit) as { data: string }[];
    return rows.reverse().map((r) => JSON.parse(r.data) as SessionEvent);
  }

  outputLinks(id: string, db: string) {
    return new Map(this.db.prepare('SELECT path,rid FROM output_links WHERE session_id=? AND db=?').all(id,db).map(r => [String(r.path),String(r.rid)]));
  }

  linkOutput(id: string, db: string, file: string, todo: string) {
    this.db.prepare('INSERT OR REPLACE INTO output_links VALUES (?,?,?,?)').run(id,db,file,todo);
  }

  linkedSessions(db: string, todo: string) {
    return this.db.prepare('SELECT DISTINCT session_id FROM output_links WHERE db=? AND rid=?').all(db,todo).map(r => String(r.session_id));
  }

  receipt(id: string, token: string) {
    const row = this.db.prepare('SELECT accepted FROM send_receipts WHERE session_id=? AND token=?').get(id,token);
    return !row ? 'missing' : row.accepted === -1 ? 'canceled' : row.accepted === 1 ? 'accepted' : 'pending';
  }

  // -1 は取消済み、2 は起動・参照の準備中。従来の 0（受け渡し中・成否不明）と 1（受付済み）は取り消さない。
  // 添付のアップロードより先に取消が届いた場合も、同じ ID の遅着や再送を止める。
  cancelDelivery(id: string, token: string) {
    this.db.prepare(`
      INSERT INTO send_receipts VALUES (?,?, -1)
      ON CONFLICT(session_id, token) DO UPDATE SET accepted=-1 WHERE accepted=2
    `).run(id,token);
    return this.receipt(id,token);
  }

  async deliverOnce(id: string, token: string, send: (beginDispatch: () => void) => Promise<void>) {
    const added = this.db.prepare('INSERT OR IGNORE INTO send_receipts VALUES (?,?,2)').run(id,token);
    if (!added.changes) return this.receipt(id,token);
    try {
      await send(() => {
        const result = this.db.prepare('UPDATE send_receipts SET accepted=0 WHERE session_id=? AND token=? AND accepted=2').run(id,token);
        if (!result.changes) throw new Error('送信を取り消しました');
      });
    } catch (e) {
      if (this.receipt(id, token) === 'canceled') return 'canceled';
      this.db.prepare('DELETE FROM send_receipts WHERE session_id=? AND token=?').run(id,token);
      throw e;
    }
    this.db.prepare('UPDATE send_receipts SET accepted=1 WHERE session_id=? AND token=?').run(id,token);
    return 'accepted';
  }

  searchable(sessionId: string): SessionEvent[] {
    return (this.stmts.searchable.all(sessionId) as { data: string }[]).map(r => JSON.parse(r.data));
  }

  maxSeq(sessionId: string): number {
    const row = this.stmts.maxSeq.get(sessionId) as { m: number | null } | undefined;
    return row?.m ?? 0;
  }

  /** ビュワーの HTML が残すデータ（docs/architecture.md の 5.1「HTML の保存」）。file は HTML の実パス（正規化済み） */
  viewerValue(file: string, key: string): string | null {
    const row = this.stmts.viewerGet.get(file, key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** value が null なら消す */
  setViewerValue(file: string, key: string, value: string | null): void {
    if (value === null) this.stmts.viewerDelete.run(file, key);
    else this.stmts.viewerSet.run(file, key, value, new Date().toISOString());
  }

  /** その HTML が残しているキーの数（key 以外） */
  viewerKeyCount(file: string, exceptKey: string): number {
    return (this.stmts.viewerCount.get(file, exceptKey) as { n: number }).n;
  }

  /** Web Push の登録（docs/architecture.md の 5.3。中身は push.ts の PushSubRecord の JSON） */
  pushSubs(): string[] {
    return (this.stmts.pushAll.all() as { data: string }[]).map((r) => r.data);
  }

  savePushSub(endpoint: string, data: string): void {
    this.stmts.pushSet.run(endpoint, data, new Date().toISOString());
  }

  deletePushSub(endpoint: string): boolean {
    return Number(this.stmts.pushDelete.run(endpoint).changes) > 0;
  }

  /** Hub の再起動をまたいで覚えておく取り直せる値（モデルの一覧など）。無ければ null */
  cacheValue(key: string): string | null {
    const row = this.stmts.cacheGet.get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setCacheValue(key: string, value: string): void {
    this.stmts.cacheSet.run(key, value, new Date().toISOString());
  }

  enqueueOperation(entry: Record<string, string>) {
    this.stmts.enqueue.run(entry.event, entry.project, JSON.stringify(entry));
  }

  pendingOperations(): Record<string, string>[] {
    return this.stmts.pending.all().map(row => JSON.parse(String(row.data)));
  }

  pendingCount(project: string) {
    return Number(this.stmts.pendingCount.get(project)?.n);
  }

  acknowledgeOperations(events: string[]) {
    this.stmts.acknowledge.run(JSON.stringify(events));
  }

  transaction<T>(fn: () => T): T {
    const start = performance.now();
    this.db.exec('BEGIN');
    try {
      const r = fn();
      // COMMIT はディスクへの書き出しを待つことがあるので、中身と分けて添える
      const commit = performance.now();
      this.db.exec('COMMIT');
      const end = performance.now();
      noteSync('DB transaction', end - start, () => `COMMIT ${Math.round(end - commit)}ms`);
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }
}

/**
 * 用意した文の all・get・run・iterate を測り、SLOW_SYNC_MS 以上かかったら文の名前・セッション・行数を WARN に残す（AP-1G11）。
 * node:sqlite は同期なので、遅い文はそのままイベントループを止める
 */
function timeStatements<T extends Record<string, StatementSync>>(stmts: T): T {
  const out = {} as Record<string, StatementSync>;
  for (const [name, stmt] of Object.entries(stmts)) out[name] = timeStatement(name, stmt);
  return out as T;
}

function sessionOf(args: unknown[]): string {
  return typeof args[0] === 'string' ? `・${args[0].slice(0, 8)}` : '';
}

function timeStatement(name: string, stmt: StatementSync): StatementSync {
  const label = `DB ${name}`;
  return new Proxy(stmt, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (typeof v !== 'function') return v;
      if (key === 'all' || key === 'get' || key === 'run') {
        return (...args: unknown[]) => {
          const start = performance.now();
          const r = (v as (...a: unknown[]) => unknown).apply(target, args);
          noteSync(label, performance.now() - start, () => {
            const rows = Array.isArray(r) ? `${r.length} 行` : key === 'run' ? `${String((r as { changes?: unknown })?.changes ?? '?')} 行` : '';
            return `${rows}${sessionOf(args)}`;
          });
          return r;
        };
      }
      if (key === 'iterate') {
        return function* (...args: unknown[]) {
          // 読み手の処理の時間も含む（どちらも同期で、そのあいだループは止まる）
          const start = performance.now();
          let n = 0;
          try {
            for (const row of (v as (...a: unknown[]) => Iterable<unknown>).apply(target, args)) {
              n++;
              yield row;
            }
          } finally {
            noteSync(label, performance.now() - start, () => `${n} 行${sessionOf(args)}`);
          }
        };
      }
      return (v as (...a: unknown[]) => unknown).bind(target);
    },
  });
}
