import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** 同じ親の中でだけ名前を変える。移動できないときにコピー・完全削除へ切り替えない。 */
export interface TrashMove {
  path: string;
  id: string;
  root: string;
  restore: boolean;
  identity: string;
}

function checkedDir(p: string) {
  const stat = fs.lstatSync(p, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(fs.realpathSync.native(p), p) !== '') {
    throw new Error('リンクや実体の違うフォルダは移動できません');
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

export function projectIdentity(p: string): string {
  if (!path.isAbsolute(p)) throw new Error('絶対パスで指定してください');
  return checkedDir(p);
}

export function moveProjectFolder(a: TrashMove): null {
  if (!/^[a-f0-9-]{36}$/.test(a.id) || !path.isAbsolute(a.path) || !path.isAbsolute(a.root)) throw new Error('移動先が不正です');
  const dir = path.resolve(a.path);
  const parent = path.dirname(dir);
  const trash = path.join(parent, '.agentpwa-trash-' + a.id);
  const source = a.restore ? trash : dir;
  const dest = a.restore ? dir : trash;
  const rel = path.relative(fs.realpathSync.native(a.root), dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /(^|[\\/])\.agentpwa-trash-/i.test(dir)) {
    throw new Error('ルート直下またはその下にあるプロジェクトだけ移動できます');
  }
  for (const p of [os.homedir(), process.cwd()]) {
    const r = path.relative(dir, fs.realpathSync.native(p));
    if (!r.startsWith('..') && !path.isAbsolute(r)) throw new Error('ホームや実行中のアプリを含むフォルダは移動できません');
  }
  checkedDir(parent);
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error('移動先に別のファイルまたはフォルダがあります');
  if (checkedDir(source) !== a.identity) throw new Error('確認したフォルダが変わりました');
  fs.renameSync(source, dest);
  return null;
}
