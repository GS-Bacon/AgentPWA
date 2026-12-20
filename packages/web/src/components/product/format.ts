// Hub が返す実ファイルのパスを使う。既存のファイル取得範囲は広げない。
const formats = ['step', 'stp', 'iges', 'igs', 'brep', 'stl', '3mf', 'obj', 'ply', 'dxf', 'csv', 'tsv', 'xlsx'] as const;
export type Format = typeof formats[number];

export function productFormat(path: string): Format | undefined {
  const ext = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase();
  return formats.find((f) => f === ext);
}

export interface Part {
  positions: Float32Array;
  indices?: Uint32Array;
  normals?: Float32Array;
  color?: number[];
  matrix?: number[];
}

export type Model = { kind: 'model'; parts: Part[]; unit: string; note?: string };
export type Sheet = { name: string; rows: string[][]; truncated: boolean };
export type Preview = Model | { kind: 'table'; sheets: Sheet[] };
export type Reply = Preview | { kind: 'error'; message: string };

export const maxFaces = 2_000_000;
export const maxParts = 5000;
export function limit(bytes: number, format: Format) {
  const mb = ['csv', 'tsv', 'xlsx', 'dxf'].includes(format) ? 10 : 50;
  if (bytes > mb * 1024 * 1024) throw new Error('プレビューの上限は ' + mb + ' MB です。');
}
