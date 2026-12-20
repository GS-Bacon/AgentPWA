// 左の一覧の編集時は、検索・表示状態にかかわらず登録順に全件を出す。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FolderEntry } from '@agentpwa/hub/api';
import { AgentIcon, IconGear, ProjectSwatch } from '../components/Icons.tsx';
import { ProjectSettings } from '../components/ProjectSettings.tsx';
import { AGENT_LABEL } from '../lib/format.ts';
import { projectDropIndex, projectKey } from '../lib/projects.ts';
import { moveProject } from '../lib/store.ts';

type Drag = { key: string; id: number; startY: number; x: number; y: number; active: boolean };

/** 行の中央を越えたら次の境界にする。つまみの外に出ても、一覧内なら移動できる。 */
function boundaryAt(list: HTMLElement, x: number, y: number): number | null {
  const box = list.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  for (let i = 0; i < list.children.length; i++) {
    const row = list.children[i].getBoundingClientRect();
    if (y < row.top + row.height / 2) return i;
  }
  return list.children.length;
}

export function ProjectEditor({ folders }: { folders: FolderEntry[] }) {
  const [open, setOpen] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const expanded = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const frame = useRef(0);
  const [moving, setMoving] = useState('');
  const [boundary, setBoundary] = useState<number | null>(null);

  useLayoutEffect(() => {
    expanded.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  function cancel() {
    drag.current = null;
    cancelAnimationFrame(frame.current);
    setMoving('');
    setBoundary(null);
  }

  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || !drag.current) return;
      e.preventDefault();
      cancel();
    }
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancel);
      cancelAnimationFrame(frame.current);
    };
  }, []);

  // 指を端で止めていても、画面外の行まで送れるようにする。
  function preview() {
    const el = list.current;
    const d = drag.current;
    if (!el || !d?.active) return;
    const at = boundaryAt(el, d.x, d.y);
    setBoundary(at);
    if (at === null) return;
    const { top, bottom } = el.getBoundingClientRect();
    const speed = d.y < top + 36 ? -6 : d.y > bottom - 36 ? 6 : 0;
    const before = el.scrollTop;
    el.scrollTop += speed;
    if (before !== el.scrollTop) frame.current = requestAnimationFrame(preview);
  }

  function move(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.active && Math.abs(e.clientY - d.startY) < 5) return;
    d.active = true;
    d.x = e.clientX;
    d.y = e.clientY;
    setMoving(d.key);
    cancelAnimationFrame(frame.current);
    preview();
  }

  function drop(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    cancel();
    if (!d.active || !list.current) return;
    const at = boundaryAt(list.current, e.clientX, e.clientY);
    const from = folders.findIndex((f) => projectKey(f.path, f.agent) === d.key);
    if (at !== null && from >= 0) void moveProject(folders[from], projectDropIndex(from, at));
  }

  return (
    <>
      <p className="project-edit-help muted">名前を押して設定を開く<br />左のつまみをドラッグして並べ替え</p>
      <div className="project-edit-list" ref={list} onPointerMove={move} onPointerUp={drop}
        onLostPointerCapture={(e) => { if (drag.current?.id === e.pointerId) cancel(); }}>
        {folders.map((f, index) => {
          const key = projectKey(f.path, f.agent);
          const label = `${f.name}（${AGENT_LABEL[f.agent]}）`;
          const selected = key === open;
          const edge = boundary === index ? 'before' : boundary === folders.length && index === boundary - 1 ? 'after' : undefined;
          return (
            <div key={key} className="project-edit-row" data-edge={edge} ref={selected ? expanded : undefined}>
              <div className="project-edit-head" data-moving={moving === key}>
                <button
                  className="btn btn-ghost project-grip"
                  aria-label={`${label} を並べ替え`}
                  data-hover="ドラッグまたは ↑ ↓ キーで並べ替え"
                  onPointerDown={(e) => {
                    if (!e.isPrimary || e.button !== 0 || drag.current) return;
                    list.current!.setPointerCapture(e.pointerId);
                    drag.current = { key, id: e.pointerId, startY: e.clientY, x: e.clientX, y: e.clientY, active: false };
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                    e.preventDefault();
                    void moveProject(f, index + (e.key === 'ArrowUp' ? -1 : 1));
                  }}
                >
                  <svg width="16" height="20" viewBox="0 0 16 20" aria-hidden="true" fill="currentColor">
                    <circle cx="5" cy="4" r="1.6" /><circle cx="11" cy="4" r="1.6" />
                    <circle cx="5" cy="10" r="1.6" /><circle cx="11" cy="10" r="1.6" />
                    <circle cx="5" cy="16" r="1.6" /><circle cx="11" cy="16" r="1.6" />
                  </svg>
                </button>
                <button className="project-toggle" aria-expanded={selected} aria-label={`${label} の設定`}
                  data-hover={`${label}\n${f.path}`} onClick={() => setOpen(selected ? '' : key)}>
                  <AgentIcon agent={f.agent} />
                  <span className="ellipsis">{f.name}</span>
                  <ProjectSwatch color={f.color} />
                  {f.archived ? <small className="muted">保管中</small> : f.hidden && <small className="muted">非表示</small>}
                  <IconGear size={15} />
                </button>
              </div>
              {selected && <div className="project-edit-fields"><ProjectSettings folder={f} index={index} count={folders.length} compact /></div>}
            </div>
          );
        })}
      </div>
    </>
  );
}
