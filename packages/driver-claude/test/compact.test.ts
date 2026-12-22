// 会話の圧縮（自動の圧縮・/compact）を compact イベントにできるか確かめる。
// 入力は Claude Code 2.1.337 の実際の stream-json の出力（/compact を送ったとき）を短くしたもの。
import { describe, expect, it } from 'vitest';
import type { DriverEvent } from '@agentpwa/shared';
import { StreamMapper } from '../src/mapper.ts';

const compacts = (evs: DriverEvent[]) => evs.filter((e) => e.type === 'compact');

const statusCompacting = { type: 'system', subtype: 'status', status: 'compacting', uuid: 'u-start' };
const statusDone = { type: 'system', subtype: 'status', status: null, compact_result: 'success', uuid: 'u-end' };
const boundary = (trigger = 'manual') => ({
  type: 'system',
  subtype: 'compact_boundary',
  uuid: 'u-boundary',
  compact_metadata: { trigger, pre_tokens: 30118, post_tokens: 9305, cumulative_dropped_tokens: 20813, duration_ms: 4663 },
});
const summary = {
  type: 'user',
  message: {
    role: 'user',
    content:
      'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary></tools-used-before-summary>\n</system-reminder>\nSummary:\n1. Primary Request and Intent:\n   りんごは赤い',
  },
  parent_tool_use_id: null,
  isReplay: false,
  isSynthetic: true,
};
const replay = {
  type: 'user',
  message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
  parent_tool_use_id: null,
  isReplay: true,
};

describe('会話の圧縮', () => {
  it('始まり・境目・要約を、同じ compactId の compact にする', () => {
    const m = new StreamMapper();
    const start = m.map(statusCompacting);
    expect(compacts(start.events)).toEqual([{ type: 'compact', compactId: 'compact-u-start', state: 'running' }]);
    expect(start.activity).toBe(true);
    expect(compacts(m.map(statusDone).events)).toEqual([]);
    const b = m.map(boundary()).events;
    expect(compacts(b)).toEqual([{ type: 'compact', compactId: 'compact-u-start', state: 'done', trigger: 'manual', preTokens: 30118, postTokens: 9305 }]);
    // 圧縮した後の量をコンテキストの使用量にする（内訳は分からないので付けない）
    expect(b.filter((e) => e.type === 'context')).toEqual([{ type: 'context', usedTokens: 9305 }]);
    const s = compacts(m.map(summary).events);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ compactId: 'compact-u-start', state: 'done' });
    const text = (s[0] as Extract<DriverEvent, { type: 'compact' }>).summary ?? '';
    expect(text).toContain('りんごは赤い');
    expect(text).not.toContain('system-reminder');
    // /compact の出力（Compacted）は会話に出さない
    expect(m.map(replay).events).toEqual([]);
  });

  it('始まりの通知が無くても、境目で圧縮を出す（自動の圧縮）', () => {
    const m = new StreamMapper();
    expect(compacts(m.map(boundary('auto')).events)).toEqual([
      { type: 'compact', compactId: 'compact-u-boundary', state: 'done', trigger: 'auto', preTokens: 30118, postTokens: 9305 },
    ]);
  });

  it('失敗したら failed にする', () => {
    const m = new StreamMapper();
    m.map(statusCompacting);
    expect(compacts(m.map({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages' }).events)).toEqual([
      { type: 'compact', compactId: 'compact-u-start', state: 'failed', error: '会話を圧縮できませんでした: Not enough messages' },
    ]);
  });

  it('圧縮の途中でターンが終わったら failed にし、次の要約らしい発言を拾わない', () => {
    const m = new StreamMapper();
    m.map(statusCompacting);
    const r = m.map({ type: 'result', subtype: 'error_during_execution', is_error: true });
    expect(compacts(r.events)).toEqual([{ type: 'compact', compactId: 'compact-u-start', state: 'failed', error: '圧縮の途中でターンが終わりました' }]);
    expect(m.stopCompact()).toEqual([]);
    expect(compacts(m.map(summary).events)).toEqual([]);
  });
});
