// 入力欄の添付ファイル: 選んだ・貼り付けた・ドロップしたファイルを、送信用（base64）に変える。
import type { Attachment } from '@agentpwa/shared';

/** 1回の送信で添付できる数と合計の大きさ（Hub の上限と同じ） */
export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

/** 画像の長い辺をこの大きさまで縮める（Claude は大きな画像を内部で縮めるので、送る量を減らす） */
const MAX_IMAGE_SIDE = 2000;
/** 画像をそのまま画像として渡せる上限（これを超えると Driver がファイルとして保存する） */
const MAX_IMAGE_BYTES = 3_500_000;
const RESIZABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface PendingFile {
  id: string;
  file: File;
  /** 画像のときのサムネイル（object URL。外すときに revoke する） */
  preview?: string;
  /** ファイルビュワーの HTML で書き込んで「確定して添付」した絵（lib/viewerBridge.ts） */
  viewer?: ViewerMarkup;
}

/** ビュワーの HTML から届いた絵の付帯情報 */
export interface ViewerMarkup {
  /** HTML 側の id（同じ HTML から同じ id が来たら差し替える） */
  key: string;
  /** 送り元の HTML（プロジェクトからの相対パス） */
  html: string;
  /** 送り元の iframe の window（送信したこと・外したことを知らせ返す） */
  source?: MessageEventSource;
  /** 絵の説明（送信時に本文の末尾に足す） */
  caption?: string;
  /** 3D 上の場所・視点・線など（送信時に .json にまとめて添付する） */
  meta?: unknown;
}

let counter = 0;

export function toPending(file: File, viewer?: ViewerMarkup): PendingFile {
  return { id: `f${Date.now().toString(36)}-${counter++}`, file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined, viewer };
}

export function releasePending(p: PendingFile): void {
  if (p.preview) URL.revokeObjectURL(p.preview);
}

/** 貼り付けた画像には名前が無い（image.png になる）ので、時刻を付けて区別できるようにする */
export function nameForPasted(file: File): File {
  if (file.name && file.name !== 'image.png' && file.name !== 'image.jpeg') return file;
  const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '');
  return new File([file], `screenshot-${stamp}.${ext}`, { type: file.type });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      resolve(s.slice(s.indexOf(',') + 1));
    };
    r.onerror = () => reject(r.error ?? new Error('ファイルを読めませんでした'));
    r.readAsDataURL(blob);
  });
}

/** 大きな画像を縮める。縮める必要が無い・縮められないときは元のまま返す */
async function shrinkImage(file: File): Promise<Blob> {
  if (!RESIZABLE.has(file.type)) return file;
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return file;
  }
  const side = Math.max(bmp.width, bmp.height);
  if (side <= MAX_IMAGE_SIDE && file.size <= MAX_IMAGE_BYTES) {
    bmp.close();
    return file;
  }
  const scale = Math.min(1, MAX_IMAGE_SIDE / side);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const encode = (type: string, quality?: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  // スクリーンショット（PNG）は文字がつぶれないよう PNG のまま。大きすぎるときだけ JPEG にする
  let out = await encode(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.9);
  if (out && out.size > MAX_IMAGE_BYTES) out = await encode('image/jpeg', 0.85);
  return out && out.size < file.size ? out : file;
}

/** 送信用に変える（画像は必要なら縮める） */
export async function toAttachment(file: File): Promise<Attachment> {
  const blob = file.type.startsWith('image/') ? await shrinkImage(file) : file;
  const mimeType = blob.type || file.type || 'application/octet-stream';
  let name = file.name || 'file';
  // JPEG にしたときは拡張子を合わせる
  if (mimeType === 'image/jpeg' && file.type !== 'image/jpeg') name = name.replace(/\.[^.]+$/, '') + '.jpg';
  return { name, mimeType, data: await blobToBase64(blob) };
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * ビュワーで書き込んだ絵の説明（caption）と付帯情報（meta）を、AI に届く形にする（docs/architecture.md の 5.1）。
 * - caption は、本文の末尾に「[ビュワーで書き込んだ絵]」の段落として足す（何枚目の画像の説明かを添える）。
 * - meta は、1回の送信ぶんを1つの .json（viewer-markup-<時刻>.json）にまとめて添付する。meta が1つも無ければ添付しない。
 * attachments は files を toAttachment で変えたもの（同じ順）。
 */
export function viewerNotes(files: readonly PendingFile[], attachments: readonly Attachment[], now = new Date()): { text: string; json?: Attachment } {
  const items: { image: string; imageIndex: number; id: string; html: string; caption?: string; meta?: unknown }[] = [];
  let imageNo = 0;
  files.forEach((f, i) => {
    const a = attachments[i];
    if (a.mimeType.startsWith('image/')) imageNo++;
    if (!f.viewer) return;
    items.push({ image: a.name, imageIndex: imageNo, id: f.viewer.key, html: f.viewer.html, caption: f.viewer.caption, meta: f.viewer.meta });
  });
  if (items.length === 0) return { text: '' };
  const hasMeta = items.some((x) => x.meta !== undefined);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '');
  const jsonName = `viewer-markup-${stamp}.json`;
  const lines = ['[ビュワーで書き込んだ絵]'];
  for (const x of items) lines.push(`- 画像 ${x.imageIndex} 枚目（${x.image}。${x.html} で書き込み）: ${x.caption?.trim() || '（説明なし）'}`);
  if (hasMeta) lines.push(`3D 上の場所・視点・線などのデータは、添付の ${jsonName} にあります（items[].image が画像のファイル名）。`);
  const text = lines.join('\n');
  if (!hasMeta) return { text };
  const body = JSON.stringify({ kind: 'agentpwa-viewer-markup', v: 1, items }, null, 2);
  return { text, json: { name: jsonName, mimeType: 'application/json', data: utf8Base64(body) } };
}
