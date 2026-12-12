// AI で選べるモデルの一覧（v17）。Hub が Driver から聞いたものを、AI ごとに 1 回だけ読み込んで覚えておく。
// Driver が対応していない AI（/api/info の agents.<AI>.models が false）は undefined のまま（固定の一覧を使う）。
import { useEffect, useSyncExternalStore } from 'react';
import type { AgentKind, ModelInfo } from '@agentpwa/shared';
import { api } from './api.ts';
import { useStore } from './store.ts';
import { rememberModelLabels } from './models.ts';

/** 取れなかったときに、もう一度聞くまでの時間 */
const RETRY_MS = 60_000;

const lists = new Map<AgentKind, ModelInfo[]>();
const loading = new Set<AgentKind>();
const failedAt = new Map<AgentKind, number>();
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function load(agent: AgentKind): void {
  if (lists.has(agent) || loading.has(agent)) return;
  if (Date.now() - (failedAt.get(agent) ?? 0) < RETRY_MS) return;
  loading.add(agent);
  api
    .models(agent)
    .then((list) => {
      if (!list?.length) return;
      rememberModelLabels(list);
      lists.set(agent, list);
      for (const fn of listeners) fn();
    })
    .catch(() => {
      // 取れなくても固定の一覧で選べるので、知らせずに後でまた聞く
      failedAt.set(agent, Date.now());
    })
    .finally(() => loading.delete(agent));
}

/** その AI のモデルの一覧。まだ読み込んでいない・Driver が対応していなければ undefined */
export function useModelList(agent: AgentKind): ModelInfo[] | undefined {
  const supported = useStore((s) => s.info?.agents?.[agent]?.models === true);
  const list = useSyncExternalStore(subscribe, () => lists.get(agent));
  useEffect(() => {
    if (supported) load(agent);
  }, [supported, agent]);
  return supported ? list : undefined;
}
