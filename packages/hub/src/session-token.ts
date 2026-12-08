// セッションの中の AI が Hub の API を呼ぶときの合言葉（X-AgentPWA-Token。docs/architecture.md の 6.8・7）。
//
// 合言葉は HMAC-SHA256(秘密の値, セッション ID) の16進数。秘密の値は dataDir の session-secret に1つだけ作って使い続ける
// （Hub を再起動しても、動いているセッションに伝えた合言葉が変わらないように）。
// Hub はセッションの起動・再開のたびに、そのセッションの合言葉を Hub の説明（hub-guide.ts）に書いて AI に伝える。
// X-AgentPWA-Session だけでは、AI がヘッダーを外したり、一覧で見える別のセッション（「すべて自動」のものなど）の ID を
// 名乗ったりできてしまう。合言葉があれば、そのセッションに伝えた説明を読んだ AI からの呼び出しだと確かめられる。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 合言葉の長さ（16進数の文字数。128 ビット） */
const TOKEN_CHARS = 32;
const SECRET_FILE = 'session-secret';

/** dataDir/session-secret を読む。無い・壊れていれば作る（本人だけが読める権限で書く） */
export function loadSessionSecret(dataDir: string): Buffer {
  const file = path.join(dataDir, SECRET_FILE);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    // 無ければ作る
  }
  const secret = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, secret.toString('hex') + '\n', { mode: 0o600 });
  return secret;
}

export class SessionTokens {
  private readonly secret: Buffer;

  /** secret を省くと、この Hub の中だけで使う値を作る（テスト用。再起動で変わる） */
  constructor(secret?: Buffer) {
    this.secret = secret ?? crypto.randomBytes(32);
  }

  /** セッションの合言葉 */
  token(sessionId: string): string {
    return crypto.createHmac('sha256', this.secret).update(sessionId, 'utf8').digest('hex').slice(0, TOKEN_CHARS);
  }

  /** 合言葉が合っているか（比べる時間で中身が分からないよう、一定時間で比べる） */
  verify(sessionId: string, given: string | undefined): boolean {
    if (!given) return false;
    const want = Buffer.from(this.token(sessionId), 'utf8');
    const got = Buffer.from(given.trim(), 'utf8');
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
}
