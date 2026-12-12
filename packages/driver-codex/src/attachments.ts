// 添付を app-server の入力に変換する。保存先は Codex が動く同じマシン上に置く。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Attachment, AttachmentInfo } from '@agentpwa/shared';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_ATTACHMENTS = 10;
const MAX_BYTES = 20 * 1024 * 1024;

export type CodexInput = { type: 'text'; text: string; text_elements: [] }
  | { type: 'localImage'; path: string }
  | { type: 'skill'; name: string; path: string };

export interface AttachmentStore {
  /** 同期の Runner 用保存先と互換にする。Driver は save の返したパスを使う。 */
  dir?(sessionId: string): string;
  /** app-server とそのツールから読める絶対パスを返す。再開後も内容を維持すること。 */
  save(sessionId: string, name: string, data: Buffer): string | Promise<string>;
}

/** パスを落とし、Windows でも使える名前にする。予約名は保存時の UUID 接頭辞で避ける。 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '').slice(-100) || 'file';
}

/** ローカルの一時保存先。停止時には消さず、Codex の会話再開からも参照できるようにする。 */
export function createLocalAttachmentStore(root = path.join(os.tmpdir(), 'agentpwa-codex-attachments')): AttachmentStore {
  return {
    async save(sessionId, name, data) {
      const dir = path.resolve(root, createHash('sha256').update(sessionId).digest('hex'));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${randomUUID()}-${safeFileName(name)}`);
      await writeFile(file, data, { flag: 'wx', mode: 0o600 });
      return file;
    },
  };
}

export async function buildUserInput(sessionId: string, text: string, attachments: Attachment[] | undefined, store: AttachmentStore | undefined): Promise<{ input: CodexInput[]; infos: AttachmentInfo[] }> {
  const files = attachments ?? [];
  if (files.length && !store) throw new Error('このマシンの添付ファイルの保存先が設定されていません');
  if (files.length > MAX_ATTACHMENTS) throw new Error(`添付できるファイルは ${MAX_ATTACHMENTS} 件までです`);
  // Hub を通さない呼び出しでも、全件の検証が済むまで保存・送信しない。
  let total = 0;
  const decoded = files.map((file) => {
    if (typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255 ||
        typeof file.mimeType !== 'string' || file.mimeType.length > 200) throw new Error('添付ファイルの名前か種類が正しくありません');
    if (typeof file.data !== 'string' || file.data.length > Math.ceil(MAX_BYTES / 3) * 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data) || file.data.length % 4 === 1 ||
        (file.data.endsWith('=') && file.data.length % 4 !== 0)) throw new Error('添付ファイルの中身が正しくありません');
    const data = Buffer.from(file.data, 'base64');
    total += data.length;
    if (total > MAX_BYTES) throw new Error('添付ファイルは合計 20MB までです');
    return { file, data, mimeType: file.mimeType.toLowerCase() };
  });
  const input: CodexInput[] = [];
  const infos: AttachmentInfo[] = [];
  const paths: string[] = [];
  for (const { file, data, mimeType } of decoded) {
    const saved = await store!.save(sessionId, file.name, data);
    if (IMAGE_TYPES.has(mimeType)) input.push({ type: 'localImage', path: saved });
    else paths.push(saved);
    infos.push({ name: file.name, mimeType, size: data.length });
  }
  const body = paths.length ? `${text.trim() ? `${text}\n\n` : ''}添付ファイル（読み取りツールで読めます）:\n${paths.map((p) => `- ${JSON.stringify(p)}`).join('\n')}` : text;
  if (body.trim()) input.push({ type: 'text', text: body, text_elements: [] });
  if (!input.length) throw new Error('指示が空です');
  return { input, infos };
}
