import { readQuery, type Query } from './todoQuery.ts';
import type { AgentKind } from '@agentpwa/shared';
import { parseTodoUrl } from './push.ts';

export interface TodoLocation {
  db: string;
  path: string;
  agent?: AgentKind;
  coll?: string;
  id?: string;
  query?: string;
  conditions?: Query;
  value?: string | null;
  questions?: boolean;
  catalogFilter?: string;
  child?: { collection: string; id: string } | null;
}

/** 絞り込みやプロジェクトのパスは Hub へ送らないよう、通知と同じく # の後ろに置く。 */
export function todoHash(t: TodoLocation): string {
  const q = new URLSearchParams({ path: t.path });
  if (t.agent) q.set('agent', t.agent);
  if (t.coll) q.set('coll', t.coll);
  if (t.id) q.set('id', t.id);
  if (t.conditions && (t.conditions.order.length || t.conditions.filters.length)) q.set('conditions', JSON.stringify(t.conditions));
  if (t.query) q.set('q', t.query);
  if (t.value != null) q.set('value', t.value);
  if (t.questions) q.set('questions', '1');
  if (t.catalogFilter) q.set('model', t.catalogFilter);
  if (t.child) {
    q.set('child', t.child.collection);
    q.set('childId', t.child.id);
  }
  return `#/t/${encodeURIComponent(t.db)}?${q}`;
}

export function standaloneTodoParams({ search, hash }: Pick<Location, 'search' | 'hash'>): TodoLocation | null {
  if (new URLSearchParams(search).get('todo') !== '1') return null;
  try {
    const t = parseTodoUrl(hash);
    if (!t) return null;
    const q = new URLSearchParams(hash.slice(hash.indexOf('?') + 1));
    const collection = q.get('child');
    const id = q.get('childId');
    return { ...t, ...(q.has('conditions') ? { conditions: readQuery(q.get('conditions')) } : {}), query: q.get('q') ?? '', value: q.get('value'), questions: q.has('questions'),
      catalogFilter: q.get('model') ?? '', child: collection && id ? { collection, id } : null };
  } catch {
    return null;
  }
}
