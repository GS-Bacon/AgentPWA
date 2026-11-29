# @agentpwa/runner

各マシンで常駐して、Hub の代わりに CLI（`claude` / `codex`）を起動し、標準入出力を中継するプロセスです。設計は [docs/architecture.md](../../docs/architecture.md) の 6.4 にあります。

- Hub から切れても、CLI は止めずに動かし続けます。出力は控えておき、つなぎ直したら続きから送ります（Eternal Terminal と同じ考え方）。
- そのマシンの中からだけつなげる口で待ち受けます。Windows は名前付きパイプ（`\\.\pipe\agentpwa-runner-<ユーザー名>`）、それ以外は Unix ドメインソケット（`$XDG_RUNTIME_DIR/agentpwa-runner.sock`）です。TCP では待ち受けません。
- つなぐには合言葉が要ります。合言葉は、最初の起動で `~/.agentpwa/runner/token` に作られます（そのユーザーだけが読める）。ログは同じフォルダの `runner.log` です。

## いまできること（フェーズ 3-1 の途中）

- このPC（Hub と同じマシン）で、Claude の CLI を Runner を通して起動する。
- `attach`（ssh 越しにつなぐための中継）。Hub から SSH 先のマシンにつなぐ部分はまだです。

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
- Windows では、SolidWorks（COM）やパソコン版 Google ドライブ（`G:`）に CLI から届くよう、Runner をログオン時のタスクで、画面のあるデスクトップのセッションの中で起動します（SSH のログインのセッションで起動しない）。例（PowerShell。`<リポジトリ>` は Hub を動かしているフォルダ）:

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
