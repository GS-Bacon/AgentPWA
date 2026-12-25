import assert from 'node:assert/strict';
import test from 'node:test';
import { commandMetrics, failureHint } from './command-metrics.mjs';
import { checkFailure } from './lib.mjs';

test('失敗の原因を推定する。検索結果に含まれる説明文は障害扱いしない', () => {
  const cases = [
    ['PreToolUse:Bash hook error: example', '実行前フックで停止'],
    ['Command denied by sandbox', 'サンドボックスで拒否'],
    ["Error: EROFS: read-only file system, open '/example/.aidb/server.log'", 'aidb 接続・起動失敗'],
    ['aidb: aidb server not reachable', 'aidb 接続・起動失敗'],
    ['browserType.launch: closed\nOperation not permitted', 'ブラウザ起動時の権限エラー'],
    ['Error: spawnSync git EPERM', '子プロセス起動時の権限エラー'],
    ['curl: (7) failed to open socket: Operation not permitted', 'ソケット作成拒否'],
    ['_socket.socket.__init__(self)\nE   PermissionError: [Errno 1] Operation not permitted', 'ソケット作成拒否'],
    ['PermissionError: [Errno 1] Operation not permitted', 'その他・不明'],
    ['Failed to create unified exec process: sandbox: setup refresh failed to launch helper: helper=example.exe, error=program not found', '起動補助が見つからない'],
    ['X [ERROR] Cannot read directory "../..": Access is denied.', 'ビルド時の読み取り拒否'],
    ['A system error occurred: uv_os_get_passwd returned ENOMEM', 'Node の利用者情報取得失敗'],
    ['説明には uv_os_get_passwd returned ENOMEM と書く', 'その他・不明'],
    ['fatal: detected dubious ownership in repository', 'Git 所有者不一致'],
    ["error: cannot open '.git/FETCH_HEAD': Permission denied", 'Git 取得時の書き込み拒否'],
    ["Cannot find module 'playwright-core'", 'Playwright の依存不足'],
    ['npm error request to https://example.invalid/playwright failed: cache mode is only-if-cached', 'Playwright の依存不足'],
    ['CategoryInfo : ParserError', 'PowerShell 構文エラー'],
    ['{"code":"bad_json"}', 'aidb の JSON 引数', 'aidb add'],
    ['{"result":"failed","notes":["npm test が通らない","Test timed out in 5000ms"]}', '反映・テスト時間切れ', 'node ship.mjs'],
    ['{"result":"failed","notes":["自動統合できません"]}', '反映・統合競合', 'node ship.mjs'],
  ];
  for (const [output, hint, summary] of cases) assert.equal(failureHint({ output, summary }), hint);
});

test('実行単位で集計し、過去の記録や子の実行を含めても引数・出力・識別子は残さない', () => {
  const e = { sessionId: 'private', toolId: 'a', type: 'tool', name: 'commandExecution', state: 'failed',
    agent: 'codex', summary: 'rg private | Select-Object -First 1', output: 'private' };
  const result = commandMetrics([
    { ...e, state: 'running' }, e, { ...e, exitCode: -1 }, { ...e, sessionId: 'other' },
    { ...e, toolId: 'b', parentToolId: 'child', exitCode: 2 }, { ...e, toolId: 'c', state: 'done', exitCode: 0 },
    { ...e, toolId: 'd', state: 'running' }, { ...e, agent: 'claude' }, { ...e, name: 'another' },
  ]);
  assert.deepEqual(result, { total: 4, failed: 3, failures: [
    { hint: 'その他・不明', count: 2, sessions: 2, codes: { 不明: 1, 2: 1 } },
    { hint: 'パイプの途中終了候補', count: 1, sessions: 1, codes: { '-1': 1 } },
  ] });
});

test('長い警告が続いても ship の末尾に失敗した試験と原因を残す', () => {
  const tail = checkFailure(' FAIL  test/example.test.ts\nError: Test timed out in 5000ms', 'warning\n'.repeat(1000));
  assert.match(tail.slice(-1500), /FAIL  test\/example.test.ts\nError: Test timed out/);
  assert.ok(tail.length <= 3000);
});
