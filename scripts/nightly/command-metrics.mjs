// 実行内容・出力・作業パスは集計に残さない。複合コマンドでは出力上の手掛かりを一つだけ採用する。
export function failureHint({ summary = '', output = '', exitCode }) {
  const text = (output ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  if (/^PreToolUse:(Bash|PowerShell) hook error:/m.test(text)) return '実行前フックで停止';
  if (/^Command denied by sandbox\b/m.test(text)) return 'サンドボックスで拒否';
  if (/^aidb: .*server not reachable|^Error: EROFS: .*[/\\]\.aidb[/\\]server\.log/m.test(text)) return 'aidb 接続・起動失敗';
  if (/^.*browserType\.launch:/m.test(text) && /Operation not permitted|Permission denied/.test(text)) return 'ブラウザ起動時の権限エラー';
  if (/^.*spawnSync .+ EPERM\s*$/m.test(text)) return '子プロセス起動時の権限エラー';
  if (/^curl: \(7\) failed to open socket: Operation not permitted|^\s*(?:E\s+)?PermissionError: \[Errno 1\] Operation not permitted/m.test(text) &&
      /failed to open socket|_socket\.socket\.__init__/.test(text)) return 'ソケット作成拒否';
  if (/^Failed to create unified exec process: .*setup refresh failed to launch helper: .*program not found/im.test(text)) return '起動補助が見つからない';
  if (/ship\.mjs/i.test(summary) && /"result"\s*:\s*"failed"/.test(text)) {
    if (/git push に失敗/.test(text)) return '反映・プッシュ失敗';
    if (/自動統合できません/.test(text)) return '反映・統合競合';
    if (/npm test が通らない/.test(text)) return /Test timed out/i.test(text) ? '反映・テスト時間切れ' : '反映・テスト失敗';
    return '反映・その他';
  }
  if (/\[ERROR\] Cannot read directory .*: Access is denied/i.test(text)) return 'ビルド時の読み取り拒否';
  if (/A system error occurred: uv_os_get_passwd returned ENOMEM/.test(text)) return 'Node の利用者情報取得失敗';
  if (/^fatal: detected dubious ownership/im.test(text)) return 'Git 所有者不一致';
  if (/^error: cannot open .*FETCH_HEAD.*Permission denied/im.test(text)) return 'Git 取得時の書き込み拒否';
  if (/Cannot find module .*playwright|No module named ['"]playwright|npm error request to .*playwright.*cache mode/i.test(text)) return 'Playwright の依存不足';
  if (/\baidb\b/i.test(summary) && /"code":\s*"bad_json"/.test(text)) return 'aidb の JSON 引数';
  if (/CategoryInfo\s*:\s*ParserError/.test(text)) return 'PowerShell 構文エラー';
  if (exitCode === -1 && /\|\s*Select-Object\s+-First\b/i.test(summary)) return 'パイプの途中終了候補';
  if (/error TS\d+:/.test(text)) return 'TypeScript 検査';
  if (/Test timed out|TimeoutError:/.test(text)) return 'タイムアウト';
  if (/AssertionError|Test Files\s+\d+ failed/.test(text)) return 'テスト失敗';
  return 'その他・不明';
}

/** 期間内の完了通知だけをセッションとツール ID でまとめる。子の実行も含む。 */
export function commandMetrics(events, agent = 'codex') {
  const commands = new Map();
  const names = agent === 'claude' ? ['Bash', 'PowerShell'] : ['commandExecution'];
  for (const e of events) {
    if (e.type !== 'tool' || e.agent !== agent || !names.includes(e.name) || e.state === 'running') continue;
    commands.set(JSON.stringify([e.sessionId, e.toolId]), e);
  }
  const failures = new Map();
  let failed = 0;
  for (const event of commands.values()) {
    if (event.state !== 'failed') continue;
    failed++;
    const hint = failureHint(event);
    const row = failures.get(hint) ?? { hint, count: 0, codes: {}, sessions: new Set() };
    const code = Number.isSafeInteger(event.exitCode) ? String(event.exitCode) : '不明';
    row.codes[code] = (row.codes[code] ?? 0) + 1;
    row.count++;
    row.sessions.add(event.sessionId);
    failures.set(hint, row);
  }
  return {
    total: commands.size, failed,
    failures: [...failures.values()].map((r) => ({ ...r, sessions: r.sessions.size })).sort((a, b) => b.count - a.count),
  };
}
