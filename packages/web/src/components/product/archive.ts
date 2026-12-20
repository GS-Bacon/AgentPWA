import { unzipSync, strFromU8 } from 'fflate';
import { SaxesParser } from 'saxes';

// 展開するのは必要な XML のみ。画像やマクロ、外部リソースは読み込まない。
export function archive(bytes: Uint8Array, include: RegExp) {
  let remaining = 80 * 1024 * 1024;
  let count = 0;
  const files = unzipSync(bytes, { filter(file) {
    if (!include.test(file.name)) return false;
    remaining -= file.originalSize;
    if (remaining < 0 || ++count > 512) throw new Error('展開後のデータが大きすぎます。');
    return true;
  } });
  return new Map(Object.entries(files).map(([name, data]) => [name.toLowerCase(), data]));
}

export function xml(data: Uint8Array, open: (name: string, attrs: Record<string, string>) => void,
  close?: (name: string) => void, text?: (s: string) => void) {
  const parser = new SaxesParser();
  const local = (s: string) => s.slice(s.lastIndexOf(':') + 1);
  parser.on('doctype', () => { throw new Error('DOCTYPE を含むファイルは表示できません。'); });
  parser.on('opentag', (tag) => open(local(tag.name), tag.attributes));
  if (close) parser.on('closetag', (tag) => close(local(tag.name)));
  if (text) { parser.on('text', text); parser.on('cdata', text); }
  parser.write(strFromU8(data)).close();
}

// ZIP の中でだけ相対パスを解決する
export function relative(base: string, path: string) {
  return new URL(path, 'https://archive.invalid/' + base).pathname.slice(1).toLowerCase();
}
