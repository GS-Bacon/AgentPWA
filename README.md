# AgentPWA

**PC で動く Codex や Claude Code をスマホから操作できる個人用の Web アプリです。**
PC で始めた会話をスマホで開き、AI からの質問に答えたり、変更を許可したりできます。PC だけでも使えます。

[Windows 版](#windows-で始める) · [スマホ接続](#スマホを接続する) · [困ったとき](#困ったとき) · [English](#quick-start)

<a href="docs/images/desktop.png"><img src="docs/images/desktop.png" width="74%" alt="PC で新メニューの掲載、売上分析、予約画面の開発を並行して進める 3 つのセッション"></a> <a href="docs/images/phone.png"><img src="docs/images/phone.png" width="24%" alt="スマホで予約画面の会話を開き、満席時には次の空き時間を 2 つ表示するよう回答する画面"></a>

PC で Claude Code と Codex に 3 つの作業を並行して依頼し、予約画面についての質問にスマホから答える例です。画面には架空のデータを使っています。

## Windows で始める

**[Windows x64 用インストーラーをダウンロード](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64-Setup.exe)**（v0.1.0-beta.3）　未署名のベータ版です。[リリースページ](https://github.com/GS-Bacon/AgentPWA/releases/tag/v0.1.0-beta.3)で SHA-256 を確認できます。

| 入手するファイル | 初回設定と再設定 | 次回からの起動 |
| --- | --- | --- |
| インストーラー（`…-windows-x64-Setup.exe`） | 実行すると初回設定が開く。再設定はスタートメニューの「AgentPWA Setup」 | スタートメニューの「AgentPWA」 |
| [配布 ZIP](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64.zip)（`…-windows-x64.zip`） | 展開先の `setup-windows.cmd` を開く | `start-windows.cmd` |
| [ソース ZIP](https://github.com/GS-Bacon/AgentPWA/archive/refs/heads/main.zip)（`main.zip`） | [Node.js](https://nodejs.org/) 24 以上と npm を用意し、展開先の `setup-windows.cmd` を開く | `start-windows.cmd` |

インストーラーと配布 ZIP は Node.js と管理表用の AIDB を同梱しています。Git や npm を別途入れる必要はありません。ソース版で管理表を使う場合は [AIDB の準備](docs/diagnostics.md#aidb) も必要です。

### 最初の会話

1. **PC で使う AI にログインします。** Codex は `codex login` で ChatGPT に、[Claude Code](https://docs.claude.com/claude-code) は `claude` を起動してログインします。どちらか一つで始められます。
2. **上の表の初回設定を実行します。** `codex`、`claude`、`both`（両方）から選びます。PC だけで使う場合は Tailscale の設定を飛ばせます。Windows へのログオン時に自動起動するかも選べます。
3. AgentPWA を起動し、PC のブラウザで [http://127.0.0.1:8787/](http://127.0.0.1:8787/) を開きます。
4. **「新しいセッションを始める」→「新しいプロジェクト」** で作業フォルダと AI を選びます。まずは管理表を「後で設定」のままにして、「プロジェクトを作成」を押します。
5. 「このフォルダにあるファイルを変更せず、内容を簡単に説明して」と入力し、**「セッションを開始」** を押します。

AgentPWA が管理するのは、ここから始めた会話です。デスクトップアプリの過去の会話は自動で取り込みません。Windows では Codex デスクトップアプリ付属の CLI も探します。ログインの可否はセットアップで確認できます。

## スマホを接続する

1. PC とスマホに [Tailscale](https://tailscale.com/download) を入れ、自分のアカウントで両方にログインします。
2. PC で初回設定を再実行し、`tailscale serve` の設定を選びます。案内が出たら MagicDNS と HTTPS 証明書を有効にします。
3. PC の AgentPWA で **「設定」→「一般」→「Hub」→「スマホ接続用 QR」** を押します。スマホで QR を読み取り、PC と同じ会話を開きます。
4. iPhone・iPad では Safari の共有メニューで「ホーム画面に追加」を選ぶと、アプリとして開けます。通知は「設定」→「通知」で端末ごとに選びます。

スマホを閉じても作業は PC で続きます。外出中も PC と AgentPWA のサーバー（Hub）を起動したままにし、PC がスリープしないようにしてください。

## できること

- **会話をまとめて確認**　許可待ち・質問待ち・未読の会話を優先表示します。PC や iPad では複数の会話とファイルを並べられます。
- **作業を指示**　画像やファイルを添付し、モデルや権限を切り替えられます。`@` でファイル、`#` で案件、`/` でコマンドの候補を表示します。
- **成果物を確認**　HTML、画像、PDF、Markdown、ソースコードを会話から開けます。「設定」→「一般」→「プロジェクト横断検索」では発言、ファイルのパス、管理表を検索できます。
- **別の会話に引き継ぐ**　管理表で「基本」を選ぶと Todo を使えます。スマホで回答を保存し、「会話に渡す」で同じ管理表を使う別の会話に送れます。AI が一種類でも使えます。

[30秒の操作例](examples/tour.html) はダウンロードしてブラウザで再生できます。架空の展示会の準備を例に、PC での依頼からスマホでの回答、別の会話への引き継ぎまでを紹介します。

[案件と成果物の使い方](docs/daily-use.md) · [管理表の共有](docs/templates.md) · [ビュワーの例](examples/viewer.html)

## 困ったとき

| 症状 | 確認すること |
| --- | --- |
| PC で画面が開かない | 上の表の起動方法で Hub を起動します。`EADDRINUSE` が出たら、すでに Hub が動いていないか、別のアプリがポートを使っていないか確認します。 |
| AI が使えない、Codex が表示確認用になる | PC で CLI のログインを確認し、初回設定で使う AI を選び直します。起動中なら作業終了後に Hub を再起動します。 |
| スマホで開けない | PC の `127.0.0.1` はスマホでは使えません。両方の Tailscale の接続とアカウントを確認し、QR の HTTPS アドレスを開きます。 |
| Windows が発行元を確認できない | 未署名の配布版では警告が出る場合があります。公式の配布元で `SHA256SUMS.txt` とファイルのハッシュを照合し、確認できなければ実行しないでください。 |

[接続と管理表の診断](docs/diagnostics.md) · [不具合報告の手順](CONTRIBUTING.md) · [GitHub Issues](https://github.com/GS-Bacon/AgentPWA/issues)

## 更新とアンインストール

作業が終わったら Hub のウィンドウを閉じます。同梱の AIDB が動いている場合は、他で使っていないことを確認し、インストール先または ZIP の展開先で `.\bin\aidb.cmd stop` を実行します。更新前に設定・会話（Windows の既定は `%USERPROFILE%\.agentpwa`）と管理表をバックアップしてください。

- **インストーラー版**　新版の EXE を実行して更新します。既定の場所は `%LOCALAPPDATA%\Programs\AgentPWA` です。削除は Windows の「インストールされているアプリ」から行います。設定・会話・管理表は残ります。
- **ZIP 版**　旧版を残して別のフォルダに新版を展開し、初回設定をやり直します。自動起動を登録した場合は、先に `shell:startup` を開いて旧版の `AgentPWA Hub.cmd` を削除します。旧版に戻すときは更新前のバックアップを使います。
- **Tailscale**　アンインストール後も接続設定は残ります。AgentPWA 専用に設定した 443 番の転送を解除するには、PC で `tailscale serve --https=443 off` を実行します。

## セキュリティと利用条件

- 本人専用です。Hub は `127.0.0.1` で待ち受け、スマホからは Tailscale Serve を経由します。新規設定では本人のログインだけを許可します。インターネットに一般公開しないでください。
- AI の実行には本人の CLI のログインを使います。API キーなどを検出した場合は起動を止めます。AI の契約や通信サービスの料金は別途かかる場合があります。[Claude の追加利用](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) と [Codex の認証と利用範囲](docs/codex-auth.md) を確認してください。
- 公開 Issue に認証情報、設定ファイル、会話ログ、脆弱性の詳細を投稿しないでください。

AgentPWA は [MIT ライセンス](LICENSE) で配布しています。

## Quick start

AgentPWA lets you control Codex and Claude Code on your PC from a browser on your PC, phone or tablet. Sign in to at least one CLI first.

1. Download the [Windows x64 installer](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64-Setup.exe) or [ZIP](https://github.com/GS-Bacon/AgentPWA/releases/download/v0.1.0-beta.3/AgentPWA-0.1.0-beta.3-windows-x64.zip). Both include Node.js and AIDB. This [beta release](https://github.com/GS-Bacon/AgentPWA/releases/tag/v0.1.0-beta.3) is unsigned. For the [source ZIP](https://github.com/GS-Bacon/AgentPWA/archive/refs/heads/main.zip), install Node.js 24+ and npm.
2. Run the installer or extract the ZIP and run `setup-windows.cmd`. Choose your AI. Start AgentPWA from the Start menu or run `start-windows.cmd` for a ZIP installation.
3. Open [AgentPWA on this PC](http://127.0.0.1:8787/), select **Start a new session → New project**, choose a folder and send your first request. You can skip the database setup.
4. For mobile access, sign in to Tailscale with the same account on both devices. Enable HTTPS with Tailscale Serve during setup, then open **Settings → General → Hub → Connect phone** on the PC and scan the QR code.

Keep the PC awake and the Hub running. Use only your own account. Some settings, errors and notifications are still in Japanese. AI plan and network fees may apply.

## Git からのインストール

[Node.js](https://nodejs.org/) 24 以上と npm、Git を用意します。macOS と Linux では、ログオン時の自動起動はセットアップで登録されません。

```sh
git clone https://github.com/GS-Bacon/AgentPWA.git
cd AgentPWA
npm run setup
npm start
```

すでに Hub が起動している場合は `npm start` を省きます。再設定は `npm run setup`、更新は作業終了後に `git pull` → `npm run setup` です。使う AI は `npm run setup -- --ai=codex` のように指定できます。

<details>
<summary>設定ファイル（~/.agentpwa/config.json）の項目と既定値</summary>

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
- 会話の履歴は既定では設定ファイルと同じフォルダの `hub.db`（SQLite）に保存します。

</details>

## 開発

[開発への参加](CONTRIBUTING.md) · [構成と担当](docs/architecture.md) · [通信仕様](docs/protocol.md) · [共有の型](packages/shared/src/protocol.ts) · [Driver の追加](docs/add-driver.md) · [実機確認](docs/acceptance.md)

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
