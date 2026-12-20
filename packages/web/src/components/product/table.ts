import Papa from 'papaparse';
import { archive, relative, xml } from './archive.ts';
import type { Sheet } from './format.ts';

const maxRows = 1000;
const maxCols = 64;
export function delimited(bytes: Uint8Array, delimiter: string): Sheet[] {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('shift_jis').decode(bytes); }
  const { data } = Papa.parse<string[]>(text, { delimiter, preview: maxRows + 1, skipEmptyLines: true });
  const truncated = data.length > maxRows || data.some(row => row.length > maxCols);
  return [{ name: '部品表', rows: data.slice(0, maxRows).map(row => row.slice(0, maxCols)), truncated }];
}

// Excel の保存済みの値のみを読む。数式や外部リンクを実行しない。
export function workbook(bytes: Uint8Array): Sheet[] {
  const files = archive(bytes, /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i);
  const book = files.get('xl/workbook.xml');
  const rels = files.get('xl/_rels/workbook.xml.rels');
  if (!book || !rels) throw new Error('Excel のシート一覧を読み取れません。');
  const strings: string[] = [];
  const shared = files.get('xl/sharedstrings.xml');
  let value = '', inText = false;
  if (shared) xml(shared, name => {
    if (name === 'si') value = '';
    if (name === 't') inText = true;
  }, name => {
    if (name === 'si') strings.push(value);
    if (name === 't') inText = false;
  }, s => { if (inText) value += s; });
  const paths = new Map<string, string>();
  xml(rels, (tag, a) => {
    if (tag === 'Relationship' && a.TargetMode !== 'External') paths.set(a.Id, relative('xl/workbook.xml', a.Target));
  });
  const sheets: Sheet[] = [];
  let cells = 0, length = 0;
  xml(book, (tag, attrs) => {
    if (tag !== 'sheet' || (attrs.state && attrs.state !== 'visible')) return;
    const data = files.get(paths.get(attrs['r:id']) ?? '');
    if (!data) return;
    const sheet: Sheet = { name: attrs.name, rows: [], truncated: false };
    let r = -1, col = -1, type = '';
    xml(data, (name, a) => {
      if (name === 'row') { r = a.r ? Number(a.r) - 1 : r + 1; col = -1; }
      if (name === 'c') {
        const ref = a.r?.match(/^[A-Z]+/)?.[0];
        col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : col + 1;
        type = a.t; value = '';
      }
      if (name === 'v' || name === 't') inText = true;
    }, name => {
      if (name === 'v' || name === 't') inText = false;
      if (name !== 'c' || !value) return;
      if (!(r >= 0 && r < maxRows && col >= 0 && col < maxCols && Number.isInteger(r))) { sheet.truncated = true; return; }
      const display = type === 's' ? strings[Number(value)] ?? '' : value;
      length += display.length;
      if (++cells > 200000 || length > 10000000) throw new Error('セルのデータが多すぎます。');
      (sheet.rows[r] ??= [])[col] = display;
    }, s => { if (inText) value += s; });
    sheets.push(sheet);
  });
  if (!sheets.length) throw new Error('表示できるシートがありません。');
  return sheets;
}
