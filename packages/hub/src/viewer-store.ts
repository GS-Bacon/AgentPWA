// ビュワーで開いた HTML が残すデータ（docs/architecture.md の 5.1「HTML の保存」）。
//
// ビュワーの HTML はサンドボックスの iframe（オリジンが null）で動くので、localStorage が使えない。
// 代わりに画面が postMessage で頼まれて、ここに HTML のファイルごと（実パス）に保存する。
// セッションや端末が変わっても、同じファイルを開けば同じデータが戻る。
import path from 'node:path';
import type { ViewerStoreValue } from './api.ts';
import type { Store } from './db.ts';
import type { ResolvedFile } from './files.ts';
import { HttpError } from './sessions.ts';

/** キーの長さの上限 */
export const MAX_VIEWER_KEY = 200;
/** 1つの値の上限（文字数） */
export const MAX_VIEWER_VALUE = 4 * 1024 * 1024;
/** 1つの HTML が残せるキーの数 */
export const MAX_VIEWER_KEYS = 50;

/** 保存のときの HTML の名前: 実パス。Windows はパスの大文字小文字を区別しないので小文字にそろえる */
export function viewerFileKey(f: Pick<ResolvedFile, 'real'>, platform: NodeJS.Platform = process.platform): string {
  const p = path.normalize(f.real);
  return platform === 'win32' ? p.toLowerCase() : p;
}

function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !key || key.length > MAX_VIEWER_KEY) throw new HttpError(400, `key は ${MAX_VIEWER_KEY} 文字までの文字列にしてください`);
  return key;
}

export function readViewerValue(store: Store, f: ResolvedFile, key: unknown): ViewerStoreValue {
  if (f.kind !== 'html') throw new HttpError(400, '保存できるのは HTML のファイルだけです');
  const k = checkKey(key);
  return { key: k, value: store.viewerValue(viewerFileKey(f), k) };
}

export function writeViewerValue(store: Store, f: ResolvedFile, key: unknown, value: unknown): ViewerStoreValue {
  if (f.kind !== 'html') throw new HttpError(400, '保存できるのは HTML のファイルだけです');
  const k = checkKey(key);
  if (value !== null && typeof value !== 'string') throw new HttpError(400, 'value は文字列か null にしてください');
  if (typeof value === 'string' && value.length > MAX_VIEWER_VALUE) throw new HttpError(413, `value は ${MAX_VIEWER_VALUE / 1024 / 1024}MB（文字数）までです`);
  const file = viewerFileKey(f);
  if (value !== null && store.viewerKeyCount(file, k) >= MAX_VIEWER_KEYS) throw new HttpError(400, `1つの HTML が残せるキーは ${MAX_VIEWER_KEYS} 個までです`);
  store.setViewerValue(file, k, value);
  return { key: k, value };
}
