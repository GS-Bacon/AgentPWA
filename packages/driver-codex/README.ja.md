# Codex Driver

**日本語** · [English](README.md) · [ドキュメント一覧](../../docs/README.ja.md)

2026-12-20 に [App Server の仕様](https://developers.openai.com/codex/app-server/) と codex-cli 0.179.0-alpha.5.1 の `app-server generate-ts`（v2/ThreadItem.ts）で `commandExecution.exitCode` を確認。完了通知の整数だけを保存します。失敗の判定は従来通り CLI の状態に従い、終了コードから成功扱いに変えることはありません。

2026-12-20 に [App Server の仕様](https://developers.openai.com/codex/app-server/) と `codex-cli 0.179.0-alpha.5.1` の `app-server generate-ts` で発話の種類を確認しました。本流の断片には開始時の種類を付け、確定時に更新します。途中経過だけを折りたためるよう、部分回答・最終回答・非同期の連絡や質問は回答として扱います。

## 初回の自動命名

Hub が自動命名を依頼したときは `thread/start` に動的ツール `agentpwa_title` を渡します。本流の `item/tool/call` だけを受け、Hub が対象セッションを固定した関数に題名を渡します。再開時は保存済みの定義を使います。2026-12-25 に [App Server の仕様](https://developers.openai.com/codex/app-server/) と Linux の codex-cli 0.180.0 の生成型を確認し、隔離した環境で `thread/start` を検証しました。

新規のローカルセッションには Hub の委任窓口 `agentpwa_operation` も登録します。Linux の Codex CLI 0.180.0 の生成型と新規セッションで、読み取り専用の追加フォルダを含む Todo 参照と Chromium 検証を確認しました。本人の判断が必要なときは `pending` を返し、他の作業後に同じ依頼 ID で `result` を取得できます。シェルの承認規則は変更しません。

## 待機中のメモリ解放

Windows のサンドボックスの起動補助が見つからないという実行エラーを受けた場合は、休止可能になってから約 1 秒で手放します。次回の送信で Hub が既定のローカル実行ファイルの探索先を再確認します。実行中のターンや子の作業は中断せず、失敗した命令は自動再送しません。明示指定された実行ファイルや SSH 先をローカルの別の版に切り替えることもありません。

ローカルでは待機中も 15 秒ごとに空きメモリを確認し、768 MiB 未満なら待機 60 秒、512 MiB 未満なら待機 30 秒で休止します。通常は空きメモリに応じて 5〜20 分間操作がない idle の会話で、子の作業・応答待ち・復元処理がないことを確認して app-server を終了します。Hub の会話は idle のままです。次の送信時は認証を再確認し、保存済みの thread ID で `thread/resume` します。初回の指示は送り直しません。再開時はプロセスの起動と履歴の復元に時間がかかり、プロセス内だけに保持していた一時状態は引き継がれません。

最初のターン前に休止した場合は、同じ Hub セッションの中で `thread/start` を使い、新しい ID を通知します。Hub から起動し直す場合も、起動・設定・終了の記録しかない Codex セッションに限って同じ扱いにします。既存の会話を開いたまま発言せずに休止した場合は、元の ID で再開します。

2026-12-21 に [App Server の仕様](https://developers.openai.com/codex/app-server/) を確認し、codex-cli 0.179.0-alpha.5.1 で発言前のプロセス終了後に `thread/resume` が履歴なし（-32600）になることを再現しました。休止と同時送信の検証にはモックを使っています。

## 使い方

再開エラーの確認版は codex-cli 0.179.0-alpha.5.1（[App Server](https://learn.chatgpt.com/docs/app-server) とモックで確認）。同時書き込みの競合では先に開いたアプリ側で会話を閉じて再送してください。ロックの強制解除や認証領域の複製は行いません。[認証の範囲と移行判断](../../docs/codex-auth.ja.md)も参照してください。

`codex app-server` の stdio を使う `@agentpwa/shared` の `AgentDriver` 実装です。文書を確認し、**codex-cli 0.171.0-alpha.13 / Windows / Node.js 24.22.1** で認証、承認、質問、中断を実機確認しました（2026-11-24）。

```ts
import { createCodexDriver } from '@agentpwa/driver-codex';

const driver = createCodexDriver({ codexPath: 'codex' });
const auth = await driver.checkAuth();
if (!auth.ok) throw new Error(auth.detail);
const session = await driver.start({
  sessionId: 'hub-session-id',
  cwd: '/path/to/project',
  permissionMode: 'ask',
}, console.log);
await session.send({ type: 'send', text: 'このプロジェクトを説明してください' });
await session.stop();
```

## Hub の説明（v13）

Hub の説明には両エージェント共通で作業中の逐次報告を減らす指示が含まれます。最終回答の長さ、ツールの実行、質問や承認には制限を設けません。モデルへの依頼なので、報告が完全になくなる保証はありません。

`StartOptions.hubGuide` があれば、有効な `config/read` の `developer_instructions` の後ろへ空行を挟んでそのまま足し、`thread/start` / `thread/resume` の `developerInstructions` として渡します。起動・再開ごとに設定と渡された説明から組み直して置き換えるため、履歴に同じ文を追記しません。説明なし（空文字を含む）では、この項目を省略して既存の指示を維持します。セッション間のメッセージは通常の `send` として本文を保持します。

[公式 app-server 仕様](https://developers.openai.com/codex/app-server) の `collaborationMode.settings.developer_instructions: null` は、そのモードの標準の指示を使う指定です。スレッドの `developerInstructions` とは別で、Hub の説明を消しません。ターンには従来どおり `null` を指定し、既定・計画モードの指示を維持します。

今回の確認版は **codex-cli 0.171.0-alpha.13.2 / Windows**（2026-11-26）です。実 CLI の `app-server generate-ts --experimental` で、開始・再開の両方の `developerInstructions?: string | null` と、モードの `Settings.developer_instructions: string | null` を確認しました。通常の検証は app-server のモックを使い、推論は実行していません。

## 課金経路の制限

- `OPENAI_API_KEY`、`CODEX_API_KEY`、Azure のキー、独自の接続先を指定する環境変数があれば、プロセスを起動する前に拒否します。値は表示しません。
- `config/read` の有効な設定と `account/read` を調べ、標準の OpenAI プロバイダーと ChatGPT ログインの組だけを認めます。OpenAI プロバイダーの上書き、API キー、Bedrock、GCP、未ログイン、不明な認証は開始できません。プロジェクト固有の設定も確認します。
- Hub を経由せず `start()` を直接呼んでも検査します。送信、追加指示、承認の許可、質問への回答の前にも再検査します。認証変更の通知が来たら停止します。
- 推論の継続前に `account/rateLimits/read` を呼びます。**`ordinaryUsageAllowed: true`、残り利用枠あり、`credits.hasCredits: false`** を確認できる場合だけ進めます。枠切れ、追加クレジット残高あり、クレジット無制限、不明・取得失敗の場合は拒否します。このため、追加クレジットを持つアカウントでも、この Driver からは利用できません。
- `serviceTier: "default"` を明示します。キーへのフォールバック、クレジット購入、利用枠リセットの消費、ログイン変更、設定ファイルの書き換えは行いません。

これは接続時点の認証・利用枠に基づく制限です。app-server には、この Driver が確認した範囲で課金額をゼロに固定する要求項目はありません。別の端末からの契約・残高変更まで原子的に固定することはできません。プランの利用枠そのものは消費します。

## 対応

| 操作 | 実装 |
|---|---|
| 初期化 | `initialize`（`experimentalApi: true`）→ `initialized`。JSONL の JSON-RPC。wire では `jsonrpc` ヘッダーを省く |
| 開始・再開 | `thread/start` / `thread/resume` → `thread.id` をすぐ `resume_token` で通知。指示があるときだけ `turn/start` |
| 次の指示・実行中の追加指示 | アイドルでは `turn/start`、実行中は `turn/steer`（`expectedTurnId` つき）。送信を直列化し、開始応答の後に `turn/started` を待つ |
| 中断 | `turn/interrupt`。`turn/completed` の `interrupted` で `idle` に戻る。プロセスは次の指示に使える |
| 終了 | stdio を閉じて終了を待つ。残る場合、直接起動では自分の子プロセスのツリーを終了し、起動役経由では `proc.kill` だけを使う。最後に `stopped` |
| 承認 | `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`。同時に複数あれば全部解決するまで待機する |
| ファイル差分 | `item/started` の `fileChange.changes` を承認に添える。新規・削除ファイルの本文を unified diff に変換し、追加・削除行数を数える。移動先も `tool.paths` に含める |
| 質問 | `item/tool/requestUserInput`（旧名 `tool/requestUserInput` も受信）。複数の問い・選択肢の説明を v8 の `questions` に入れ、回答を元の質問 ID ごとに返す。秘密情報の質問は保存せず拒否する |
| ツールのパス | ファイル変更、画像表示、`commandActions` の `read.path`。シェル文字列からパスを推測しない |
| 返答 | `item/agentMessage/delta` → 同じ ID の `message`。中断・停止で残った断片も確定する |
| 使用量 | `account/rateLimits/read` と `account/rateLimits/updated`。使用率、リセット時刻、`windowDurationMins` を通知する |
| 会話の圧縮（v16） | `contextCompaction` の `item/started` / `item/completed` → 同じ項目 ID の `compact`（running / done）。旧 `thread/compacted` だけの場合は ID を発行して done を送る。両方が届いた場合は同じ圧縮にまとめる。圧縮は `tool` にしない |
| モデルの一覧（v17） | `listModels(cwd)` で認証検査後に `model/list` の全ページを取得し、表示対象を `ModelInfo[]` に変換。推論せず接続を閉じる。起動役経由にも対応 |
| コンテキストの使用量（v12） | 本流の `thread/tokenUsage/updated` の `tokenUsage.last.totalTokens` → `context.usedTokens`、`tokenUsage.modelContextWindow` → `windowTokens`。直近 `last` と累計 `total` の入力・再利用・出力は別途 `tokens` と `totals` に渡し、コンテキストの使用量には加算しない。使用量が不明・不正なら送らず、上限が不明・不正なら省く |

承認の選択肢はサーバーの `availableDecisions` に限定します。`allow` は `accept`、`allow_session` は `acceptForSession`、`deny` は `decline`（なければ `cancel`）です。ファイル承認に選択肢指定がない場合は3種類とも使えます。補足文 `note` を返す欄はないため、理由を通知し、追加指示として送るよう案内します。別クライアント等で解決された要求は、決定が通知に含まれないため、承認カードを保守的に `deny` として閉じます。

Linux の Codex CLI 0.180.0 で、生成した型と新規セッションのコマンド承認を確認しました。単一フォルダで CLI の `proposedExecpolicyAmendment` が対象の形式に合い、選択肢が指定された場合はその中にも同じ候補があれば、`allow_prefix` を提示します。利用者が保存範囲を開いて継続許可したときだけ、元の引数列を `acceptWithExecpolicyAmendment` で返します。[ルール](https://developers.openai.com/codex/rules/)の保存と次回の判定は実行先の Codex が行います。同じ接頭辞なら他のフォルダや異なる後続引数にも適用されます。自動レビューがその場で許可しただけでは保存されません。

### コンテキスト使用量の確認版

**codex-cli 0.176.0-alpha.10.1 / Windows** の `app-server generate-ts --experimental` で、`ThreadTokenUsageUpdatedNotification`、`ThreadTokenUsage`、`TokenUsageBreakdown` を照合しました（2026-12-12）。確認した `ThreadResumeResponse` と `Thread` には使用量の項目がないため、再開時も同じ通知を受けて送ります。開始・再開の応答より先に届いた通知は、応答の `thread.id` と一致する最新値だけを `resume_token` の後に送ります。通知がなければ値を推測せず、追加の履歴取得も行いません。

使用量は 0 以上の安全な整数、上限は正の安全な整数だけを扱います。ターン完了後に届く通知や、圧縮で減った値も現在値として送り直します。通常の検証はモックで行い、推論や本番セッションの再開は実行していません。夜間のネットワーク制限のため、公式オンライン文書の再取得は行わず、既存の仕様書と手元の CLI の生成型で確認しました。

### 会話の自動圧縮（2026-12-20）

Codex 標準の作業中の自動圧縮に加えて、回答後に使用可能な文脈の **80% 以上**を使っていれば Codex が自動で圧縮します。[圧縮の設定](https://developers.openai.com/codex/config-reference/)のうち、`config/read` で `model_post_turn_compact_threshold_percent` が `null` かつ `model_auto_compact_token_limit` が未設定の場合だけ、`thread/start` と `thread/resume` の `config` に `model_post_turn_compact_threshold_percent: 80` を渡します。項目のない旧版や、明示的な無効化（0）を含む既存のしきい値はそのまま使います。設定ファイルは変更しません。

Driver は手動の [`thread/compact/start`](https://developers.openai.com/codex/app-server/) を発行せず、届いた圧縮を `trigger: 'auto'` として扱います。圧縮の開始直前と完了直前の同じターンの `tokenUsage.last.totalTokens` を使い、後者は減少を確認できたときだけ表示します。要約本文は通知に含まれません。

**codex-cli 0.179.0-alpha.5.1 / Windows** の生成型と、実際の app-server にローカルでテスト用の応答を返して動作を確認しました。使用可能な上限が 95,000 の場合、75,999 では圧縮せず、76,000 では新規・再開とも回答後に `contextCompaction` が開始・完了し、その後にターンが完了しました。

項目の開始・完了を優先し、旧通知が前後に届いても区切りを重複させません。開始通知が無い場合は完了だけを送ります。圧縮中にターンが終わる、中断される、セッションが停止する、またはプロセスが終了する場合は、同じ ID で `failed` と理由を送り、完了・失敗から running へ戻しません。子エージェントのスレッドの圧縮は本流の区切りにしません。app-server のモックで開始・完了・旧通知との混在・中断・停止・プロセス終了を検証しました。実推論で圧縮を発生させる確認は行っていません。

## モデルの一覧（v17）

`listModels(cwd)` は同じ起動役で app-server を短く起動し、環境変数、有効な `config/read`（作業フォルダの設定を含む）、`account/read` を通常の開始と同じ認証検査に通します。推論やスレッド作成は行わないため、推論を継続するときの利用枠検査は呼びません。成功・失敗のどちらでも接続を閉じます。

連続起動では、同じ Driver・フォルダ・アカウント・プラン・設定モデルの一覧を最大 60 秒間再利用します。ユーザーがモデル一覧を取得するときや指定モデルが見つからない場合は取り直します。認証と利用上限はこのキャッシュの対象外です。

`model/list` の `nextCursor` がなくなるまで取得し、`model` → `value`、`displayName` → `label`、`description`、`isDefault` を返します。`supportedReasoningEfforts` と `defaultReasoningEffort` は共有型の `low` / `medium` / `high` / `xhigh` / `max` だけを使い、対応するエフォートがなければ `efforts: []` にします。共有型にない既定エフォートは省きます。「既定」の選択肢は一覧に加えません。

**codex-cli 0.177.0-alpha.2.1 / Windows** の `app-server generate-ts --experimental` で `Model` / `ModelListParams` / `ModelListResponse` を照合しました（2026-12-14）。[公式仕様](https://learn.chatgpt.com/docs/app-server#list-models-modellist) とこの版では、既定の `model/list` は表示対象だけを返し、生成型の表示制御は `hidden` です。`visibility` / `priority` は生成型にないため、届かない版では `hidden: true` を除いて返却順を保ちます。これらの項目が届く版では `visibility: list` だけを `priority` の昇順に並べ、同順位では返却順を保ちます。ページの欠損やカーソルの重複は例外にして部分的な一覧を返さず、Hub / Web 側の固定一覧への切り替えに任せます。検証は生成型とモックで行い、実 CLI の推論や本番設定の変更は行っていません。

## スラッシュ補完

`listCommands(cwd)` は同じ起動役で app-server を短く起動し、認証検査後に `skills/list`（`cwds` と `forceReload: true`）を呼び、接続を閉じます。推論やスレッド作成は行いません。有効なスキルの名前と短い説明、`model` / `effort` を返します。無効なスキル、重複、空白や `/`・`#` を含む名前は除きます。

`/スキル名 引数` は送信時に一覧を再検査し、通常の本文に `{ type: 'skill', name, path }` を添えて `turn/start` / `turn/steer` へ渡します。`/model <名前>` と `/effort <段階>` は `set_model` と同じ処理を行い、`default` / `auto` は既定へ戻します。設定の変更だけでは推論しません。未知の `/…` は通常の本文として送ります。カスタムプロンプトと CLI 画面専用コマンドの実行・補完は未対応です。

## サブエージェント

`collabAgentToolCall` の `receiverThreadIds` / `agentsStates`、`subAgentActivity`、親を持つ `thread/started` から子を識別します。子ごとの `subagent:<threadId>` を `subagent.toolId` と対応する表示用の `tool.toolId` に使います。子を初めて見つけたら `thread/resume`（`excludeTurns: true`、設定上書きなし）で通知を購読します。子への `turn/start` は送りません。

| 対応 | app-server 側と変換 |
|---|---|
| 状態・報告 | `collabAgentToolCall.agentsStates`、`subAgentActivity`、子の `turn/started` / `turn/completed` → `subagent`。中断は `stopped`、失敗は `failed`。終了・停止・再試行しないエラーで残りの返答断片を確定 |
| 子・孫の中身 | 子の `message` / `message_delta` / `tool` に、その依頼の `parentToolId`。孫の表示用の起動ツールにも親の `parentToolId` を付ける。子のターン・使用量は本流を上書きしない |
| 終了後の追加依頼 | `sendInput` / `followupTask` / `resumeAgent` または新しい子のターンで別の表示を作り、`subagent:<threadId>:<依頼またはターンID>` を使う。同じ ID の終了状態を `running` に戻さない。古い起動・ターン・待機結果の再送は新しい依頼に適用しない |
| 承認・質問 | 本流と同じ確認カードで回答。差分はスレッドと項目の組で照合。本流が完了・失敗しても子の要求を残し、子のターン完了・失敗でそのターンの要求を閉じる。別スレッドの解決通知は適用しない |
| 再開・履歴 | 本流の再開時に子を履歴から発見。paginated は `thread/turns/list`（`itemsView: full`、初回は古い順、休止復帰は一致する境界まで新しい順）、legacy の子は必要に応じ `thread/read`。子の履歴から孫も発見し、子の最新ターンの本文・ツールを復元。本流の過去の本文は再配信しない |
| 到着順 | 開始応答や親の起動通知より先着した通知・要求を最大256件保持。履歴取得中の新しい通知を優先し、確定済みのメッセージ・ツール・解決済み要求を再配信しない |

履歴だけで復元した子の本文は、その子の最新ターンを復元時の最新依頼に表示します。購読中に子の通知が届いた場合はその通知を優先し、取得中だった履歴の本文は再配信しません。過去の全依頼と本文の厳密な対応付けは行いません。履歴や購読の取得失敗は非致命エラーとして通知し、本流の操作は継続できます。

2026-12-14 に **codex-cli 0.177.0-alpha.2.1 / Windows** の `app-server generate-ts --experimental` で `CollabAgentTool`（`followupTask` / `interruptAgent` を含む）、`CollabAgentState` / `Status`、`SubAgentActivityKind`、`Thread.parentThreadId`、`ThreadResumeParams` / `Response`、`Turn`、`ThreadTurnsListParams` を照合しました。[公式 app-server 仕様](https://developers.openai.com/codex/app-server/)でも再開によるイベント購読と履歴のページ取得を確認しました。変換・状態遷移・到着順は `test/subagents.test.ts` のモックで検証しています。今回、推論を使う実 CLI と Web 上の表示確認は行っていません。

## 会話の巻き戻しとフォーク

新しいスレッドは `historyMode: paginated` で開始します。応答でこの方式を確認できた場合、新しいターンのユーザー発言に `rewindable: true` を付けます。`clientUserMessageId` は履歴の `userMessage.clientId` に保存されるため、再開後も `thread/turns/list`（全ページ、`itemsView: full`）で対象のターンを探せます。実行中の追加指示（`turn/steer`）はターンの途中なので対象にしません。既存の legacy 方式のスレッドには `rewindable` を付けません。

- `rewind` の `conversation` は `thread/revert` の `beforeTurnId` で、対象のターンと以降を会話から外し、成功後に `rewound` を送ります。作業中・未解決の確認・動いている子があれば拒否します。
- この PC では `code` でファイル編集だけ、`both` でファイル編集と会話を戻せます。SSH 先では会話だけを戻せます。
- 対象は指定したターン以降の本流で完了した `fileChange`（追加・更新・削除・移動）です。コマンドや子エージェントの変更、空のディレクトリは残ります。作業フォルダ内の UTF-8 の通常ファイルに限り、リンクや管理用パスは拒否します。差分と対象ファイルは合計 32 MiB までです。削除前の権限は履歴にないため再作成時は所有者だけに読み書きを許可します。
- 更新は編集後の行と位置、追加は全文、削除は同名ファイルがないことを確認します。対象をすべて照合してから書き戻し、どこかで失敗したら適用済みの変更を操作前に戻します。`both` で会話の復元に失敗した場合も同じです。途中で別の編集が入って操作前に戻せない場合はエラーで知らせます。

2026-12-25 に [App Server の仕様](https://developers.openai.com/codex/app-server/) と Linux の codex-cli 0.180.0 の生成型を確認しました。隔離した作業フォルダと模擬応答を使って実 CLI で編集し、プロセス再起動後の履歴からファイルと会話を戻せることを確認しました。
- `forkToken` は `thread/fork` の `lastTurnId` で、対象ターンの終わりまでを新しいスレッドへ写します。`deferGoalContinuation: true` で自動継続を始めず、新しい ID を返します。元のスレッドは変更しません。Hub が写す表示と範囲を合わせるため、追加指示を含む同一ターンからのフォークは拒否します。

### 補完・サブエージェント・履歴操作の確認版

2026-12-24 に [App Server の仕様](https://developers.openai.com/codex/app-server/) と Linux の codex-cli 0.180.0 の生成型で `thread/turns/list` を確認しました。初回は 16 件、差分は 4 件ずつ要求し、画像の読み出しを遅らせます。完了済みのターンからは子の発見に必要なイベントだけを残し、子の最新ターンと進行中の項目は復元に使います。同じ会話の休止中に保持する要約は JSON 換算で合計 128 KiB、16 スレッド、各 1024 ターンまでです。前回末尾の ID・状態・子の記録が一致しなければ先頭まで読みます。進行中の履歴は保存せず、巻き戻し・明示停止・Hub 再起動で要約を破棄します。復元試験にはモックを使っています。

移植元は **codex-cli 0.174.0-alpha.17 / Windows / Node.js 26.13.1** の生成型と[公式仕様](https://developers.openai.com/codex/app-server/)を照合した実装です（2026-12-11）。移植元の記録では、補完一覧・発言 ID の永続化・指定ターンまでのフォーク・会話の巻き戻し・コンテキスト通知を実 CLI で確認し、サブエージェントの変換はモックで確認しています。

2026-12-13 に **codex-cli 0.177.0-alpha.2.1 / Windows** の `app-server generate-ts --experimental` で、`skills/list`、`UserInput.skill`、`Thread.historyMode`、`ThreadItem.userMessage.clientId`、`thread/turns/list`、`thread/revert`、`thread/fork` と子スレッド通知の形を再確認しました。既存の Hub の説明・添付保存・コンテキスト通知を維持して移植しています。今回の検証は型チェックとモックテストで行い、実 CLI での推論や本番履歴の操作、公式オンライン文書の再取得は行っていません。

```powershell
# 手動確認専用。隔離した .local/scenarios/features で最小の2ターンを実行する
# ChatGPT プランの利用枠を消費する。必要なら末尾に codex.exe のパスを指定する
npx tsx packages/driver-codex/scripts/try-features.ts
```

## ファイル・スクリーンショットの添付

ローカル起動、または添付保存先を指定した起動役では `supportsAttachments: true` を返すため、既存の共通 UI でファイル選択・画像の貼り付け・ドロップを使えます。Hub の再起動後、画面を再読み込みして機能情報を取得してください。

- PNG / JPEG / GIF / WebP は保存した絶対パスを `localImage` として渡します。それ以外の形式はファイルとして保存し、本文に読み取り用のパスを追記します。ファイルの読み取り・内容の解釈は Codex のツールと権限設定に従います。「毎回確認」モードでは読み取りの承認が発生することがあります。
- 本文が空の添付だけの送信にも対応します。アイドルでは `turn/start`、実行中の追加添付では `turn/steer` に同じ入力を渡します。
- ユーザーの発言の履歴には元の本文と、添付の名前・MIME タイプ・バイト数だけを残します。base64 の中身や保存パスは Hub の発言イベントに入れません。
- Hub と同じく 1 回 10 件・合計 20MB までです。base64 とファイル情報を全件検査してから保存します。送信前の認証・利用枠検査も従来どおり行います。
- 保存先は `<OSの一時フォルダ>/agentpwa-codex-attachments/<sessionIdのSHA-256>/` です。保存名は UUID を付けて分離し、パス要素やファイル名に使えない文字を除きます。再開後も読めるよう停止時には消しません。自動削除は未実装で、不要になった添付はこのフォルダから手動で削除できます。OS が一時ファイルを削除した場合は再添付が必要です。
- SSH / Runner 経由では `createCodexDriver({ launcher, attachments })` に、そのマシンへ保存する `AttachmentStore` を渡します。同期の `save` と非同期の `save` の両方に対応し、保存が終わってから CLI に指示を渡します。返された SSH 先のパスを変更せず `localImage` と本文に使います。SSH の起動役で保存先を省略した場合は添付を無効にし、手元の一時フォルダには保存しません。

入力の形は **codex-cli 0.171.0-alpha.13.2** の `generate-ts --experimental` と公式 app-server 仕様で照合し、Windows / Node.js 26.13.1 で画像の色の認識と、一般ファイルにだけ書いたランダム値の読み取りを実機確認しました（2026-11-26）。通常のテストは app-server のモックを使い、実 CLI の検証は次のスクリプトに分けています。

```powershell
# 赤い画像の認識と、テキスト添付にだけ書いたランダム値の読み取りを検証する
# ChatGPT プランの利用枠を消費する。隔離した .local/scenarios 以下で auto_edit を使う
npx tsx packages/driver-codex/scripts/try-attachments.ts
# 必要なら末尾に codex.exe のパスを指定する
```

## SSH / Runner の起動役

`createCodexDriver` のオプションは `{ codexPath?, launcher?, attachments?, beforeResume? }` です。`SUPPORTS_LAUNCHER = true` を公開しており、Hub はこれで対応版を判定できます。`ProcessLauncher` / `LaunchedProcess` は Driver 内で定義・公開し、Claude Driver と構造互換にしています。別の Driver への依存はありません。

- 起動役があれば、認証検査の `--version` は `launcher.run(spec, 10_000)`、app-server は `launcher.spawn(spec)` で起動します。`codexPath` は起動先の実行ファイルです。起動役の失敗時に手元の CLI へ切り替えません。
- 各 `spec.env` には、その時点の Hub の環境変数全体のコピーを渡します。SSH 先への差分の転送と環境の組み立ては起動役に任せ、Driver の認証・課金経路の検査は従来どおり維持します。
- `launcher.os` に合わせて作業パスを扱います。`launcher.local !== true` では起動先の絶対パスを必須にし、Hub の作業パスでは解決しません。
- 起動役経由のプロセスは `exit` だけでも終了を検知します。停止時は stdin を閉じ、300ms 待って残る場合に `proc.kill('SIGKILL')` を呼びます。SSH 先の PID で手元の `taskkill` / `process.kill` を呼ぶことはありません。同じPCの Runner（`local: true`）でも、プロセス群の終了は起動役に任せます。
- 起動役を省略した場合は従来のローカル起動です。Node の `close` まで stdout を読み、必要なら直接起動したプロセスのツリーを終了します。

2026-11-30 の対応は偽の起動役による単体テストで検証しました。SSH 実機での統合確認は Hub / Runner 担当と連携して行います。

## 権限モード

| 共通モード | approvalPolicy | sandbox | approvalsReviewer |
|---|---|---|---|
| `ask` | `untrusted` | `read-only` | `user` |
| `auto_edit` | `on-request` | `workspace-write` | `user` |
| `auto` | `on-request` | `workspace-write` | `auto_review` |
| `full_auto` | `never` | `danger-full-access` | `user` |
| `plan` | `never` | `read-only` | `user` |

`ask` でも、Codex が信頼する読み取りコマンドは確認なしで実行されることがあります。`auto_edit` は作業フォルダ内の編集とサンドボックス内で許されたコマンドを自動で実行し、追加権限を人に確認します。`auto` の追加権限は Codex の自動レビューへ渡します。`plan` では `collaborationMode: plan` も指定し、変更の権限昇格を許可しません。

`set_permission_mode` は次の `turn/start` から反映します。現在のターンと、すでに表示した承認カードには適用しません。起動時に `auto` を反映できないサーバーでは、理由を通知して `ask` に落とします。古い版では推論前の利用枠検査も通らない場合があるため、確認済みの版を使ってください。`full_auto` のフォルダごとの利用許可は Hub が検証する契約です。

## モデルとエフォート

`model/list` をページ末尾まで取得し、選べるモデルとモデルごとのエフォートを検証します。既定はプロジェクトの有効な設定（設定がなければカタログの既定）です。`low` / `medium` / `high` / `xhigh` / `max` のうち、選んだモデルが対応するものを受け付けます。共有型にない `ultra` は扱いません。実機では `gpt-6.2-sol` と `low` を使用しました。

`set_model` は次のターンから反映します。省略は維持、`null` は既定への復帰です。無効な組み合わせは理由を通知して元の組を維持します。`model` イベントには指定値と、分かる場合に実際のモデル・エフォートを含めます。

## 未対応と注意点

- `deleteHistory` は未実装です。この版の `thread/delete` / `thread/archive` は子スレッドにも及び、共通契約の「そのセッションだけ」を保証できないためです。Hub の削除では Codex 側の履歴が残ります。
- MCP の elicitation 等、共有型に安全に変換できない未知のサーバー要求は JSON-RPC エラーで拒否し、UI に理由を出します。
- Web のモデル・エフォート候補は `model/list` と整合させてください。

## 起動と検証

ルートで npm workspaces のリンクを用意してから実行します。Windows の npm インストール版が `.cmd` しか公開していない場合は、シェルを介さず実行できる `codex.exe` を `codexPath` / `--codex-path` に指定してください。

```powershell
npm run typecheck -w @agentpwa/driver-codex
npm test -w @agentpwa/driver-codex
# 推論・スレッド作成なしの認証確認
npm run probe -w @agentpwa/driver-codex
# 標準入力を開いたまま、1行1件の UserAction を入力する
npm run try -w @agentpwa/driver-codex -- --cwd C:\path\to\project --mode ask
```

```json
{"type":"send","text":"構成を説明してください"}
{"type":"approve","requestId":"rpc:number:0","decision":"allow"}
{"type":"answer","requestId":"rpc:number:1","text":"青","answers":["青"]}
{"type":"interrupt"}
```

Hub は既存の動的 import で読み込めます。Hub の設定を `"codex": "driver"`、対象フォルダを `"agent": "codex"` にすると使用します（設定の変更は利用者が行います）。既定の `"codex": "fake"` は表示確認用です。

通常のテストは CLI・認証情報・ネットワークを使いません。実 CLI の手動テストは次のスクリプトに分けています。こちらは ChatGPT の利用枠を消費します。

作業時の追加確認では、リポジトリ全体の型チェックと既存の Claude Driver のテストも通過しました。既存 Hub のテストは 93 件通過、1 件スキップ、3 件失敗でした。失敗は `test/projects.test.ts` の Windows の一時パスにある `openai.codex` と `OpenAI.Codex` の文字列比較です。Hub は本 Driver を使わないテストで、担当外のため変更していません。

```powershell
# 承認 → 質問 → 中断を実行する。既定は gpt-6.2-sol / low
npx tsx packages/driver-codex/scripts/record-fixtures.ts
# 内容を確認後、ID と実行環境のパスを匿名化して fixtures に書き出す
npx tsx packages/driver-codex/scripts/prepare-fixtures.ts
```

記録先は `.local/recordings`、作業先は `.local/scenarios/<時刻>` です。自動許可するのはその作業先の `sample.txt` 新規作成と、そのファイルの `Get-Content` だけです。他の承認は拒否します。`fixtures/*.jsonl` はこの Driver で採取した実セッションのイベント列で、ID とローカルパスだけを匿名化しています。認証の通信・トークン・メールアドレスは記録していません。

参照: [公式 app-server 仕様](https://developers.openai.com/codex/app-server/)、[設定リファレンス](https://developers.openai.com/codex/config-reference/)。wire の確認には手元で `codex app-server generate-ts --experimental --out <確認用フォルダ>` を実行しました。生成物は `.local` 内の検証用で、パッケージには含めません。

## 追加フォルダ

Linux の Codex CLI 0.180.0 で生成した型と [App Server 仕様](https://developers.openai.com/codex/app-server/)、隔離した起動応答を確認した。開始・再開時に sandbox_workspace_write を指定し、応答の権限を照合する。各ターンの sandboxPolicy にもメインと編集可能な追加先だけを渡す。読み取り範囲は CLI の標準のまま。複数フォルダでは一時領域を自動で書き込み先に含めず、実行先全体の継続許可を提示しない。「自動承認」では追加フォルダがある場合も `auto_review` を指定する。0.180.0 の起動応答で、追加先が読み取り専用の場合と編集可能な追加先もある場合の両方を確認した。

メインフォルダで実行する定型コマンドには、本人が会話またはプロジェクトを選んで許可できる `commandRule` を提示する。Hub は権限モード、フォルダの実体、追加先とその権限、コマンドの候補を照合する。CLI に返す決定は毎回 `accept` に限る。本人はプロジェクトの「自動承認・操作履歴」から解除できる。連結したコマンド、追加権限の要求、候補が一致しない場合は個別に確認する。

Linux 版 Codex CLI 0.180.0 で生成した承認要求の型と、ローカル模擬応答によるテスト実行・Todo 追加の承認候補を確認した。
