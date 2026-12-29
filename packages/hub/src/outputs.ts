import path from 'node:path';
import { findAidbRefIds, splitAidbRefs, splitHandoffs, type SessionEvent } from '@agentpwa/shared';
import type { SessionOutput } from './api.ts';
import { effectiveEvents } from './state.ts';

// ファイルの中身や差分は読まず、成功した編集と、回答で明示された成果物を集める。
export function collectOutputs(cwd: string, events: SessionEvent[], db?: string, roots: string[] = []): SessionOutput[] {
  const paths = /^[A-Za-z]:|^\\\\/.test(cwd) ? path.win32 : path.posix;
  const map = new Map<string, SessionOutput>();
  let todo: string | undefined;
  const pending = new Set<SessionOutput>();
  function add(raw: string, e: SessionEvent) {
    if (!raw || raw.length > 4096 || /[\0\r\n]|^[a-z]+:\/\//i.test(raw)) return;
    const absolute = paths.resolve(cwd, raw);
    // 除外規則は所属先からの相対パスに適用する。追加先は絶対パスをキーにして同名ファイルを区別する。
    const extra = roots.find(root => {
      const r = paths.relative(root, absolute);
      return !paths.isAbsolute(r) && r !== '..' && !r.startsWith('..' + paths.sep);
    });
    const rel = paths.relative(extra ?? cwd, absolute).split(paths.sep).join('/');
    if (!rel || paths.isAbsolute(rel) || /(^|\/)(?:\.\.|\.git|node_modules|\.cache|tmp|temp|\.env(?:\..*)?|~\$[^/]*)($|\/)|(?:~|\.tmp|\.swp)$/i.test(rel)) return;
    const file = extra ? absolute.split(paths.sep).join('/') : rel;
    const item = { path: file, at: e.at, todo };
    const key = paths === path.win32 ? file.toLowerCase() : file;
    map.delete(key);
    map.set(key, item);
    pending.add(item);
  }
  for (const e of effectiveEvents(events)) {
    if (e.type === 'tool' && e.state === 'done' && /^(apply_patch|Write|Edit|MultiEdit|NotebookEdit)$/i.test(e.name)) {
      for (const p of e.paths ?? []) add(p, e);
    }
    if (e.type !== 'message' || e.parentToolId) continue;
    if (e.role === 'user') {
      pending.clear();
      const ref = splitAidbRefs(splitHandoffs(e.text).text);
      const ids = ref && ref.db === db ? findAidbRefIds(ref.text) : [];
      todo = ids.length === 1 ? ids[0] : undefined;
    } else {
      for (const line of e.text.split('\n')) {
        if (!/^[\s*#-]*成果物\s*[：:]/.test(line)) continue;
        for (const m of line.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
          try { add(decodeURIComponent(m[1]), e); } catch { /* 不正なリンクは無視 */ }
        }
      }
      for (const item of pending) item.answer = e.seq;
    }
  }
  return [...map.values()].reverse();
}
