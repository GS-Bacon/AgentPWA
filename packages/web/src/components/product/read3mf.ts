import { Matrix4 } from 'three';
import { archive, relative, xml } from './archive.ts';
import { maxFaces, maxParts, type Part, type Model } from './format.ts';

interface Ref { key: string; transform: Matrix4 }
interface Resource { children: Ref[]; mesh?: Part }

function transform(value?: string) {
  if (!value) return new Matrix4();
  const v = value.trim().split(/\s+/).map(Number);
  if (v.length !== 12 || !v.every(Number.isFinite)) throw new Error('3MF の配置が不正です。');
  return new Matrix4().fromArray([v[0],v[1],v[2],0, v[3],v[4],v[5],0, v[6],v[7],v[8],0, v[9],v[10],v[11],1]);
}

export function read3mf(bytes: Uint8Array): Model {
  const files = archive(bytes, /(?:\.model$|^_rels\/.rels$)/i);
  let root = '3d/3dmodel.model';
  const rels = files.get('_rels/.rels');
  if (rels) xml(rels, (name, a) => {
    if (name === 'Relationship' && a.Type?.endsWith('/3dmodel')) root = relative('', a.Target);
  });
  if (!files.has(root)) throw new Error('3MF のモデルがありません。');
  const resources = new Map<string, Resource>();
  const build: Ref[] = [];
  let unit = 'millimeter';
  let faces = 0;
  for (const [path, data] of files) {
    if (!path.endsWith('.model')) continue;
    let object: Resource | undefined;
    let positions: number[] = [], indices: number[] = [];
    xml(data, (name, a) => {
      if (name === 'model' && path === root) unit = a.unit ?? unit;
      if (name === 'object') {
        object = { children: [] };
        resources.set(path + '#' + a.id, object);
      }
      if (name === 'vertex') positions.push(+a.x, +a.y, +a.z);
      if (name === 'triangle') {
        if (++faces > maxFaces) throw new Error('3MF の面数が多すぎます。');
        const ids = [+a.v1, +a.v2, +a.v3];
        if (!ids.every((i) => Number.isInteger(i) && i >= 0 && i < positions.length / 3)) throw new Error('3MF の頂点番号が不正です。');
        indices.push(...ids);
      }
      if (name === 'component' || (name === 'item' && path === root)) {
        // 分割したモデルを参照する Production 拡張にも対応
        const target = Object.entries(a).find(([k]) => k.endsWith(':path'))?.[1];
        const ref = { key: (target ? relative(path, target) : path) + '#' + a.objectid, transform: transform(a.transform) };
        if (name === 'item') build.push(ref);
        else object?.children.push(ref);
      }
    }, (name) => {
      if (name === 'mesh' && object) {
        object.mesh = { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
        positions = []; indices = [];
      }
      if (name === 'object') object = undefined;
    });
  }
  const mm = new Map([['micron', 0.001], ['millimeter', 1], ['centimeter', 10], ['inch', 25.4], ['foot', 304.8], ['meter', 1000]]).get(unit);
  if (!mm) throw new Error('3MF の単位を認識できません。');
  const parts: Part[] = [];
  let visits = 0;
  function append(ref: Ref, parent: Matrix4, depth: number) {
    if (++visits > maxParts * 2 || depth > 64) throw new Error('3MF の参照が多すぎるか、循環しています。');
    const resource = resources.get(ref.key);
    if (!resource) throw new Error('3MF の参照先が見つかりません。');
    const world = parent.clone().multiply(ref.transform);
    if (resource.mesh) parts.push({ ...resource.mesh, matrix: Array.from(world.elements) });
    for (const child of resource.children) append(child, world, depth + 1);
  }
  for (const ref of build) append(ref, new Matrix4().makeScale(mm, mm, mm), 0);
  return { kind: 'model', parts, unit: 'mm', note: '形状のみ・印刷設定は対象外' };
}
