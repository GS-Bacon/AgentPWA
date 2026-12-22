import { describe, expect, it } from 'vitest';
import { adaptiveIdleMs, type DriverEvent, type SessionEvent } from '@agentpwa/shared';
import { AUTO_RESUME_MAX, applyEvent, clearLater, isUnread, markLater, markRead, markUnread, newRecord, rankOf, recoverAfterRestart, sortRecords, titleFromPrompt, type SessionRecord } from '../src/state.ts';

function rec(id = 's1', now = '2026-11-24T00:00:00.000Z'): SessionRecord {
  return newRecord({ id, agent: 'claude', title: 't', cwd: 'C:\\w', folderName: 'w', permissionMode: 'ask', now, started: true });
}

/** イベント列を順に適用する（seq と時刻は自動で振る）。 */
function play(r: SessionRecord, events: DriverEvent[], startMinute = 1): SessionRecord {
  let cur = r;
  events.forEach((e, i) => {
    const at = new Date(Date.UTC(2026, 10, 24, 0, startMinute + i)).toISOString();
    cur = applyEvent(cur, { ...e, sessionId: cur.id, seq: cur.lastSeq + 1, at } as SessionEvent);
  });
  return cur;
}

it('待機開始時の空き容量と割合で 5・10・20 分を選ぶ', () => {
  const idle = (free: number, total: number) => adaptiveIdleMs(free * 2 ** 30, total * 2 ** 30) / 60_000;
  expect([idle(1, 4), idle(3, 64), idle(2, 8), idle(6, 32), idle(4, 16)]).toEqual([5, 5, 10, 10, 20]);
});

it('トークン内訳は絶対値で置換し、内訳なしの通知に古い値を残さない', () => {
  const tokens = { input: 100, cached: 80, output: 3 };
  const ev = { type: 'context', usedTokens: 103, windowTokens: 500, tokens, totals: tokens } as const;
  const current = play(rec(), [ev, ev]);
  expect(current.context?.totals).toEqual(tokens);
  expect(play(current, [{ type: 'context', usedTokens: 80 }]).context).toEqual({ usedTokens: 80, windowTokens: 500 });
});

describe('状態遷移', () => {
  it('starting → running → waiting_approval → running → idle', () => {
    let r = rec();
    r = play(r, [{ type: 'status', status: 'running' }]);
    expect(r.status).toBe('running');
    r = play(r, [
      { type: 'approval_request', requestId: 'p1', kind: 'command', title: 'コマンドの実行許可', command: 'npm test', choices: ['allow', 'deny'] },
      { type: 'status', status: 'waiting_approval' },
    ], 2);
    expect(r.status).toBe('waiting_approval');
    expect(r.pendingApprovals.map((a) => a.requestId)).toEqual(['p1']);
    expect(r.activity).toBe('コマンドの実行許可: npm test');
    r = play(r, [
      { type: 'approval_resolved', requestId: 'p1', decision: 'allow' },
      { type: 'status', status: 'running' },
    ], 4);
    expect(r.status).toBe('running');
    expect(r.pendingApprovals).toEqual([]);
    r = play(r, [{ type: 'status', status: 'idle' }], 6);
    expect(r.status).toBe('idle');
    expect(r.lastSeq).toBe(6);
  });

  it('許可要求が複数あれば、すべて解決するまで残る', () => {
    let r = play(rec(), [
      { type: 'status', status: 'running' },
      { type: 'approval_request', requestId: 'a', kind: 'command', title: 'x', choices: ['allow'] },
      { type: 'approval_request', requestId: 'b', kind: 'command', title: 'y', choices: ['allow'] },
      { type: 'status', status: 'waiting_approval' },
      { type: 'approval_resolved', requestId: 'a', decision: 'allow' },
    ]);
    expect(r.pendingApprovals.map((a) => a.requestId)).toEqual(['b']);
    expect(r.status).toBe('waiting_approval');
  });

  it('質問は waiting_input → question_resolved → running', () => {
    let r = play(rec(), [
      { type: 'status', status: 'running' },
      { type: 'question', requestId: 'q1', prompt: '443 と 8443 のどちらにしますか？', options: ['443', '8443'] },
      { type: 'status', status: 'waiting_input' },
    ]);
    expect(rankOf(r)).toBe(2);
    expect(r.pendingQuestions).toHaveLength(1);
    r = play(r, [{ type: 'question_resolved', requestId: 'q1' }, { type: 'status', status: 'running' }], 5);
    expect(r.pendingQuestions).toEqual([]);
    expect(rankOf(r)).toBe(4);
  });

  it('stopped になったら未解決の要求を消す', () => {
    const r = play(rec(), [
      { type: 'status', status: 'running' },
      { type: 'approval_request', requestId: 'a', kind: 'command', title: 'x', choices: ['allow'] },
      { type: 'status', status: 'waiting_approval' },
      { type: 'status', status: 'stopped' },
    ]);
    expect(r.pendingApprovals).toEqual([]);
    expect(rankOf(r)).toBe(6);
  });

  it('resume_token を覚える', () => {
    const r = play(rec(), [{ type: 'resume_token', token: 'abc' }]);
    expect(r.resumeToken).toBe('abc');
  });

  it('permission_mode を現在の権限モードにする', () => {
    let r = play(rec(), [{ type: 'permission_mode', mode: 'plan' }]);
    expect(r.permissionMode).toBe('plan');
    r = play(r, [{ type: 'error', message: '切り替えられません', fatal: false }], 2);
    expect(r.permissionMode).toBe('plan');
    r = play(r, [{ type: 'permission_mode', mode: 'auto' }], 3);
    expect(r.permissionMode).toBe('auto');
  });

  it('状態が変わらない status では statusSince を変えない', () => {
    const r1 = play(rec(), [{ type: 'status', status: 'running' }]);
    const r2 = play(r1, [{ type: 'status', status: 'running' }], 10);
    expect(r2.statusSince).toBe(r1.statusSince);
  });
});

describe('既読管理', () => {
  it('作業後に idle になると未読、読むと既読', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }, { type: 'message', messageId: 'm', role: 'assistant', text: '完了しました' }, { type: 'status', status: 'idle' }]);
    expect(isUnread(r)).toBe(true);
    expect(rankOf(r)).toBe(3);
    r = markRead(r);
    expect(isUnread(r)).toBe(false);
    expect(rankOf(r)).toBe(6);
  });

  it('起動直後の idle（作業していない）は未読にしない', () => {
    const r = play(rec(), [{ type: 'status', status: 'idle' }]);
    expect(isUnread(r)).toBe(false);
  });

  it('古い seq で既読にしても、後のターン終了は未読のまま', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }]);
    const seenAt = r.lastSeq;
    r = play(r, [{ type: 'status', status: 'idle' }], 3);
    r = markRead(r, seenAt);
    expect(isUnread(r)).toBe(true);
  });

  it('readSeq は戻らず、lastSeq を超えない', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }, { type: 'status', status: 'idle' }]);
    r = markRead(r, 999);
    expect(r.readSeq).toBe(r.lastSeq);
    const same = markRead(r, 1);
    expect(same).toBe(r);
  });

  it('「未読にする」で印を付けると、既読のアイドルも停止も未読になり、既読にすると外れる', () => {
    for (const status of ['idle', 'stopped'] as const) {
      let r = markRead(play(rec(), [{ type: 'status', status: 'running' }, { type: 'status', status }]));
      expect(isUnread(r)).toBe(false);
      r = markUnread(r);
      expect(isUnread(r)).toBe(true);
      expect(rankOf(r)).toBe(3);
      // 新しいイベントが無くても、既読にすれば印は外れる
      r = markRead(r);
      expect(r.markedUnread).toBe(false);
      expect(rankOf(r)).toBe(6);
    }
  });
});

describe('並べ替え', () => {
  it('許可待ち → 質問 → 完了・未読 → 実行中 → アイドルの順', () => {
    const idleRead = markRead(play(rec('idle-read'), [{ type: 'status', status: 'running' }, { type: 'status', status: 'idle' }]));
    const running = play(rec('running'), [{ type: 'status', status: 'running' }]);
    const unread = play(rec('unread'), [{ type: 'status', status: 'running' }, { type: 'status', status: 'idle' }]);
    const question = play(rec('question'), [{ type: 'status', status: 'waiting_input' }]);
    const approval = play(rec('approval'), [{ type: 'status', status: 'waiting_approval' }]);
    const stopped = play(rec('stopped'), [{ type: 'status', status: 'stopped' }]);
    const sorted = sortRecords([idleRead, running, stopped, unread, question, approval]).map((r) => r.id);
    expect(sorted.slice(0, 4)).toEqual(['approval', 'question', 'unread', 'running']);
    expect(sorted.slice(4).sort()).toEqual(['idle-read', 'stopped']);
  });

  it('同じ順位では待ちが長い順', () => {
    const early = play(rec('early'), [{ type: 'status', status: 'waiting_approval' }], 1);
    const late = play(rec('late'), [{ type: 'status', status: 'waiting_approval' }], 30);
    expect(sortRecords([late, early]).map((r) => r.id)).toEqual(['early', 'late']);
  });

  it('アイドル・停止は最近動いた順', () => {
    const old = play(rec('old'), [{ type: 'status', status: 'stopped' }], 1);
    const recent = play(rec('recent'), [{ type: 'status', status: 'stopped' }], 50);
    expect(sortRecords([old, recent]).map((r) => r.id)).toEqual(['recent', 'old']);
  });

  it('ピン止めは順位にかかわらず先頭、その次に未読', () => {
    const approval = play(rec('approval'), [{ type: 'status', status: 'waiting_approval' }]);
    const pinnedIdle = { ...play(rec('pinned-idle'), [{ type: 'status', status: 'stopped' }]), pinned: true };
    const pinnedRunning = { ...play(rec('pinned-running'), [{ type: 'status', status: 'running' }]), pinned: true };
    const marked = markUnread(play(rec('marked'), [{ type: 'status', status: 'stopped' }]));
    const idle = play(rec('idle'), [{ type: 'status', status: 'stopped' }], 40);
    const sorted = sortRecords([idle, marked, approval, pinnedIdle, pinnedRunning]).map((r) => r.id);
    expect(sorted).toEqual(['pinned-running', 'pinned-idle', 'approval', 'marked', 'idle']);
  });
});

describe('あとで返信', () => {
  it('印を付けると既読になり、許可待ち以外は「あとで」（5）に入る。返答が届いても上に戻らない', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }, { type: 'status', status: 'waiting_input' }]);
    expect(rankOf(r)).toBe(2);
    r = markLater(r, '2026-11-24T01:00:00.000Z');
    expect(r.laterSince).toBe('2026-11-24T01:00:00.000Z');
    expect(r.readSeq).toBe(r.lastSeq);
    expect(rankOf(r)).toBe(5);
    r = play(r, [{ type: 'status', status: 'running' }, { type: 'status', status: 'idle' }], 10);
    expect(isUnread(r)).toBe(true);
    expect(rankOf(r)).toBe(5);
    // 許可待ちはこれまでどおり先頭
    r = play(r, [{ type: 'status', status: 'waiting_approval' }], 20);
    expect(rankOf(r)).toBe(1);
  });

  it('付け直しても時刻は変えない。外す・「未読にする」で外れる', () => {
    let r = markLater(play(rec(), [{ type: 'status', status: 'stopped' }]), '2026-11-24T01:00:00.000Z');
    expect(markLater(r, '2026-11-24T02:00:00.000Z').laterSince).toBe('2026-11-24T01:00:00.000Z');
    expect(clearLater(r).laterSince).toBeUndefined();
    r = markUnread(r);
    expect(r.laterSince).toBeUndefined();
    expect(rankOf(r)).toBe(3);
  });

  it('並びは 実行中 → あとで（付けた順） → アイドル', () => {
    const running = play(rec('running'), [{ type: 'status', status: 'running' }]);
    const idle = play(rec('idle'), [{ type: 'status', status: 'stopped' }], 50);
    const later2 = markLater(play(rec('later2'), [{ type: 'status', status: 'waiting_input' }]), '2026-11-24T02:00:00.000Z');
    const later1 = markLater(play(rec('later1'), [{ type: 'status', status: 'stopped' }]), '2026-11-24T01:00:00.000Z');
    expect(sortRecords([idle, later2, later1, running]).map((r) => r.id)).toEqual(['running', 'later1', 'later2', 'idle']);
  });
});

describe('Hub 再起動', () => {
  it('作業中だったセッションは stopped にする', () => {
    for (const status of ['starting', 'running', 'waiting_approval', 'waiting_input'] as const) {
      const r = play(rec(), [{ type: 'status', status }]);
      expect(recoverAfterRestart(r)?.status).toBe('stopped');
    }
  });

  it('返答待ちだったセッションは、問い・承認が取り消されたことを理由に書く', () => {
    const q = recoverAfterRestart(play(rec(), [{ type: 'status', status: 'waiting_input' }]));
    expect(q?.reason).toContain('問いは取り消された');
    const a = recoverAfterRestart(play(rec(), [{ type: 'status', status: 'waiting_approval' }]));
    expect(a?.reason).toContain('承認の要求は取り消された');
    expect(recoverAfterRestart(play(rec(), [{ type: 'status', status: 'running' }]))?.reason).toContain('自動で再開します');
  });

  it('自動で再開するのは、AI が作業していた（running）ものだけ', () => {
    expect(recoverAfterRestart(play(rec(), [{ type: 'status', status: 'running' }]))?.autoResume).toBe(true);
    for (const status of ['starting', 'waiting_approval', 'waiting_input'] as const) {
      expect(recoverAfterRestart(play(rec(), [{ type: 'status', status }]))?.autoResume).toBe(false);
    }
  });

  it('人が中断を押した後のものは、自動で再開しない', () => {
    const r = { ...play(rec(), [{ type: 'status', status: 'running' }]), interruptRequested: true };
    const fix = recoverAfterRestart(r);
    expect(fix?.status).toBe('stopped');
    expect(fix?.autoResume).toBe(false);
  });

  it('ターンを終えずに上限まで自動で再開したものは、もう再開しない', () => {
    const r = { ...play(rec(), [{ type: 'status', status: 'running' }]), autoResumeCount: AUTO_RESUME_MAX };
    const fix = recoverAfterRestart(r);
    expect(fix?.autoResume).toBe(false);
    expect(fix?.reason).toContain('自動では再開しません');
  });

  it('状態が変わると自動で再開する印は外れ、ターンが終わると回数と中断の印も外れる', () => {
    let r: SessionRecord = { ...play(rec(), [{ type: 'status', status: 'stopped' }]), autoResume: true, autoResumeCount: 1 };
    r = play(r, [{ type: 'status', status: 'starting' }]);
    expect(r.autoResume).toBeUndefined();
    expect(r.autoResumeCount).toBe(1);
    r = { ...play(r, [{ type: 'status', status: 'running' }]), interruptRequested: true };
    r = play(r, [{ type: 'status', status: 'idle' }]);
    expect(r.autoResumeCount).toBeUndefined();
    expect(r.interruptRequested).toBeUndefined();
  });

  it('idle / stopped / error はそのまま', () => {
    for (const status of ['idle', 'stopped', 'error'] as const) {
      const r = play(rec(), [{ type: 'status', status }]);
      expect(recoverAfterRestart(r)).toBeNull();
    }
  });
});

describe('セッション名', () => {
  it('既定の名前なら、最初のユーザー発言を名前にする', () => {
    const r = play({ ...rec(), title: '新しいセッション' }, [{ type: 'message', messageId: 'u', role: 'user', text: 'CI を直して' }]);
    expect(r.title).toBe('CI を直して');
    const r2 = play(r, [{ type: 'message', messageId: 'u2', role: 'user', text: '別の話' }]);
    expect(r2.title).toBe('CI を直して');
  });
});

describe('titleFromPrompt', () => {
  it('最初の行を40文字までにする', () => {
    expect(titleFromPrompt('\nPWAの雛形を作成\n詳細')).toBe('PWAの雛形を作成');
    expect(titleFromPrompt('')).toBe('新しいセッション');
    expect(titleFromPrompt('あ'.repeat(50))).toHaveLength(40);
  });
});

describe('会話の圧縮', () => {
  it('圧縮中・圧縮後を覚え、ユーザーが次に送ると外す', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }, { type: 'compact', compactId: 'c1', state: 'running' }]);
    expect(r.compact).toMatchObject({ compactId: 'c1', state: 'running', at: '2026-11-24T00:02:00.000Z' });
    expect(r.activity).toBe('会話を圧縮しています…');
    r = play(r, [{ type: 'compact', compactId: 'c1', state: 'done', trigger: 'auto', preTokens: 200100, postTokens: 15000 }], 3);
    expect(r.compact).toEqual({ compactId: 'c1', state: 'done', at: '2026-11-24T00:02:00.000Z', trigger: 'auto', preTokens: 200100, postTokens: 15000 });
    expect(r.activity).toBe('会話を圧縮しました');
    // 要約だけの続きのイベントでは、前の値を残す
    r = play(r, [{ type: 'compact', compactId: 'c1', state: 'done', summary: '要約' }], 4);
    expect(r.compact).toMatchObject({ state: 'done', trigger: 'auto', preTokens: 200100 });
    r = play(r, [{ type: 'status', status: 'idle' }, { type: 'message', messageId: 'u1', role: 'user', text: '次' }], 5);
    expect(r.compact).toBeUndefined();
  });

  it('圧縮中にセッションが止まったら、途中で終わったことにする', () => {
    let r = play(rec(), [{ type: 'status', status: 'running' }, { type: 'compact', compactId: 'c1', state: 'running' }]);
    r = play(r, [{ type: 'status', status: 'stopped', reason: 'Hub の再起動で中断されました' }], 3);
    expect(r.compact?.state).toBe('failed');
  });
});
