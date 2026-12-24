# AgentPWA

**PC で依頼 → スマホで回答 → 別の会話へ引き継ぎ**

| 0秒 | 6秒 | 12秒 | 18秒 | 24秒 |
|---|---|---|---|---|
| 基本の Todo を作成 | AI が案内板の枚数を質問 | 通知から「2枚」と回答 | 「会話に渡す」で別の AI に依頼 | 掲示案を隣のペインで確認 |

[30秒の操作例](examples/tour.html) はダウンロードしてブラウザで再生できます。架空のデータを使った説明です。AI が1種類なら別の会話へ渡せます。

**Windows で始める**　ログイン済みの Codex または Claude Code を用意し、[Releases](https://github.com/GS-Bacon/AgentPWA/releases) の `…-windows-x64-Setup.exe` を実行します。初回設定で AI を選び、スタートメニューの「AgentPWA」から起動します。設定のやり直しは「AgentPWA Setup」です。PC は http://127.0.0.1:8787/ 、スマホは同じ本人の Tailscale で PC の設定の接続用 QR を使います。

EXE と配布 ZIP は Node.js・AIDB 同梱です。ZIP は展開して `setup-windows.cmd` → `start-windows.cmd` の順に開きます。未公開の場合は [ソース ZIP](https://github.com/GS-Bacon/AgentPWA/archive/refs/heads/main.zip) と Node.js 24 以上・npm を用意します。[AIDB の準備](docs/diagnostics.md) も参照してください。AgentPWA は MIT ライセンスです。AI のプランや通信サービスにはそれぞれの料金が適用されます。

**Quick start**　Sign in to Codex or Claude Code. Run the Windows x64 installer, choose your AI and launch AgentPWA from Start. The installer and release ZIP include Node.js and AIDB. For a source ZIP, install Node.js 24+, npm and optionally [AIDB](docs/diagnostics.md). For either ZIP, extract it and run `setup-windows.cmd`, then `start-windows.cmd`. Open http://127.0.0.1:8787/ and create a project. For a phone, use the same Tailscale account, enable Serve and scan the QR in Settings → Hub. AI plan and network fees may apply.

iPhone / iPad / Web から、PC で動く Claude Code と Codex の複数セッションを同時に操作する PWA です。返答待ちのセッションを優先して表示します。

- PC で動いている `claude` CLI（と `codex` CLI）を、スマホやタブレットから操作できます（許可・質問への回答、モデルの切り替え、ファイルの表示など）。
- 使うのは、ログイン済みの CLI です。Claude は Pro / Max / Team のサブスクリプション、Codex は ChatGPT のプランの枠で動きます。API キーを検出すると起動を止めます。[Claude の追加利用](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)を有効にしている場合、プラン上限を超えると追加料金が発生し得ます。
- 公開は Tailscale の tailnet の中だけです（`tailscale serve`）。インターネットには公開しません。

[開発への参加](CONTRIBUTING.md) · [Driver の追加](docs/add-driver.md) · [認証と利用範囲](docs/codex-auth.md)

### ビュワーの例

添付対応の会話から [examples/viewer.html](examples/viewer.html) のパスを開き、備品を選び「会話の下書きに入れる」を押します。スマホは戻る、PC はビュワーの閉じるボタンで会話に戻り、本人が確認して送信します。ファイルを別のプロジェクトにコピーしても試せます。外部ページとして置くときは信頼できる HTTPS のページだけを使ってください。例では親フレームへ接続確認だけを送り、返答した親のオリジンへ架空の文字列を渡します。実データには親のオリジンを事前に限定してください。Hub の API や操作の承認は使いません。

## できること

- **セッションの一覧**: プロジェクト（作業フォルダと AI の組）ごとにまとめ、許可待ち・質問待ち・未読を先頭に出します。ピン止め、「未読にする」、「後で読む」の印を付けられ、全端末で共有します。iPad・Web の左の一覧では、先頭の「後で読む」と「確認・未読・進行中」で全プロジェクトの対象セッションをまとめて確認できます。待ちの件数をアプリアイコンのバッジに出します。
- **通知**: 許可待ち・質問・完了・エラー（と aidb の Todo）を、画面の中のトースト、ブラウザの通知、Web Push、Hub のPCの Windows の通知で知らせます。見ているセッションの出来事は知らせません。設定タブの「通知」で、端末ごとに方法と種類を選べます（[docs/architecture.md](docs/architecture.md) の 5.3）。
- **ペイン**: iPad / Web ではペインを何枚でも並べられます。見出しをドラッグして列の間への差し込みや上下分割ができ、並びは端末ごとに自動で復元します。iPhone は1画面ずつ遷移します。
- **操作**: 許可・質問への回答、中断（Esc）、権限モード（毎回確認 / 編集は自動 / 自動承認 / すべて自動 / 計画のみ）、モデルとエフォートの切り替え、コンテキストと使用量の表示。
- **入力欄**: ファイルや画像の添付、`/` でスラッシュコマンド、`@` でファイル、`#` でプロジェクトごとの候補（案件の記号など）を補完します。
- **会話**: ツールの呼び出しを1行にまとめて表示し、サブエージェントの中身はサブペインに出します。送った発言のフォーク・巻き戻し・編集・コピーができます（Claude）。
- **ファイルビュワー**: 会話の中のパスやリンクから、HTML のスライド・画像・PDF・Markdown・ソースを PWA の中で開きます（プロジェクトの下と、パソコン版 Google ドライブなど）。
- **セッションどうしの連携**: セッションの中の AI が、新しいセッションを作ったり、ほかのセッション（Claude でも Codex でも）にメッセージを送ったりできます。
- **アーカイブと削除**、Hub を再起動しても続きから再開できる履歴の保存。

詳しい仕様は [docs/architecture.md](docs/architecture.md) にあります。

### スマホからの引き継ぎ

同じ DB のプロジェクトで AI に架空の備品の課題を作り、確認事項を質問欄（question）に記録してもらいます。通知から Todo を開き、回答を保存します。詳細の「会話に渡す」から同じ DB の新しいセッションを選びます。別の AI でも同じ AI でも使えます。下書きの `@ID` に「最新の回答を読み、作業結果をこの行に記録して」と追記し、送信します。関連する会話はその行から開けます。

音声で下書きするときは OS のキーボードのマイクを使い、改行を続けず内容を確認します。音声の処理先は端末の設定に依存します。

## 必要なもの

- **ソースからの導入は Node.js 24 以上と npm**（Hub 単体は 22.13 以上。Windows 配布版は同梱の Node.js を使用）: https://nodejs.org/
- **使う AI を一つ以上** 用意します。Codex は `codex login` で ChatGPT に、Claude Code は `claude` CLI にログインしてください: https://docs.claude.com/claude-code
  - `ANTHROPIC_API_KEY` などの API キーが設定されていると、従量課金を避けるためにセッションを起動しません。
- **Tailscale**（スマホやタブレットから使うとき）: このPCと端末の両方に入れて、同じ tailnet にログインします。https://tailscale.com/download
  - Tailscale の管理画面で **MagicDNS** と **HTTPS 証明書**を有効にしておきます（無効なら、セットアップの途中で有効にするための URL が出ます）。

Windows で動作を確認しています。macOS / Linux でも動く作りですが、自動起動の設定はしません。

## Git からのインストール

```sh
git clone https://github.com/GS-Bacon/AgentPWA.git
cd AgentPWA
npm run setup
```

`npm run setup` が、次のことを順に行います。何度実行してもかまいません（済んでいる手順は飛ばします）。

1. 使う AI を `codex`・`claude`・`both` から選び、その CLI とログインを確認する。PC だけなら Tailscale は不要
2. 設定ファイル（`~/.agentpwa/config.json`）を作り、次の値を自動で入れる
   - 許可するユーザー: このPCにログインしている Tailscale ユーザー
   - プロジェクトを作れる場所: ホームフォルダ
3. 画面（Web）をビルドする
4. `tailscale serve` で tailnet の中に公開する（確認してから）
5. ログオン時に Hub を自動で起動する（Windows。確認してから。スタートアップに登録する）

再実行時も `npm run setup -- --ai=codex` のように指定できます。選択は診断対象です。既存のプロジェクトや他の AI は無効化しません。非対話で無指定なら現在の設定を維持します。

確認にすべて「はい」と答えるときは `npm run setup -- --yes` です。

終わると、開く URL が表示されます。

- このPCから: http://127.0.0.1:8787/
- iPhone / iPad: `https://<このPCの名前>.<tailnet名>.ts.net/`。Safari で開き、共有メニューの「ホーム画面に追加」でアプリとして使えます。

あとは画面の「新しいプロジェクト」で作業フォルダを選べば、セッションを始められます。

### Codex を使う

Codex のセッションは、初期設定では表示確認用のフェイク（記録したやりとりを流すだけ）になっています。本物の Codex を使うときは次のようにします。

1. Codex（`codex` CLI か Codex のデスクトップアプリ）を入れ、ChatGPT のアカウントでログインしておく（API キーや独自の接続先が設定されていると、課金を避けるためにセッションを起動しません）
2. セットアップで `codex` か `both` を選択し、ログインの確認後、起動済みなら作業が終わってから Hub を再起動する
3. 画面の「新しいプロジェクト」で、AI に Codex を選んでプロジェクトを作る。新しい会話で「こんにちは」と送って返信を確認し、スマホでは同じ会話を一覧から開く。Claude だけの場合も同じ手順です

同じフォルダを、Claude と Codex それぞれのプロジェクトとして登録できます。Codex 側の対応状況と制約は [packages/driver-codex/README.md](packages/driver-codex/README.md) にあります。

### 本人の端末から接続する

新規の設定は本人限定です。既存の許可リストは維持されます。[従来の設定からの移行と診断](docs/diagnostics.md) を確認してください。

### 起動と停止

- 自動起動を登録した場合は、ログオン時に最小化したウィンドウ「AgentPWA Hub」で動きます。ウィンドウを閉じると止まります。ログは `~/.agentpwa/hub.log` です。
- 手で起動するときは、このフォルダで `npm start` です。
- 自動起動をやめるときは、スタートアップフォルダ（エクスプローラーで `shell:startup`）の `AgentPWA Hub.cmd` を消します。
- tailnet への公開をやめるときは `tailscale serve --https=443 off` です。

### 更新とアンインストール

作業終了後に Hub を閉じ、設定・会話（既定は `~/.agentpwa`）と管理表を退避します。同梱の AIDB が動いている場合は、他で使用中でないことを確認してからインストール先（既定は `%LOCALAPPDATA%\Programs\AgentPWA`）の `bin\aidb.cmd stop` で停止します。EXE 版は新版のインストーラーで更新し、削除は Windows の「インストールされているアプリ」から行います。設定・会話・管理表と Tailscale の設定は残ります。

ZIP 版は旧版を残して新版を別の場所に展開し、自動起動を登録済みなら上記の手順で解除してから新版で再設定します。旧版に戻すときは退避時のデータを使用してください。Git 版は次の手順です。

```sh
git pull
npm run setup
```

## 設定ファイル（`~/.agentpwa/config.json`）

ふだんは画面から設定できるので、編集しなくてかまいません。保存すると Hub が自動で読み直します（`port`・`claudePath`・`codex`・`codexPath`・`dataDir`・`localRunner` を除く）。書き方の例: [packages/hub/config.example.json](packages/hub/config.example.json)

| キー | 内容 | 既定 |
|---|---|---|
| `port` | Hub の待ち受けポート（`127.0.0.1` 固定） | `8787` |
| `machineName` | 一覧に出すマシン名 | PC 名 |
| `allowedUsers` | 許可する Tailscale ユーザー（`Tailscale-User-Login` の値）。画面の「設定 → アクセス」で足したり消したりできる | このPCの Tailscale ユーザー（空なら起動時に自動で入れる） |
| `allowLocalhost` | このPCのブラウザから `127.0.0.1` で直接開くのを許すか | `true` |
| `folders` | プロジェクト＝セッションを起動してよいフォルダ。`name`、絶対パスの `path`、使う AI の `agent`（`"claude"` / `"codex"`、省略時は `"claude"`）。パスは完全一致のみ。同じ `path` を `agent` を変えて2つ書けば、同じフォルダを Claude と Codex の両方のプロジェクトにできる（同じ AI で2つは不可）。任意で `defaultPermissionMode`（新規セッションの既定の権限モード。`ask` / `auto_edit` / `auto` / `full_auto` / `plan`、省略時は `auto`）と `allowFullAuto`（「すべて自動」を許すか。省略時は `false`。`false` のプロジェクトでは Hub が `full_auto` を拒否する）、`color`（一覧とペインの色）、`aidb`（Todo に使う aidb の DB。`{ "db": "<DB 名>" }`。フォルダの `.aidb` が aidb に登録されていれば書かなくてよい） | `[]`（画面の「新しいプロジェクト」で足す） |
| `projectRoots` | 画面からプロジェクトを作ってよいルートフォルダ（絶対パスの配列）。この下のフォルダだけを選べ、新しいフォルダも作れる（`git init` も選べる）。シンボリックリンクを解決したうえで外に出ていないかを確かめる | 新しく作った設定ファイルではホームフォルダ |
| `viewerRoots` | プロジェクトのフォルダのほかに、ファイルビュワーで開いてよいフォルダ（絶対パスの配列）。パソコン版 Google ドライブは自動で加わる | `[]` |
| `agentDefaults` | AI ごとの既定のモデルとエフォート（例: `{ "claude": { "model": "opus", "effort": "high" } }`）。新しいセッションでモデル・エフォートを選ばなかったとき（と、ペインのメニューで「既定」に戻したとき）に使う。画面の「設定 → エージェント」で変えられる | 指定なし（CLI の既定） |
| `aidb` | [aidb](https://github.com/GS-Bacon/AIDBMS) の Todo をペインで開く（[docs/architecture.md](docs/architecture.md) の 5.2）。`{ "token": "…" }`。トークンは `aidb token create agentpwa --role human --db A,B` で、使う DB に限って作る。ブラウザには出さない。`url` で aidb サーバーを変えられる（このPCだけ）。`people`（人の名前の配列）を書くと、担当がその名前になったときだけ通知する（[docs/architecture.md](docs/architecture.md) の 5.3） | なし（使わない） |
| `desktopNotify` | Hub のPCに直接出す Windows の通知（[docs/architecture.md](docs/architecture.md) の 5.3）。`{ "enabled": true, "events": ["approval", "question", "done", "error", "todo"] }`。画面の「設定 → 通知」で変えられる。Hub が Windows で動いているときだけ使える | なし（出さない） |
| `claudePath` | `claude` CLI のパス | PATH と `~/.local/bin` を探す |
| `codex` | `"driver"`（本物の Codex を `@agentpwa/driver-codex` で動かす）か `"fake"`（フィクスチャを流す表示確認用）。変えたら Hub の再起動が要る | `"fake"` |
| `codexPath` | `codex` CLI のパス（`codex: "driver"` のとき） | PATH を探し、無ければ Codex デスクトップアプリのいまの版の `codex.exe` を使う。アプリが更新されて場所が変わっても、次のセッション開始で追いかける |

- 別の場所の設定ファイルを使うときは、環境変数 `AGENTPWA_CONFIG` にパスを入れます。`AGENTPWA_PORT` でポートだけ上書きできます。
- セッションの履歴は設定ファイルと同じフォルダの `hub.db`（SQLite）に保存されます。Hub を再起動しても履歴は残り、止まったセッションは「再開」か、次の送信で `claude --resume` により続きから再開します。

## セキュリティ

- Hub は `127.0.0.1` でだけ待ち受けます。外からは `tailscale serve` が中継し、tailnet の中の端末からしか届きません（`tailscale funnel` は使いません）。
- serve が付ける `Tailscale-User-Login` ヘッダーが `allowedUsers` に入っているかを確かめ、それ以外は拒否します。ヘッダーの無いリクエストは、Host が `127.0.0.1` / `localhost` のとき（このPCから直接）だけ通します。
- さらに絞るなら、Tailscale の ACL で、このPCの 443 番に届く端末を自分の端末に限定してください。
- 詳しくは [docs/architecture.md](docs/architecture.md) の「7. セキュリティ」を見てください。

## 開発

- 全体構成と担当: [docs/architecture.md](docs/architecture.md)
- Hub と Driver の契約: [docs/protocol.md](docs/protocol.md) / [packages/shared/src/protocol.ts](packages/shared/src/protocol.ts)

### 分担

Claude（Claude Code）と Codex で分担して開発しています。

| 担当 | 範囲 | ガイド |
|---|---|---|
| Claude（Claude Code） | Claude 用 Driver、Claude 固有の表示・認証・CLI 連携 | [CLAUDE.md](CLAUDE.md) |
| Codex | Codex 用 Driver と表示部品、依頼された共通機能の実装・検証 | [AGENTS.md](AGENTS.md) |
| 共同 | Hub、Web（PWA）、Runner、共有の型、スクリプト、文書 | [docs/architecture.md](docs/architecture.md) |

### パッケージ

| パス | 内容 |
|---|---|
| `packages/shared` | 共通の型（`@agentpwa/shared`） |
| `packages/hub` | Hub。Fastify + WebSocket + SQLite（Node 組み込みの `node:sqlite`）。`127.0.0.1` でだけ待ち受ける。`src/setup.ts` が `npm run setup` |
| `packages/driver-claude` | `claude` CLI をヘッドレス（`claude -p` + stream-json）で動かす Driver。返答待ちのまま 20 分使われないプロセスは終わらせ、次の送信で `--resume` する |
| `packages/web` | PWA（React + Vite + vite-plugin-pwa） |
| `packages/driver-codex` | `codex app-server` を動かす Codex 用 Driver（Codex 担当）。ChatGPT のプランの枠でだけ動かす |

### 開発用の起動（Hub と Web を一緒に起動）

```sh
npm install
npm run dev
```

- Hub: http://127.0.0.1:8787 （API と WebSocket）
- Web: http://127.0.0.1:5173 （Vite。`/api` と `/ws` を Hub に中継する）

ブラウザで http://127.0.0.1:5173 を開きます。Hub は `tsx watch` でソースの変更を拾って再起動します。

### テスト

```sh
npm test
npm run typecheck
```

### Codex のフェイク Driver（表示確認用）

設定ファイルの `codex` が `"fake"`（既定）のとき、Hub は [packages/hub/fixtures/codex](packages/hub/fixtures/codex) の JSONL（`DriverEvent` 列）を順に流すフェイク Driver で Codex のセッションを表示します。許可要求・質問・ターン終了のところでは、画面からの操作を待ってから続きを流します。Codex にログインしていなくても画面を確かめられます。設定タブの「エージェント」には「表示確認用のフェイク Driver」と出ます。

### Claude Driver を単体で試す

Hub なしで Driver を動かし、`DriverEvent` を JSONL で確認できます。

```sh
npm run try -w @agentpwa/driver-claude -- --cwd /path/to/folder --model haiku "最初の指示"
```

標準入力に `UserAction` を1行1件の JSON で入れます（例: `{"type":"approve","requestId":"toolu_...","decision":"allow"}`）。実セッションから記録したフィクスチャが [packages/driver-claude/fixtures](packages/driver-claude/fixtures) にあります（承認・質問・中断）。

Codex の Driver も同じように `npm run try -w @agentpwa/driver-codex` で試せます（使い方は [packages/driver-codex/README.md](packages/driver-codex/README.md)）。

## ライセンス

[MIT](LICENSE)

## 検索と画面の言語 / Search and language

設定の「プロジェクト横断検索」で、発言・ツールが記録したファイルのパス・接続済みの表を検索できます。アーカイブは選択した場合だけ検索します。発言とファイルは会話ごとに最新30件、全体で100件、表は更新日で絞り100件まで表示します。表の件数や会話が多いときはプロジェクトを絞ってください。

English browsers use English labels for first connection, New project, New session, permissions, sending, approval and recovery. To connect a phone, open Settings → Connect phone on the PC. For a database choose Basic or ask AI, review the draft and send it. Advanced preferences, table fields, some errors, CLI output and notifications can still appear in Japanese. Use Settings → Search across projects to find messages, tool file paths and connected records.

[案件・成果物・通信復帰・定期実行の使い方](docs/daily-use.md) · [管理表の構造を共有する](docs/templates.md) · [個人版の実機確認手順](docs/acceptance.md)
