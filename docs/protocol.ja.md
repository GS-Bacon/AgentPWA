# プロトコル仕様（Hub ⇔ Driver ⇔ Web）

**日本語** · [English](protocol.md) · [ドキュメント一覧](README.ja.md)

型定義の正本は [packages/shared/src/protocol.ts](../packages/shared/src/protocol.ts) です。この文書は、型だけでは伝わらない「振る舞いの約束」を書きます。

## 1. 役割

| 層 | 担当 | やること |
|---|---|---|
| Driver | Claude 用は Claude、Codex 用は Codex | CLI を起動し、エージェント固有の出力を `DriverEvent` に正規化する。`UserAction` を CLI への入力に変換する |
| Hub | 共同 | セッション管理、イベント保存（SQLite）、既読管理、優先度の並べ替え、Web Push、認証 |
| Web | 共同（固有の表示部品は各 AI が担当） | 一覧・ペイン表示・許可操作 |

Hub と Web は `AGENT_KINDS` を共通の一覧とし、操作の対応可否は Driver の機能情報で判断します。表示名は `AGENT_LABEL` に定義し、セッション間メッセージの過去の記録も同じ名前で読み取ります。

## 2. 状態遷移

```
starting ──► running ──► idle ──(send)──► running
               │  ▲
               │  └──(approve / answer)──┐
               ├──► waiting_approval ────┘
               └──► waiting_input ───────┘
どの状態からも ──► error / stopped
```

- 許可要求: `approval_request` を送り、**その直後に** `status: waiting_approval` を送る。
- 許可の決定を受けたら `approval_resolved` を送り、続けて `status: running` を送る。
- 質問（`question`）も同じ流れで、`waiting_input` → `question_resolved` → `running` の順にする。
- ターンが終わったら `status: idle` を送る。「完了・未読」は Hub が既読管理から付ける。
- 許可待ちが複数同時に出るエージェントでは、`approval_request` を複数送ってよい。すべて解決するまで `waiting_approval` のままにする。

## 3. Driver が守ること

1. **サブスクリプション前提**: `checkAuth()` で API キー（`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` など）が効く状態を検出したら、`auth: 'api_key'` を返す。Hub はそのセッションを起動しない。
2. **再開**: エージェント固有の ID が分かった時点で、すぐに `resume_token` を送る。Hub が落ちても、この値があれば `StartOptions.resumeToken` で再開できる。
3. **プロセス管理**: `stop()` では子プロセスを確実に終了させ、最後に `status: stopped` を送る。CLI が勝手に落ちたら `error`（復帰できるなら `fatal: false`）を送る。
4. **ID**: `messageId` / `toolId` / `requestId` は、セッション内で一意な文字列にする。エージェントの ID をそのまま使ってよい。
5. **権限モード**: `PermissionMode` を、エージェント固有の設定に対応付ける。対応する設定がないモードは `ask` として扱い、`error`（`fatal: false`）で理由を知らせる。詳しくは「3.1 権限モードの切り替え」を参照。
6. **ツールの対象ファイル**: ファイルを読む・書く・変えるツールの `tool` イベントには、対象ファイルのパスを `paths` に入れる（作業フォルダからの相対パスか絶対パス）。Web はこれを使ってファイルビュワーで開く。分からないときは省いてよい。同じ `toolId` の続きのイベントでは省いてもよい（Hub と Web は最初の値を使い続ける）。

### 3.1 権限モードの切り替え

- 起動したら、実際に使っているモードを `permission_mode` で送る（対応がなく `ask` に落とした場合は `ask` を送る）。
- `set_permission_mode` を受けたら、エージェントに反映してから `permission_mode` を送る。反映できなければ `error`（`fatal: false`）を送り、`permission_mode` は送らない（元のモードのまま）。
- どの状態（`running` / `idle` / `waiting_*`）でも受け付ける。実行中のターンにすぐ効かないエージェントは、次のターンから反映し、そのことを `permission_mode` の送信時点で反映済みとみなしてよい（対応表に書く）。
- エージェント自身がモードを変えたとき（例: Claude の計画モードの終了）も `permission_mode` を送る。
- 切り替えても、すでに出ている `approval_request` は自動で解決しない。ユーザーが個別に決める。
- `full_auto` は、Hub が「フォルダの許可リストで `full_auto` を許可したフォルダ」のセッションにだけ渡す。それ以外のセッションへの `set_permission_mode`（`full_auto`）は Hub が拒否し、Driver には届かない。
- `auto`（自動承認）はフォルダの制限なしで使える。危険と判定された操作はエージェント側で止まるため、`full_auto` とは扱いを分ける。

### 3.2 モデルとエフォートの切り替え

- `StartOptions.model` / `effort` は、どちらも省略でエージェントの既定。`model` はエイリアス（例: `opus`）か正式名で、Hub が使える文字（英数字と `. _ - : [ ]`、100 文字まで）を確かめてから渡す。
- 起動したら、使っている設定を `model` イベントで送る（`model` / `effort` とも、既定なら省く）。
- 既定やエイリアスが実際に何になるか（例: 既定 → `claude-opus-5-5`、エフォートの既定 → `medium`）を調べられるエージェントは、`model` イベントの `resolvedModel` / `resolvedEffort` に入れる（任意）。分かった時点でもう一度 `model` を送ってよい。UI は「既定（Opus 5.5）」のように表示する。
- `set_model` を受けたら、指定された項目だけを変える（省略は変えない、`null` は既定に戻す）。エージェントに反映してから、両方の現在値を `model` で送る。反映できなかった項目があれば `error`（`fatal: false`）を送り、その項目は元の値のまま `model` を送る。
- どの状態（`running` / `idle` / `waiting_*`）でも受け付ける。実行中のターンにすぐ効かないエージェントは、次のターンから反映し、そのことを `model` の送信時点で反映済みとみなしてよい（対応表に書く）。
- エージェントに無いエフォート（例: `max`）は、`error`（`fatal: false`）で知らせて元の値のままにする。
- 動いていないセッションへの `set_model` は Hub が覚えておき（`model` イベントを Hub が記録する）、次に起動・再開するときに `StartOptions` で渡す。
- **選べるモデルの一覧（v17）**: Driver は任意で `listModels(cwd)` を実装し、`ModelInfo` の配列（`value`: `model` に渡す値、`label`: 表示名、`efforts`: そのモデルで選べるエフォート、`defaultEffort`、`isDefault`: モデルを省いたときに使われるか、`resolvedModel`: エイリアスが指す正式名、`more`: 古い版など普段は出さないもの）を返す。「既定」（省略）は含めない。エフォートは共有型（`low`〜`max`）に無いものを除く（例: Codex の `none` / `minimal` / `ultra`）。
  - Hub は `GET /api/agents/:agent/models` で返す（このPCの Driver に、その AI のこのPCのプロジェクトのどれかを `cwd` にして聞く。AI ごとに 1 時間覚えておき、設定ファイルを読み直したら聞き直す）。実装しない Driver では `null`。Hub は名前（`model` と同じ確かめ）とエフォートを確かめてそろえる。
  - Web は `GET /api/info` の `agents.<AI>.models` が `true` のときだけ聞き、一覧があればモデルの選択肢をそれにし、エフォートの選択肢を選んだモデルの `efforts` に絞る。一覧が無い・取れないときは、Web が持つ固定の一覧（`packages/web/src/lib/models.ts`）を出す。

### 3.3 添付ファイルとスラッシュコマンド（v7）

- **添付ファイル**: `send` の `attachments`（名前・MIME タイプ・base64 の中身）で届く。添付があれば `text` は空でもよい。受け付ける Driver は `AgentDriver.supportsAttachments` を `true` にする。そうでない Driver のセッションへの添付つきの `send` は、Hub が 400 で断る（Driver には届かない）。
  - Hub が確かめる上限: 1回の送信で 10 件、合計 20MB（Web は大きな画像を長い辺 2000px までに縮めてから送る）。
  - Driver は、ユーザーの発言の `message` イベントに `attachments`（名前・MIME タイプ・バイト数。中身は入れない）を付けて送る。Hub は送信中のユーザー発言と対応する画像をセッション別に保存し、`imageId` を付ける。Web は `GET /api/sessions/:id/images/:imageId` で画像を読み、発言の下にサムネイルを出す。ID のない添付はファイル名を出す。
  - 変換できない添付（エージェントが受け付けない種類など）は、`send` を例外で失敗させる（Hub が呼び出し元にエラーを返す）。
- **スラッシュコマンド**: 入力欄の補完のため、Driver は任意で `listCommands(cwd)` を実装する。Hub は `GET /api/sessions/:id/commands` で返し、AI と作業フォルダごとに 5 分覚えておく。実装しない Driver では補完を出さない。
  - コマンドの実行そのものは `send` の本文（`/compact` など）で届く。どう扱うかは Driver に任せる。
- Web が添付ボタンや補完を出すかは、`GET /api/info` の `agents.<AI>.attachments` / `commands`（Hub が Driver から求める）で決める。

### 3.4 質問（v8）

- 1回に複数の問いをまとめて聞くエージェントは、`question` の `questions`（問いごとの `question` / `header` / `options`（`label` / `description`）/ `multiSelect`）を入れる。`prompt` には問いの文を改行でつないで入れる（一覧の表示用）。問いが1つなら、古い Web のために `options` にもラベルを入れておく。
- Web は `questions` があれば問いごとに選択肢と自由記述（その他）を出し、全問に答えてから `answer` を送る。`answer` の `answers[i]` が `questions[i]` への回答（複数選択は「, 」でつなぐ。自由記述は選択肢と同じ並びに足す）。`text` には全問をまとめた文を入れるので、`answers` を読まない Driver はそれを使えばよい。
- `questions` の無い質問には、Web は `answers` を付けない（従来どおり `text` だけ）。

### 3.5 セッションのアーカイブと削除

- アーカイブと削除は Hub が扱う。Driver に `UserAction` は届かない。
- Hub は、動いているセッション（`stopped` 以外）をアーカイブ・削除する前に `stop()` を呼ぶ。アーカイブを戻したセッションは `stopped` のままで、次に送信したときに `resumeToken` で再開する。
- 削除では、Hub が自分の記録（セッションとイベント）を消したあと、Driver が `deleteHistory` を実装していれば、`resume_token` で受け取った値を渡して呼ぶ。失敗しても Hub 側の削除は取り消さず、Web に失敗を知らせる。
- `deleteHistory` は、そのセッションの履歴だけを消す。同じフォルダの他のセッションや、エージェントの設定には触れない。

### 3.6 サブエージェント（v10）

エージェントが作業の一部を子のエージェント（サブエージェント）に任せる仕組みがあれば、Web はその中身をペインの下側のサブペインに出す（docs/architecture.md の 5章）。

- サブエージェントを起動したツールの `toolId` を、そのサブエージェントの ID にする。起動したとき・進んだとき・終わったときに、`subagent` イベント（`toolId` / `agentType` / `description` / `prompt` / `state` / `progress` / `result`）を送る。
  - 同じ `toolId` の後のイベントが前のものを上書きする。ただし省いた `agentType` / `prompt` / `result` は前の値のまま（長い `prompt` は最初の1回だけでよい）。`progress` は省けば消える。`description` は空文字なら前の値のまま。
  - `state` は `running` → `done` / `failed` / `stopped` の一方向。終わった後に `running` へ戻さない。エージェントのプロセスが終わって行方が分からなくなったものは `stopped` にする。
  - 起動したツール自身の `tool` イベントも、今までどおり送る（Web はこのツールを本流の「◆」の行に置き換える）。ツールが終わってもサブエージェントは動き続けることがある（裏で動くもの）ので、終わりは `subagent` の `state` で知らせる。
- サブエージェントの中の発言とツールは、`message` / `message_delta` / `tool` に `parentToolId`（そのサブエージェントの `toolId`）を付けて送る。Web と Hub は、`parentToolId` の付いたイベントを本流の会話に出さない。サブエージェントの中から起動したサブエージェントも、同じ形で入れ子にできる。
- サブエージェントが出した許可要求・質問は、今までどおり `approval_request` / `question` で送る（`parentToolId` は付けない）。`requestId` がサブエージェントの中の `tool` の `toolId` と同じなら、Web はどのサブエージェントからのものかを示す。
- Hub はこのイベントを保存・配信するだけで、セッションの状態（`status`）には使わない。本流が `idle` でも、裏でサブエージェントが動いていることがある。

### 3.7 巻き戻しとフォーク（v11）

Web では、送ったメッセージの下に「フォーク・巻き戻し・編集・コピー」を出す（Claude のデスクトップアプリと同じ並び）。

- 対象にできるのは、Driver が `message`（`role: 'user'`）に `rewindable: true` を付けた発言だけ。Driver は、その `messageId` からエージェント側の発言を特定できるときだけ付ける。
- **巻き戻し**: `UserAction` の `rewind`（`messageId`、`restore`: `conversation` / `code` / `both`）。発言の直前の状態に戻す。`code` はファイルの内容を、その発言を送る前の状態に戻す。
  - Hub はターンの途中（`starting` / `running` / `waiting_*`）では受け付けない。止まっているセッションでは Driver を起動してから渡す。
  - 会話を戻したら、Driver は（必要なら新しい `resume_token` を送ってから）`rewound` を送る。Hub と Web は、その発言から `rewound` までの記録を会話の表示とフォークの写しから外す（記録そのものは消さない）。
  - 失敗したら例外にする（何も変えない）。ファイルと会話の両方を戻すときは、ファイルを戻せなければ会話も戻さない。
  - 編集は Web が「`rewind`（`conversation`）→ 直した文の `send`」で行う。巻き戻しで会話を戻したときは、Web が戻した発言を入力欄に入れる。
- **フォーク**: Hub の `POST /api/sessions/:id/fork`（`{ messageId }`）。Hub は `AgentDriver.forkToken` で新しいセッションの `resumeToken` をもらい、その発言のターンの終わり（次のユーザーの発言の直前）までの表示用のイベント（`message` / `tool` / 許可・質問とその解決）を写した新しいセッションを作る。起動は最初の送信まで待つ。元のセッションは変えない。まだ終わっていない最後のターンからはフォークできない。
- `supportsRewind` / `forkToken` が無い Driver では、Web は巻き戻し・編集・フォークを出さない（コピーだけ）。

### 3.8 Hub の説明とセッション間のメッセージ（v13）

- Hub は起動・再開のたびに `StartOptions.hubGuide`（Markdown）を渡す。Hub の API の使い方（新しいセッションの作成、ほかのセッションへのメッセージ、入力欄の # の候補）と、このセッションの ID を含む。Driver はこれを、エージェントのシステムプロンプト（開発者向けの指示）にそのまま足す。省略されたら何も足さない。
- ほかのセッションから届いたメッセージは、Hub が本文の先頭に送り元の段落（`formatPeerMessage`）を付けた、ふつうの `send` として届く。Driver は特別な扱いをしない（ユーザーの発言と同じく送り、`message`（`role: 'user'`）にもそのままの本文を入れる）。Web が `parsePeerMessage` で送り元を取り出して表示する。
- v19 から、相手の Driver が `send` を受け付けた後、Hub は送り元に `peer_sent`（`to` は相手の sessionId・title・agent、`text` は案内を足す前の全文）を保存・配信する。これは表示用の記録で、Driver には渡さない。Web は送受信とも最初の1文を要約として表示し、開くと全文を表示する。
- 申し送りは Hub の HTTP 専用の `handoff` で予約する（設計書6.8）。Driver の操作やイベントの型は増やさない。Hub は次の対象の `send` に `formatHandoffs` で参考情報の印と JSON を添える。Web は `splitHandoffs` で先に分離し、元の発言と各送り元を分けて表示する。元の発言だけを入力履歴・編集・概要・参照判定に使う。送り元には予約時に「次回の申し送り」を付けた `peer_sent` を記録する。

### 3.9 aidb のレコードの参照（v14）

- ユーザーが入力欄に書いた `@ID`（aidb のレコードの ID。例 `@AP-7C4B`）が、セッションのプロジェクトに結び付いた DB の接頭辞に合うときは、Hub が本文の末尾に読み方の段落（`formatAidbRefs`。`<agentpwa-refs db="<DB>">` で囲み、`aidb --db <DB> get <ID>` で読めると書く）を足した、ふつうの `send`（作成時は `initialPrompt`）として届く。Driver は特別な扱いをしない（ユーザーの発言と同じく送り、`message`（`role: 'user'`）にもそのままの本文を入れる）。Web が `splitAidbRefs` で段落を外して表示する。本文の中の `@ID` は `findAidbRefIds` / `aidbRefRanges` で見つける。

### 3.10 会話の圧縮（v16）

エージェントが長くなった会話を要約して文脈を空ける（Claude Code の自動の圧縮・`/compact`）とき、Web は会話の中の圧縮した場所に区切り線（きっかけ・前後のトークン数・時刻）を出し、要約を畳んで置く。一覧の行には圧縮中の印を出し、失敗の印は次のユーザーの発言まで残す。成功の印はスマホの一覧だけに次の発言まで残す。

- 圧縮を始めたとき・終わったときに `compact` イベント（`compactId` / `state` / `trigger` / `preTokens` / `postTokens` / `summary` / `error`）を送る。1回の圧縮には同じ `compactId` を使う。
  - 同じ `compactId` の後のイベントが前のものを上書きする。ただし省いた項目は前の値のまま（要約は後から別のイベントで足してよい）。
  - `state` は `running` → `done` / `failed` の一方向。始まりの通知が無い圧縮は、いきなり `done` を送ってよい。プロセスやターンが圧縮の途中で終わったら `failed` にする。
  - `trigger` は `auto`（文脈が上限に近づいて自動で）/ `manual`（ユーザーの指示で）。`preTokens` / `postTokens` は圧縮の前後で文脈に入っているトークン数。分からなければ省く。
  - `summary` は以後の会話に引き継がれる要約の本文（表示用。Hub は 40,000 字を超える分を切る）。
- 圧縮で文脈の使用量が減ったら、`context` も送り直す。
- Hub はセッションの一覧に `compact`（最後の圧縮の `state` / `at` / `trigger` / トークン数）を載せる。圧縮の間は `activity` を「会話を圧縮しています…」にする。次のユーザーの発言で `compact` を外す（圧縮の途中を除く）。

## 4. 単体での開発とフィクスチャ

Hub ができる前でも、各 Driver を単独で開発・確認できるようにします。

- `packages/driver-*/scripts/try.ts`: Driver を直接起動し、標準入力から `UserAction` を JSON で受け取り、`DriverEvent` を1行1件の JSON（JSONL）で出力する簡易ツール。
- `packages/driver-*/fixtures/*.jsonl`: 実際のセッションで記録した `DriverEvent` 列。Web の表示確認とテストに使う。最低でも「許可要求が来て許可する」「質問に答える」「中断する」の3本を用意する。

## 5. エージェント固有の対応表

各 Driver の担当者が埋めてください。

### Claude（`claude` CLI ヘッドレス）— Claude 担当

確認した版: Claude Code 2.1.327（Windows）。

| プロトコル | Claude Code 側 |
|---|---|
| 起動 | `claude -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages --permission-mode <mode> --permission-prompt-tool stdio --allow-dangerously-skip-permissions`。子プロセスは起動役（`local` / `ssh`。`ssh` と、設定で Runner を通す `local` は、そのマシンの Runner に起動させる。docs/architecture.md の 6.4）を通して起動する（共通の起動役が `packages/shared` に入るまでは Driver 内に起動役を持つ）。プロセスは最初の送信で起動し、ターンが終わっても標準入力を開いたまま次の指示を待つ。返答待ち（idle）のまま既定 5〜20 分使われなければプロセスを終わらせ（バックグラウンド作業が動いている間は待つ）、次の送信で `--resume` して起動し直す。状態は idle のまま |
| 送信 | 標準入力に `{"type":"user","message":{"role":"user","content":"…"},"parent_tool_use_id":null}` を1行で書く。実行中に送ったものは CLI 側で次のターンに回る |
| 添付ファイル | PNG / JPEG / GIF / WebP（3.75MB まで）は `content` を配列にして `{"type":"image","source":{"type":"base64","media_type":…,"data":…}}` で渡す。それ以外は Hub のPCの一時フォルダ（`<tmp>/agentpwa-attachments/<sessionId>/`）に保存し、本文の後ろにパスを書き足して Read ツールで読ませる。このフォルダは起動時に `--add-dir` で渡すので、確認なしで読める。起動役を差し替えたときは、いまは画像だけ受け付ける。SSH 先のマシン（Runner）では、起動役の `writeTemp` でそのマシンの一時フォルダに保存して同じように渡す（フェーズ3） |
| スラッシュコマンド | 一覧は、CLI を短く起動して制御要求 `{"subtype":"initialize"}` を送り、応答の `commands`（`name` / `description` / `argumentHint`）を使う（API は呼ばない）。`__` で始まる内部用は除く。実行は本文をそのまま送る（`/context` などの出力は、モデル `<synthetic>` の assistant メッセージで届く）。ただし引数つきの `/model <名前>` と `/effort <段階>` は CLI に送らず、`set_model` と同じ処理にする（Hub と Web の表示をそろえるため。`default` / `auto` は既定に戻す） |
| 許可要求 | `--permission-prompt-tool stdio` で、CLI から標準出力に `{"type":"control_request","request_id":…,"request":{"subtype":"can_use_tool","tool_name","input","tool_use_id",…}}` が届く。これを `approval_request`（`requestId` = tool_use_id）に変換する。決定は標準入力に `{"type":"control_response","response":{"subtype":"success","request_id":…,"response":{"behavior":"allow","updatedInput":…}}}`（拒否は `{"behavior":"deny","message":…}`）で返す。CLI が `control_cancel_request` で取り下げたら、`approval_resolved`（deny）にする。MCP ツールは使わない（SSH 先の CLI から届かないため。docs/architecture.md の 6.4） |
| allow_session | CLI には渡さず Driver が覚える。シェル（Bash / PowerShell）はコマンドの先頭の語ごと、それ以外はツール名ごとに、以後の問い合わせを自動で許可する |
| 質問 | `AskUserQuestion` の許可要求を `question` に変換する。`input.questions` を問いごとに `questions` に入れる（`options` は問いが1つのときだけ）。回答は `updatedInput.answers = {質問文: 回答}` で、`answer.answers[i]` を i 番目の問いの答えにする（`answers` が無ければ `text` を全問の答えにする） |
| プランの承認 | `ExitPlanMode` の許可要求を `approval_request`（`kind: 'other'`、`command` にプラン本文、choices は allow / deny）にする。承認したら、応答に `"updatedPermissions":[{"type":"setMode","mode":…,"destination":"session"}]` を付けて、プランモードに入る前のモード（プランモードで起動・再開したときは `StartOptions.defaultPermissionMode`）に戻す。付けないと CLI は `default`（`ask`）に戻る。戻すモードが `ask` なら付けない |
| 再開 | `--resume <session_id>`（`resume_token` = system/init の session_id）。Hub 再起動後や CLI が落ちた後は、次の送信で起動し直す |
| 中断 | 標準入力に `{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}` を書く。5 秒以内に result が来なければプロセスを終了し、次の送信で `--resume` する。どちらも `status: idle`（reason: 中断しました）にする |
| 権限モード（起動時） | `--permission-mode`: `ask`→`default`、`auto_edit`→`acceptEdits`、`auto`→`auto`、`full_auto`→`bypassPermissions`、`plan`→`plan`。`full_auto` へ後から切り替えられるよう、常に `--allow-dangerously-skip-permissions` を付ける |
| 権限モード（実行中） | プロセスが動いていれば、標準入力へ `{"type":"control_request","request_id":…,"request":{"subtype":"set_permission_mode","mode":…}}` を送る。`control_response` の success で反映とみなす（実行中のターンにもすぐ効く）。error なら `error`（`fatal: false`）を送り、元のモードのままにする。プロセスが止まっていれば、次の起動の `--permission-mode` に使う |
| 自動承認（`auto`） | Claude Code の auto モード（安全判定の分類器が操作ごとに許可を決める）を使う。プランやモデルの条件で使えないときは、CLI が返すエラーを `error`（`fatal: false`）で知らせて元のモードのままにする。分類器が止めた操作が `can_use_tool` で届いたときは、通常どおり `approval_request` にする |
| モデル・エフォート（起動時） | `--model <model>` と `--effort <level>`（`low` / `medium` / `high` / `xhigh` / `max`。プロトコルの値そのまま）。省略は付けない。起動したら（プロセスを起動する前に）`model` を送る |
| モデル・エフォート（実行中） | プロセスが動いていれば、モデルは `{"type":"control_request","request_id":…,"request":{"subtype":"set_model","model":…}}`（既定に戻すときは `model` を省く）、エフォートは `{"subtype":"apply_flag_settings","settings":{"effortLevel":…}}`（既定に戻すときは `null`）を送る。`control_response` の success で反映とみなす（実行中のターンも次の API 呼び出しから効く）。知らないモデルは error（`Model '…' not found`）が返るので、`error`（`fatal: false`）を送り元のモデルのままにする。プロセスが止まっていれば、次の起動の `--model` / `--effort` に使う。`model` イベントの `model` / `effort` は Driver が頼んだ値（エイリアスのまま） |
| 既定の解決（`resolvedModel` / `resolvedEffort`） | 制御要求 `{"subtype":"get_settings"}` の応答の `applied.model` / `applied.effort` を使う（設定ファイルの `modelSettings` なども反映済みの値。Opus 5 は既定が `high` など、モデルごとに違う）。プロセスが動いていればそこへ送り、動いていなければ同じ `--model` / `--effort` で短く起動して聞き、すぐ終了する（API は呼ばないので使用量は減らない）。起動直後と `set_model` のたびに調べ、分かったら `model` を送り直す |
| モデルの一覧（v17） | `listModels(cwd)` は、スラッシュコマンドと同じく CLI を短く起動して `initialize` を送り、応答の `models`（CLI の `/model` の一覧）を `ModelInfo` にする。`default` は出さず、指す正式名と同じエイリアスに `isDefault`。エイリアス（`opus` など）の表示名は「Opus（最新）」にし、解決先の正式名（`claude-opus-5-5` など）が一覧に無ければ、版を固定する選択肢（表示名は CLI の `displayName`）をすぐ後ろに足す。`overflow` は `more`。`supportsEffort` の無いモデルは `efforts: []`、ほかは `supportedEffortLevels` のうち共有型にある段階。確かめた版: claude CLI 2.1.337（2026-12-14） |
| ツールの対象ファイル（`paths`） | `Read` / `Write` / `Edit` / `MultiEdit` の `file_path`、`NotebookEdit` の `notebook_path`（CLI が渡す絶対パスのまま） |
| モードの通知 | stream-json の `system/init` と `system/status` の `permissionMode` を、上の対応の逆で `permission_mode` にして送る（計画モードの終了など、CLI 自身による変更もここで届く） |
| 巻き戻し・フォークの対象（`rewindable`） | 送るときに `{"type":"user","uuid":<新しい UUID>,…}` と uuid を付ける。CLI は会話の記録（`~/.claude/projects/<…>/<session_id>.jsonl`）でもこの uuid を使うので、`messageId` にこの uuid を入れて `rewindable: true` にする。起動役が記録を読めない（`readText` が無い）ときは付けない |
| 巻き戻し（会話） | 記録の jsonl から発言の `parentUuid` を求め、次の起動を `--resume <id> --resume-session-at <parentUuid> --fork-session`（どちらもヘルプに出ないが 2.1.327 にある）にする。新しい session_id は起動しないと分からないので、`resume_token` に `<id>|at=<uuid>|fork` の形で「途中から始める予定」を入れて送り、起動後の system/init で新しい session_id を送り直す。発言が会話の最初なら `fresh`（何も引き継がずに始める）。プロセスは終わらせてから行う |
| 巻き戻し（コード） | 環境変数 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` で起動して、CLI にファイルの変更前の控えを取らせておく（ヘッドレスでは既定で取らない）。巻き戻すときは `claude -p --resume <id> --rewind-files <発言の uuid>` を実行する。戻るのは Write / Edit などのファイル編集ツールで変えた分だけ（Bash で変えたファイルは戻らない）。この設定より前のセッションには控えが無いので失敗する |
| フォーク（`forkToken`） | 記録の jsonl で、発言の後の最初のユーザーの発言の `parentUuid` を求め、`<id>|at=<それ>|fork` を返す（最後のターンなら `<id>|fork`）。フォークした記録にはファイルの控えも写るので、フォーク先でもコードを巻き戻せる |
| 履歴の削除（`deleteHistory`） | `~/.claude/projects/<cwd の英数字以外を - に置き換えた名前>/<session_id>.jsonl` と、同名のフォルダ（あれば）を消す。`claude --resume` の一覧からも消える |
| 認証の確認 | `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_USE_BEDROCK` / `CLAUDE_CODE_USE_VERTEX` / `CLAUDE_CODE_USE_FOUNDRY` があれば `api_key`。無ければ `claude auth status`（JSON）の `authMethod` を見て、`claude.ai` / `oauth_token` は `subscription`、`api_key` / `api_key_helper` / `third_party` は `api_key`。起動後も system/init の `apiKeySource` が `none` 以外なら、エラー（fatal）を出して止める |
| 使用量 | `rate_limit_event` の `unifiedWindows.five_hour` / `seven_day` / `seven_day_overage_included` の utilization を `usage`（「セッション枠（5時間）」「週間」「Fable（週間）」）にする。`seven_day_overage_included` は CLI が「Fable limit」と呼ぶ週間枠で、その枠がある契約のときだけ届く。`windowMinutes` はそれぞれ 300 / 10080 / 10080 |
| コンテキストの使用量（v12） | `parent_tool_use_id` の無い assistant メッセージの `message.usage` の `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens` + `output_tokens` を `context` の `usedTokens` にする（モデル `<synthetic>` は除く）。上限は result の `modelUsage[<モデル>].contextWindow`（Opus 5.5 は 1000000）を覚えて `windowTokens` に入れる。値が変わったときだけ送る。プロセスを起動し直した直後は上限が最初の result まで分からないので、Hub は前の上限を使い続ける |
| Hub の説明（v13） | `StartOptions.hubGuide` を `--append-system-prompt` で渡す。子プロセスの環境変数に `AGENTPWA_SESSION_ID`（Hub のセッション ID）も入れる |
| サブエージェント | `Agent`（古い版は `Task`）ツールの `tool_use` で `subagent`（running。`subagent_type` / `description` / `prompt`）を送る。`system/task_started` / `task_progress`（`description` を `progress` に）/ `task_updated`（`patch.status`）/ `task_notification`（`status` と `summary` を `result` に）を、`tool_use_id`（無いものは `task_id` から引く）で対応付けて送る。`task_type` が `local_agent` 以外（裏で動くシェルなど）は扱わない。既定では裏で動くので、`Agent` の `tool_result`（`tool_use_result.isAsync`）では終わりにしない。前面で動いたものは `tool_result` で `done` / `failed` にする。`parent_tool_use_id` の付いた assistant / user メッセージを、`parentToolId` 付きの `message` / `tool` にする（途中経過の stream_event は CLI が送らないので、`message_delta` は出さない）。CLI のプロセスが終わったら、動いたままのものを `stopped` にする |
| 会話の圧縮（v16） | `system/status` の `status: "compacting"` で `compact`（running。`compactId` は `compact-<その uuid>`）を送る。`system/compact_boundary` の `compact_metadata`（`trigger` / `pre_tokens` / `post_tokens`）で `done` にし、`post_tokens` を `context` の `usedTokens` にする。その直後の `isSynthetic` な user メッセージ（`This session is being continued…` で始まる要約。会話の記録では `isCompactSummary: true`）の本文から `<system-reminder>` を除いて、同じ `compactId` の `summary` で送る。`system/status` の `compact_result` が `success` 以外なら `failed`（`compact_error` を `error` に）。自動の圧縮は始まりの通知なしに `compact_boundary` だけ届くことがある。ターンやプロセスが途中で終わったら `failed` にする（確認した版: 2.1.337） |

### Codex への依頼の状況（2026-12-14 時点、main の driver-codex で確認）

残っている依頼は、非公開の Todo（aidb の `agentpwa`。docs/night-work.md）の ID を書いている。

| 依頼 | 状況 |
|---|---|
| 権限モード | 済み（Codex の対応表） |
| モデルとエフォート（v4・v6） | 済み。Web の選択肢（`MODELS.codex` / `EFFORTS.codex`）を `model/list` に合わせる作業が Claude 側に残っている（AP-VD82） |
| ツールの対象ファイル（v5） | 済み |
| 運用ルールの変更 | 2026-12-20 確認済み。専用ブランチの指定は廃止。共通機能は Codex も直接変更できる（AGENTS.md・docs/architecture.md 2章） |
| 添付ファイル（v7） | 済み（`supportsAttachments: true`。Codex の対応表の「添付ファイル」） |
| スラッシュコマンド（v7） | 済み（`listCommands` は `skills/list` のスキルと `/model`・`/effort`。Codex の対応表の「スラッシュコマンド」） |
| 質問の選択肢（v8） | 済み |
| 巻き戻しとフォーク（v11） | 済み（ファイルの復元はローカルのみ。Codex の対応表の「巻き戻しとフォーク（v11）」） |
| セッションの削除 | 実装しないと決定（対応表の「履歴削除」） |
| 使用量の枠の長さ（v9） | 済み |
| サブエージェント（v10） | 済み（モックの試験で確認。実 CLI での推論と Web の表示は未確認。Codex の対応表の「サブエージェント（v10）」） |
| コンテキストの使用量（v12） | 済み（Codex の対応表の「コンテキストの使用量（v12）」） |
| Hub の説明（v13） | 済み（対応表の「Hub の説明（v13）」） |
| 会話の圧縮（v16） | 済み（モックの試験で確認。実 CLI で圧縮を起こす確認と Web の表示は未確認。Codex の対応表の「会話の圧縮（v16）」） |
| モデルの一覧（v17） | 済み（モックの試験で確認。Codex の対応表の「モデルの一覧（v17）」） |
| SSH 先のマシンと Runner（フェーズ3） | 済み（`createCodexDriver({ codexPath, launcher, attachments })`・`SUPPORTS_LAUNCHER = true`。対応表の「起動役」「SSH 先の添付保存」）。Runner は共同管理 |
| resume の失敗理由 | 未対応（AP-7C4B） |

### Codex への依頼（権限モード）

Codex 担当で、次を対応表に追加してください（AGENTS.md と driver-codex は Codex 担当）。
- `ask` / `auto_edit` / `auto` / `full_auto` / `plan` と、承認ポリシー・サンドボックス設定（例: `full_auto` は承認なし）の対応
- `auto`（自動承認）は、承認をエージェント側の判定（AI による自動レビューなど）に任せる設定があれば対応付ける。なければ 3章5の決まりどおり `ask` に落とす
- 実行中の切り替え方法（`turn/start` ごとに指定するなら「次のターンから反映」と明記）
- `plan` に当たる設定がなければ、3章5の決まりどおり `ask` に落とす

### Codex への依頼（モデルとエフォート）

Codex 担当で、次を対応してください（プロトコル v4。3.2 を参照）。
- `StartOptions.model` / `effort` を `thread/start`（または `turn/start`）のモデル・推論の深さ（reasoning effort）に対応付け、起動後に `model` イベントを送る
- `set_model` を受けたら反映し、`model` イベントを送る。`turn/start` ごとに指定するなら「次のターンから反映」と対応表に書く
- Codex に無いエフォート（例: `max`）は `error`（`fatal: false`）で知らせる。Web の選択肢は `packages/web/src/lib/models.ts` の `EFFORTS.codex`（いまは `low` / `medium` / `high` / `xhigh`）と `MODELS.codex`（いまは既定だけ）なので、選べるモデルとエフォートが決まったら知らせてください（Claude 側で直します）
- （任意、v6）既定のモデルとエフォートが実際に何になるかを app-server から取れるなら、`model` イベントの `resolvedModel` / `resolvedEffort` に入れてください。Web が「既定（…）」と表示します

### Codex への依頼（ツールの対象ファイル）

Codex 担当で、次を対応してください（プロトコル v5。3章6を参照）。
- ファイル変更など、ファイルを対象にする項目の `tool` イベントに `paths` を入れ、対応表に書く

### Codex への依頼（運用ルールの変更）

未対応（AP-WGMR）。

`packages/shared` の変更に専用のブランチと PR を作る決まりと、ブランチ名の決まり（`claude/*` / `codex/*` / `protocol/*`）をなくしました（CLAUDE.md と docs/architecture.md は変更済み）。`packages/shared` は直接変えてよく、変えたらこの文書の変更履歴に追記し、相手側の対応が要るものは依頼の節に書きます。AGENTS.md の該当箇所（`packages/shared/**` の項と、ブランチ名の項）を同じ内容に直してください。

### Codex への依頼（添付ファイルとスラッシュコマンド、v7）

どちらも済み（Codex の対応表の「添付ファイル」「スラッシュコマンド」）。以下は依頼したときの文。

Codex 担当で、できるものから対応してください（3.3 を参照。どちらも任意で、対応するまで Web は添付ボタンと補完を出しません）。
- 添付ファイル: app-server が画像（やファイル）の入力を受け付けるなら、`send` の `attachments` を渡し、`supportsAttachments: true` にする。ユーザーの発言の `message` イベントに `attachments`（中身なし）を付ける
- スラッシュコマンド: 使えるコマンドの一覧が app-server から取れるなら `listCommands(cwd)` を実装する。ユーザーから「Codex のセッションでも `/` の補完を出したい」と要望がありました（2026-11-25）。スキルやカスタムプロンプトの一覧（例: app-server の skills の一覧のメソッド、`~/.codex/prompts`）を `SlashCommand` にして返してください。実装すれば Web 側はそのまま補完を出します（`@` のファイルと `#` のプロジェクトの候補は Hub と Web だけで動くので、Codex 側の対応は要りません）
- 権限モードの既定が `DEFAULT_PERMISSION_MODE`（`auto`）になりました。`auto` に当たる設定が無ければ、3章5のとおり `ask` に落としてください

### Codex への依頼（質問の選択肢、v8）

- Codex 側に、1回に複数の問いや選択肢つきの問いを出す仕組みがあれば、`question` の `questions` に入れ、`answer` の `answers`（問いごとの回答）で返してください（3.4 を参照）。無ければ対応は不要です（`prompt` / `options` と `text` は今までどおり使えます）。

### Codex への依頼（巻き戻しとフォーク、v11）

済み（ファイルの復元はローカルのみ。Codex の対応表の「巻き戻しとフォーク（v11）」）。以下は依頼したときの文。

- 任意です。app-server にスレッドを途中まで巻き戻す・分岐させる仕組み（例: ターン単位のロールバックやフォーク）があれば、`rewindable` / `rewind` / `rewound` / `supportsRewind` / `forkToken` を実装して対応表に書いてください（3.7 を参照）。無ければ対応は不要です（Web はコピーだけ出します）。

### Codex への依頼（セッションの削除）

- `deleteHistory` を実装するか決めて、対応表に書いてください。app-server にスレッドを消す（またはアーカイブする）メソッドがあれば使い、なければ実装しなくてよい（Hub の記録だけ消える）。

### Codex への依頼（使用量の枠の長さ）

- （任意、v9）`usage` イベントに `windowMinutes`（枠の長さ（分）。5時間枠は 300、週間枠は 10080）を入れてください。app-server のレート制限に枠の長さ（`windowDurationMins` など）があればそのまま使えます。入っていれば、Web のバーに1時間ごと・1日ごとのメモリが付きます。

### Codex への依頼（サブエージェント、v10）

済み（Codex の対応表の「サブエージェント（v10）」）。以下は依頼したときの文。

- Codex 側に、作業を子のエージェントに任せる仕組みがあれば、3.6 のとおり `subagent` イベントと `parentToolId` を送り、対応表に書いてください。無ければ対応は不要です（今までどおり本流だけが出ます）。

### Codex への依頼（コンテキストの使用量、v12）

済み（Codex の対応表の「コンテキストの使用量（v12）」）。以下は依頼したときの文。

- （任意）`context` イベント（`usedTokens`: 直近の呼び出しで文脈に入っているトークン数、`windowTokens`: モデルのコンテキストの上限）を送ってください。app-server のトークン使用量の通知（`thread/tokenUsage/updated` の `last` と `modelContextWindow` など）がそのまま使えるはずです。送れば、ペインのモデルとエフォートのボタンの横に使用率が出ます。

### Codex への依頼（Hub の説明、v13）

済み（Codex の対応表の「Hub の説明（v13）」）。以下は依頼したときの文。

- `StartOptions.hubGuide` があれば、Codex の開発者向けの指示（`thread/start` / `thread/resume` の `developerInstructions` など、スレッドに付く指示）に足してください（3.8）。再開のたびに渡るので、同じ文が重ならないようにしてください。これで Codex のセッションも、新しいセッションの作成と、ほかのセッションへのメッセージができるようになります（説明は PowerShell の `Invoke-RestMethod` の例。ID は文中に書いてあるので、環境変数は要りません）。
- ほかのセッションからのメッセージは、ふつうの `send` として届きます。特別な対応は要りません。

### Codex への依頼（会話の圧縮、v16）

済み（Codex の対応表の「会話の圧縮（v16）」）。以下は依頼したときの文。

- （任意）Codex 側で会話の圧縮（コンテキストの要約）が起きたら、3.10 のとおり `compact` イベントを送ってください。app-server の圧縮の通知（`thread/compacted` / `ContextCompactedNotification` や、圧縮の項目の開始・完了など）が使えるはずです。トークン数や要約が分からなければ省いて構いません。送れば、会話の区切り線と一覧の行の印が Codex のセッションにも出ます。

### Codex への依頼（モデルの一覧、v17）

済み（Codex の対応表の「モデルの一覧（v17）」）。以下は依頼したときの文。

- `listModels(cwd)` を実装してください（3.2）。いまの `start` と同じく `model/list` の全ページを取り、一覧に出すもの（`visibility` が list のもの。Web の固定の一覧と同じ）を `priority` の順に、`model` → `value`、`displayName` → `label`、`description` → `description`、`supportedReasoningEfforts` のうち共有型の `low`〜`max` にあるもの → `efforts`、`defaultReasoningEffort` → `defaultEffort`（共有型にあるときだけ）、`isDefault` → `isDefault` にしてください。CLI は短く起動して、聞いたら止めてください（認証・課金の確かめは `start` と同じ考え方で、推論は呼ばない）。起動役（SSH / Runner）でも動けば足りますが、Hub はこのPCの Driver にしか聞きません。
- 実装すると、Web はモデルのメニューを `packages/web/src/lib/models.ts` の固定の一覧（2026-12-12 の codex-cli 0.176.0 の 8 件）からこの一覧に切り替え、エフォートを選んだモデルが対応するものに絞ります。対応表に書いてください。

### Codex への依頼（SSH 先のマシンと Runner、フェーズ3）

SSH 先のマシンは、そのマシンで常駐する Runner（`packages/runner`、Claude 担当）を通して CLI を起動する方針にしました（docs/architecture.md の 6.4、6.6）。共通の起動役の型を `packages/shared` に入れたら知らせます。それまでは急ぎません。

2026-11-30 時点（当時の状況。いまは下の追記のとおり Codex も動く）: SSH のマシン（設定ファイルの `machines`、プロジェクトの `machine`）は Claude だけで動いています。Hub は、SSH 先のマシンの Codex のプロジェクトを作らせず、セッションも起動しません（「マシン「…」では codex をまだ使えません」）。起動役の形は、いまは `packages/driver-claude/src/launcher.ts` の `ProcessLauncher` / `LaunchedProcess` で、SSH 先の起動役は `packages/runner/src/launcher.ts` の `createRemoteRunnerLauncher`（環境変数は差分だけ渡し、添付ファイルは SSH 先の一時フォルダに書く）です。対応するときの参考にしてください。

2026-11-30 追記（2026-12-12 に済みを確認。Codex の対応表の「起動役」「SSH 先の添付保存」。AGENTS.md の担当範囲の書き足しだけ残っている（AP-WGMR））: `createCodexDriver({ codexPath, launcher, attachments })` と `export const SUPPORTS_LAUNCHER = true`。Hub（packages/hub/src/machines.ts）は、`SUPPORTS_LAUNCHER` が true のときだけ、SSH のマシンごとに起動役と添付ファイルの置き場所を渡して Codex の Driver を作ります。起動役を使うときは `taskkill` / `process.kill(-pid)` を使わず `proc.kill()` だけで止めてください（pid は SSH 先のプロセス番号。子のプロセスごと止めるのは Runner がやる）。Runner のプロセスは `exit` に続けて `close` も出します。
- 2026-12-20 更新。Runner は共通機能として Codex も変更できます。上記の担当範囲の追記は完了しました。
- 共通の起動役が入ったら、`driver-codex` の子プロセスの起動（いまは `rpc.ts` の `spawn`）を起動役に置き換えてください。起動役の `spawn` は本物の子プロセスではなく、`stdin` / `stdout` / `stderr` / `kill()` / `exit` などだけを持つものを返します。添付ファイルの一時フォルダへの保存も、起動役の `writeTemp` を使ってください（SSH 先のマシンでは、Hub のPCではなくそのマシンに保存する必要があるため）。
- SSH 先の CLI では、`AGENTPWA_HUB_URL` が Runner の中継を指し、リクエストに `X-AgentPWA-Token: $AGENTPWA_HUB_TOKEN` が要ります。Hub の説明（`hubGuide`）の例は Hub 側で直すので、Driver 側の対応は要りません。

### Codex（`codex app-server`）— Codex 担当

| プロトコル | Codex app-server 側 |
|---|---|
| 確認した版 | codex-cli **0.171.0-alpha.13**（Windows、Node.js 24.22.1、2026-11-24）。公式仕様と CLI 生成型を照合。認証・承認・質問・中断を実機確認。添付は **0.171.0-alpha.13.2**（Windows、Node.js 26.13.1、2026-11-26）で画像認識と一般ファイルの読み取りを実機確認。詳細と制約は [Driver README](../packages/driver-codex/README.ja.md) |
| 初期化・起動 | `codex app-server --listen stdio://` → `initialize`（`experimentalApi: true`）→ `initialized` → `thread/start`。指示があるとき `turn/start`。JSONL の wire では `jsonrpc` ヘッダーを省略 |
| 起動役（SSH / Runner） | `createCodexDriver({ codexPath, launcher, attachments })`、`SUPPORTS_LAUNCHER = true`。版確認は `launcher.run`、app-server は `launcher.spawn`。Hub の環境変数全体を渡し、差分転送は起動役側で行う。`launcher.os` でパスを扱い、SSH 先は絶対パスを必須とする。リモート起動失敗時のローカル起動への切り替えはしない |
| 認証・課金経路の拒否 | 環境の API キー・独自接続先を拒否。有効な `config/read`（cwd の設定も含む）と `account/read` で標準プロバイダー＋ChatGPT 認証だけを許可。開始後も再検査し、認証変更時は停止。送信・許可・回答の前に `account/rateLimits/read` の `ordinaryUsageAllowed: true`、残り枠あり、`credits.hasCredits: false` を必須とする。不明・枠切れ・追加クレジットありは拒否。`serviceTier: default` を明示 |
| 再開 | `thread/resume`。`thread.id` が分かればすぐ `resume_token`。過去の返答を再配信しない |
| Hub の説明（v13） | `hubGuide` があれば、有効な設定の開発者向け指示に足して `thread/start` / `thread/resume` の `developerInstructions` に渡す。再開時も組み直して置き換えるため重複しない。省略時は上書きしない。`collaborationMode.settings.developer_instructions: null` はモード標準の指示を選び、スレッドの指示を維持する。セッション間のメッセージは通常の `send` として扱う |
| 次の指示・実行中の追加指示 | アイドルでは `turn/start`、実行中は `turn/steer`（`expectedTurnId` つき）。操作を直列化し、開始応答後は `turn/started` を待って中断との競合を防ぐ |
| 中断・終了 | `turn/interrupt` → `turn/completed` の `interrupted` で `idle`。`stop()` は stdio を閉じ、残れば直接起動時だけ自分の子プロセスのツリーを終了する。起動役経由では `exit` で終了を検知し、強制終了は `proc.kill` だけを使う（同じPCの Runner も含む）。SSH 先の PID で手元のプロセスを止めない。最後に `stopped` |
| 許可要求 | `item/commandExecution/requestApproval` / `item/fileChange/requestApproval` / `item/permissions/requestApproval` を `approval_request` に変換。直後に待機状態。同時要求はすべて解決するまで待機。RPC の文字列 ID と数値 ID を区別 |
| 許可の回答 | `allow` → `accept`、`allow_session` → `acceptForSession`、`deny` → `decline` または `cancel`。サーバーが指定した `availableDecisions` に絞る。追加権限は要求された権限だけを turn / session の範囲で返す。補足文 `note` は未対応のため理由を通知 |
| ファイル変更・対象パス | `item/started` の `fileChange.changes` を承認に添付。新規・削除ファイルの本文を unified diff に変換し、行数を集計。`tool.paths` は変更元・移動先、画像表示、`commandActions` の `read.path` を使用 |
| 質問 | `item/tool/requestUserInput`（旧名 `tool/requestUserInput` も受信）→ `question.questions`。見出し・選択肢・説明を保持し、`answer.answers[i]` を元の質問 ID ごとの `answers` に変換。秘密情報の質問と未知の要求は拒否 |
| 返答・ツール | `item/agentMessage/delta` → 同じ ID の確定 `message`。本流の `agentMessage` の `commentary` は `phase: progress`、部分回答・最終回答・非同期の通知や質問は `phase: answer`。不明なら省略。`item/started` / `item/completed` を `tool` に変換。中断・停止時の残りの返答断片も確定 |
| 権限モード（起動時） | `ask` = `untrusted` + `read-only`、`auto_edit` = `on-request` + `workspace-write`、`auto` = 同左 + `approvalsReviewer: auto_review`、`full_auto` = `never` + `danger-full-access`、`plan` = `never` + `read-only` + `collaborationMode: plan`。`ask` でも信頼された読み取りコマンドは Codex の判断で実行される。起動時に `auto` が反映できなければ理由を通知して `ask` に落とす |
| 権限モード（切り替え） | 次の `turn/start` から反映。現在のターンと未解決の承認には適用しない。`permission_mode` は次のターン用の設定として通知 |
| モデル・エフォート | `model/list` の全ページを取得し、有効な設定・モデルごとの対応範囲を確認。`turn/start` の `model` / `effort` へ指定。共有型の `low` / `medium` / `high` / `xhigh` / `max` のうち選択モデルが対応する値だけを許可。`set_model` は次のターンから反映し、無効な組は元の組を維持。`null` は既定へ戻す。`model` に指定値と解決できた実際の値を通知 |
| 使用量 | `account/rateLimits/read` / `account/rateLimits/updated` の primary / secondary を `usage` に変換。`usedPercent` → `percent`、Unix 秒の `resetsAt` → ISO、`windowDurationMins` → `windowMinutes`。通知は部分更新として扱い、明示的な枠切れ・クレジット残高追加の通知時は停止 |
| コンテキストの使用量（v12） | 本流の `threadId` の `thread/tokenUsage/updated` だけを扱い、`tokenUsage.last.totalTokens` → `context.usedTokens`、`tokenUsage.modelContextWindow` → `windowTokens`。累計の `total` やキャッシュ入力・推論出力の内訳は加算しない。使用量が不明・不正なら送らず、上限が不明・不正なら省く。開始・再開の応答より先に届いた通知は、本流の ID が確定してから最新値を送る。`ThreadResumeResponse` / `Thread` に使用量の項目が無いため、再開時も通知が来たときだけ送る。確認した版: codex-cli 0.176.0-alpha.10.1（2026-12-12）。詳細は Driver README |
| 添付ファイル | `supportsAttachments: true`。PNG / JPEG / GIF / WebP を同じマシンの一時フォルダへ保存して `localImage` へ変換。それ以外は保存パスを本文へ追記し、Codex のツールで読ませる（権限設定により読み取り承認あり）。本文なし送信・`turn/steer` での追加添付にも対応。`message.attachments` には名前・MIME・サイズだけを返す。1 回 10 件・20MB。停止後も保存し、再開時に参照可能とするが、OS が一時ファイルを削除した場合は再添付が必要。入力型は 0.171.0-alpha.13.2 で照合（2026-11-26）。詳細は Driver README |
| スラッシュコマンド | `listCommands(cwd)` は app-server を短く起動して認証を確かめ、`skills/list`（`cwds`・`forceReload: true`）の有効なスキルと `/model`・`/effort` を返す（推論・スレッド作成はしない）。`/スキル名 引数` は送信時に一覧を確かめ直し、本文に `{ type: 'skill', name, path }` を添えて `turn/start` / `turn/steer` に渡す。`/model <名前>`・`/effort <段階>` は `set_model` と同じ（`default` / `auto` は既定に戻す。推論しない）。未知の `/…` は通常の指示。カスタムプロンプトと CLI 画面専用のコマンドは未対応 |
| モデルの一覧（v17） | `listModels(cwd)` は app-server を短く起動し（起動役経由も同じ）、環境変数・有効な `config/read`（cwd の設定も含む）・`account/read` を通常の開始と同じく確かめてから、`model/list` を `nextCursor` が無くなるまで全ページ取る。推論・スレッド作成はせず、利用枠の確かめ（`account/rateLimits/read`）も呼ばない。成功・失敗のどちらでも接続を閉じる。`model` → `value`、`displayName` → `label`（無ければ `model`）、`description`、`supportedReasoningEfforts` のうち共有型の `low`〜`max` → `efforts`、共有型にある `defaultReasoningEffort` → `defaultEffort`、`isDefault`。`visibility` / `priority` が届く版では `visibility: list` だけを `priority` の昇順（同順位は返却順）にする。確認した版（codex-cli 0.177.0-alpha.2.1、2026-12-14、生成型）と公式仕様ではこの 2 項目が無く `hidden` があり、既定の応答は表示対象だけなので、`hidden: true` を除いて返却順のまま返す。ページの欠損・カーソルの重複は例外にして部分的な一覧を返さない（Hub / Web は固定の一覧に戻る）。共有型の変更は無し。試験はモックで、実 CLI での確認は未実施。詳細は Driver README |
| 会話の圧縮（v16） | 対応版では圧縮のしきい値が未設定なら、開始・再開時に回答後の自動圧縮を 80% に設定する。本流の `contextCompaction` の `item/started` / `item/completed` → 項目 ID を `compactId` にした `compact`（running / done、`trigger: 'auto'`）。旧 `thread/compacted` は同じ圧縮にまとめ、単独なら ID を作って done を送る。圧縮中のターン終了・停止は failed と理由を送る。同じターンの直前の使用量を `preTokens`、完了までに減った最後の使用量を `postTokens` にする。不明な値と要約は省く。使用量は `context` でも送る。圧縮はツールに含めず、子の圧縮は扱わない。codex-cli 0.179.0-alpha.5.1 で確認（2026-12-20、詳細は Driver README） |
| サブエージェント（v10） | `collabAgentToolCall` の `receiverThreadIds` / `agentsStates`、`subAgentActivity`、親を持つ `thread/started` から子のスレッドを見分け、`subagent:<threadId>` を `subagent.toolId` と対応する `tool.toolId` にする。動いている子を最初に見つけたら `thread/resume`（`excludeTurns: true`、設定は上書きしない）で通知を購読する。子の発言・ツールに `parentToolId` を付け、子のターンの終わりと使用量は本流の状態・`context` を上書きしない。孫も同じ形。子の承認・質問も `approval_request` / `question` にし、本流が終わっても未解決のまま残す。停止時に動いていた子を `stopped` にする。購読する前の子の発言は送り直さない。遅れて届いた開始・進捗の通知で終了の状態を戻さない。確認した版: codex-cli 0.177.0-alpha.2.1（2026-12-13、生成型）。試験はモックで、実 CLI での推論と Web の表示は未確認。詳細は Driver README |
| 巻き戻しとフォーク（v11） | `supportsRewind: true`。新しいスレッドを `historyMode: paginated` で始め、応答でそれを確かめたときだけ新しいターンのユーザーの発言に `rewindable: true` を付ける（`clientUserMessageId` が履歴の `userMessage.clientId` に残るので、再開後も `thread/turns/list` で探せる。`turn/steer` の追加指示と legacy のスレッドには付けない）。`rewind` の `conversation` は `thread/revert` の `beforeTurnId` で、成功後に `rewound`。作業中・未解決の確認・動いている子があれば断る。ローカルの `code` / `both` は本流の `fileChange` の完了分を逆順に適用する。`both` はファイルの復元後に会話を戻す。SSH 先は会話のみ。`forkToken` は `thread/fork` の `lastTurnId`（`deferGoalContinuation: true`）で新しい ID を返し、元のスレッドは変えない。追加指示を含むターンからのフォークは断る。確認した版: codex-cli 0.177.0-alpha.2.1（2026-12-13、生成型） |
| SSH 先の添付保存 | `attachments` の同期・非同期 `save` の返したパスを `localImage` と本文に使い、保存完了後に CLI へ指示する。`dir` つきの同期保存先は Claude Driver と構造互換。`launcher.local !== true` で保存先が無い場合は `supportsAttachments: false` とし、手元には保存しない |
| 履歴削除 | `deleteHistory` は未実装。確認した `thread/delete` / `thread/archive` は子スレッドにも及ぶため、共通契約の「そのセッションだけ」を保証できない。Hub 側の履歴だけ削除される |
| Claude 担当への連携依頼 | ルートの `test` / `typecheck` と Hub の依存へ本パッケージを追加し、lockfile を更新する。Web の候補は `model/list` に合わせる（実機確認は `gpt-6.2-sol` / `low`、このモデルは `max` にも対応）。Hub は既存の動的 import で読める。設定は `codex: driver` と対象フォルダの `agent: codex` が必要 |

## 6. 変更履歴

| 日付 | バージョン | 内容 | 提案 |
|---|---|---|---|
| 2026-11-24 | 1 | 初版 | Claude |
| 2026-11-24 | 1 | `packages/shared/package.json` を追加（パッケージ名 `@agentpwa/shared`、`exports` は `./src/protocol.ts`）。型の変更はなし | Claude |
| 2026-11-24 | 2 | 権限モード `full_auto` を追加。実行中の切り替え（`UserAction` の `set_permission_mode`）と、現在のモードの通知（`DriverEvent` の `permission_mode`）を追加 | Claude |
| 2026-11-24 | 3 | 権限モード `auto`（自動承認）を追加。セッションのアーカイブと削除（3.2）と、`AgentDriver.deleteHistory`（任意）を追加 | Claude |
| 2026-11-24 | 4 | エフォート（`EffortLevel` / `EFFORT_LEVELS`、`StartOptions.effort`）を追加。実行中のモデルとエフォートの切り替え（`UserAction` の `set_model`）と、現在の設定の通知（`DriverEvent` の `model`）を追加（3.2。アーカイブと削除は 3.3 に移動） | Claude |
| 2026-11-24 | 5 | `tool` イベントに `paths`（ツールの対象ファイルのパス。省略可）を追加（3章6。ファイルビュワー用） | Claude |
| 2026-11-24 | 6 | `model` イベントに `resolvedModel` / `resolvedEffort`（既定やエイリアスを解決した実際の値。省略可）を追加（3.2）。Codex 側の対応は任意 | Claude |
| 2026-11-24 | 7 | 添付ファイル（`send` の `attachments`、`message` の `attachments`、`AgentDriver.supportsAttachments`）と、スラッシュコマンドの一覧（`AgentDriver.listCommands`、`SlashCommand`）を追加（3.3。アーカイブと削除は 3.4 に移動）。プロジェクトに既定の権限モードが無いときのモードを `ask` から `auto` に変更（`DEFAULT_PERMISSION_MODE`） | Claude |
| 2026-11-24 | 8 | `question` に `questions`（問いごとの見出し・選択肢と説明・複数選択。`QuestionItem` / `QuestionOption`）を、`answer` に `answers`（問いごとの回答）を追加（3.4。アーカイブと削除は 3.5 に移動）。どちらも省略可で、古い形（`prompt` / `options` / `text`）も使える。Codex 側の対応は任意 | Claude |
| 2026-11-24 | 9 | `usage` に `windowMinutes`（枠の長さ（分）。省略可）を追加。UI がバーのメモリ（5時間枠は5等分、週間枠は7等分）に使う。Codex 側の対応は任意 | Claude |
| 2026-11-24 | 10 | サブエージェントの `subagent` イベントと、`message` / `message_delta` / `tool` の `parentToolId`（サブエージェントの中のイベント）を追加（3.6）。どちらも足しただけで、Codex 側の対応は任意 | Claude |
| 2026-11-24 | 11 | 巻き戻しとフォーク（3.7）。`message` に `rewindable`、`DriverEvent` に `rewound`、`UserAction` に `rewind`（`RewindRestore`）、`AgentDriver` に `supportsRewind` / `forkToken` を追加。どれも省略可で、Codex 側の対応は任意 | Claude |
| 2026-11-24 | 12 | `DriverEvent` に `context`（コンテキストの使用量。`usedTokens` と、上限の `windowTokens`（省略可））を追加。UI はペインのモデルとエフォートのボタンの横に使用率を出す。足しただけで、Codex 側の対応は任意 | Claude |
| 2026-11-26 | 13 | `StartOptions.hubGuide`（Hub が AI に伝える Hub の API の説明。セッション ID を含む）と、セッション間のメッセージ（`PeerMessageFrom` / `formatPeerMessage` / `parsePeerMessage`）を追加（3.8）。足しただけで、Codex 側は `hubGuide` を指示に足す対応をお願いしたい（Codex への依頼） | Claude |
| 2026-12-02 | 14 | aidb のレコードの参照（3.9）。`findAidbRefIds` / `aidbRefRanges` / `formatAidbRefs` / `splitAidbRefs` を追加。Hub が `@ID` の読み方の段落を本文に足すだけで、Driver の型は変えない。Codex 側の対応は不要 | Claude |
| 2026-12-03 | 15 | `StartOptions.defaultPermissionMode`（プロジェクトの既定の権限モード。省略可）を追加。プランを承認したあと、プランモードに入る前のモードが分からないときに戻すモードとして使う。足しただけで、Codex 側の対応は任意 | Claude |
| 2026-12-09 | 16 | 会話の圧縮（3.10）。`DriverEvent` に `compact`（`compactId` / `state` / `trigger` / `preTokens` / `postTokens` / `summary` / `error`）を追加し、Hub の `SessionSummary` に `compact` を載せる。足しただけで、Codex 側の対応は任意 | Claude |
| 2026-12-13 | 17 | 選べるモデルの一覧（3.2）。`ModelInfo` と `AgentDriver.listModels`（任意）を追加。Hub は `GET /api/agents/:agent/models` で Web に渡し、Web はモデルの選択肢とモデルごとのエフォートの選択肢に使う。足しただけで、Codex 側は `model/list` から一覧を返す対応をお願いしたい（Codex への依頼） | Claude |
| 2026-12-20 | 19 | Hub が送り元に保存する `peer_sent` を `SessionEvent` に追加（3.8）。`DriverEvent` と受信形式は従来通り。両 Driver とも変更不要。 | Codex |
| 2026-12-20 | 20 | `message_delta` と `message` に任意の `phase` を追加。途中経過は `progress`、本文に残す回答や通知は `answer`。確定時の指定を優先し、不明な場合は省略できる。`progressMessageIds` は種類が不明な場合もツール開始とターンの区切りからまとめる対象を判定する。既存の Driver は変更不要。 | Codex |
| 2026-12-22 | 20 | context に直近の tokens とスレッド累計の totals を任意追加。各値は input（再利用分込み）、cached（再利用分）、output。通知は差分でなく絶対値。内訳のない旧版は従来どおり。共通の休止時間の判定 adaptiveIdleMs を追加。 | Codex |
| 2026-12-22 | 20 | 申し送りの整形・分離関数と Handoff を追加（3.8）。Driver の契約は変更なし。 | Codex |
| 2026-12-20 | 20 | 共通の AI 一覧・表示名・識別子の判定を追加し、同じ一覧からセッション間メッセージの送信元を判定。既存の通信形式と Driver 契約は変更なし。 | Codex |
| 2026-12-20 | 20 | `tool.exitCode?: number` を追加。Codex はコマンドの完了時に通知された整数を保存し、夜間の原因別集計に使う。既存の state はそのまま。過去の履歴や他の Driver では省略可。 | Codex |
| 2026-12-21 | 20 | `progressMessageIds` は `phase` のない確定発話が質問で終わるとき、後続のツールがあっても本文を残す。通信形式と Driver 契約は変更なし。 | Codex |
| 2026-12-24 | 20 | `AttachmentInfo.imageId` を任意追加。Hub がユーザー添付画像に付与し、Driver の入出力は従来どおり。 | Codex |
| 2026-12-25 | 20 | `StartOptions.registerTitle` を任意追加。Driver が対象セッションの初回命名を同一プロセス内で依頼できる。通信形式は変更なし。 | Codex |
| 2026-12-29 | 20 | 任意の `StartOptions.workspace` に追加先の実パス・表示名・権限を渡す。メインは従来どおり `cwd`。 | Codex |
| 2027-01-01 | 20 | 会話・プロジェクトに限定した許可のため、任意の `approval_request.commandRule` と照合専用の `StartOptions.checkCommandGrant` を追加。 | Codex |
| 2027-01-01 | 20 | コマンド承認に任意の `prefixRule` と、その候補だけを次回以降も許可する選択肢 `allow_prefix` を追加。 | Codex |
| 2027-01-01 | 20 | `StartOptions.projectOperation` を任意追加。Hub が依頼元を固定し、委任の判定・保留・実行を共用する。 | Codex |
| 2027-01-02 | 20 | 追加の接続先 `acp-名前` を AgentKind に加えた。AGENT_KINDS は組み込みの一覧。追加分の表示には HubInfo.agents と agentLabel を使う。独自の認証確認でローカル実行を示す local を追加。プロセス起動の型と待機時の休止処理を共用。既存の ID と再開方法は維持。 | Codex |
