// 会話の圧縮の区切り（lib/transcript.ts の buildItems）と表示の文言（lib/compact.ts）
import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agentpwa/shared';
import { buildItems } from '../src/lib/transcript.ts';
import { compactDetail, tokenLabel } from '../src/lib/compact.ts';

const base = { sessionId: 's1' };

describe('圧縮の区切り', () => {
  it('同じ compactId の通知を1つの区切りにまとめ、要約を足す', () => {
    const evs = [
      { ...base, seq: 1, at: '2026-12-09T05:00:00Z', type: 'message', messageId: 'u1', role: 'user', text: 'こんにちは' },
      { ...base, seq: 2, at: '2026-12-09T05:01:00Z', type: 'compact', compactId: 'c1', state: 'running' },
      { ...base, seq: 3, at: '2026-12-09T05:02:00Z', type: 'compact', compactId: 'c1', state: 'done', trigger: 'auto', preTokens: 200_000, postTokens: 15_000 },
      { ...base, seq: 4, at: '2026-12-09T05:02:01Z', type: 'compact', compactId: 'c1', state: 'done', summary: '要約です' },
    ] as SessionEvent[];
    const items = buildItems(evs);
    const c = items.filter((i) => i.kind === 'compact');
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ state: 'done', trigger: 'auto', preTokens: 200_000, postTokens: 15_000, summary: '要約です', at: '2026-12-09T05:01:00Z' });
  });

  it('圧縮中のまま止まったら、失敗として出す', () => {
    const evs = [
      { ...base, seq: 1, at: '', type: 'compact', compactId: 'c1', state: 'running' },
      { ...base, seq: 2, at: '', type: 'status', status: 'stopped' },
    ] as SessionEvent[];
    expect(buildItems(evs).find((i) => i.kind === 'compact')).toMatchObject({ state: 'failed' });
  });

  it('トークン数と説明の文言', () => {
    expect(tokenLabel(235_082)).toBe('23.5万');
    expect(tokenLabel(9_800)).toBe('9,800');
    expect(tokenLabel(1_234_567)).toBe('123万');
    expect(compactDetail({ trigger: 'auto', preTokens: 200_000, postTokens: 15_000 })).toBe('自動・約 20万 → 1.5万トークン');
    expect(compactDetail({ trigger: 'manual', preTokens: 200_000 })).toBe('/compact で手動・約 20万トークン → 要約');
    expect(compactDetail({})).toBe('');
  });
});
