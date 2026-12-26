#!/usr/bin/env node
// 夜の自動作業の ① ログの集計（AI は使わない）。
// Hub の記録（hub.db のイベント）と、常設ログ（dataDir/logs）、Runner と再起動のログから、
// 不具合と性能の手がかりを集めて metrics.json と metrics.md に書く。
// 出力は非公開のフォルダ（既定 ~/.agentpwa/nightly/<日付>/）に置く。中身には会話の題やパスが入りうるので、
// 公開リポジトリ（Issue・コミット）にそのまま写さないこと（scripts/nightly/night-prompt.md）。
//
//   node scripts/nightly/collect-metrics.mjs [--since <ISO>] [--until <ISO>] [--data-dir <dir>] [--out <dir>] [--prev <metrics.json>]
//
// 標準出力には 1 行の JSON（{ active, userMessages, out }）を出す。active が false なら、その期間はユーザーが使っていない。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workMetrics, workReport } from './work-metrics.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const dataDir = args['data-dir'] ?? path.join(os.homedir(), '.agentpwa');
const until = new Date(args.until ?? Date.now());
const since = new Date(args.since ?? until.getTime() - 24 * 60 * 60 * 1000);
const sinceIso = since.toISOString();
const untilIso = until.toISOString();
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const outDir = args.out ?? path.join(dataDir, 'nightly', localDate(until));

/** 別のセッションの AI と、夜の作業の報告のセッションが送った発言（ユーザーの発言として数えない） */
const AI_MESSAGE = /^\[AgentPWA/;

const inRange = (at) => typeof at === 'string' && at >= sinceIso && at < untilIso;

function percentile(values, p) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
}

function summarize(values) {
  return { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95), max: values.length ? Math.round(Math.max(...values)) : null };
}

/** 似た文をまとめるため、ID・数・パスを伏せる */
function normalize(text) {
  return String(text)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/[A-Za-z]:\\[^\s'"）)]+|\/(?:Users|home|tmp)\/[^\s'"）)]+/g, '<path>')
    .replace(/\d+/g, 'N')
    .slice(0, 200);
}

function countBy(items, key) {
  const m = new Map();
  for (const it of items) {
    const k = key(it);
    const e = m.get(k) ?? { key: k, count: 0, example: it };
    e.count++;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

/** since〜until に掛かる日付のログファイル（logs/<kind>-YYYY-MM-DD.<ext>） */
function logFiles(kind, ext) {
  const out = [];
  for (let d = new Date(since.getTime() - 24 * 60 * 60 * 1000); d <= until; d = new Date(d.getTime() + 24 * 60 * 60 * 1000)) {
    out.push(path.join(dataDir, 'logs', `${kind}-${localDate(d)}.${ext}`));
  }
  return [...new Set(out)];
}

// ---- hub.db のイベント ----
function fromDb() {
  const dbFile = path.join(dataDir, 'hub.db');
  if (!fs.existsSync(dbFile)) return null;
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const sessions = db.prepare("SELECT id, json_extract(data, '$.agent') AS agent, json_extract(data, '$.cwd') AS cwd, json_extract(data, '$.folderName') AS folder FROM sessions").all();
    const agents = new Map(sessions.map(r => [r.id, r.agent]));
    // 昼の会話のまとめと同じ範囲も分けて出す。他の案件の増減を本体の性能差と取り違えない。
    const own = new Set(sessions.filter(r => /AgentPWA/i.test(path.basename(r.cwd ?? '')) || /AgentPWA/i.test(r.folder ?? '')).map(r => r.id));
    const rows = db
      .prepare(
        `SELECT session_id, type, data FROM events
         WHERE (type IN ('status', 'message', 'error', 'tool', 'approval_request', 'approval_resolved', 'question', 'question_resolved')
                OR (type = 'context' AND session_id IN (SELECT value FROM json_each(?))))
           AND json_extract(data, '$.at') >= ? AND json_extract(data, '$.at') < ?
         ORDER BY session_id, seq`,
      )
      .all(JSON.stringify([...own]), sinceIso, untilIso);
    const ev = rows.map((r) => ({ sessionId: r.session_id, agent: agents.get(r.session_id) ?? '?', ...JSON.parse(r.data) }));

    const userMessages = ev.filter((e) => e.type === 'message' && e.role === 'user' && !AI_MESSAGE.test(e.text ?? ''));
    const sessionsUsed = new Set(userMessages.map((e) => e.sessionId));

    // 起動にかかった時間（starting → 次の状態）と、ターンの長さ（running → idle など）
    const startup = { claude: [], codex: [] };
    const turns = { claude: [], codex: [] };
    const waits = []; // 承認・質問への返事を待った時間
    const statusErrors = [];
    const stops = [];
    const pending = new Map();
    let prev = null;
    for (const e of ev) {
      if (prev?.sessionId !== e.sessionId) prev = null;
      if (e.type === 'status') {
        const t = Date.parse(e.at);
        if (prev?.status === 'starting' && e.status !== 'starting') (startup[e.agent] ??= []).push(t - prev.t);
        if (prev?.status === 'running' && ['idle', 'error', 'stopped'].includes(e.status)) (turns[e.agent] ??= []).push(t - prev.t);
        if (e.status === 'error') statusErrors.push(e);
        if (e.status === 'stopped' || e.reason) stops.push(e);
        prev = { status: e.status, t, sessionId: e.sessionId };
      } else if (e.type === 'approval_request' || e.type === 'question') {
        pending.set(e.requestId, Date.parse(e.at));
      } else if (e.type === 'approval_resolved' || e.type === 'question_resolved') {
        const t0 = pending.get(e.requestId);
        if (t0) waits.push(Date.parse(e.at) - t0);
      }
    }
    const errors = ev.filter((e) => e.type === 'error');
    const failedTools = ev.filter((e) => e.type === 'tool' && e.state === 'failed');
    // トークンの内訳は本体開発分だけ取得したので、全案件の統計には混ぜない。
    const general = ev.filter(e => e.type !== 'context');
    const work = Object.fromEntries(['claude', 'codex'].map(a => [a, workMetrics(general, a)]));
    const projectEvents = ev.filter(e => own.has(e.sessionId));
    const projectWork = Object.fromEntries(['claude', 'codex'].map(a => [a, workMetrics(projectEvents, a)]));
    return {
      userMessages: userMessages.length,
      work,
      projectWork,
      commands: work.codex.commands,
      sessionsUsed: sessionsUsed.size,
      byAgent: Object.fromEntries(
        ['claude', 'codex'].map((a) => [a, { userMessages: userMessages.filter((e) => e.agent === a).length }]),
      ),
      startupMs: Object.fromEntries(Object.entries(startup).map(([a, v]) => [a, summarize(v)])),
      turnMs: Object.fromEntries(Object.entries(turns).map(([a, v]) => [a, summarize(v)])),
      userWaitMs: summarize(waits),
      errorEvents: countBy(errors, (e) => `${e.agent} ${e.fatal ? 'fatal' : 'warn'} ${normalize(e.message)}`).map((g) => ({
        agent: g.example.agent,
        fatal: !!g.example.fatal,
        count: g.count,
        message: g.example.message?.slice(0, 300),
      })),
      statusReasons: countBy(stops, (e) => `${e.agent} ${e.status} ${normalize(e.reason ?? '')}`).map((g) => ({
        agent: g.example.agent,
        status: g.example.status,
        reason: g.example.reason ?? '',
        count: g.count,
      })),
      statusErrorCount: statusErrors.length,
      failedTools: countBy(failedTools, (e) => `${e.agent} ${e.name}`).map((g) => ({ agent: g.example.agent, tool: g.example.name, count: g.count })),
    };
  } finally {
    db.close();
  }
}

// ---- Hub の常設ログ（hub-*.log） ----
function fromHubLog() {
  const entries = [];
  for (const f of logFiles('hub', 'log')) {
    for (const line of readLines(f)) {
      const m = /^(\S+Z) (WARN |ERROR|FATAL)\s?(.*)$/.exec(line);
      if (m && inRange(m[1])) entries.push({ at: m[1], level: m[2].trim(), text: m[3] });
    }
  }
  // 遅い応答はルートの集計（stats）で見るので、ここでは数だけ
  const slow = entries.filter((e) => e.text.includes('遅い応答'));
  const rest = entries.filter((e) => !e.text.includes('遅い応答'));
  return {
    slowLines: slow.length,
    groups: countBy(rest, (e) => `${e.level} ${normalize(e.text)}`).map((g) => ({ level: g.example.level, count: g.count, text: g.example.text.slice(0, 400) })),
  };
}

// ---- 応答時間とプロセスの状態（stats-*.jsonl） ----
function fromStats() {
  const lines = logFiles('stats', 'jsonl')
    .flatMap(readLines)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((l) => l && inRange(l.at));
  const routes = new Map();
  for (const l of lines) {
    for (const r of l.routes ?? []) {
      const k = `${r.method} ${r.route}`;
      const s = routes.get(k) ?? { route: k, count: 0, errors: 0, clientErrors: 0, totalMs: 0, maxMs: 0, slow: 0 };
      s.count += r.count;
      s.errors += r.errors;
      s.clientErrors += r.clientErrors;
      s.totalMs += r.totalMs;
      s.maxMs = Math.max(s.maxMs, r.maxMs);
      s.slow += r.slow;
      routes.set(k, s);
    }
  }
  const list = [...routes.values()].map((s) => ({ ...s, avgMs: s.count ? Math.round(s.totalMs / s.count) : 0 }));
  const max = (f) => (lines.length ? Math.max(...lines.map(f).filter((v) => typeof v === 'number')) : null);
  return {
    samples: lines.length,
    requests: list.reduce((a, s) => a + s.count, 0),
    serverErrors: list.reduce((a, s) => a + s.errors, 0),
    slowest: list.filter((s) => s.count > 0).sort((a, b) => b.avgMs - a.avgMs).slice(0, 8),
    withErrors: list.filter((s) => s.errors > 0 || s.slow > 0).sort((a, b) => b.errors + b.slow - (a.errors + a.slow)),
    maxRssMb: max((l) => l.rssMb),
    maxHeapUsedMb: max((l) => l.heapUsedMb),
    maxEventLoopP99Ms: max((l) => l.eventLoop?.p99Ms),
    maxEventLoopMaxMs: max((l) => l.eventLoop?.maxMs),
    dbMb: lines.length ? lines[lines.length - 1].dbMb ?? null : null,
  };
}

// ---- ブラウザから届いたもの（client-*.jsonl） ----
function fromClient() {
  const lines = logFiles('client', 'jsonl')
    .flatMap(readLines)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((l) => l && inRange(l.at));
  const errors = lines.filter((l) => l.kind === 'error');
  const perf = {};
  for (const l of lines.filter((l) => l.kind === 'perf')) (perf[l.message] ??= []).push(l.ms);
  return {
    errors: countBy(errors, (e) => `${e.detail === 'toast' ? 'toast' : 'error'} ${normalize(e.message)}`).map((g) => ({
      kind: g.example.detail === 'toast' ? 'toast' : 'error',
      count: g.count,
      message: g.example.message,
      stack: g.example.stack?.split('\n').slice(0, 4).join('\n'),
      build: g.example.build,
      ua: g.example.ua?.slice(0, 120),
    })),
    perf: Object.fromEntries(Object.entries(perf).map(([k, v]) => [k, summarize(v)])),
  };
}

// ---- Runner（CLI の起動と終了）と、Hub の再起動 ----
function fromRunnerAndRestarts() {
  const exits = [];
  let started = 0;
  for (const line of readLines(path.join(dataDir, 'runner', 'runner.log'))) {
    const m = /^\[runner\] (\S+Z) (.*)$/.exec(line);
    if (!m || !inRange(m[1])) continue;
    if (m[2].startsWith('CLI を起動しました')) started++;
    const x = /CLI が終了しました（チャンネル \d+、code ([^、）]+)(?:、(\w+))?）/.exec(m[2]);
    if (x) exits.push({ code: x[1], signal: x[2] ?? '' });
  }
  const restarts = [];
  for (const line of readLines(path.join(dataDir, 'restart-hub.log'))) {
    // restart-hub.log の時刻はこの PC の時刻（タイムゾーン無し）
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}) (?:started:|logon start:)/.exec(line);
    if (m && inRange(new Date(m[1]).toISOString())) restarts.push(line.slice(0, 120));
  }
  return {
    cliStarted: started,
    cliExits: countBy(exits, (e) => `${e.code} ${e.signal}`).map((g) => ({ code: g.example.code, signal: g.example.signal, count: g.count })),
    hubRestarts: restarts,
  };
}

// ---- まとめ ----
const db = fromDb();
const metrics = {
  since: sinceIso,
  until: untilIso,
  active: (db?.userMessages ?? 0) > 0,
  db,
  hubLog: fromHubLog(),
  stats: fromStats(),
  client: fromClient(),
  runner: fromRunnerAndRestarts(),
};

let prev = null;
if (args.prev) {
  try {
    prev = JSON.parse(fs.readFileSync(args.prev, 'utf8'));
  } catch {
    prev = null;
  }
}

function diff(now, before) {
  if (typeof now !== 'number' || typeof before !== 'number') return '';
  const d = now - before;
  return d === 0 ? '（前回と同じ）' : `（前回 ${before}、${d > 0 ? '+' : ''}${d}）`;
}

function md() {
  const m = metrics;
  const out = [];
  const t = (rows) => rows.forEach((r) => out.push(r));
  out.push(`# AgentPWA のログの集計`, '', `期間: ${m.since} 〜 ${m.until}`, '');
  out.push(`- ユーザーの発言: ${m.db?.userMessages ?? 0} 件（セッション ${m.db?.sessionsUsed ?? 0} 件）${diff(m.db?.userMessages, prev?.db?.userMessages)}`);
  out.push(`- Hub の再起動: ${m.runner.hubRestarts.length} 回、CLI の起動: ${m.runner.cliStarted} 回`);
  out.push(`- API の要求: ${m.stats.requests} 件、5xx: ${m.stats.serverErrors} 件${diff(m.stats.serverErrors, prev?.stats?.serverErrors)}、遅い応答（1 秒以上）の行: ${m.hubLog.slowLines}`);
  out.push(
    `- Hub のメモリ（最大）: rss ${m.stats.maxRssMb ?? '-'}MB / heap ${m.stats.maxHeapUsedMb ?? '-'}MB${diff(m.stats.maxRssMb, prev?.stats?.maxRssMb)}、` +
      `イベントループの遅れ（p99 の最大）: ${m.stats.maxEventLoopP99Ms ?? '-'}ms、DB: ${m.stats.dbMb ?? '-'}MB${diff(m.stats.dbMb, prev?.stats?.dbMb)}`,
  );
  out.push('');

  out.push('## エラー（セッションのイベント）', '');
  if (!m.db?.errorEvents.length) out.push('なし');
  t((m.db?.errorEvents ?? []).map((e) => `- ${e.count} 件 [${e.agent}${e.fatal ? '、致命的' : ''}] ${e.message}`));
  out.push('', '## 止まった・中断したセッション', '');
  if (!m.db?.statusReasons.length) out.push('なし');
  t((m.db?.statusReasons ?? []).map((e) => `- ${e.count} 件 [${e.agent}] ${e.status} ${e.reason}`));
  out.push('', '## Hub のログの警告・エラー', '');
  if (!m.hubLog.groups.length) out.push('なし');
  t(m.hubLog.groups.slice(0, 30).map((g) => `- ${g.count} 件 ${g.level} ${g.text}`));
  out.push('', '## ブラウザのエラーと、画面に出た失敗の知らせ（トースト）', '');
  if (!m.client.errors.length) out.push('なし');
  t(
    m.client.errors.slice(0, 30).map(
      (e) => `- ${e.count} 件 [${e.kind}] ${e.message}${e.stack ? `\n  \`${e.stack.replace(/\n/g, ' | ')}\`` : ''}${e.build ? `（${e.build}）` : ''}`,
    ),
  );
  out.push('', '## CLI の終わり方（Runner）', '');
  if (!m.runner.cliExits.length) out.push('なし');
  t(m.runner.cliExits.map((e) => `- code ${e.code}${e.signal ? ` ${e.signal}` : ''}: ${e.count} 回`));
  out.push('', '## 速さ', '');
  const s = (x) => (x?.count ? `${x.count} 回 p50 ${x.p50}ms / p95 ${x.p95}ms / 最大 ${x.max}ms` : 'なし');
  for (const a of ['claude', 'codex']) out.push(`- ${a} の起動（starting → 次の状態）: ${s(m.db?.startupMs?.[a])}`);
  for (const a of ['claude', 'codex']) out.push(`- ${a} のターン（running → idle など）: ${s(m.db?.turnMs?.[a])}`);
  for (const [k, v] of Object.entries(m.client.perf)) out.push(`- ブラウザ ${k}: ${s(v)}`);
  out.push('', '平均の遅い API:', '');
  if (!m.stats.slowest.length) out.push('（集計なし）');
  t(m.stats.slowest.map((r) => `- ${r.route}: ${r.count} 回、平均 ${r.avgMs}ms、最大 ${r.maxMs}ms、1 秒以上 ${r.slow} 回、5xx ${r.errors} 回`));
  for (const [key, scope] of [['projectWork', 'AgentPWA'], ['work', '全体']]) {
    for (const [agent, data] of Object.entries(m.db?.[key] ?? {})) {
      out.push(...workReport(scope + ' / ' + agent, data, prev?.db?.[key]?.[agent]));
    }
  }
  if (m.db?.failedTools.length) {
    out.push('', '## 失敗したツール（参考。多くは AI の作業の中の失敗で、PWA の不具合とは限らない）', '');
    t(m.db.failedTools.slice(0, 10).map((f) => `- ${f.count} 件 [${f.agent}] ${f.tool}`));
  }
  out.push('');
  return out.join('\n');
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(metrics, null, 2));
fs.writeFileSync(path.join(outDir, 'metrics.md'), md());
process.stdout.write(JSON.stringify({ active: metrics.active, userMessages: metrics.db?.userMessages ?? 0, out: outDir }) + '\n');
