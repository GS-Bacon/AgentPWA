import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workMetrics, workReport } from './work-metrics.mjs';

for (const [agent, name, edit] of [['claude', 'Bash', 'Edit'], ['codex', 'commandExecution', 'apply_patch']]) {
  test(agent + ' の並行コマンド、再通知、子、待ちとセッション境界を区別する', () => {
    const event = (ms, data) => ({ agent, sessionId: 'private', at: new Date(ms).toISOString(), ...data });
    const status = (ms, status) => event(ms, { type: 'status', status });
    const tool = (ms, toolId, state, extra) => event(ms, {
      type: 'tool', name, summary: 'node scripts/work.mjs check private', toolId, state, ...extra,
    });
    const events = [
      status(0, 'running'), tool(100, 'one', 'running'), status(150, 'running'),
      tool(200, 'two', 'running'), tool(300, 'two', 'done'), tool(300, 'two', 'done'),
      tool(310, 'child', 'running', { name: edit, parentToolId: 'sub' }),
      tool(400, 'edit', 'running', { name: edit }), tool(500, 'one', 'failed', { output: 'private' }),
      status(1000, 'idle'), status(1100, 'running'), tool(1200, 'next', 'running', { name: edit }),
      status(1250, 'waiting_input'), status(1300, 'running'), status(2400, 'idle'),
      tool(2500, 'one', 'running', { sessionId: 'private2' }), tool(2600, 'one', 'done', { sessionId: 'private2' }),
      tool(2700, 'outside', 'done', { parentToolId: 'sub' }),
    ];
    const m = workMetrics(events, agent);
    assert.deepEqual(m.edits, { count: 1, medianMs: 1000, firstEditMs: 400, commands: 2, before: 1, commandPercent: 40 });
    assert.equal(m.commands.total, 4);
    assert.equal(m.commands.failed, 1);
    assert.deepEqual(m.steps, [{ name: 'check', count: 3, sessions: 2, failed: 1, medianMs: 100, totalMs: 600, repeatSessions: 2 }]);
    const lines = workReport(agent, m, m);
    assert.doesNotMatch(JSON.stringify([lines, m]), /private/);
    assert.match(lines.join('\n'), /前回 1 件/);
    assert.equal(workMetrics(events, agent === 'codex' ? 'claude' : 'codex').commands.total, 0);
  });
}

test('PowerShell の終了のみの記録はコマンド集計に限り、区間外の開始や中断から時間を推定しない', () => {
  const m = workMetrics([{ agent: 'claude', sessionId: 's', type: 'tool', name: 'PowerShell', toolId: 'x',
    at: new Date().toISOString(), state: 'failed', output: 'CategoryInfo : ParserError' }], 'claude');
  assert.equal(m.commands.failures[0].hint, 'PowerShell 構文エラー');
  assert.deepEqual(m.steps, []);
  assert.equal(m.edits.medianMs, null);
});
