// ファイルビュワーの HTML から、入力欄に絵を添付する受け口（docs/architecture.md の 5.1「HTML からの添付」）。
//
// HTML はサンドボックスの iframe（allow-same-origin なし）で動くので、Hub の API には触れない。
// 代わりに postMessage で「この絵を入力欄に添付して」「この HTML のデータを残して」とだけ頼める。
// 送信・許可の操作・ほかの API の呼び出しはできない（送信はユーザーが入力欄で押す）。
//   HTML → 画面: agentpwa:hello / agentpwa:attach / agentpwa:detach / agentpwa:insert / agentpwa:store-get / agentpwa:store-set
//               / agentpwa:popout（ページが自分で別タブに開いたので、ペインを閉じてほしい）
//   画面 → HTML: agentpwa:ready / agentpwa:store-ready / agentpwa:attached / agentpwa:rejected / agentpwa:sent / agentpwa:detached
//               / agentpwa:inserted / agentpwa:insert-rejected / agentpwa:store-value / agentpwa:store-saved
// ビュワーで URL（AI が POST /api/sessions/:id/view で開かせたページ）を開いたときも同じ受け口を使う。
// ただし HTML の保存（store）は使えない（ページは自分のオリジンの localStorage を使える）。
import { getPending, dropViewerFile, postTo, putViewerFile } from './pendingFiles.ts';
import { storeGet, storeSet } from './viewerStore.ts';
import { getState, showInfo } from './store.ts';
import { insertDraftText } from './drafts.ts';

/** 添付のファイル名: フォルダの部分と使えない文字を外し、.png で終わるようにする */
export function safeName(name: unknown, id: string): string {
  const raw = typeof name === 'string' && name.trim() ? name : id;
  const base = (raw.split(/[\\/]/).pop() ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"|?*#\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100);
  const stem = base.replace(/\.png$/i, '') || 'markup';
  return `${stem}.png`;
}

/** 1枚の絵の上限（デコードした PNG のバイト数） */
export const MAX_MARKUP_BYTES = 10 * 1024 * 1024;
/** caption の上限（文字数。超えた分は切る） */
export const MAX_CAPTION = 2000;
/** meta の上限（JSON にしたときの文字数） */
export const MAX_META_CHARS = 1024 * 1024;

/** agentpwa:insert で入れられる文字数 */
export const MAX_INSERT = 2000;

const PNG_PREFIX = 'data:image/png;base64,';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

type Msg = Record<string, unknown>;

/** 受け付けられる添付か確かめる。だめなら理由を返す */
export function parseAttach(m: Msg): { id: string; name: string; bytes: Uint8Array; caption?: string; meta?: unknown } | { error: string; id?: string } {
  const id = typeof m.id === 'string' ? m.id : undefined;
  if (!id || id.length > 200) return { error: 'id が正しくありません（200 文字までの文字列）', id };
  if (m.mime !== 'image/png') return { error: '受け付けるのは image/png だけです', id };
  const url = m.dataUrl;
  if (typeof url !== 'string' || !url.startsWith(PNG_PREFIX)) return { error: 'dataUrl は data:image/png;base64, で始まる文字列にしてください', id };
  const b64 = url.slice(PNG_PREFIX.length);
  if (b64.length > Math.ceil(MAX_MARKUP_BYTES / 3) * 4) return { error: `絵は ${MAX_MARKUP_BYTES / 1024 / 1024}MB までです`, id };
  let bytes: Uint8Array;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return { error: 'dataUrl の base64 を読めません', id };
  }
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return { error: 'PNG ではありません', id };
  let caption: string | undefined;
  if (m.caption !== undefined) {
    if (typeof m.caption !== 'string') return { error: 'caption は文字列にしてください', id };
    caption = m.caption.slice(0, MAX_CAPTION);
  }
  let meta: unknown;
  if (m.meta !== undefined) {
    let s: string | undefined;
    try {
      s = JSON.stringify(m.meta);
    } catch {
      return { error: 'meta を JSON にできません', id };
    }
    if (s === undefined) return { error: 'meta を JSON にできません', id };
    if (s.length > MAX_META_CHARS) return { error: `meta は JSON で ${MAX_META_CHARS / 1024 / 1024}MB までです`, id };
    // 構造化複製で届いたものを、JSON にできる形に揃える（Date などを文字にする）
    meta = JSON.parse(s);
  }
  return { id, name: safeName(m.name, id), bytes, caption, meta };
}

/** 入力欄に入れる文字として受け付けられるか。だめなら理由を返す（改行は1つの空白にする。前後の空白は外す） */
export function parseInsert(m: Msg): { text: string } | { error: string } {
  if (typeof m.text !== 'string') return { error: 'text は文字列にしてください' };
  const text = m.text.replace(/\r\n|[\r\n\t]/g, ' ').trim();
  if (!text) return { error: 'text が空です' };
  if (text.length > MAX_INSERT) return { error: `text は ${MAX_INSERT} 文字までです` };
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(text)) return { error: 'text に制御文字は入れられません' };
  return { text };
}

/** 返事に付け返す req（HTML が決める任意の文字列。200 文字まで） */
function reqOf(m: Msg): string | undefined {
  return typeof m.req === 'string' ? m.req.slice(0, 200) : undefined;
}

/**
 * ビュワーの iframe から届いたメッセージを扱う。
 * source はその iframe の contentWindow（呼ぶ側で event.source と照らし合わせ済みのもの）。html はビュワーで開いているファイル（URL のときは URL）。
 * url はビュワーで URL を開いているとき（HTML の保存は使わない）。
 * onPopOut は agentpwa:popout が来たときに呼ぶもの（ペインを閉じて、チャットに「ペインに戻す」を出す）。ないときは何もしない。
 */
export function handleViewerMessage(
  sessionId: string,
  html: string,
  data: unknown,
  source: MessageEventSource,
  opts: { url?: boolean; onPopOut?: () => void } = {},
): void {
  if (!data || typeof data !== 'object') return;
  const m = data as Msg;
  if (typeof m.type !== 'string' || !m.type.startsWith('agentpwa:')) return;
  const st = getState();
  const session = st.sessions[sessionId];
  const canAttach = !!session && st.info?.agents[session.agent]?.attachments === true;

  switch (m.type) {
    case 'agentpwa:hello':
      if (!session) return;
      // 保存（HTML のファイルごと）は、どの AI のセッションでも使える。URL のページには返さない（自分の localStorage を使う）
      if (!opts.url) postTo(source, { type: 'agentpwa:store-ready', v: 1 });
      // 添付できない AI のときは ready を返さない。HTML は「未対応」と出す。insert（文字を入れる）は ready が来たら使える
      if (canAttach) postTo(source, { type: 'agentpwa:ready', v: 1, session: session.title, insert: true });
      return;
    case 'agentpwa:store-get':
      if (session && !opts.url) storeGet(sessionId, html, m, source);
      return;
    case 'agentpwa:store-set':
      if (session && !opts.url) storeSet(sessionId, html, m, source);
      return;
    case 'agentpwa:insert': {
      // 入力欄のカーソルの位置に文字を入れる（添付ではない。送信はユーザーが入力欄で押す）
      const req = reqOf(m);
      const reject = (reason: string) => postTo(source, { type: 'agentpwa:insert-rejected', v: 1, req, reason });
      if (!session) return;
      const p = parseInsert(m);
      if ('error' in p) return reject(p.error);
      if (session.archived) return reject('アーカイブしたセッションには入れられません');
      insertDraftText(sessionId, p.text);
      postTo(source, { type: 'agentpwa:inserted', v: 1, req, text: p.text });
      showInfo(`${p.text.length > 40 ? `${p.text.slice(0, 40)}…` : p.text} を「${session.title}」の入力欄に入れました（送信はまだです）`);
      return;
    }
    case 'agentpwa:attach': {
      const p = parseAttach(m);
      if ('error' in p) {
        postTo(source, { type: 'agentpwa:rejected', v: 1, id: p.id, reason: p.error });
        return;
      }
      if (!canAttach) {
        postTo(source, { type: 'agentpwa:rejected', v: 1, id: p.id, reason: 'このセッションの AI はファイルの添付に対応していません' });
        return;
      }
      if (session.archived) {
        postTo(source, { type: 'agentpwa:rejected', v: 1, id: p.id, reason: 'アーカイブしたセッションには添付できません' });
        return;
      }
      const file = new File([p.bytes as BlobPart], p.name, { type: 'image/png' });
      const r = putViewerFile(sessionId, file, { key: p.id, html, source, caption: p.caption, meta: p.meta });
      if (!r.ok) {
        postTo(source, { type: 'agentpwa:rejected', v: 1, id: p.id, reason: r.reason });
        return;
      }
      postTo(source, { type: 'agentpwa:attached', v: 1, id: p.id, replaced: r.replaced, count: getPending(sessionId).length });
      showInfo(`${p.name} を「${session.title}」の入力欄に${r.replaced ? '差し替えました' : '添付しました'}（送信はまだです）`);
      return;
    }
    case 'agentpwa:detach':
      if (typeof m.id === 'string') dropViewerFile(sessionId, html, m.id);
      return;
    case 'agentpwa:popout':
      // ページの中のボタンで別タブに開いたとき（ヘッダーの「新しいタブで開く」と同じ扱い）。
      // 閉じるのはこのペインだけで、ページは開いたタブで続きを見られる。ペインはチャットの「ペインに戻す」で戻せる
      if (session && opts.onPopOut) setTimeout(opts.onPopOut, 0);
      return;
  }
}
