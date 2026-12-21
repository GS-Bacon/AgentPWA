import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Model } from './format.ts';

const directions = { '全体': [1, -1.4, 1], '正面': [0, -1, 0], '上面': [0, 0, 1], '右側': [1, 0, 0] };
type View = keyof typeof directions;

export default function ModelCanvas({ model, drawing }: { model: Model; drawing: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const fit = useRef<(view: View) => void>(() => {});
  const wireframe = useRef<() => void>(() => {});
  const [activeView, setActiveView] = useState<View>();
  const [wire, setWire] = useState(false);
  const [size, setSize] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const host = stage.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setError('この端末では WebGL 2 を利用できません。');
      return;
    }
    const canvas = renderer.domElement;
    canvas.setAttribute('aria-label', drawing ? 'DXF 図面' : '3D モデル');
    host.appendChild(canvas);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    const scene = new THREE.Scene();
    const content = new THREE.Group();
    const surfaces: THREE.MeshStandardMaterial[] = [];
    const lines = new THREE.LineBasicMaterial({ color: 0x99ddff });
    for (const p of model.parts) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(p.positions, 3));
      if (p.indices) g.setIndex(new THREE.BufferAttribute(p.indices, 1));
      if (drawing) { content.add(new THREE.LineSegments(g, lines)); continue; }
      if (p.normals) g.setAttribute('normal', new THREE.BufferAttribute(p.normals, 3));
      const material = new THREE.MeshStandardMaterial({
        color: p.color ? new THREE.Color().fromArray(p.color) : 0xa4c6e4,
        flatShading: !p.normals, side: THREE.DoubleSide, roughness: 0.62,
      });
      surfaces.push(material);
      const mesh = new THREE.Mesh(g, material);
      if (p.matrix) { mesh.matrix.fromArray(p.matrix); mesh.matrixAutoUpdate = false; }
      content.add(mesh);
    }
    const box = new THREE.Box3().setFromObject(content, true);
    const extent = box.getSize(new THREE.Vector3());
    const radius = extent.length() / 2 || 1;
    content.position.copy(box.getCenter(new THREE.Vector3())).negate();
    scene.add(content);
    const dims = extent.toArray().slice(0, drawing ? 2 : 3).map(d => Number(d.toPrecision(5)));
    setSize('外形目安 ' + dims.join(' × ') + (model.unit ? ' ' + model.unit : '（元の座標値）'));

    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, radius / 100, radius * 10);
    camera.up.set(0, 0, 1);
    const light = new THREE.DirectionalLight(0xffffff, 2.2);
    light.position.set(4, 6, 5);
    camera.add(light, light.target);
    scene.add(camera, new THREE.HemisphereLight(0xf0f6ff, 0xa7b6d1, 1.45));
    const controls = new OrbitControls(camera, canvas);
    controls.enableRotate = !drawing;
    controls.minZoom = 0.05;
    controls.maxZoom = 500;
    if (drawing) {
      controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
      controls.touches.ONE = THREE.TOUCH.PAN;
    }
    // 操作・リサイズ時だけ描き直す。待機中は描画ループを回さない。
    // 移動・拡大縮小では視点の選択を保ち、自由回転で向きが変わったら外す。
    let preset: THREE.Quaternion | undefined;
    const render = () => {
      if (preset && preset.angleTo(camera.quaternion) > 0.0001) {
        preset = undefined;
        setActiveView(undefined);
      }
      renderer.render(scene, camera);
    };
    const resize = () => {
      const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
      const scale = radius * 1.08 / Math.min(w, h);
      camera.left = -w * scale; camera.right = w * scale;
      camera.bottom = -h * scale; camera.top = h * scale;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      render();
    };
    fit.current = (view) => {
      camera.position.fromArray(directions[drawing ? '上面' : view]).normalize().multiplyScalar(radius * 3);
      camera.zoom = 1;
      controls.target.set(0, 0, 0);
      controls.update();
      preset = camera.quaternion.clone();
      setActiveView(view);
      resize();
    };
    wireframe.current = () => {
      for (const mat of surfaces) mat.wireframe = !mat.wireframe;
      setWire(surfaces[0].wireframe);
      render();
    };
    fit.current('全体');
    controls.addEventListener('change', render);
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    return () => {
      observer.disconnect();
      controls.removeEventListener('change', render);
      controls.dispose();
      for (const child of content.children) (child as THREE.Mesh).geometry.dispose();
      for (const mat of surfaces) mat.dispose();
      lines.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [model, drawing]);

  return <>
    {!error && <div className="viewer-toolbar product-bar" role="group" aria-label="表示設定">
      {(Object.keys(directions) as View[]).filter(view => !drawing || view === '全体').map(view =>
        <button className="btn btn-sm" key={view} aria-pressed={drawing ? undefined : activeView === view}
          onClick={() => fit.current(view)}>{view}</button>)}
      {!drawing && <button className="btn btn-sm" aria-pressed={wire} onClick={() => wireframe.current()}>ワイヤー</button>}
      <span className="product-size">{size}</span>
    </div>}
    <div className="product-stage" ref={stage}>{error && <div className="empty" role="alert">{error}</div>}</div>
    {!error && <div className="product-hint">
      <span>{drawing ? 'ドラッグで移動' : 'ドラッグで回転・右ドラッグで移動'}・ホイール／ピンチで拡大縮小</span>
      <span>{model.note}</span>
    </div>}
  </>;
}
