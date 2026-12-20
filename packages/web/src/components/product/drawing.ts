import DxfParser, { type IArcEntity, type ILwpolylineEntity, type IPoint } from 'dxf-parser';
import type { Model } from './format.ts';

// DXF のモデル空間の輪郭を線分にする。未対応の要素があれば省略を知らせる。
export function drawing(bytes: Uint8Array): Model {
  const doc = new DxfParser().parseSync(new TextDecoder().decode(bytes));
  if (!doc) throw new Error('DXF を読み取れません。');
  const points: number[] = [];
  const skipped = new Set<string>();
  function segment(x: number, y: number, u: number, v: number) {
    if (points.length >= 6_000_000) throw new Error('線分が多すぎます。');
    points.push(x, y, 0, u, v, 0);
  }
  function arc(x: number, y: number, r: number, start: number, angle: number) {
    const n = Math.min(128, Math.max(2, Math.ceil(64 * Math.abs(angle) / Math.PI)));
    for (let i = 0; i < n; i++) {
      const a = start + angle * i / n, b = start + angle * (i + 1) / n;
      segment(x + r * Math.cos(a), y + r * Math.sin(a), x + r * Math.cos(b), y + r * Math.sin(b));
    }
  }
  function edge(a: IPoint & { bulge?: number }, b: IPoint) {
    const k = a.bulge;
    if (!k) return segment(a.x, a.y, b.x, b.y);
    const f = (1 - k*k) / (4*k);
    const x = (a.x + b.x)/2 - (b.y - a.y)*f, y = (a.y + b.y)/2 + (b.x - a.x)*f;
    arc(x, y, Math.hypot(a.x-x, a.y-y), Math.atan2(a.y-y, a.x-x), 4 * Math.atan(k));
  }
  for (const entity of doc.entities) {
    if (entity.visible === false || entity.inPaperSpace) continue;
    if (['LINE','LWPOLYLINE','POLYLINE'].includes(entity.type)) {
      const { vertices: v, shape } = entity as ILwpolylineEntity;
      for (let i = 1; i < v.length; i++) edge(v[i-1], v[i]);
      if (shape && v.length > 1) edge(v[v.length-1], v[0]);
    } else if (entity.type === 'CIRCLE' || entity.type === 'ARC') {
      const { center, radius, startAngle, endAngle } = entity as IArcEntity;
      const sweep = endAngle - startAngle;
      arc(center.x, center.y, radius, startAngle || 0, entity.type === 'CIRCLE' ? 2*Math.PI : sweep > 0 ? sweep : sweep + 2*Math.PI);
    } else skipped.add(entity.type);
  }
  return { kind: 'model', parts: [{ positions: new Float32Array(points) }], unit: '',
    note: 'モデル空間の基本線・円弧のみ' + (skipped.size ? '（省略 ' + [...skipped].join(', ') + '）' : '') };
}
