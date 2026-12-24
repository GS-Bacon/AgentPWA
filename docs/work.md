# 昼の開発手順

Claude と Codex は同じスクリプトを使う。夜は [夜間の手順](night-work.md) に従う。実行場所は対象リポジトリのルート。権限の確認と公開差分のレビューは従来どおり行う。

## 準備

開発依頼では起点から一度だけ実行する。作業名は英数字とハイフンで、先頭は英数字。例は一覧の表示を変更する場合。

```sh
node scripts/work.mjs start list-view SessionView
```

最新の origin/main を取得して専用の `.work-list-view` を作る。既存の作業は再利用しない。起点が古い版なら、Hub が案内するスクリプトのパスを使う。標準エラーに調査可能なパスが出たら、その場所で設計書やソースを読める。依存の準備と文脈の取得は並行して行う。成功時は標準出力に JSON が出る。以降は作成した worktree で作業する。依存の準備だけ失敗した場合は、作成先で原因を確認してから `npm ci --no-audit --no-fund`。

調査だけの依頼や既存の作業では `node scripts/work.mjs context SessionView`。現在の版、取得済みの main、変更、担当表、契約の索引、Todo の概要、検索語に一致するファイルをまとめる。検索語は省略可。契約の詳細は索引から原文を読む。Todo を取得できなければ aidb の接続を確認する。出力は非公開で扱う。

## 個別の検証

長い検査ログや検索結果は、必要な行だけ取得します。範囲を絞れない場合は `node scripts/brief.mjs` に標準入力で渡すと、3000字を超える出力を冒頭・エラー候補・末尾に絞れます。終了コードは元のコマンドのものを確認してください。抜粋から漏れた診断は元のログで確認します。

Windows PowerShell での例

```powershell
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = git diff --stat
$code = $LASTEXITCODE
$result | node scripts/brief.mjs
exit $code
```

```sh
node scripts/work.mjs check scripts/nightly/command-metrics.test.mjs packages/web/test/workDetails.test.tsx
node scripts/work.mjs preview http://127.0.0.1:5173/
```

- check は指定した Node のテストとパッケージごとの Vitest を実行する。失敗時は終了コード 1 と診断を返す。
- preview は起動済みのローカルページを Chrome または Edge の新規プロファイルで開く。PC・タブレット・スマホの幅で撮影し、画像の一時パス、HTTP 状態、横方向のはみ出し、JavaScript とコンソールのエラーを返す。異常時は終了コード 1。画像は非公開で扱う。検出対象は読み込み直後のページ全体なので、部品内の崩れや操作後の状態は目的に合わせて別途確認する。

### Linux での検査のメモリと並列数

`work.mjs check` と昼夜の `checkTree` は工程ごとに利用可能なメモリを確認する。768 MiB 未満では開始を待つ。検査中は約 0.5 秒ごとに子孫の PSS と SwapPss の合計を測り、成功した直近 4 回の最大値と工程の初期値の大きい方を次回の予測に使う。テストの並列上限は余裕に応じて 1〜3。予測はメモリ使用量を保証する上限ではない。

6 GiB 以下の環境では `~/.cache/agentpwa/build-slots/build-0.lock` と `build-1.lock` を使う。空きが 1536 MiB 未満、または予測 2 件分と余裕 512 MiB を確保できなければ 2 枠とも取る。それ以外は 1 枠を取る。他の生成処理とも同じ 2 ファイルを Linux の flock でロックすれば連携できる。専用の置き場所には `AGENTPWA_BUILD_SLOTS` を指定できる。利用可能なメモリや枠が 10 分待っても不足すれば検査を中止し、反映しない。ロック機能が使えない場合は警告し、テストは 1 並列にする。直接起動した外部コマンドは自動制御の対象外。

## 取り込みと反映

公開差分を確認し、依頼されたファイルだけをコミットする。次のコマンドを単独で一度実行する。

```sh
node scripts/nightly/ship.mjs
```

受付前に最新の main との競合を調べ、検査枠を取った後も再確認する。同時に届いた他の作業との競合は取り込み時に判明することがある。4 論理 CPU 以上かつ空きメモリ 4 GiB 以上なら型検査とテストを並行し、成功後にビルドする。全体の型検査で済んだ Web の型検査はビルド時に重ねない。通常の単独ビルドは引き続き型検査する。

受付後は結果が出るまで作業先を変更せず、同じ依頼を再送しない。失敗したら競合内容や検査結果を確認する。成功時は結果の source（自分のコミット）または to（取り込み先）を使う。

```sh
node scripts/work.mjs status <コミットのハッシュ>
```

- `deployed` は対象を含む配信先の Git と検査用ビルド記録が一致し、稼働版、配信中の HTML を確認できた状態。Web・文書・スクリプトだけの変更では Hub の起動時コミットが古いことがある。
- `web-deployed` は Web だけを先行配信した状態。`web` は画面の版、`running` は稼働中の Hub の版。Hub の更新はまだ完了していない。
- `scheduled` は対象を含む反映処理の予約を確認した状態。作業中のセッションは止めない。
- `unconfirmed`、`restart-required`、`unhealthy`、`page-mismatch` や照合エラーでは成功と扱わない。予約直後は対象がまだログに出ていないことがある。少し待って再確認し、必要なら [照合と復旧手順](night-work.md) に従う。status 自体は取得済みの Git 情報を使い、反映・再起動やビルドは行わない。
