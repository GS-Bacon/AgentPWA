import { describe, expect, it, vi } from 'vitest';
import { formatAidbRefs, type SessionEvent } from '@agentpwa/shared';
import { Store } from '../src/db.ts';
import { collectOutputs } from '../src/outputs.ts';
import { NoticeSchedule, allowedNotice, readRules } from '../src/notice-rules.ts';
import type { Notice, SessionSummary } from '../src/api.ts';

describe('会話の成果物', () => {
  it('編集成功と明示したリンクだけを残し、巻き戻しと重複を除く', () => {
    const store = new Store(':memory:');
    try {
      const rows = [
        {type:'message',role:'user',messageId:'u',text:formatAidbRefs('@ZZ-1234 確認','test',['ZZ-1234'])},
        {type:'tool',state:'done',name:'apply_patch',paths:['a.ts','b.tmp','../x','/xtra/a.ts','/xtra/.env','temp/n.txt','.env']},
        {type:'tool',state:'done',name:'Read',paths:['b.ts']},
        {type:'tool',state:'failed',name:'Edit',paths:['c.ts']},
        {type:'tool',state:'done',name:'Write',paths:['a.ts']},
        {type:'message',role:'assistant',messageId:'a',text:'成果物：[図](d%20e.pdf) [外部](https://example.com)'},
        {type:'message',role:'user',messageId:'v',text:'変更'},
        {type:'tool',state:'done',name:'Write',paths:['z.ts']},
        {type:'rewound',messageId:'v'},
      ];
      rows.forEach((r,i) => store.insertEvent({...r,sessionId:'s',seq:i+1,at:'2026-01-01'} as SessionEvent));
      const items = collectOutputs('/root',store.searchable('s'),'test');
      expect(items.map(x => x.path)).toEqual(['d e.pdf','a.ts']);
      expect(collectOutputs('/root', store.searchable('s'), 'test', ['/xtra']).map(x => x.path)).toEqual(['d e.pdf','a.ts','/xtra/a.ts']);
      expect(items[1]).toMatchObject({todo:'ZZ-1234',answer:6});
      store.linkOutput('s','test','a.ts','ZZ-1234');
      expect(store.linkedSessions('test','ZZ-1234')).toEqual(['s']);
      store.linkOutput('s','test','a.ts','');
      expect(store.linkedSessions('test','ZZ-1234')).toEqual([]);
      expect(store.outputLinks('s','test').get('a.ts')).toBe('');
    } finally { store.close(); }
  });

  it('並行した同じ送信は待ち扱いにし、成功後の重複も防ぐ', async () => {
    const store = new Store(':memory:');
    try {
      const send = vi.fn(async (beginDispatch: () => void) => beginDispatch());
      const first = store.deliverOnce('s','id',send);
      expect(store.receipt('s','id')).toBe('pending');
      expect(store.cancelDelivery('s','id')).toBe('pending');
      expect(await store.deliverOnce('s','id',send)).toBe('pending');
      await first;
      expect(await store.deliverOnce('s','id',send)).toBe('accepted');
      expect(send).toHaveBeenCalledTimes(1);
    } finally { store.close(); }
  });
});

describe('通知の設定', () => {
  const n: Notice = {kind:'done',title:'完了',body:'',url:'/',tag:'a'};
  it('日をまたぐ休止、確認の例外、会話のミュートを判定する', () => {
    const rules = readRules({quiet:{start:'22:00',end:'07:00',zone:'Asia/Tokyo',bypass:true}});
    const now = new Date('2026-01-01T15:00Z');
    expect(allowedNotice(n,rules,undefined,now)).toBe(false);
    expect(allowedNotice(n,rules,undefined,new Date('2026-01-01T22:00Z'))).toBe(true);
    const q = {...n,kind:'approval' as const};
    expect(allowedNotice(q,rules,undefined,now)).toBe(true);
    expect(allowedNotice(q,rules,{muteUntil:+now+1000} as SessionSummary,now)).toBe(false);
  });
  it('まとめた完了から既読を除き、未回答の質問のみ再通知する', () => {
    vi.useFakeTimers();
    const scheduler = new NoticeSchedule();
    try {
      const send = vi.fn();
      const submit = (tag:string,kind:Notice['kind']) =>
        scheduler.submit('device',{...n,tag,kind},{batch:5,repeat:15},o => o.tag !== 'read',send);
      for (const tag of ['a','b','read']) submit(tag,'done');
      expect(send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(300000);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({title:'2件の作業が完了しました'}));
      submit('read','question');
      submit('waiting','question');
      vi.advanceTimersByTime(1800000);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({tag:'waiting'}));
    } finally { scheduler.close(); vi.useRealTimers(); }
  });
});
