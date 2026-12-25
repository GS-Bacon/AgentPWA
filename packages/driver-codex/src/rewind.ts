import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Wire } from './rpc.ts';

const limit = 32 * 1024 * 1024;
class RestoreError extends Error {}
function invalid(): never {
  throw new RestoreError('編集履歴の形式を確認できないため、ファイルを戻せません');
}
function conflict(): never {
  throw new RestoreError('ファイルが編集時の状態と異なります。変更を確認するか「会話だけ戻す」を選んでください');
}

// 行の位置・両側の行数・編集後の本文を厳密に照合する。似た別の箇所には適用しない。
function reverseUpdate(text: string, diff: string): string {
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let i = lines[0]?.startsWith('--- ') && lines[1]?.startsWith('+++ ') ? 2 : 0;
  if (!lines[i]) invalid();
  let offset = 0, oldLine = 0, newLine = 0;
  const result: string[] = [];
  let oldEnded = false;
  while (i < lines.length) {
    if (oldEnded) invalid();
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/.exec(lines[i++]);
    if (!header) invalid();
    const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1);
    const start = Number(header[3]) - (newCount ? 1 : 0);
    const gap = start - newLine;
    if (gap < 0 || Number(header[1]) - (oldCount ? 1 : 0) - oldLine !== gap) invalid();
    const from = offset;
    for (let j = 0; j < gap; j++) {
      const end = text.indexOf('\n', offset);
      if (end < 0) conflict();
      offset = end + 1;
    }
    result.push(text.slice(from, offset));
    let before = 0, after = 0;
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      const line = lines[i++];
      if (!/^[ +\-]/.test(line)) invalid();
      const noEnd = lines[i] === '\\ No newline at end of file';
      if (noEnd) i++;
      const content = line.slice(1) + (noEnd ? '' : '\n');
      if (line[0] !== '-') {
        if (!text.startsWith(content, offset)) conflict();
        offset += content.length;
        if (noEnd && offset !== text.length) conflict();
        after++;
      }
      if (line[0] !== '+') {
        if (oldEnded) invalid();
        oldEnded = noEnd;
        result.push(content);
        before++;
      }
    }
    if (before !== oldCount || after !== newCount) invalid();
    // 照合できる行が一つもない削除は、空ファイルへの変更に限る。
    if (!after && text.length) conflict();
    oldLine += gap + before;
    newLine += gap + after;
  }
  if (oldEnded && offset !== text.length) conflict();
  return result.join('') + text.slice(offset);
}

interface FileState {
  text: string;
  mode: number;
  birthtimeMs?: number;
}

function predates(file: FileState, start?: number): boolean {
  return !!file.birthtimeMs && !!start && file.birthtimeMs < start;
}

interface Entry {
  file: string;
  original?: FileState;
  restored?: FileState;
}

function relativePath(root: string, name: unknown) {
  if (typeof name !== 'string' || !name || name.includes('\0') || name.split(path.sep).includes('..')) invalid();
  const file = path.resolve(root, name);
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part =>
    /^(?:\.\.|\.git|\.codex|\.agents)$/i.test(part) || (process.platform === 'win32' && /:|[. ]$/.test(part)))) {
    throw new RestoreError('作業フォルダ外や管理用のファイルは戻せません');
  }
  return relative;
}

async function current(file: string): Promise<FileState | undefined> {
  // 親のリンクも検査し、削除されたファイルの再作成先が外に向くのを防ぐ。
  const parent = path.dirname(file);
  if (path.relative(parent, await realpath(parent))) throw new RestoreError('リンク先のファイルは戻せません');
  const stat = await lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new RestoreError('リンクや通常ファイル以外は戻せません');
  if (stat.size > limit) throw new RestoreError('ファイルが大きすぎるため戻せません');
  const data = await readFile(file);
  if (data.includes(0) || !isUtf8(data)) throw new RestoreError('UTF-8 のテキストだけを戻せます');
  return { text: data.toString(), mode: stat.mode & 0o777, birthtimeMs: stat.birthtimeMs };
}

// 既存ファイルを途中まで書き換えない。新規作成時は他の作業による同名の作成を拒否する。
async function replace(file: string, expected?: FileState, next?: FileState) {
  const verify = async () => {
    const now = await current(file);
    if (now?.text !== expected?.text || now?.mode !== expected?.mode) conflict();
  };
  await verify();
  if (!next) return unlink(file);
  const temp = path.join(path.dirname(file), '.rewind-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(next.text);
      await handle.chmod(next.mode);
    } finally {
      await handle.close();
    }
    if (expected) {
      await verify();
      await rename(temp, file);
    } else await link(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export class FileRewind {
  private changes: Wire[] = [];
  private seen = new Set<string>();
  private bytes = 0;

  /** 新しいターンから順に受け取り、各ターン内でも最後の編集から戻す。 */
  collect(turn: Wire) {
    if (!turn.id || this.seen.has(turn.id) || turn.status === 'inProgress' ||
        !Array.isArray(turn.items) || (turn.itemsView && turn.itemsView !== 'full')) invalid();
    this.seen.add(turn.id);
    for (const item of turn.items.slice().reverse()) {
      if (item.type !== 'fileChange' || item.status === 'declined' || item.status === 'failed') continue;
      if (item.status !== 'completed' || !Array.isArray(item.changes) || !item.changes.length) invalid();
      for (const change of item.changes.slice().reverse()) {
        if (typeof change?.diff !== 'string' || change.diff.includes('\0')) invalid();
        this.count(change.diff);
        this.changes.push({ ...change, startedAtMs: item.startedAtMs });
      }
    }
  }

  private count(text: string) {
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > limit) throw new RestoreError('編集履歴とファイルの合計が 32 MiB を超えるため戻せません');
  }

  async restore(cwd: string, revert?: () => Promise<void>) {
    if (!this.changes.length) {
      if (revert) return revert();
      throw new RestoreError('この範囲に Codex のファイル編集履歴がありません。コマンドによる変更は対象外です');
    }
    const applied: Entry[] = [];
    const entries = new Map<string, Entry>();
    const root = await realpath(cwd).catch(() => { throw new RestoreError('作業フォルダを確認できません'); });
    const entry = async (name: unknown) => {
      const file = path.join(root, relativePath(cwd, name));
      const saved = entries.get(file);
      if (saved) return saved;
      const original = await current(file);
      if (original) this.count(original.text);
      const value: Entry = { file, original, restored: original };
      entries.set(file, value);
      return value;
    };
    let reverting = false;
    try {
      // すべての差分をメモリ上で戻してから、ファイルごとに一度だけ反映する。
      for (const { path: name, kind, diff, startedAtMs } of this.changes) {
        const target = await entry(name);
        if (kind?.type === 'add') {
          const file = target.restored;
          // add でも既存ファイルを上書きできる。作成が編集より古い場合は消さない。
          if (!file || file.text !== diff || predates(file, startedAtMs)) conflict();
          target.restored = undefined;
        } else if (kind?.type === 'delete') {
          if (target.restored) conflict();
          target.restored = { text: diff, mode: 0o600 };
        } else if (kind?.type === 'update') {
          const move = kind.move_path ?? kind.movePath;
          const source = move ? await entry(move) : target;
          if (!source.restored || (move && (target.restored || predates(source.restored, startedAtMs)))) conflict();
          const suffix = '\n\nMoved to: ' + move;
          const patch = move && diff.endsWith(suffix) ? diff.slice(0, -suffix.length) : diff;
          const text = move && !patch.trim() ? source.restored.text : reverseUpdate(source.restored.text, patch);
          target.restored = { ...source.restored, text };
          if (move) {
            target.restored.birthtimeMs = undefined;
            source.restored = undefined;
          }
        } else invalid();
      }
      for (const item of entries.values()) {
        if (item.original?.text === item.restored?.text) continue;
        await replace(item.file, item.original, item.restored);
        applied.push(item);
      }
      reverting = true;
      await revert?.();
    } catch (error) {
      let failed = false;
      for (const item of applied.reverse()) {
        try { await replace(item.file, item.restored, item.original); }
        catch { failed = true; }
      }
      if (failed) throw new RestoreError('巻き戻しに失敗し、一部のファイルを元に戻せませんでした。作業フォルダを確認してください');
      if (reverting || error instanceof RestoreError) throw error;
      throw new RestoreError('ファイルを戻せません。作業フォルダと読み書きの権限を確認してください');
    }
  }
}
