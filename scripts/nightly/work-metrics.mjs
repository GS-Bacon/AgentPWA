// コマンドの本文や識別子は処理中だけ使い、固定の工程名と統計だけを返す。
import { commandMetrics } from './command-metrics.mjs';

function phase(command) {
  const work = command.match(/\bwork\.mjs["']?\s+(start|context|find|check|preview|status)\b/i);
  if (work) return work[1].toLowerCase();
  if (/\bnode(?:\.exe)?["']?\s+\S*ship\.mjs\b/i.test(command)) return 'ship';
  if (/\bgit (?:-C \S+ )?(?:worktree add|fetch)\b/i.test(command)) return '準備';
  if (/\bnpm(?:\.cmd)? ci\b/i.test(command)) return '依存';
  if (/\b(?:playwright|chromium)\b/i.test(command)) return '画面';
  if (/\b(?:vitest|npm(?:\.cmd)? (?:test|run (?:typecheck|build))|tsc -p|node --test)\b/i.test(command)) return '検査';
  if (/deploy\.log|restart-hub|\/api\/(?:health|info)|deploy-hub/i.test(command)) return '反映確認';
  if (/\baidb\b/i.test(command)) return 'Todo';
  if (/\bgit\b/i.test(command)) return 'Git';
  if (/\b(?:rg|grep|cat|Get-Content|Select-String|Get-ChildItem)\b/i.test(command)) return '調査';
  return 'その他';
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function occupied(commands) {
  let until = 0, duration = 0;
  for (const { start, end } of commands) {
    duration += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return duration;
}

/** Hub のセッション・seq 順。ユーザー発言と running の順序は Driver によって異なる。 */
export function workMetrics(events, agent) {
  const edits = [], usage = [], phases = new Map(), open = new Map();
  let session, turn, previous;
  for (const e of events) {
    if (e.agent !== agent || e.parentToolId) continue;
    if (e.sessionId !== session) {
      session = e.sessionId;
      turn = undefined;
      previous = undefined;
      open.clear();
    }
    const time = Date.parse(e.at);
    if (!Number.isFinite(time)) continue;
    // 累計は再通知の判定だけに使い、各呼び出しの直近値から本流の使用量を見積もる。
    if (e.type === 'context' && e.totals && e.tokens) {
      const keys = ['input', 'cached', 'output'];
      if (previous && keys.every(k => previous[k] === e.totals[k])) continue;
      previous = e.totals;
      if (turn) {
        const u = turn.usage ??= { uncached: 0, cached: 0, output: 0 };
        u.uncached += e.tokens.input - e.tokens.cached;
        u.cached += e.tokens.cached;
        u.output += e.tokens.output;
      }
    }
    if (e.type === 'status') {
      if (e.status === 'running') turn ??= { start: time, commands: [] };
      else if (e.status.startsWith('waiting_')) {
        if (turn) turn.waited = true;
      } else {
        if (e.status === 'idle' && turn?.edit != null && !turn.waited && time > turn.start && time >= turn.edit) {
          const cmds = turn.commands.filter(c => c.end <= time);
          const total = time - turn.start;
          if (turn.usage) usage.push(turn.usage);
          edits.push({ total, first: turn.edit - turn.start, count: cmds.length,
            before: cmds.filter(c => c.end <= turn.edit).length, percent: occupied(cmds) * 100 / total });
        }
        turn = undefined;
      }
    }
    if (e.type !== 'tool') continue;
    if (e.state === 'running') {
      if (turn && ['apply_patch', 'Edit', 'Write', 'MultiEdit'].includes(e.name)) turn.edit ??= time;
      if (!['commandExecution', 'Bash', 'PowerShell'].includes(e.name) || open.has(e.toolId)) continue;
      const c = { start: time, summary: e.summary ?? '' };
      open.set(e.toolId, c);
      turn?.commands.push(c);
    } else {
      const c = open.get(e.toolId);
      open.delete(e.toolId);
      if (!c || time < c.start) continue;
      c.end = time;
      const name = phase(c.summary);
      const p = phases.get(name) ?? { durations: [], sessions: new Set(), failed: 0, repeats: new Map() };
      p.sessions.add(session);
      p.durations.push(time - c.start);
      if (e.state === 'failed') p.failed++;
      if (c.summary) {
        const repeated = p.repeats.get(c.summary) ?? new Set();
        repeated.add(session);
        p.repeats.set(c.summary, repeated);
      }
      phases.set(name, p);
    }
  }
  const steps = Array.from(phases, ([name, p]) => ({
    name, count: p.durations.length, sessions: p.sessions.size, failed: p.failed,
    medianMs: median(p.durations), totalMs: p.durations.reduce((a, b) => a + b, 0),
    repeatSessions: Math.max(0, ...Array.from(p.repeats.values(), set => set.size)),
  })).sort((a, b) => b.totalMs - a.totalMs);
  const mid = key => median(edits.map(t => t[key]));
  return {
    commands: commandMetrics(events, agent), steps,
    tokens: { count: usage.length, uncached: median(usage.map(u => u.uncached)),
      cached: median(usage.map(u => u.cached)), output: median(usage.map(u => u.output)) },
    edits: { count: edits.length, medianMs: mid('total'), firstEditMs: mid('first'),
      commands: mid('count'), before: mid('before'), commandPercent: edits.length ? Math.round(mid('percent') * 10) / 10 : null },
  };
}

export function workReport(agent, data, prev) {
  const { edits: e, commands: c, steps } = data;
  const lines = ['', '## ' + agent + ' の作業効率', ''];
  if (e.count) {
    lines.push('編集あり・返答待ちなし ' + e.count + ' 件の中央値。全体 ' + e.medianMs + 'ms、最初の編集まで ' +
      e.firstEditMs + 'ms（直前までに完了 ' + e.before + ' 回）、コマンド ' + e.commands + ' 回、実行中 ' + e.commandPercent + '%');
    if (prev?.edits?.count) lines.push('前回 ' + prev.edits.count + ' 件、全体 ' + prev.edits.medianMs + 'ms、最初の編集まで ' + prev.edits.firstEditMs + 'ms');
  } else lines.push('集計対象の編集なし');
  if (data.tokens?.count) {
    const summary = t => t.count + ' 件、未キャッシュ入力 ' + t.uncached + '、キャッシュ入力 ' + t.cached + '、出力 ' + t.output;
    lines.push('同条件で内訳のある編集の本流トークン中央値（通知から推定） ' + summary(data.tokens));
    if (prev?.tokens?.count) lines.push('前回 ' + summary(prev.tokens));
  }
  if (c.total) {
    lines.push('', 'コマンド（子を含む）完了 ' + c.total + ' 件中、失敗 ' + c.failed + ' 件（' + (100 * c.failed / c.total).toFixed(1) + '%）');
    for (const row of c.failures) {
      const codes = Object.entries(row.codes).map(([code, n]) => code + ' が ' + n + ' 件').join('、');
      lines.push('- 推定 ' + row.hint + ' ' + row.count + ' 件（' + row.sessions + ' セッション、終了コード ' + codes + '）');
    }
  }
  if (steps.length) lines.push('', '工程別（本流の開始・終了の組、複合コマンドは推定。合計は並行時間を含む）');
  for (const s of steps) {
    lines.push('- ' + s.name + ' ' + s.count + ' 回 / ' + s.sessions + ' セッション、失敗 ' + s.failed +
      ' 回、中央値 ' + s.medianMs + 'ms、合計 ' + s.totalMs + 'ms、同じコマンドの最多 ' + s.repeatSessions + ' セッション');
  }
  return lines;
}
