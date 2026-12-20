import { maxFaces, maxParts, type Format, type Model, type Part, type Preview } from './format.ts';

async function model(format: Format, bytes: Uint8Array<ArrayBuffer>): Promise<Model> {
  if (format === '3mf') return (await import('./read3mf.ts')).read3mf(bytes);
  if (format === 'dxf') return (await import('./drawing.ts')).drawing(bytes);
  const parts: Part[] = [];
  if (format === 'stl' || format === 'ply' || format === 'obj') {
    const geometries: import('three').BufferGeometry[] = [];
    if (format === 'stl') {
      const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
      geometries.push(new STLLoader().parse(bytes.buffer));
    } else if (format === 'ply') {
      const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js');
      const geometry = new PLYLoader().parse(bytes.buffer);
      if (!geometry.index) throw new Error('点群のみの PLY は表示できません。');
      geometries.push(geometry);
    } else {
      const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
      const obj = new OBJLoader().parse(new TextDecoder().decode(bytes));
      for (const child of obj.children) if (child.type === 'Mesh') geometries.push((child as import('three').Mesh).geometry);
    }
    for (const g of geometries) parts.push({
      positions: new Float32Array(g.getAttribute('position').array),
      indices: g.index ? new Uint32Array(g.index.array) : undefined,
      normals: g.hasAttribute('normal') ? new Float32Array(g.getAttribute('normal').array) : undefined,
    });
    return { kind: 'model', parts, unit: '', note: '形状のみ・単位指定なし' };
  }
  const { default: init } = await import('occt-import-js');
  const { default: wasm } = await import('occt-import-js/dist/occt-import-js.wasm?url');
  // Node の試験ではパッケージ内の WASM、ブラウザでは Vite が出力した同一サイトの WASM を使う
  const occt = await init(import.meta.env.SSR ? undefined : { locateFile: () => wasm });
  const read = format === 'brep' ? occt.ReadBrepFile : format === 'igs' || format === 'iges' ? occt.ReadIgesFile : occt.ReadStepFile;
  const result = read(bytes, null);
  if (!result.success) throw new Error('CAD の形状を読み取れません。');
  for (const m of result.meshes) {
    const { position, normal } = m.attributes;
    parts.push({ positions: new Float32Array(position.array), indices: new Uint32Array(m.index.array),
      normals: normal ? new Float32Array(normal.array) : undefined, color: m.color });
  }
  return { kind: 'model', parts, unit: format === 'brep' ? '' : 'mm', note: '形状の確認用・製造寸法は元の CAD で確認' };
}

export async function parse(format: Format, bytes: Uint8Array<ArrayBuffer>): Promise<Preview> {
  if (format === 'csv' || format === 'tsv' || format === 'xlsx') {
    const { workbook, delimited } = await import('./table.ts');
    return { kind: 'table', sheets: format === 'xlsx' ? workbook(bytes) : delimited(bytes, format === 'csv' ? ',' : '\t') };
  }
  const data = await model(format, bytes);
  let count = 0;
  if (!data.parts.length) throw new Error('表示できる形状がありません。');
  for (const { positions: p, indices: i, matrix } of data.parts) {
    const n = i?.length ?? p.length/3;
    count += n;
    if (data.parts.length > maxParts || count > maxFaces * 3) throw new Error('部品数または面数が多すぎます。');
    if (!n || n % (format === 'dxf' ? 2 : 3) || p.length % 3 || !p.every(Number.isFinite)
      || i?.some(v => v >= p.length/3) || matrix?.some(v => !Number.isFinite(v))) throw new Error('表示できる形状がありません。');
  }
  return data;
}
