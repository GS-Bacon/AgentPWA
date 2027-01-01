import { describe, expect, it } from 'vitest';
import { formatAidbRefs, formatHandoffs, formatPeerMessage } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import type { Item } from '../src/lib/transcript.ts';
import { scopeRequest, suggestProject } from '../src/lib/projectScope.ts';

const session = { status: 'idle', agent: 'codex' } as SessionSummary;
const user = { kind: 'user', key: 'u8', text: '翻訳をお願いします', at: '', messageId:'m', rewindable:false } as const;
const answer = { kind: 'assistant', key: 'a9', text: '【依頼先を確認】翻訳の依頼です。', streaming:false } as const;
const from = {sessionId:'s',title:'例',agent:'claude'} as const;

describe('担当外の依頼', () => {
  it('直近の依頼文だけを下書きに渡し、別件・申し送り・DBの説明を渡さない', () => {
    const text = formatHandoffs(formatAidbRefs(user.text, 'example', ['T-1']), [{from, topic:'別件',text:'資料'}]);
    const result = scopeRequest([{...user,key:'u2',text:'前の依頼'}, {...user,text}, answer],session);
    expect(result).toMatchObject({seq:8,text:user.text,files:false});
  });

  it('作業途中、引用、古い確認、他の AI や自動送信では出さない', () => {
    for (const items of [
      [user, {...answer, streaming:true}], [user,{...answer,text:'例 '+answer.text}],
      [user, answer, user], [{...user, text:formatPeerMessage(from,'別件')}, answer],
      [{...user,text:'[AgentPWA] 自動再開'}, answer],
    ] as Item[][]) expect(scopeRequest(items,session)).toBeUndefined();
    for (const patch of [{status:'running' as const},{scopeDismissed:8},{archived:true}]) {
      expect(scopeRequest([user,answer],{...session,...patch})).toBeUndefined();
    }
  });

  it('担当の合致と同じ AI を優先し、候補を絞れなければ選択を待つ', () => {
    const request = scopeRequest([user,answer],session)!;
    const docs = {name:'文書',scope:'翻訳と校正',path:'/docs',agent:'codex'} as const;
    const other = {...docs, agent:'claude'} as const;
    expect(suggestProject([other,docs],session.agent,request)).toBe(docs);
    expect(suggestProject([docs,{...docs,path:'/other'}],session.agent,request)).toBeUndefined();
    expect(suggestProject([{...docs,scope:'制作'}],session.agent,request)).toBeUndefined();
  });
});
