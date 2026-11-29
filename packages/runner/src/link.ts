// 通し番号と送り直しの控え（Hub 側と Runner 側で同じものを使う）。
//
// 通り道（ソケットや ssh）が切れても、この控えは残る。つなぎ直したら、相手が受け取った番号の続きから送り直す。
import type { Readable } from 'node:stream';
import type { Sequenced } from './protocol.ts';

/** 1行を書き込む関数（通り道） */
export type LineWriter = (line: string) => void;

interface Entry {
  s: number;
  line: string;
}

export interface LinkOptions {
  /** 控えの上限（バイト）。あふれたら古いものから捨て、続きから送り直せなくなる */
  maxBytes?: number;
  /** 受け取ったら何ミリ秒以内に ack を返すか */
  ackDelayMs?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export class ReliableLink<Out extends object> {
  /** 最後に送った通し番号 */
  private outSeq = 0;
  /** 相手から受け取った最後の通し番号 */
  inRecv = 0;
  /** 相手に知らせた受け取り番号 */
  private ackedSent = 0;
  private log: Entry[] = [];
  private logBytes = 0;
  /** 控えを捨てたことがあるか（あれば、捨てた分より前からは送り直せない） */
  private trimmedUpTo = 0;
  private writer: LineWriter | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private readonly maxBytes: number;
  private readonly ackDelayMs: number;

  constructor(options: LinkOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.ackDelayMs = options.ackDelayMs ?? 1000;
  }

  get attached(): boolean {
    return this.writer !== null;
  }

  /** 送る。通り道がつながっていなければ控えにだけ積む */
  send(msg: Out): void {
    const s = ++this.outSeq;
    const line = JSON.stringify({ ...msg, s, a: this.inRecv } satisfies Sequenced & object);
    this.log.push({ s, line });
    this.logBytes += line.length;
    this.ackedSent = this.inRecv;
    while (this.logBytes > this.maxBytes && this.log.length > 1) {
      const e = this.log.shift()!;
      this.logBytes -= e.line.length;
      this.trimmedUpTo = e.s;
    }
    this.writer?.(line);
  }

  /** 相手が peerRecv まで受け取っているとき、その続きから送り直せるか */
  canResume(peerRecv: number): boolean {
    if (peerRecv > this.outSeq) return false;
    return peerRecv >= this.trimmedUpTo;
  }

  /** 通り道をつなぐ。相手が受け取った番号より後の控えを送り直す（canResume を確かめてから呼ぶ） */
  attach(writer: LineWriter, peerRecv: number): void {
    this.ack(peerRecv);
    this.writer = writer;
    for (const e of this.log) if (e.s > peerRecv) writer(e.line);
  }

  detach(): void {
    this.writer = null;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }

  /** 最初からやり直す（相手との状態が合わなくなったとき） */
  reset(): void {
    this.detach();
    this.outSeq = 0;
    this.inRecv = 0;
    this.ackedSent = 0;
    this.log = [];
    this.logBytes = 0;
    this.trimmedUpTo = 0;
  }

  /** 相手が a まで受け取った。そこまでの控えを捨てる */
  ack(a: number): void {
    while (this.log.length > 0 && this.log[0]!.s <= a) {
      this.logBytes -= this.log.shift()!.line.length;
    }
  }

  /**
   * 通し番号つきの枠を受け取る。新しいものなら true（処理してよい）、重なって届いたものなら false。
   * 番号が飛んだら（起きないはず）例外を投げる
   */
  receive(frame: Sequenced): boolean {
    this.ack(frame.a);
    if (frame.s <= this.inRecv) return false;
    if (frame.s !== this.inRecv + 1) throw new Error(`通し番号が飛びました（${this.inRecv} の次に ${frame.s}）`);
    this.inRecv = frame.s;
    this.scheduleAck();
    return true;
  }

  private scheduleAck(): void {
    if (this.ackTimer || !this.writer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (this.writer && this.ackedSent < this.inRecv) {
        this.ackedSent = this.inRecv;
        this.writer(JSON.stringify({ t: 'ack', a: this.inRecv }));
      }
    }, this.ackDelayMs);
    this.ackTimer.unref?.();
  }
}

/** 読み取り側を1行ずつに分ける（readline より軽く、\r\n も扱う） */
export function onLines(input: Readable, handler: (line: string) => void): void {
  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line) handler(line);
    }
  });
}
