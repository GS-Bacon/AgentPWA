import { it, expect, describe } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from 'fflate';
import { looksLikePath, standaloneViewerUrl } from '../src/lib/viewer.ts';
import { productFormat, limit } from '../src/components/product/format.ts';
import { parse } from '../src/components/product/parse.ts';

const encode = (s: string) => new TextEncoder().encode(s);
const archive = (entries: Record<string, string>) =>
  new Uint8Array(zipSync(Object.fromEntries(Object.entries(entries).map(([path, s]) => [path, strToU8(s)]))));

describe('製品データのプレビュー', () => {
  it('会話中のファイル名、大文字の拡張子と別タブのパス', () => {
    for (const ext of ['step','stp','stl','3mf','iges','igs','brep','ply','obj','dxf','csv','tsv','xlsx']) {
      expect(looksLikePath('部品/台座.' + ext.toUpperCase())).toBe(true);
      expect(productFormat('台座.' + ext.toUpperCase())).toBe(ext);
    }
    expect(productFormat('test.stp.bak')).toBeUndefined();
    expect(standaloneViewerUrl('id','部品 #1.3mf')).toContain('?viewer=id&path=' + encodeURIComponent('部品 #1.3mf'));
    expect(() => limit(51 * 1024 ** 2, 'step')).toThrow(/50 MB/);
  });

  it.each([['stp', 'simple-basic-cube/cube.stp'], ['igs', 'cube-10x10mm/Cube 10x10.igs'], ['brep', 'cax-if-brep/as1_pe_203.brep']] as const)('OCCT の実ファイル %s を変換', async (format, path) => {
    const source = createRequire(import.meta.url).resolve('occt-import-js/test/testfiles/' + path);
    const result = await parse(format, new Uint8Array(readFileSync(source)));
    expect(result.kind === 'model' && result.parts[0].positions.length).toBeGreaterThan(8);
  }, 30000);

  it('ASCII とバイナリの STL', async () => {
    const ascii = encode('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid a');
    const binary = new Uint8Array(134);
    const view = new DataView(binary.buffer);
    view.setUint32(80, 1, true);
    for (const offset of [92,108,124]) view.setFloat32(offset, 1, true);
    for (const bytes of [ascii, binary]) {
      const result = await parse('stl', bytes);
      expect(result.kind === 'model' && [...result.parts[0].positions]).toEqual([0,0,0, 1,0,0, 0,1,0]);
    }
  });

  it('3MF の別ファイルの部品、複数配置、単位と循環参照', async () => {
    const component = '<component p:path="/3D/Objects/part.model" objectid="8"/>';
    const root = '<model unit="inch" xmlns:p="p"><resources><object id="1"><components>' + component +
      '</components></object></resources><build><item objectid="1"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 10 0 0"/></build></model>';
    const part = '<model><resources><object id="8"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources></model>';
    const result = await parse('3mf', archive({ '3D/3dmodel.model': root, '3D/Objects/part.model': part }));
    expect(result.kind === 'model' && result.parts[1].matrix?.[12]).toBe(254);
    await expect(parse('3mf', archive({ '3D/3dmodel.model': root.replace(component, '<component objectid="1"/>') }))).rejects.toThrow(/循環/);
  });

  it('DXF の輪郭、OBJ と PLY の三角形', async () => {
    const dxf = '0\nSECTION\n2\nENTITIES\n0\nLINE\n10\n0\n20\n0\n11\n1\n21\n1\n0\nENDSEC\n0\nEOF\n';
    const line = await parse('dxf', encode(dxf));
    expect(line.kind === 'model' && [...line.parts[0].positions]).toEqual([0,0,0,1,1,0]);
    const obj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
    const ply = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n';
    for (const format of ['obj', 'ply'] as const) {
      const result = await parse(format, encode(format === 'obj' ? obj : ply));
      expect(result.kind === 'model' && result.parts[0].positions.length).toBe(9);
    }
  });

  it('CSV の引用符、TSV の先頭ゼロ、XLSX の空列と保存済み数式値', async () => {
    const csv = await parse('csv', encode('"A,B",12'));
    expect(csv.kind === 'table' && csv.sheets[0].rows[0]).toEqual(['A,B','12']);
    const tsv = await parse('tsv', encode('0123\t台座'));
    expect(tsv.kind === 'table' && tsv.sheets[0].rows[0]).toEqual(['0123','台座']);
    const book = await parse('xlsx', archive({
      'xl/workbook.xml': '<workbook><sheets><sheet name="部品" r:id="id"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="id" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>台座</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><f>1+1</f><v>2</v></c></row></worksheet>',
    }));
    expect(book.kind === 'table' && book.sheets[0].rows[0]).toEqual(['台座',undefined,'2']);
  });
});
