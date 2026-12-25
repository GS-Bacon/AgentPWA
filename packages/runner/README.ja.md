# @agentpwa/runner

**日本語** · [English](README.md) · [ドキュメント一覧](../../docs/README.ja.md)

各マシンで常駐して、Hub の代わりに CLI（`claude` / `codex`）を起動し、標準入出力を中継するプロセスです。設計は [docs/architecture.ja.md](../../docs/architecture.ja.md) の 6.4 にあります。

- Hub から切れても、CLI は止めずに動かし続けます。出力は控えておき、つなぎ直したら続きから送ります（Eternal Terminal と同じ考え方）。
- そのマシンの中からだけつなげる口で待ち受けます。Windows は名前付きパイプ（`\\.\pipe\agentpwa-runner-<ユーザー名>`）、それ以外は Unix ドメインソケット（`~/.agentpwa/runner/agentpwa-runner.sock`）です。TCP では待ち受けません（Hub の API の中継だけ、`127.0.0.1` の空いているポートで受ける。CLI ごとの合言葉が無いものは断る）。
- つなぐには合言葉が要ります。合言葉は、最初の起動で `~/.agentpwa/runner/token` に作られます（そのユーザーだけが読める）。ログは同じフォルダの `runner.log` です。

## いまできること

- SSH のマシン: Hub が `ssh -T <host> -- agentpwa-runner attach` でつなぎ、そのマシンで Claude の CLI を動かす。添付ファイル（そのマシンの一時フォルダに保存）、ファイルビュワー、プロジェクトの作成（フォルダを見る・作る・`git clone`）、Hub の API の中継（そのマシンの AI からのセッション作成・メッセージ）も Runner が受け持つ。
- このPC（Hub と同じマシン）: 設定ファイルの `localRunner` で、Claude の CLI を Runner を通して起動する（任意）。

## SSH のマシンで使う

1. そのマシンに Node.js（現行 LTS）と git を入れ、このリポジトリを置いて `npm install` し、`packages/runner` で `npm link` する。`agentpwa-runner` が PATH から呼べるようになります（`agentpwa-runner status` で確かめる）。
2. `claude` を入れてログインしておく。
3. Runner を常駐させる。
   - Linux / macOS: Hub がつないだとき、Runner が動いていなければ `attach` が起動します。`systemd --user` で `agentpwa-runner serve` を常駐させてもかまいません（`loginctl enable-linger` も）。
   - Windows: OpenSSH サーバーを有効にし、下の「気をつけること」の例のように、ログオン時のタスクで `agentpwa-runner serve` を起動しておく（SSH のログインのセッションで起動すると、デスクトップのアプリに届かないため、`attach` は Runner を起動しません）。
4. Hub のPCから、鍵だけで `ssh <host>` できるようにし、ターミナルで一度 ssh してホスト鍵を登録する。
5. Hub の画面の設定タブ「マシン」で、`id`・SSH の Host 名・OS・ルートフォルダを入れて足す。「● 接続中」になれば、新しいプロジェクトでそのマシンを選べます。

Hub から切れたまま CLI を動かしておく時間は、`agentpwa-runner serve --disconnect-timeout <分>` で変えられます（既定 24 時間）。

## このPCで使う

既定では使いません（Hub が直接 CLI を起動します。今までどおり）。試すときは次の順にします。

1. Runner を起動する

   ```sh
   npm run serve -w @agentpwa/runner
   ```

   動いているかは `npm run status -w @agentpwa/runner` で確かめられます。

2. Hub の設定ファイル（`~/.agentpwa/config.json`）に `"localRunner": true` を書き足して、Hub を再起動する。

   Hub のログに「Runner とつながりました」と出れば、次に起動する CLI から Runner を通ります。Runner のログには「CLI を起動しました」と出ます。

3. やめるときは `localRunner` を消すか `false` にして、Hub を再起動する。

### 気をつけること

- **Runner につながらないときは、CLI を直接起動します**（Hub のログに「Runner につながらないため、CLI を直接起動します」と出る）。Runner の不具合でセッションが始められなくなることはありません。
- **Hub を再起動すると、Runner は前の Hub の CLI を終わらせます**。次の送信で、会話の続きから起動し直します（今と同じ結果）。Hub の再起動をまたいで CLI につなぎ直すのは、後のフェーズです。
- **Runner を止めたり入れ直したりすると、その下の CLI も止まります**。作業中のセッションが無いときにしてください。
- `localRunner: true` の Hub を2つ（試験用の Hub など）同じ Runner につなぐと、後からつないだ Hub が、先の Hub の CLI を終わらせます。試験用の Hub は、環境変数 `AGENTPWA_RUNNER_SOCKET` と `AGENTPWA_RUNNER_DIR` で別の Runner を使ってください。
- Windows では、デスクトップアプリ（COM）やマウントしたドライブに CLI から届くよう、Runner をログオン時のタスクで、画面のあるデスクトップのセッションの中で起動します（SSH のログインのセッションで起動しない）。例（PowerShell。`<リポジトリ>` は Hub を動かしているフォルダ）:

  ```powershell
  $repo = '<リポジトリ>'
  $node = (Get-Command node).Source
  $argLine = "--headless `"$node`" `"$repo\node_modules\tsx\dist\cli.mjs`" `"$repo\packages\runner\src\bin.ts`" serve"
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $argLine -WorkingDirectory $repo
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  Register-ScheduledTask -TaskName 'AgentPWA Runner' -Action $action -Trigger $trigger
  ```

## コマンド

| コマンド | 中身 |
|---|---|
| `serve [--disconnect-timeout <分>]` | Runner を起動する（このマシンで1つだけ）。Hub から切れたまま、この時間（既定 24 時間）を過ぎたら CLI を終わらせる |
| `attach` | 標準入出力を Runner の口へつなぐ（SSH 先で Hub が使う）。Linux / macOS では、Runner が動いていなければ起動する |
| `status` | Runner が動いているかを表示する |

環境変数 `AGENTPWA_RUNNER_SOCKET`（口の場所）と `AGENTPWA_RUNNER_DIR`（合言葉とログのフォルダ）で、場所を変えられます。
