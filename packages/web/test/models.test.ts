// Codex のモデルとエフォートの選択肢（lib/models.ts）
import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@agentpwa/shared';
import { EFFORTS, MODELS, effortChoices, modelChoices, modelLabel, modelSummary, rememberModelLabels, resolvedModelLabel } from '../src/lib/models.ts';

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

describe('Driver のモデルの一覧（v17）', () => {
  const list: ModelInfo[] = [
    { value: 'old-1', label: 'Old 1', more: true },
    { value: 'gpt-x', label: 'GPT-X', efforts: ['low', 'medium', 'max'], isDefault: true },
    { value: 'alias', label: 'Alias', resolvedModel: 'gpt-y-2026', efforts: ['high'] },
    { value: 'gpt-z', label: 'GPT-Z', efforts: [] },
  ];

  it('一覧があればそれを、無ければ固定の一覧を出す。more は後ろに回す', () => {
    expect(modelChoices('codex', undefined)).toBe(MODELS.codex);
    expect(modelChoices('codex', [])).toBe(MODELS.codex);
    expect(modelChoices('codex', list).map((m) => m.value)).toEqual(['', 'gpt-x', 'alias', 'gpt-z', 'old-1']);
    expect(modelChoices('codex', list)[0]).toEqual({ value: '', label: '既定' });
  });

  it('エフォートは選んだモデルが対応するものだけ。分からなければ全部', () => {
    expect(effortChoices('codex', 'gpt-x', list)).toEqual(['low', 'medium', 'max']);
    // 既定（モデルを選ばない）は isDefault のモデル
    expect(effortChoices('codex', undefined, list)).toEqual(['low', 'medium', 'max']);
    // 正式名でも引ける
    expect(effortChoices('codex', 'gpt-y-2026', list)).toEqual(['high']);
    // エフォートを選べないモデル
    expect(effortChoices('codex', 'gpt-z', list)).toEqual([]);
    // 対応が分からない・一覧にない・一覧が無い
    expect(effortChoices('codex', 'old-1', list)).toBe(EFFORTS.codex);
    expect(effortChoices('codex', 'unknown', list)).toBe(EFFORTS.codex);
    expect(effortChoices('codex', 'gpt-x', undefined)).toBe(EFFORTS.codex);
  });

  it('一覧の表示名を、解決した正式名の表示にも使う', () => {
    expect(resolvedModelLabel('gpt-y-2026')).toBe('gpt-y-2026');
    rememberModelLabels(list);
    expect(resolvedModelLabel('gpt-y-2026')).toBe('Alias');
    expect(modelLabel('codex', 'gpt-x')).toBe('GPT-X');
    // 固定の表示名があればそれを使う
    expect(resolvedModelLabel('gpt-6.2-sol')).toBe('GPT-6.2-Sol');
  });
});
