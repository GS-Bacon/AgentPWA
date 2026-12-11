// Codex のモデルとエフォートの選択肢（lib/models.ts）
import { describe, expect, it } from 'vitest';
import { EFFORTS, MODELS, modelLabel, modelSummary, resolvedModelLabel } from '../src/lib/models.ts';

describe('Codex のモデルとエフォートの選択肢', () => {
  it('既定のほかに、model/list のモデルを選べる', () => {
    expect(MODELS.codex[0]).toEqual({ value: '', label: '既定' });
    expect(MODELS.codex.map((m) => m.value)).toContain('gpt-6.2-sol');
    // 値は重ならない
    const values = MODELS.codex.map((m) => m.value);
    expect(new Set(values).size).toBe(values.length);
  });

  it('エフォートは low〜max', () => {
    expect(EFFORTS.codex).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('Driver が解決したモデル名を短い名前で出す', () => {
    expect(resolvedModelLabel('gpt-6.2-sol')).toBe('GPT-6.2-Sol');
    expect(modelLabel('codex', 'gpt-6-luna')).toBe('GPT-6-Luna');
    expect(modelSummary('codex', undefined, undefined, { model: 'gpt-6.2-sol', effort: 'low' })).toBe('GPT-6.2-Sol（既定） · エフォート 低（既定）');
    // 一覧にないモデルは正式名のまま
    expect(resolvedModelLabel('gpt-unknown')).toBe('gpt-unknown');
  });
});
