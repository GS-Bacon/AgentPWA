import type { Notice, SessionSummary } from './api.ts';

export interface NoticeRules {
  batch?: number;
  repeat?: number;
  quiet?: {start: string; end: string; bypass: boolean; zone: string};
  projects?: Record<string, 'off' | 'important'>;
}

export function readRules(value: unknown): NoticeRules {
  const r = (value ?? {}) as NoticeRules;
  const q = r.quiet;
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  const result: NoticeRules = {};
  if (r.batch && [5,15,30].includes(r.batch)) result.batch = r.batch;
  if (r.repeat && [15,30,60].includes(r.repeat)) result.repeat = r.repeat;
  if (q && clock.test(q.start) && clock.test(q.end) && typeof q.zone === 'string') {
    try {
      new Intl.DateTimeFormat('en',{timeZone:q.zone});
      result.quiet = {start:q.start,end:q.end,bypass:q.bypass === true,zone:q.zone};
    } catch { /* 不正な地域名は無視 */ }
  }
  if (r.projects && typeof r.projects === 'object') {
    result.projects = Object.fromEntries(Object.entries(r.projects).filter(([,v]) => v === 'off' || v === 'important'));
  }
  return result;
}

export function allowedNotice(n: Notice, rules: NoticeRules, session?: SessionSummary, now = new Date()) {
  if (session) {
    if (session.archived || (session.muteUntil ?? 0) > +now) return false;
    const level = rules.projects?.[session.agent + ':' + session.cwd];
    if (level === 'off' || (level === 'important' && n.kind === 'done')) return false;
  }
  const q = rules.quiet;
  if (!q || (q.bypass && (n.kind === 'approval' || n.kind === 'question'))) return true;
  const time = now.toLocaleTimeString('en-GB',{timeZone:q.zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  return q.start <= q.end ? time < q.start || time >= q.end : time < q.start && time >= q.end;
}

// 端末ごとに完了をまとめる。再通知は、同じ依頼がまだ残っているときに一度だけ。
export class NoticeSchedule {
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private batches = new Map<string, Map<string,Notice>>();
  private later(minutes: number, run: () => void) {
    const timer = setTimeout(() => {this.timers.delete(timer); run();},minutes*60000);
    this.timers.add(timer);
  }
  submit(key: string, n: Notice, rules: NoticeRules, valid: (n: Notice) => boolean, deliver: (n: Notice) => void) {
    if (n.kind === 'done' && rules.batch) {
      const group = this.batches.get(key);
      if (group) { group.set(n.tag,n); return; }
      const entries = new Map([[n.tag,n]]);
      this.batches.set(key,entries);
      this.later(rules.batch,() => {
        this.batches.delete(key);
        const live = [...entries.values()].filter(valid);
        if (!live.length) return;
        deliver(live.length === 1 ? live[0] : {kind:'done',title:live.length + '件の作業が完了しました',
          body:live.map(x => x.title.replace(/^完了: /,'')).join('・').slice(0,160),url:'/',tag:'agentpwa:completed'});
      });
      return;
    }
    deliver(n);
    if (rules.repeat && (n.kind === 'approval' || n.kind === 'question')) {
      this.later(rules.repeat,() => { if (valid(n)) deliver({...n,title:'再通知　' + n.title}); });
    }
  }
  close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.batches.clear();
  }
}
