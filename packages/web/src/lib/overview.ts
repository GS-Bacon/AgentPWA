import type { UsageInfo } from '@agentpwa/hub/api';

export function usageSnapshot(u: UsageInfo, now: number) {
  const expired = !!u.resetsAt && Date.parse(u.resetsAt) <= now;
  return { ...u, expired, percent: expired ? undefined : u.percent };
}

export function uniqueTodos<T extends { db: string; questions: number }>(items: T[]) {
  return Array.from(new Map(items.map(t => [t.db, t])).values()).sort((a,b) => b.questions - a.questions);
}
