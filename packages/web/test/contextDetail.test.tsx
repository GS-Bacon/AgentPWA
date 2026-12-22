import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { SessionSummary } from '@agentpwa/hub/api';
import { ContextDetail } from '../src/components/ContextMeter.tsx';

function markup(context: SessionSummary['context']) {
  return renderToStaticMarkup(<ContextDetail session={{ context } as SessionSummary} />);
}

it('直近と累計を分け、再利用分は入力の内数として示す', () => {
  const html = markup({
    usedTokens: 110,
    tokens: { input: 100, cached: 75, output: 10 },
    totals: { input: 300, cached: 90, output: 30 },
  });
  expect(html).toContain('直近の呼び出し');
  expect(html).toContain('再利用 75（75%）');
  expect(html).toContain('新規入力 25');
  expect(html).toContain('スレッド累計');
  expect(html).toContain('新規入力 210');
});

it('内訳のない履歴や入力ゼロでは推測した割合を出さない', () => {
  expect(markup({ usedTokens: 100 })).not.toContain('再利用');
  expect(markup({ usedTokens: 2, tokens: { input: 0, cached: 0, output: 2 } })).not.toMatch(/NaN|Infinity|%/);
});
